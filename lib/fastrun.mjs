import { isCharTag } from './tagclass.mjs'
/* 中文标签对上日文标签：萝莉 / ロリ、白丝 / 白タイツ 这类必须认成同一个 */
import { tagMatch } from './tagalias.mjs'
/**
 * 快跑模式：不走 AI 的确定性管线。
 * 关注时间线 / 标签搜索 → 详情补全 → 本地过滤（分级/下限/加权/命中/配额）→ 落盘 candidates.json + 缩略图。
 * 产物格式与刷Pixiv 完全一致，画廊其余部分无需改动。
 */
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { proxiedGet } from './net.mjs'

/* 2026-12-12：壁纸软门槛的落盘不再跨模块 import —— Node 的 ESM 缓存按 URL 复用，
   根实例可能比新导出的函数旧，会出现「does not provide an export named」整条链路 500。
   写在自己这一份里，永远与当前文件同版本。 */
const softFloor = (value) => value == null || String(value).trim() === '' || !Number.isFinite(Number(value)) ? null : Math.max(0, Math.min(5000, Math.floor(Number(value))))
import { mapPool } from './downloader.mjs'
import { pageImage, pixivHeaders, prunePageCache, thumbImage } from './pixivpages.mjs'
import { picksRootOf, readJson, PLUGIN_DIR } from './paths.mjs'

const wallSoftBmSaved = () => softFloor(readJson(join(PLUGIN_DIR, 'wall-softbm.json'), {})?.softBm)
import { buildTaste, contrastPenalty, writeTasteSnapshot } from './taste.mjs'
import { sampleLoad, applyFactor } from './governor.mjs'
import { createRanker, tagWeightsFromWorks, authorAffinityFromWorks } from './rank.mjs'

const DETAIL_CONCURRENCY = 12
const META_TTL = 7 * 24 * 3600 * 1000

/** 每个目标作品准备 7 件候选；多轮按剩余轮数一次备齐。 */
export function candidatePoolTarget(target, roundsLeft = 1) {
  const t = Math.max(1, Math.min(16, Number(target) || 16))
  const n = Math.max(1, Math.min(20, Number(roundsLeft) || 1))
  return t * 7 * n
}

/** 首轮之后只消费已有池，即使首轮因筛选/限流没凑满，也不能在后续轮重新搜索。 */
export function isBatchContinuation(batch) {
  return Boolean(batch && Number.isFinite(Number(batch.rounds)) && Number.isFinite(Number(batch.roundsLeft)) && Number(batch.roundsLeft) < Number(batch.rounds))
}

/** 每 7 件为一组：先看所有组的第 1 件，再看第 2 件，避免前几组独占视觉额度。 */
export function interleaveCandidateGroups(items, groupSize = 7) {
  const list = Array.from(items || [])
  const size = Math.max(1, Math.round(Number(groupSize) || 7))
  const groups = []
  for (let i = 0; i < list.length; i += size) groups.push(list.slice(i, i + size))
  const out = []
  for (let offset = 0; offset < size; offset += 1) {
    for (const group of groups) if (group[offset] !== undefined) out.push(group[offset])
  }
  return out
}

function metaCachePath(home, id) {
  return join(home, "pagecache", "meta", String(id) + ".json")
}
function readMetaCache(home, id) {
  try {
    const j = readJson(metaCachePath(home, id), null)
    if (j && j.body && Date.now() - Number(j.at || 0) < META_TTL) return j.body
  } catch { /* ignore */ }
  return null
}
function writeMetaCache(home, id, body) {
  try {
    mkdirSync(join(home, "pagecache", "meta"), { recursive: true })
    writeFileSync(metaCachePath(home, id), JSON.stringify({ at: Date.now(), body }), "utf8")
  } catch { /* ignore */ }
}
const THUMB_CONCURRENCY = 8

/** 跑完一轮后的后台页缓存：0 页缩略图已在 thumbs，补 1..N-1 页进 pagecache。 */
export async function warmRoundPages(home, items = [], pagesWanted = 20, log = () => {}) {
  const n = Math.max(1, Math.min(40, Number(pagesWanted) || 20))
  if (n <= 1) return { cached: 0, failed: 0, pages: 0 }
  let cached = 0
  let failed = 0
  await mapPool(items, 4, async (it) => {
    const total = Math.max(1, Number(it?.pages) || 1)
    const last = Math.min(total, n)
    for (let page = 1; page < last; page += 1) {
      try {
        await pageImage(home, it.id, page)
        cached += 1
      } catch (e) {
        failed += 1
        log(`后台缓存第 ${page} 页失败（${it.id}）：${e?.message ?? e}`)
        break
      }
    }
  })
  try { prunePageCache(home) } catch { /* ignore */ }
  log(`后台缓存完成：前 ${n} 页，成功 ${cached} 张${failed ? `，失败 ${failed} 件` : ''}`)
  return { cached, failed, pages: n }
}

/* 2026-12-12：pixiv 对 /ajax/search 是**限频**的，超了不会抛错，而是回一个 error:true 的 JSON
   （或者干脆空列表）。原来的 jget 把这当成"成功返回"，于是一整轮 96 个请求全是空，
   日志里就成了「搜索接口疑似限流（全部返回空列表）」、一轮只剩 4~5 个候选。
   现在：①所有搜索/详情请求过一个"节流闸"（并发 2 + 最小间隔 180ms）；
   ②看到 429 / error:true 就整段冷却 4 秒再重试；③冷却中的请求排队等，不再继续打。 */
let rlGate = { until: 0, last: 0, busy: 0 }
/* 搜索页缓存：word|mode|page → { at, list }。连跑验收时同一批词会被反复搜索，
   每次都真打 interface 就是在自己制造 429。20 分钟内的同一页直接复用。 */
const searchCache = new Map()
/* 候选池缓存：同一预设连跑多轮时，上一轮搜到的"没被用掉的候选"直接接着用。
   实测连跑 5 轮是 16 起、第 3 轮必崩成 1~3 件 —— 崩的那几轮日志都是"搜索第 1 页 0 件"（429）。
   每轮重新打 30~40 个搜索请求，第 3 轮必然被限频；所以池子要跨轮活着，只补不重搜。 */
const POOL_VERSION = 'p3-popular' /* 改搜索口径就换这个值，旧池子自动作废 */
const poolCache = new Map()
const stagedIds = new Set()
async function pace() {
  for (;;) {
    const now = Date.now()
    if (now < rlGate.until) { await new Promise((r) => setTimeout(r, Math.min(500, rlGate.until - now))); continue }
    if (rlGate.busy < 2) break
    await new Promise((r) => setTimeout(r, 40))
  }
  const gap = Date.now() - rlGate.last
  if (gap < 180) await new Promise((r) => setTimeout(r, 180 - gap))
  rlGate.last = Date.now()
  rlGate.busy += 1
}
const unpace = () => { rlGate.busy = Math.max(0, rlGate.busy - 1) }

async function jget(url, attempts = 5) {
  for (let i = 0; i < attempts; i += 1) {
    await pace()
    try {
      const r = await proxiedGet(url, { headers: pixivHeaders('https://www.pixiv.net/'), timeout: 30000 })
      const st = Number(r?.status) || 0
      const txt = String(r.body || '')
      const j = JSON.parse(txt)
      const limited = st === 429 || st === 403
        || (j && j.error === true && (/limit|rate|頻度|制限|try again/i.test(String(j.message || j.error || ''))))
      if (limited) throw new Error('rate-limited ' + st)
      if (st >= 200 && st < 300 && j && typeof j === 'object') return j
    } catch {
      /* 429：整段冷却，别把后面的请求也一起打空 */
      rlGate.until = Date.now() + 4000 + Math.floor(Math.random() * 1500)
    } finally { unpace() }
    if (i < attempts - 1) await new Promise((res) => setTimeout(res, 400 * (i + 1) + Math.floor(Math.random() * 250)))
  }
  return null
}

const q = (s) => encodeURIComponent(String(s || ''))

/* 2026-11-06：按预设的分级在搜索阶段就分流，别把注定被丢掉的候选拉回来。
   实测（word=ロリ、带登录 cookie）：mode=all 一页 60 件里 45 件 R18 + 1 件 R18G；
   mode=safe 全 60 件全年龄；mode=r18 出 58 件 R18 + 2 件 R18G、零全年龄。
   pixiv 只有 all / safe / r18 三种搜索模式 —— R-18G 是作品上的独立标记(xRestrict=2)，
   但搜索没有 r18g 档，只能从 r18 池里再按标记筛，所以 r18g 预设也走 r18。 */
/* 壁纸方向的标签池（横屏/竖屏各一份）。每轮从中错位取 12 个，
   避免连续几轮都在同一批页里翻、跑到第 5 轮池子见底。 */
const WALL_WIDE = [
  '横長 1000users入り',
  '壁紙 1000users入り',
  'pc壁紙 500users入り',
  '風景 1000users入り',
  '风景',
  '風景 イラスト',
  'wallpaper landscape',
  '手机壁纸',
  '壁紙 スマホ',
  'スマホ壁紙',
  '壁紙 空',
  '壁紙 海',
  '4k イラスト',
  '16:9',
  '4k 壁紙',
  '横長',
  'wallpaper 4k',
  'phone wallpaper',
  'scenery wallpaper',
  '壁紙 星空',
  '4k 女の子',
  'シンプル 壁紙',
  '壁紙 シンプル',
  '壁紙 森',
  '壁紙 街',
  'pc壁紙',
  '1920×1080',
  '壁紙 幻想的',
  '壁紙 夜景',
  '1920x1080',
  'desktop wallpaper',
  '电脑壁纸',
  '8k イラスト',
  '4k 風景',
  '16:9 壁紙',
  'デスクトップ壁紙',
  '横長 風景',
  'pc壁紙 イラスト',
  '高解像度 イラスト',
  '横長 女の子',
  'wallpaper 1920x1080',
  '桌面壁纸',
  '横長 イラスト',
  'anime wallpaper 4k',
  '4k アニメ',
  'pc壁紙 女の子',
  '壁紙 横 女の子',
  '16:9 イラスト',
  '背景 横長',
  '横長 花',
  '横長 背景',
  'pc wallpaper anime',
  '16:9 女の子',
  '16:9 背景',
  '横長 街',
  'desktop wallpaper anime',
  '横長 海',
  '壁紙 横 イラスト',
  'pc壁紙 シンプル',
  'wide wallpaper',
  'モニター 壁紙',
  'pc壁紙 風景',
  'pc壁紙 アニメ',
]
const WALL_TALL = [
  '縦長 1000users入り',
  'スマホ壁紙 1000users入り',
  '縦長 500users入り',
  '縦長',
  '壁紙 スマホ',
  'スマホ壁紙 女の子',
  'iphone壁紙',
  'portrait wallpaper',
  '9:16',
  'android 壁紙',
  'iphone wallpaper',
  'スマホ壁紙 風景',
  '縦長 女の子',
  '縦 壁紙',
  '壁紙 縦',
  '縦 イラスト',
  'スマホ壁紙 アニメ',
  '壁紙 縦長',
  'スマホ壁紙 シンプル',
  '縦長 空',
  '縦長 イラスト',
  'スマホ壁紙 夜景',
  'スマホ壁紙 かわいい',
  '縦長 背景',
  '縦構図',
  '竖屏壁纸',
  '锁屏壁纸',
  '9:16 壁紙',
  '1080×1920',
  '1080x1920',
  '壁紙 縦 風景',
  'vertical art',
  '縦長 アニメ',
  '高画質 縦',
  '縦長 構図',
]

/* 每个壁纸词的实测产出（本进程内累计）：用于把空标签沉底 */
const wordYield = new Map()
/* 实测有货的壁纸词（每条都跑过 /ajax/search 的 total），用于过滤预设里手写的空标签 */
const WALL_OK = new Set([...WALL_WIDE, ...WALL_TALL])
let wallCursor = 0
/* 2026-12-12：壁纸词的「页游标」。
   同一个词每轮都从第 1 页开始翻，前面几页早就进过库，第二轮起 pushList 全 skip 掉，
   实测第 3 轮只捞到 20 个候选、第 5 轮只剩 1 张。这里让每个词每次被用到就往后跳 pagesPerTerm 页，
   五轮下来同一个词能翻到 70 页深（壁纸不看年份，深浅都收）。 */
/* 2026-12-12 实测：pixiv 搜索翻到第 15 页往后基本是空页，主动往深跳只会把自己跳空。
   正确的做法是每轮仍从第 1 页翻：前面几页被 skip 掉（已收/已评），新作品会自然从第 3~8 页浮上来。 */
function rotateWords(pool) {
  const out = []
  for (let i = 0; i < 12; i += 1) out.push(pool[(wallCursor + i) % pool.length])
  wallCursor = (wallCursor + 12) % pool.length
  return out
}

function searchModesFor(mode) {
  const m = String(mode || 'all')
  if (m === 'all') return ['safe']
  if (m === 'r18') return ['r18']
  if (m === 'r18g') return ['r18']
  if (m === 'all+r18') return ['safe', 'r18'] // 两边都拉，比例交给后面的 share 筛
  if (m === 'r18+r18g') return ['r18']
  return ['all']
}

/* order：默认 date_d（要新鲜）。壁纸轮改走 popular_d —— 实测 date_d 搜出来的几乎全是刚发布的新图，
   收藏 0~3 占大多数，被「收藏 ≥10」整片切掉（一轮 31 件候选当场作废）。 */
function searchUrl(word, page, searchMode, order = 'date_d') {
  const w = q(word)
  const mode = searchMode === true ? 'safe' : (searchMode || 'all')
  return `https://www.pixiv.net/ajax/search/artworks/${w}?word=${w}&order=${order}&mode=${mode}&p=${page}&s_mode=s_tag&type=all&lang=zh`
}

// 缓存原始成功页；筛选、去重、数量上限始终按当前轮执行。
const searchScope = (home, pixiv, freshDays) => JSON.stringify([home, pixiv, Number(freshDays) || 0])
const yieldKey = (scope, w, modes, order) => JSON.stringify([scope, w, modes, order])
function rankWallTail(words, keyOf) {
  const tier = n => n == null ? 0 : n > 0 ? 1 : 2
  return words.slice().sort((a,b) => {
    const x = wordYield.get(keyOf(a)), y = wordYield.get(keyOf(b))
    return tier(x) - tier(y) || (y || 0) - (x || 0)
  })
}
async function searchPage(w, sm, p, order, scope, statsKey, fetcher = jget, clock = Date.now) {
  const url = searchUrl(w, p, sm, order), key = JSON.stringify([scope, url])
  const entry = searchCache.get(key)
  if (entry && clock() >= entry.at && clock() - entry.at < 1200000) return entry.list
  searchCache.delete(key)
  const j = await fetcher(url), list = j?.body?.illustManga?.data
  if (j?.error !== false || !Array.isArray(list)) return []
  if (statsKey && (list.length || p === 1)) {
    if (!wordYield.has(statsKey) && wordYield.size >= 4096) wordYield.delete(wordYield.keys().next().value)
    wordYield.set(statsKey, (wordYield.get(statsKey) || 0) + list.length)
  }
  // 空页有可能是限流伪成功，下次重新查，不锁住结果。
  if (list.length) {
    if (searchCache.size >= 1024) searchCache.delete(searchCache.keys().next().value)
    searchCache.set(key, { at: clock(), list })
  }
  return list
}

function followUrl(page) {
  return `https://www.pixiv.net/ajax/follow_latest/illust?p=${page}&mode=all&lang=zh`
}

function detailUrl(id) {
  return `https://www.pixiv.net/ajax/illust/${id}?lang=zh`
}

function tagsOfDetail(d) {
  const arr = d?.tags?.tags
  if (!Array.isArray(arr)) return []
  return arr.map((t) => ({ name: String(t?.tag || ''), translated: t?.translation ? String(t.translation) : null })).filter((t) => t.name)
}

function ratingOfX(x) {
  const n = Number(x) || 0
  if (n >= 2) return 'r18g'
  if (n === 1) return 'r18'
  return 'all'
}

/** 搜索/关注列表的 xRestrict 有时是 0，但标签里仍带 R-18 / R-18G；用标签兜底，否则列表预筛会把所有 R18 都筛掉。 */
function ratingOfTags(names) {
  const has = (re) => (names || []).some((t) => re.test(String(t || '').trim()))
  if (has(/^r-?18g$/i)) return 'r18g'
  if (has(/^r-?18$/i)) return 'r18'
  return ''
}

function allowRating(mode, rating) {
  const m = String(mode || '').trim()
  if (!m) return rating === 'all'
  if (m === 'all') return rating === 'all'
  if (m === 'r18') return rating === 'r18'
  if (m === 'r18g') return rating === 'r18g'
  if (m === 'all+r18') return rating === 'all' || rating === 'r18'
  if (m === 'r18+r18g') return rating === 'r18' || rating === 'r18g'
  return true
}

/** 一轮快跑：返回 { round, staged, scanned, why } */
export async function runFastRound(opts) {
  const {
    home,            // 画廊家目录（pagecache 用）
    pixiv,           // 刷Pixiv 家目录（picks / config / credential）
    preset: presetIn = {},
    skipIds = new Set(),
    libraryWorks = [],
    visionSelect = null,
    batch = null,
    log = () => {},
  } = opts

  const preset = presetIn || {}
  const ratioPreset = preset.ratio === 'wide' || preset.ratio === 'tall'
  const softBm = softFloor(preset.softBm) ?? wallSoftBmSaved() ?? 300
  const tStart = Date.now()
  /* 跑多轮：整批只给一份抓图额度（每轮张数 × 轮数 × 10）。
     额度用完就不再搜索/拉详情，只在上一轮剩下的池子里继续选 —— 但买手和质检照跑。 */
  const batchUsed = batch?.usedIds instanceof Set ? batch.usedIds : null
  const budgetLeft = batch ? Math.max(0, Number(batch.remaining) || 0) : Infinity
  const poolSeed = (batch?.pool || []).filter((x) => x && x.id && !(batchUsed && batchUsed.has(String(x.id))))
  /* 首轮搜到、但没排进详情名额的候选：下一轮从这里补差额，不用重新搜索。 */
  const batchRest = Array.isArray(batch?.rest) ? batch.rest.filter((x) => x && x.id && !(batchUsed && batchUsed.has(String(x.id)))) : []
  /* 池子里攒够了（给买手留 3 倍余量）就别再抓新图 ——
     不然每轮都白抓一轮新的，额度永远用不完，看起来就是「每轮还在抓新图」。
     具体够不够要等 target 算出来，见下面。 */
  const continuation = isBatchContinuation(batch)
  /* 「不搜索」和「不查详情」是两件事：续跑轮（第 2 轮起）永不重新搜索，
     但池子不够本轮用时，允许从首轮未检候选（batchRest）里补差额 ——
     以前续跑轮连详情也不补，首轮一旦没凑满，后面每一轮都只能硬吃剩下的池子。 */
  let noFetch = budgetLeft <= 0 || continuation
  const timings = { searchMs: 0, looseMs: 0, judgeMs: 0, singleMs: 0, visionMs: 0, thumbMs: 0, writeMs: 0, totalMs: 0, fetchTotalMs: 0 }
  /* 诊断账本：把被挡原因按类别计数带回去（2026-12-12 查「严格档只出 1 张」时加的）。
     只做计数，不参与筛选，只多一个 rejectStats 字段。 */
  const rejectStats = Object.create(null)
  const rejBump = (why) => { const k = String(why || '未知').replace(/（[^）]*）?/g, '').slice(0, 48); rejectStats[k] = (rejectStats[k] || 0) + 1 }
  const probe = Boolean(opts.probe)
  // 每张卡片最高 16 张（用户 2026-11-02 定的硬上限）
  const target = probe ? Math.min(3, Math.max(1, Number(preset.cards) || 16)) : Math.min(16, Math.max(1, Number(preset.cards) || 16))
  /* 搜索目标仍按整批备齐（列表页走缓存，首轮 3 秒就能搜到 560 件）；
     详情目标只按本轮算。以前按整批算：首轮要逐件查 486 次详情（实测 4 分半），
     刚跑完 pixiv 就开始回 429，第 2 轮预检被拦、整批停在第 1 轮（2026-11-30 09:56 那一批）。 */
  const roundsLeft = batch ? Math.max(1, Math.min(20, Number(batch.roundsLeft || batch.rounds) || 1)) : 1
  const poolNeed = candidatePoolTarget(target, roundsLeft)
  const detailNeed = batch ? candidatePoolTarget(target, 1) : (String(preset.ratio || '') ? Math.round(poolNeed * 1.6) : poolNeed)
  const candCap = Math.max(1, (String(preset.ratio || '') ? Math.max(poolNeed, 400) : poolNeed) - poolSeed.length)
  if (!noFetch && poolSeed.length >= detailNeed) {
    noFetch = true
    log(`跑多轮：整批池还有 ${poolSeed.length} 件，本轮要 ${detailNeed} 件已够，直接从池子里续选`)
  }
  const mode = String(preset.ratingMode || 'all')
  const share = Math.max(0, Math.min(100, Number(preset.ratingShare) || 0))
  /* 全局设置是最优先的硬约束，任何预设都不能违反：
       · followedOnly「只刷已关注作者」—— 一旦打开，只在关注时间线里找
       · runBlacklist「全局黑名单」—— 无条件并进黑名单
       · runKeywords「全局关键词」—— 并进搜索词 */
  let _gcfg = {}
  try { _gcfg = readJson(join(home, 'gallery.json'), {}) || {} } catch { /* ignore */ }
  const gConf = _gcfg.config || {}
/* 主人手动标记过的 AI 作品（aiWorks 是顶层键，不在 config 里）。
   这是最可靠的一份名单 —— 标过的直接排除，不依赖任何自动判定。 */
const aiMarkedSet = new Set(Object.keys(_gcfg.aiWorks || {}))
  const forceFollowed = gConf.followedOnly === true
  const gBlack = String(gConf.runBlacklist || '').split(/[\s,、，|]+/).map((s) => s.trim().toLowerCase()).filter(Boolean)
  const gWords = String(gConf.runKeywords || '').split(/[\s,、，|]+/).map((s) => s.trim()).filter(Boolean)
  const source = forceFollowed ? 'followed' : String(preset.source || 'all')
  const strictnessNow = String(preset?.strictness || gConf.runStrictness || 'balance')
  /* 数量优先仍然找到 target 就停；需要视觉精挑时保留完整 7 倍候选池供筛选。 */
  const strictLevel = strictnessNow
  const collectGoal = batch || strictnessNow !== 'quantity' ? detailNeed : target
  const onlyTags = (preset.onlyTags || []).map((t) => String(t).toLowerCase()).filter(Boolean)
  const blockTags = Array.from(new Set([
    ...(preset.blockTags || []).map((t) => String(t).toLowerCase()).filter(Boolean),
    ...gBlack,
  ]))
  /* 任选标签：只要命中其中一个就放行（和 onlyTags 的"必须全中"相反） */
  const mustTags = (preset.mustTags || []).map((t) => String(t).toLowerCase()).filter(Boolean)
  const anyTags = (preset.anyTags || []).map((t) => String(t).toLowerCase()).filter(Boolean)
  /* 加分标签：不参与淘汰，只往 rank 上加 —— 用来表达「更想要这种长相」 */
  const boostSet = new Set((preset.boostTags || []).map((t) => String(t).toLowerCase()).filter(Boolean))
  const targetTags = (preset.targetTags || []).map((t) => String(t).toLowerCase()).filter(Boolean)
  /* 主人可在主界面侧栏点 AND/OR 切换；默认全中 */
  const targetMode = String((preset.targetTagMode || gConf.targetTagMode || 'and')).toLowerCase() === 'or' ? 'or' : 'and'
  const contentMode = String(preset.contentMode || '')
  const aiOnly = contentMode === 'ai' || contentMode === 'ai+r18g'
  const noAi = preset.noAi !== false
  const manOnly = preset.manMode === true
  /* 返回空串 = 放行；返回文案 = 被挡，且说清是哪一条挡的（原来全归到「分级/类型不符」，看不出真因） */
  const allowPick = (x) => {
    if (manOnly) return x.rating === 'r18g' ? '' : ('分级不是 R-18G（实际 ' + x.rating + '）')
    /* 只认官方 aiType=2：带 AI 标签的「AI 娘」不再被误伤 */
    if (noAi && !aiOnly && Number(x.aiType) === 2) return '作者标记了 AI 生成'
    if (aiOnly && !x.ai) return '没打 AI 标签（只收 AI 模式）'
    if (contentMode === 'ai') return ''
    if (contentMode === 'ai+r18g') return (x.rating === 'r18' || x.rating === 'r18g') ? '' : ('分级不是 R-18/R-18G（实际 ' + x.rating + '）')
    /* 壁纸轮放行全部分级：P 站壁纸本来就少，r18/r18g 占一半货架，按分级删等于自断供货。
       （2026-12-12：主人说尺寸和作者都放开，分级这条对壁纸也一起放开） */
    return allowRating(mode, x.rating) ? '' : ('分级不符：预设只收 ' + mode + '，这件是 ' + x.rating)
  }

  // 喜好标签（来自刷Pixiv config：keywords 多行 + tagWeights 的键）
  let favTags = []
  try {
    const cfg = readJson(join(pixiv, 'config.json')) || {}
    const kw = String(cfg.keywords || '').split(/\r?\n|,|、/).map((s) => s.trim()).filter(Boolean)
    // tagWeights 可能是数组（历史格式），只认对象形态，否则会把 0..9 当标签
    const tw = cfg.tagWeights && !Array.isArray(cfg.tagWeights) ? Object.keys(cfg.tagWeights) : []
    const gal = Array.isArray(gConf.favoriteTags) ? gConf.favoriteTags : []
    favTags = Array.from(new Set([...gal, ...kw, ...tw]))
      .map((t) => String(t || '').trim())
      .filter((t) => t.length > 0 && !/^\d+$/.test(t))
  } catch { /* 没配置就跳过命中检查 */ }
  const favSet = new Map(favTags.map((t) => [t.toLowerCase(), t]))
  /* runMustMatch 是「加权收藏必须命中」的量，不是喜爱标签的硬门槛，别混进来 */
  let minTagHits = Math.max(0, Number(preset.minTagHits) || 0)
  /* 壁纸精挑：喜爱标签命中数是每轮掷骰出来的 —— 至少命中 1 个 60%、2 个 40%、3 个 20%。
     掷到的只是这一轮的上限要求；被筛得不够时走下面现成的降级阶梯一路退到 0（不再要求命中）。 */
  if (preset.hitRoll) {
    const roll = Math.random()
    const want = roll < 0.2 ? 3 : roll < 0.4 ? 2 : roll < 0.6 ? 1 : 0
    minTagHits = Math.max(minTagHits, want)
    log(`快跑：壁纸轮喜爱标签掷骰 → 本轮要求至少命中 ${want} 个（≥1 60% / ≥2 40% / ≥3 20%）`)
  }

  /* 最近两轮的标签占比：占比过高（连续霸屏）的标签降权，保证连续两轮不推同一个角色 */
  const recentDominant = new Map()
  try {
    const picksDir = join(pixiv, 'workspace', 'picks')
    const rounds = readdirSync(picksDir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort()
      /* 取最近两轮：轮次 id 要到本函数末尾才生成，此刻当前轮目录还不存在，所以直接取末两轮。
         原来是 slice(-3,-1)，只有 2 个历史轮次时结果只剩 1 个，1 个时是空 —— 新库最容易撞角色，
         偏偏那两轮的去重是失效的。 */
      .slice(-2)
    for (const r of rounds) {
      const f = join(picksDir, r, 'candidates.json')
      if (!existsSync(f)) continue
      const items = readJson(f)?.items || []
      if (!items.length) continue
      const cnt = new Map()
      for (const it of items) for (const t of new Set(it.tags || [])) cnt.set(t, (cnt.get(t) || 0) + 1)
      for (const [t, c] of cnt) {
        if (c / items.length >= 0.3) recentDominant.set(t, Math.max(recentDominant.get(t) || 0, c / items.length))
      }
    }
  } catch { /* 没有历史轮次就跳过 */ }

  // ---- 口味画像：全部评分（含作品库带标签的评分）折成标签推荐度
  const taste = buildTaste({ home, pixiv, works: opts.libraryWorks || [], log })
  // 命中集合 = 喜爱标签 + 最近高分但不是喜爱的新发现标签
  const prefSet = new Map(favSet)
  for (const t of taste.live.discoveryTags) if (!prefSet.has(t)) prefSet.set(t, t)

  // ---- 1. 拉候选列表
  const raw = new Map() // id -> listItem
  let bmLowSkip = 0
  let rowsSeen = 0
  const pushList = (arr, meta = {}) => {
    for (const it of arr || []) {
      if (raw.size >= candCap) return
      const id = String(it?.id || '').trim()
      if (!/^\d{1,12}$/.test(id)) continue
      rowsSeen += 1
      if (skipIds.has(id) || stagedIds.has(id)) continue
      if (batchUsed && batchUsed.has(id)) continue
      if (!raw.has(id)) raw.set(id, meta.followed ? { ...it, fromFollowed: true } : it)
    }
  }

  /* 先吃上一轮剩下的池子（同一预设、不同轮次），不够再去搜 */
  /* 注意：这里在 strictNow 声明之前，别引它（TDZ：Cannot access 'strictNow' before initialization） */
  const poolKey = JSON.stringify([POOL_VERSION, home, pixiv, preset.name || preset.id, preset.ratio, mode, source, Number(preset.freshDays) || 0])
  const cachedPool = poolCache.get(poolKey)
  const poolFresh = cachedPool && (Date.now() - Number(cachedPool.at || 0) < 30 * 60e3)
  if (poolFresh && cachedPool.items?.length) {
    const fresh = cachedPool.items.filter((it) => !stagedIds.has(String(it.id)))
    if (fresh.length) {
      pushList(fresh, {})
      log('快跑：池子续用 —— 上一轮剩下 ' + fresh.length + ' 件候选，直接接着挑（少打一轮搜索，避开限频）')
    }
  }

  const tSearch = Date.now()
  const searches = []
  let searchPages = 0
  let searchEmpty = 0
  if (noFetch) log(continuation
    ? `跑多轮：后续轮不重新搜索（池里 ${poolSeed.length} 件，首轮未检候选 ${batchRest.length} 件）`
    : `跑多轮：抓图额度用完了（剩 ${budgetLeft} 次详情），这一轮不搜索、不开新详情，只在池子里剩下的 ${poolSeed.length} 件里选`)
  const words = String(preset.keywords || '').split(/\r?\n|,|、/).map((s) => s.trim()).filter(Boolean)
  /* 搜索词优先用「属性词」而不是具体角色名 —— 之前喜爱标签顺序里夹着「古畑ラナ」，
     搜索结果被这一个角色垄断，一轮 39 件里 37 件都是她。 */
  const IP_WORD = /^(ブルーアーカイブ|ブルアカ|bluearchive|블루아카이브|碧蓝档案|ゼンレスゾーンゼロ|ゼンゼロ|zenlesszonezero|绝区零|原神|genshinimpact|ホロライブ|hololive|ごちうさ|ご注文はうさぎですか|gochiusa|点兔|アズールレーン|アズレン|azurlane|碧蓝航线|碧藍航線|プリンセスコネクト|プリコネ|princessconnect|公主连结|公主链接|ロリママ|萝莉妈妈|萝莉母亲)$/i
  /* 必中标签必须进搜索词。以前只有 anyTags（白タイツ / 双马尾 …）进搜索，
     搜回来的详情又被「必中 ロリ」整批卡掉 —— 一轮当然一件 loli 都没有。
     现在把必中词排在搜索词最前面（只取 2 个，剩下名额留给属性词）。 */
  const mustWords = (preset.mustTags || []).map((t) => String(t)).filter((t) => t && !IP_WORD.test(t)).slice(0, 2)
  const shapeWords = (preset.anyTags || []).map((t) => String(t)).filter((t) => t && !IP_WORD.test(t))
  /* 搜索词池做到 40 个、每轮随机抽 12 个用：
     以前固定取前 8 个，每轮搜到的永远是同一批作品，几轮之后全被「已评分/已入库」跳过，
     于是越跑越空（实测 skipCount 1400+、一轮只剩 0~4 张）。 */
  /* 比例类预设（壁纸）是「风景/构图」活，跟喜爱角色无关：
     2026-12-12 实测，把喜爱标签混进搜索词后，112 次详情里大半是竖图/方图的角色图，
     比例一关就全灭，严格档从第 3 轮起只剩 1~2 张。这里给壁纸单独一份搜索词表。 */
  /* 2026-12-12 实测：只给 10 个壁纸词，五轮严格档每轮 16 张能做到第 4 轮，第 5 轮就只剩 1 张——
     每一轮都在同样那几个词的同样几页里翻，pool 会见底。
     这里改成「大词池 + 每轮错位 12 个」，并且把壁纸词排在最前（terms 只取前 12 个，
     排在后面等于白写），保证每轮打开的是全新的页窗口。 */
  const wallWords = ratioPreset ? rotateWords(preset.ratio === 'tall' ? WALL_TALL : WALL_WIDE) : []
  const kwAll = Array.from(new Set(ratioPreset
    ? [
      /* 2026-12-12：必中标签必须排在「kwList 的必中头」里，所以 mustWords 要在壁纸词之前。
         以前壁纸词排在前面，slice(0, mustWords.length) 取到的其实是壁纸词，必中标签整组丢失。 */
      ...(preset.ratingMode === 'r18g' ? ['R-18G'] : []),
      ...mustWords,
      ...wallWords,
      ...words.filter((w) => WALL_OK.has(w)),
      ...words,
      ...shapeWords,
      ...wallWords,
      ...gWords,
    ].filter(Boolean)
    : [
      ...(preset.ratingMode === 'r18g' ? ['R-18G'] : []),
      ...mustWords,
      ...words,
      ...shapeWords,
      ...gWords,
      ...taste.live.discoveryTags.slice(0, 3),
      ...favTags,
      ...targetTags,
    ].filter(Boolean))).slice(0, ratioPreset ? 400 : 40)
  const shuffle = (arr) => {
    const a = arr.slice()
    for (let i = a.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1))
      const t = a[i]; a[i] = a[j]; a[j] = t
    }
    return a
  }
  /* 必中词永远排最前，其余每轮打乱 —— 保证「必中」不丢，又让每轮的候选池不一样。 */
  /* 2026-12-12 抓包结论：这个壁纸预设的「必中标签」有 15 个（壁紙/wallpaper/4k/16:9/1080p/横長…），
     而 terms 只取 12 个 —— 必中词把 12 个搜索位全占了，每轮真正搜的全是同一批（其中 1080p、16：9 这类
     是 pixiv 上的空标签），实测这些轮只回 4~5 个候选。壁纸轮只保留前 3 个必中词当"身份锚"，
     剩下 9 个位子留给每轮轮换的壁纸词。 */
  const kwHeadN = ratioPreset ? Math.min(3, kwAll.length) : mustWords.length
  const scope = searchScope(home, pixiv, preset.freshDays)
  const order = ratioPreset ? 'popular_d' : 'date_d'
  const keyOf = w => yieldKey(scope, w, searchModesFor(mode), order)
  const tail = shuffle(kwAll.slice(kwHeadN))
  const kwList = [...kwAll.slice(0, kwHeadN), ...(ratioPreset ? rankWallTail(tail, keyOf) : tail)]
  /* 主人 2026-12-12 定死：命中数只是「排序偏好」，不是搜索条件、更不是筛子。
     壁纸＝风景，没有喜爱的妹子很正常；掷到 3 个命中做不到就一直往下降，降到 0 命中也照收。
     所以这里绝不把喜爱标签塞进搜索词。 */

  if (!noFetch && raw.size < candCap && (source === 'followed' || source === 'mix')) {
    const want = source === 'followed' ? 3 : 2
    for (let p = 1; p <= want; p += 1) {
      searches.push(
        (async () => {
          const j = await jget(followUrl(p))
          const list = j?.error === false ? j.body?.thumbnails?.illust || [] : []
          pushList(list, { followed: true })
          log(`关注时间线第 ${p} 页：${list.length} 件`)
        })(),
      )
    }
  }
  if (!noFetch && raw.size < candCap && (source === 'all' || source === 'mix')) {
    const modes = searchModesFor(mode)
    const mixed = modes.length > 1
    /* 严格度是全局那两个总开关之一（另一个是「只看已关注 / 刷全部」）。
       预设里没写 strictness 时一律跟全局 —— 小萝莉预设就是没写的那个，所以必须读全局，不然拿不到 3 页。 */
    let strictGlobalNow = 'balance'
    try {
      const gnow = readJson(join(home, 'gallery.json'), {}) || {}
      strictGlobalNow = String(gnow.config?.runStrictness || 'balance')
    } catch { /* ignore */ }
    const strictNow = String(preset?.strictness || strictGlobalNow || 'balance')
    /* 严格模式每词多翻几页：主人要求「至少 8 张」。最新排序越往后收藏越高，
       只翻 2–3 页时收藏≥100 的作品几乎为零（实测第 1 页中位 5、第 10 页中位 29）。
       2026-11-07 修：深翻页以前只有 strict 享受，quantity/balance 只翻 2 页 ——
       恰好是「收藏≥100 硬门槛 + 最新排序」最凑不出来的组合，一轮经常 0 张。
       现在门槛高时所有严格度都深翻（strict 8 页，其余 5 页）。 */
    const highGate = Number(preset?.minBookmarks) >= 100
    const pagesPerTerm = probe || mixed ? 1 : (strictNow === 'strict' ? (highGate ? 8 : 3) : (highGate ? 5 : 2))
    log(`快跑：分级 ${mode} → 搜索模式 ${modes.join(' + ')}${mixed ? '（混合，每种拉一页）' : ''}；严格度 ${strictNow}（预设${preset?.strictness ? '自带' : '未写→跟全局'}），每词翻 ${pagesPerTerm} 页`)
    const terms = kwList.slice(0, probe ? 1 : 12)
    /* 每批 4 页并行，凑够 candCap 就停止后续批次：比逐页串行快，也不会一次放出全部请求。 */
    const plan = []
    for (const w of terms) for (const sm of modes) for (let p = 1; p <= pagesPerTerm; p += 1) plan.push({ w, sm, p })
    for (let at = 0; at < plan.length; at += 4) {
      if (raw.size >= candCap) {
        log(`快跑：候选已够 ${raw.size} 件（目标 ${candCap} 件），后面的搜索不再发`)
        break
      }
      const chunk = plan.slice(at, at + 4)
      const rows = await Promise.all(chunk.map(async ({ w, sm, p }) => {
        return { w, sm, p, list: await searchPage(w, sm, p, order, scope, ratioPreset ? keyOf(w) : null) }
      }))
      for (const { w, sm, p, list } of rows) {
        searchPages += 1
        if (!list.length) searchEmpty += 1
        const before = raw.size
        pushList(list)
        log(`搜索「${w}」[${sm}] 第 ${p} 页：${list.length} 件（收 ${raw.size - before} 件，池 ${raw.size}/${candCap}）`)
      }
    }
/* 候选不够就换没被用过的词再搜：12 个词收完只有个位数时，一轮再怎么精挑也只剩几张，
   主人根本没得挑。这里用词池里剩下的词补搜（最多两批），筛选门槛一字不动，只把候选补足。 */
{
  const MIN_RAW = Math.min(candCap, probe ? 8 : 24)
  let extraBatch = 0
  while (raw.size < MIN_RAW && extraBatch < 2) {
    const more = kwList.slice(12 * (extraBatch + 1), 12 * (extraBatch + 2))
    if (!more.length) break
    extraBatch += 1
    log(`快跑：候选只有 ${raw.size} 件（下限 ${MIN_RAW}），用剩下 ${more.length} 个新词补搜第 ${extraBatch} 批`)
    const plan2 = []
    for (const w of more) for (const sm of modes) for (let p = 1; p <= pagesPerTerm; p += 1) plan2.push({ w, sm, p })
    for (let at = 0; at < plan2.length; at += 4) {
      if (raw.size >= candCap) break
      const chunk = plan2.slice(at, at + 4)
      const rows = await Promise.all(chunk.map(async ({ w, sm, p }) => {
        return { w, sm, p, list: await searchPage(w, sm, p, order, scope, ratioPreset ? keyOf(w) : null) }
      }))
      for (const { list } of rows) {
        searchPages += 1
        if (!list.length) searchEmpty += 1
        pushList(list)
      }
      log(`补搜进度：池 ${raw.size}/${candCap} 件`)
    }
  }
  if (raw.size < MIN_RAW) log(`快跑：补搜后候选仍只有 ${raw.size} 件（下限 ${MIN_RAW}）——这一轮关键词确实太窄，成品可能偏少`)
}
  }
  await Promise.all(searches)

  // 搜索接口被限流时（200 但 total=0），退回关注时间线多翻几页，别直接给空轮
  if (searchPages > 0 && searchEmpty === searchPages) {
    log('快跑：搜索接口疑似限流（全部返回空列表），改用关注时间线兜底')
    const extra = []
    for (let p = 1; p <= 2; p += 1) {
      extra.push((async () => {
        const j = await jget(followUrl(p))
        const list = j?.error === false ? j.body?.thumbnails?.illust || [] : []
        pushList(list, { followed: true })
        log(`限流兜底·关注时间线第 ${p} 页：${list.length} 件`)
      })())
    }
    await Promise.all(extra)
  }

  /* 首轮没排进详情名额的候选并进来，走同一条预筛 / 排序 / 详情链路 */
  if (batchRest.length) pushList(batchRest)
  timings.searchMs = Date.now() - tSearch
  const scanned = raw.size + poolSeed.length
  log(`快跑：拿到 ${scanned} 个候选（去重后${poolSeed.length ? `，含整批池 ${poolSeed.length} 件` : ''}${batchRest.length ? `，含首轮未检候选 ${batchRest.length} 件` : ''}）`)
  if (!scanned) {
    const why = (searchPages > 0 && searchEmpty === searchPages)
      ? 'pixiv 暂时限流了（搜索全部返回空、关注时间线也空），等几分钟再试，或换一个代理节点'
      : '没有候选（关键词或关注时间线为空）'
    timings.totalMs = Date.now() - tStart
    return { round: '', staged: 0, scanned: 0, reason: why, timings }
  }

  // ---- 2. 补详情（两阶段：先宽松扫一批 → 筛出新卡内容 → 之后一张一张检测）
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {}
  const LOOSE_SCAN = probe ? 12 : Math.max(24, Math.min(Number(preset?.minBookmarks) >= 100 ? 160 : 60, Number(preset.looseScan) || (Number(preset?.minBookmarks) >= 100 ? 120 : 50)))
  /* 让路：主人在 DSH 里做别的事时，这一轮把并发压下来（最多 -30%），但不打断、也不改判定标准 */
  let gov = { factor: 1, note: '', others: 0, burnPerMin: 0 }
  try {
    gov = sampleLoad()
    if (gov.factor < 0.999) log(`让路：${gov.note}（详情并发 ${DETAIL_CONCURRENCY} → ${applyFactor(DETAIL_CONCURRENCY, gov.factor)}）`)
  } catch { /* 采样失败就全速 */ }
  const detailConc = applyFactor(DETAIL_CONCURRENCY, gov.factor)
  const fetchTimes = []
  let checked = 0
  let phase = 'scan'
  let gotCount = 0
  let singleChecked = 0
  const avgOf = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0)
  const emit = (extra = {}) => {
    const recent = fetchTimes.slice(-6)
    const first = fetchTimes.slice(0, 6)
    const rAvg = avgOf(recent)
    const fAvg = avgOf(first)
    const slowdown = fetchTimes.length >= 10 && fAvg > 250 && rAvg > fAvg * 2
    try {
      onProgress({
        phase, target, scanned, checked,
        pool: Math.max(1, Math.min(collectGoal, list.length + poolSeed.length)),
        got: gotCount,
        singleChecked,
        fetchCount: fetchTimes.length,
        avgMs: Math.round(rAvg),
        firstAvgMs: Math.round(fAvg),
        slowdown,
        timings: { ...timings, totalMs: Date.now() - tStart },
        ...extra,
      })
    } catch { /* 进度回调别影响抓图 */ }
  }

  const allCand = Array.from(raw.values())
  /** 公告 / 广告 / 委托募集这类“不是作品”的标题，别当候选（曾把 FANBOX 开张公告选成头图） */
  const NOTICE_TITLE = /(ファンボックス|fanbox).{0,8}(開設|开张|はじめ|始め)|開設しました|新規開設|^\s*(お知らせ|おしらせ|告知)\s*$|コミッション(募集|受付|再開)|skeb(募集|受付|再開)|依頼(募集|受付)中/i

  const listNames = (it) => (Array.isArray(it.tags) ? it.tags : []).flatMap((t) => [String((t && t.name) || t || '').trim(), String((t && t.translation) || '').trim()]).filter(Boolean).map((t) => t.toLowerCase())
  const listTags = (it) => (Array.isArray(it.tags) ? it.tags : []).map((t) => String((t && t.name) || t || '').trim()).filter(Boolean)
  /* AI 识别：原来的正则只认 ai / ai生成 / ai作画 / 生成ai，
     pixiv 上最常见的是「AIイラスト」「AI-art」「NovelAI」「StableDiffusion」——
     全都漏过去，于是「排除 AI」形同虚设。裸 "AI" 仍算（主人明确不要 AI 生成）。 */
  const AI_TAG_RE = /^(ai|生成ai|ai生成|ai作画|aiイラスト|aiイラスト生成|ai-art|ai-artwork|ai-generated|aigenerated|ai-assisted|aiart|aiillust|aicg|ai画像|novelai|novel ?ai|stable ?diffusion|stable-diffusion|midjourney|nijijourney|generated by ai)$/i
  const isAiName = (s) => AI_TAG_RE.test(String(s || '').trim())
  const listAi = (it) => listTags(it).some(isAiName)
  let strictNow = 'balance'
  try { strictNow = String(readJson(join(home, 'gallery.json'), {})?.config?.runStrictness || 'balance') } catch { /* ignore */ }
  strictNow = String(preset?.strictness || strictNow)
  const minBmEarly = Number(preset.minBookmarks) || 0
  // 收藏门槛在「严格/平衡」下最低只会放宽到 30（或 minBm*0.3），低于这个值的不必再要详情
  const listFloorBm = ratioPreset || Number(preset.minWeightedBookmarks) > 0 || strictNow === 'quantity' ? 0 : Math.max(0, Math.min(30, Math.floor(minBmEarly * 0.3)))
  const listRating = (it) => ratingOfTags(listNames(it)) || ratingOfX(it.xRestrict)
  /* 返回空串 = 放行；返回文案 = 被挡（和 allowPick 同款自解释，预筛大批量杀候选时靠它定位） */
  const listPassWhy = (it) => {
    const rating = listRating(it)
    const whyPick = allowPick({ rating, ai: listAi(it) })
    if (whyPick) return whyPick
    if (blockTags.length && listNames(it).some((t) => blockTags.includes(t))) return '命中黑名单'
    if (listFloorBm > 0 && it.bookmarkCount != null && Number(it.bookmarkCount) < listFloorBm) return '收藏 ' + (Number(it.bookmarkCount) || 0) + ' < ' + listFloorBm
    if (NOTICE_TITLE.test(String(it.title || ''))) return '公告/广告标题'
    return ''
  }
  const listPass = (it) => !listPassWhy(it)
  /* 可选：BM25 风格标签排序（IDF + 时间衰减 + 作者亲和 + 负反馈）。
     默认关闭；设置里「优化算法提升」打开后才接管 cheapScore 的标签部分。 */
  const algoOn = gConf.algoBoost === true
  const algoRank = algoOn ? createRanker({
    candidates: allCand,
    tagWeights: tagWeightsFromWorks(libraryWorks),
    blockTags,
    boostTags: Array.from(boostSet),
    targetTags,
    targetMode,
    mustTags,
    authorAffinity: authorAffinityFromWorks(libraryWorks),
    halfLifeDays: Number(gConf.algoHalfLifeDays) || 365,
  }) : null
  // 先用列表自带的收藏/标签做一次便宜排序，让宽松扫描优先看到更可能过关的作品，减少第二阶段
  /* 2026-11-07 修：列表接口不返回收藏数（bm 恒为 0），这个排序以前等于随机 ——
     240 个详情名额大半花在「必中标签一个都没中」的候选上（实测淘汰 ×104）。
     现在按「过闸门的可能性」定向：命中必中/目标标签的排最前，注定被闸门杀掉的沉底。 */
  const cheapScore = (it) => {
    const names = listNames(it)
    const hits = names.filter((t) => favSet.has(t)).length
    const bm = Math.max(0, Number(it.bookmarkCount) || 0)
    const rating = listRating(it)
    const wantR18 = mode === 'r18' || mode === 'r18+r18g'
    const targetHit = targetTags.length ? targetTags.filter((t) => tagMatch(names, t)).length : 0
    const gate = names.length
      ? (mustTags.length ? (mustTags.some((t) => tagMatch(names, t)) ? 60 : -40) : 0)
        + (targetTags.length ? (targetMode === 'or' ? (targetHit > 0 ? 60 : -20) : (targetHit === targetTags.length ? 60 : -20 - (targetTags.length - targetHit) * 10)) : 0)
        + (anyTags.length ? (anyTags.some((t) => tagMatch(names, t)) ? 25 : -25) : 0)
      : 0
    /* 可选排序：把标签名塞回对象形态，复用同一套 namesOf */
    const algo = algoRank ? algoRank({ tags: names.map((t) => ({ name: t })), artist: it.artist, createDate: it.createDate, bookmarkCount: bm }) : 0
    return gate + algo + Math.log10(bm + 1) * 8 + Math.min(4, hits) * 2.5 + (it.fromFollowed ? 1.5 : 0) + (rating === 'r18g' ? 6 : 0) + (wantR18 && rating === 'r18' ? 3 : 0)
  }
  let poolAll = probe ? allCand : allCand.filter(listPass)
  if (!probe && poolAll.length < allCand.length * 0.5) {
    const tally = new Map()
    for (const it of allCand) {
      const why = listPassWhy(it)
      if (why) { const k = why.replace(/\d+/g, 'N'); tally.set(k, (tally.get(k) || 0) + 1) }
    }
    log('快跑：列表预筛淘汰原因 ' + Array.from(tally.entries()).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, v]) => k + ' ×' + v).join('；'))
  }
  if (!probe && poolAll.length < Math.max(target * 4, 32)) {
    log('快跑：列表预筛后只剩 ' + poolAll.length + ' 件（门槛 ' + listFloorBm + ' 收藏），放开预筛保留全部 ' + allCand.length + ' 件')
    poolAll = allCand
  }
  if (String(preset.ratingMode || '') === 'r18g') {
    // R-18G 模式：把带 R-18G 标签的候选排到前面，避免详情截断时把目标作品丢掉
    const hasG = (it) => (Array.isArray(it.tags) ? it.tags : []).some((t) => /^r-?18g$/i.test(String((t && t.name) || t || '').trim()))
    poolAll.sort((a, b) => Number(hasG(b)) - Number(hasG(a)) || cheapScore(b) - cheapScore(a))
  } else {
    poolAll.sort((a, b) => cheapScore(b) - cheapScore(a))
  }
  /* 收藏门槛高（≥100）或加权门槛高时，光看列表页根本凑不出来：
     实测「ロリ + safe」按最新排序，第 1 页收藏中位数只有 5，第 10 页才到 29、≥100 的约一成。
     所以这类预设必须把详情阶段放大（列表接口不返回收藏数，只能逐件问详情）。 */
  const priceyGate = Number(preset?.minBookmarks) >= 100 || Number(preset?.minWeightedBookmarks) >= 150
  const detailCapRaw = probe ? 40 : (priceyGate ? 600 : 240)
  /* 跑多轮：每轮最多按单轮上限查一次详情（240 / 高收藏门槛 600），不再首轮一口气抓完整批；
     池子够本轮用（detailNeed）就不查，整批额度（budgetLeft）封顶，剩下的候选结转给下一轮（rest）。 */
  const poolEnough = poolSeed.length >= detailNeed
  const detailCap = probe || !batch
    ? detailCapRaw
    : (poolEnough || budgetLeft <= 0 ? 0 : Math.min(detailCapRaw, budgetLeft))
  const list = poolAll.slice(0, detailCap)
  /* 没排进本轮名额的候选：原样交回整批账本，下一轮从这里补，不用再搜索 */
  const restOut = poolAll.slice(list.length)
  if (!probe && batch) {
    if (!list.length) log(continuation
      ? `跑多轮：后续轮零新抓，直接对整批池重新筛选与精挑（池里 ${poolSeed.length} 件${budgetLeft <= 0 ? '，整批抓图额度已用完' : ''}）`
      : `跑多轮：这一轮不开新详情（${budgetLeft <= 0 ? '整批抓图额度已用完' : `池里 ${poolSeed.length} 件已够本轮 ${detailNeed} 件`}），直接从池子里选`)
    else log(`跑多轮：这一轮详情名额 ${list.length} 次（整批还剩 ${Math.round(budgetLeft)} 次抓图，池里已有 ${poolSeed.length} 件${continuation ? '，从未检候选里补' : ''}）`)
  }
  if (!probe) log('快跑：列表预筛 ' + allCand.length + ' → ' + poolAll.length + ' 件（门槛 ' + listFloorBm + ' 收藏；详情阶段只取前 ' + Math.min(list.length, detailCap) + ' 件' + (priceyGate ? '，高收藏门槛→详情放大' : '') + '）')
  let detailFail = 0
  const detailOne = async (it) => {
    const id = String(it.id)
    const t0 = Date.now()
    let d = readMetaCache(home, id)
    if (!d) {
      try {
        const j = await jget(detailUrl(id))
        d = j?.error === false && j.body ? j.body : null
        if (d) writeMetaCache(home, id, d)
      } catch { d = null }
    }
    fetchTimes.push(Date.now() - t0)
    if (!d) detailFail += 1
    /* 主人定的红线：非全年龄一张都不收。
       列表接口的 xRestrict 常常是 0（甚至没有这个字段），拿它兜底会把 R-18 当全年龄收进来，
       所以详情拿不到、或者详情没有 xRestrict 的，一律放弃这一件 —— 宁缺毋滥。 */
    const skipOut = (why) => ({ id, skip: why, why })
    if (!d) return skipOut('详情取不到，无法确认分级')
    if (d.xRestrict === undefined || d.xRestrict === null) return skipOut('详情没有分级字段，无法确认')
    const xr = Number(d.xRestrict) || 0
    const tags = d
      ? tagsOfDetail(d)
      : (Array.isArray(it.tags) ? it.tags.map((t) => ({ name: String(t), translated: null })).filter((t) => t.name) : [])
    const tagNames = tags.map((t) => t.name)
    const rating = d ? ratingOfX(xr) : (ratingOfTags(tagNames) || ratingOfX(xr))
    /* ai = 官方标记的 AI 生成（aiType=2），不再看标签文本 */
    const ai = Number((d && d.aiType) || it.aiType) === 2
    const hitTags = tagNames.filter((t) => favSet.has(t.toLowerCase()))
    const prefHits = tagNames.filter((t) => prefSet.has(t.toLowerCase()))
    return {
      id,
      kind: String((d && d.illustType) ?? it.illustType) === '2' ? 'ugoira' : 'illust',
      ugoira: String((d && d.illustType) ?? it.illustType) === '2',
      title: String((d && d.illustTitle) || it.title || ''),
      artist: String((d && d.userName) || it.userName || ''),
      artistId: String((d && d.userId) || it.userId || ''),
      url: `https://www.pixiv.net/artworks/${id}`,
      tags,
      rating,
      xRestrict: xr,
      pages: Number((d && d.pageCount) || it.pageCount) || 1,
      /* 原始宽高：壁纸预设靠它算比例（列表接口不带尺寸，详情接口才有） */
      width: Number((d && d.width) || it.width) || 0,
      height: Number((d && d.height) || it.height) || 0,
      /* 官方/作者标记：2 = AI 生成，1 = 非 AI。只认这个字段，不认标签文本，所以 AI 娘不会被误伤 */
      aiType: Number((d && d.aiType) || it.aiType) || 0,
      bookmarks: Number((d && d.bookmarkCount) ?? it.bookmarkCount) || 0,
      views: Number((d && d.viewCount) ?? it.viewCount) || 0,
      likes: Number((d && d.likeCount) ?? it.likeCount) || 0,
      comments: Number((d && d.commentCount) ?? 0) || 0,
      createDate: String((d && d.createDate) || it.createDate || ''),
      hitTags,
      prefHits,
      ai,
      fromFollowed: Boolean(it.fromFollowed),
      bookmarked: Boolean(d && d.bookmarkData),
      liked: Boolean(d && d.likeData),
      fromList: !d,
    }
  }

  /* 复用整批池中的完整详情：不再联网，也不把它误算成本轮新抓。 */
  const detailed = [...poolSeed]
  const phaseA = list.slice(0, LOOSE_SCAN)
  log(`快跑：第一阶段宽松扫描 ${phaseA.length} 件（本轮目标 ${target} 张，候选池目标 ${collectGoal} 件）`)
  // 候选列表已经拿到，从这里开始是「逐张看图」；进度条上第一阶段收灯、第二阶段亮起
  phase = 'view'
  emit({ stage: 'view' })
  await mapPool(phaseA, detailConc, async (it) => {
    const x = await detailOne(it)
    checked += 1
    if (x && !x.skip) detailed.push(x)
    emit()
  })
  timings.looseMs = Date.now() - tSearch - timings.searchMs
  if (detailFail) log(`快跑：详情有 ${detailFail} 件没取到，用列表数据兜底`)

  // ---- 3. 过滤（先严格；不够再按放宽阶梯），第二阶段再逐张检测
  const minBm = ratioPreset || Number(preset.minWeightedBookmarks) > 0 ? 0 : Number(preset.minBookmarks) || 0
  const minViews = Number(preset.minViews) || 0
  const minLikes = Number(preset.minLikes) || 0
  const minComments = Number(preset.minComments) || 0
  const weightOn = preset.weightOn === true
  const wV = Number(preset.weightViews1000 ?? 50)
  const wC = Number(preset.weightComment ?? 20)
  const wL = Number(preset.weightLikes100 ?? 30)
  const minWeighted = Number(preset.minWeightedBookmarks) || 0

  const weighted = (x) => (weightOn ? x.bookmarks + (x.views / 1000) * wV + x.comments * wC + (x.likes / 100) * wL : x.bookmarks)
  const namesOf = (x) => [...x.tags.map((t) => String(t.name).toLowerCase()), ...x.tags.map((t) => String(t.translated || '').toLowerCase()).filter(Boolean)]

  const judge = (x, bm, hits, opt = {}) => {
    x.why = ''
    /* 终极兜底才用：放开「标签类」硬门槛（必中/目标/任选/只刷），
       黑名单 / AI 标记 / 比例 / 分级这些安全与画幅条件一律不动。 */
    const looseTags = opt.looseTags === true
    /* 只记录"被哪条规则筛掉"，返回值语义完全不变 —— 过滤后 0 件时靠它自解释 */
    const fail = (why) => { x.why = why; rejBump(why); return false }
    if (aiMarkedSet.has(String(x.id))) return fail('你标记过这件是 AI 作品')
    /* 黑名单弹窗里的「屏蔽 AI 生成」开关：只认官方标记，不认标签文本 */
    if (gConf.blockAiGen === true && Number(x.aiType) === 2) return fail('作者标记了 AI 生成（黑名单里可放开）')
    const whyPick = allowPick(x)
    if (whyPick) return fail(whyPick)
    const allNames = namesOf(x)
    if (blockTags.length && allNames.some((t) => blockTags.includes(t))) return fail('命中黑名单')
    /* 壁纸类预设：比例才是主筛，标签只当入场券。
       很多壁纸级作品压根没打壁纸标签，反过来打了标签的大多是方图/竖图，
       所以这里先按原始宽高比卡一刀，再走后面的标签校验。 */
    const ratioMode = String(preset.ratio || '')
    let ratioDev = -1
    if (ratioPreset) {
      const rw = Number(x.width) || 0
      const rh = Number(x.height) || 0
      if (!(rw > 0 && rh > 0)) return fail('拿不到原始宽高，没法确认壁纸比例')
      const ar = rw / rh
      const target = ratioMode === 'wide' ? 16 / 9 : 9 / 16
      const tolBase = Number(preset.ratioTol) > 0 ? Number(preset.ratioTol) : (ratioMode === 'wide' ? 0.12 : 0.22)
      /* 平衡档：比例容差放 1.8 倍。壁纸级原图常带裁切边，卡太死会整池清空。 */
      const tol = strictLevel === 'balance' ? tolBase * 1.8 : tolBase
      const dev = ratioDev = Math.abs(ar / target - 1)
      if (dev > tol) {
        return fail(`比例 ${ar.toFixed(2)}（${rw}×${rh}）不是${ratioMode === 'wide' ? '横屏 16:9' : '竖屏 9:16'}（容差 ${Math.round(tol * 100)}%）`)
      }
    }
    /* 壁纸的两道硬门槛：分辨率地板 + 单图。
       尺寸参照壁纸站的通行口径（1080p 是地板，2K/4K 才算壁纸级），
       不够的放大后发软；多图漫画也拼不成一张完整的壁纸。 */
    if ((!looseTags || ratioPreset) && (Number(preset.minWidth) > 0 || Number(preset.minHeight) > 0)) {
      const mw = Number(preset.minWidth) || 0
      const mh = Number(preset.minHeight) || 0
      const mwEff = strictLevel === 'balance' ? Math.round(mw * 0.7) : mw
      const mhEff = strictLevel === 'balance' ? Math.round(mh * 0.7) : mh
      if (mwEff > 0 && (Number(x.width) || 0) < mwEff) return fail('宽 ' + (Number(x.width) || 0) + 'px 不到壁纸地板 ' + mwEff + 'px')
      if (mhEff > 0 && (Number(x.height) || 0) < mhEff) return fail('高 ' + (Number(x.height) || 0) + 'px 不到壁纸地板 ' + mhEff + 'px')
    }
    const singleCap = strictLevel === 'balance' ? 2 : 1
    if ((!looseTags || ratioPreset) && preset.singleOnly === true && Number(x.pages || 1) > singleCap) return fail('多图作品（' + Number(x.pages) + ' 页），拼不成一张壁纸')
    if (!looseTags && onlyTags.length && !onlyTags.every((t) => tagMatch(allNames, t))) return fail('「只刷标签」没全中（要 ' + onlyTags.join(' + ') + '）')
    if (!looseTags && !ratioPreset && mustTags.length && !mustTags.some((t) => tagMatch(allNames, t))) return fail('必中标签一个都没中（' + mustTags.join(' / ') + '）')
    if (ratioPreset && mustTags.length && !mustTags.some((t) => tagMatch(allNames, t)) && !(ratioDev >= 0 && ratioDev <= 0.12)) return fail('壁纸类标签一个都没中，比例也不够正')
    if (!looseTags && anyTags.length && !anyTags.some((t) => tagMatch(allNames, t))) return fail('「任选标签」一个都没中（' + anyTags.join(' / ') + '）')
    if (targetTags.length) {
      const hit = targetMode === 'or' ? targetTags.some((t) => tagMatch(allNames, t)) : targetTags.every((t) => tagMatch(allNames, t))
      if (!hit) return fail(targetMode === 'or' ? ('目标标签一个都没中（任意命中 ' + targetTags.join(' / ') + ' 即可）') : ('目标标签没全中（要同时命中 ' + targetTags.join(' + ') + '）'))
    }
    /* 主人 2026-12-12：开了「按概率命中喜好」就不再要求必须命中 ——
       命中只是「排前面」的偏好，不是入场券。0 命中也收，只是排在后面。
       否则一个都不命中就被整批筛掉，池子再大也会空。 */
    const favOnly = opt.favOnly !== undefined
      ? opt.favOnly
      : (preset.favOnly === true && preset.hitRoll !== true)
    if (favOnly && !x.hitTags.length) return fail('没命中任何喜爱标签')
    const freshDays = opt.looseFresh === true ? 0 : (opt.freshDays !== undefined ? opt.freshDays : (Number(preset.freshDays) || 0))
    /* 新鲜度是全局硬条件：关注流和关键词搜索一视同仁。
       日期拿不到就不放行 —— 宁可少一张，也别让十几年前的作品混进来。 */
    if (freshDays > 0) {
      const _cd = x.createDate ? Date.parse(x.createDate) : NaN
      if (!Number.isFinite(_cd)) return fail('拿不到发表日期，没法确认在近 ' + Math.round(freshDays / 365) + ' 年内')
      if (Date.now() - _cd > freshDays * 86400000) return fail('超过近 ' + Math.round(freshDays / 365) + ' 年的时间范围')
      x.recTier = 0
    } else {
      /* 主人 2026-11-15：选了「不限时间」也不等于不看时间。
         新作永远先看，旧作只是「近的实在不够」时的后备 —— 梯度：近5年(0) → 近10年(1) → 更旧(2)。
         日期拿不到的按最旧处理（不淘汰，但排在后面）。 */
      const _cd = x.createDate ? Date.parse(x.createDate) : NaN
      const _age = Number.isFinite(_cd) ? (Date.now() - _cd) / 86400000 : Infinity
      x.ageDays = _age
      x.recTier = !Number.isFinite(_age) ? 2 : (_age <= 1825 ? 0 : (_age <= 3650 ? 1 : 2))
    }
    const skipEngaged = opt.skipEngaged !== undefined ? opt.skipEngaged : Boolean(preset.skipEngaged)
    if (skipEngaged && x.fromFollowed && (x.bookmarked || x.liked)) return fail('已关注作者的作品你已经点过赞/收藏')
    x.bmSoft = false; x.bmGap = 0
    if (softBm > 0) {
      const wsv = weighted(x)
      const isWall = ratioPreset
      if (isWall) {
        if (wsv < softBm) return fail('软收藏 ' + wsv + ' < ' + softBm)
      } else if (wsv < softBm) {
        x.bmSoft = true
        x.bmGap = Math.min(25, Math.round(((softBm - wsv) / Math.max(1, softBm)) * 25))
      }
    }
    if (x.bookmarks < bm) return fail('收藏 ' + x.bookmarks + ' < ' + bm)
    if (x.views < minViews) return fail('浏览不够')
    if (x.likes < minLikes) return fail('点赞不够')
    if (x.comments < minComments) return fail('评论不够')
    /* 命中数不再淘汰任何人：只记下来进排序（命中多的先取）。
       主人 2026-12-12：命中该在进池前挑，跑完后按命中数筛等于清空整池。 */
    x.hitCount = x.prefHits.length
    x.hitWant = hits
    /* 2026-12-12 小主人定稿：判定只看原始收藏，权重公式只留在排序里当调味料 */
    if (!ratioPreset && minWeighted > 0 && x.bookmarks < minWeighted) return fail('收藏不够')
    const artB = taste.authorBias.get(String(x.artistId)) || { sum: 0, n: 0 }
    const dom = allNames.reduce((acc, t) => acc + (recentDominant.get(t) || 0), 0)
    const liveSorted = allNames.map((t) => taste.live.tagWeights.get(t) || 0).sort((a, b) => b - a)
    const liveTop = liveSorted[0] || 0
    const liveTop3 = liveSorted.slice(0, 3)
    const liveAvg3 = liveTop3.length ? liveTop3.reduce((a, b) => a + b, 0) / liveTop3.length : 0
    const liveMin = liveSorted.length ? liveSorted[liveSorted.length - 1] : 0
    const contrastHit = contrastPenalty(allNames, taste.contrast)
    // 只要作品带一个被反复打低分的标签，就要明显往下压：top 55% + 前三均 25% + 最差标签 20%
    x.live = Math.round(Math.max(-1, Math.min(1, liveTop * 0.55 + liveAvg3 * 0.25 + liveMin * 0.2 - contrastHit)) * 100) / 100
    x.contrast = -Math.round(contrastHit * 1000) / 1000
    x.authorScore = Math.round((Number(artB.avgScore) || 0) * 10) / 10
    x.authorBreakout = Number(artB.breakout) || 0
    const artN = Number(artB.n) || 0
    const artAvg = Number(artB.avg) || 0
    const artConf = artN / (artN + 1.5)
    const authorBoost = artAvg * 8 * artConf + Math.max(0, x.authorScore - 7) * 1.2 * artConf + Math.min(5, x.authorBreakout * 2)
    x.bias = Math.round(Math.max(-22, Math.min(22, authorBoost - Math.min(9, dom * 12))) * 100) / 100
    x.weight = Math.round(weighted(x) * 100) / 100
    x.score = Math.round((x.prefHits.length * 2 + Math.log10(Math.max(1, x.bookmarks)) * 3 + (x.rating === 'all' ? 0.5 : 1)) * 100) / 100
    /* 命中一个加分标签 +6，封顶 60 —— 够把「白丝+平乳+胖次」这种挪到前面，
       又不会把纯凭口味权重排上来的作品整个压死。 */
    x.boost = boostSet.size ? allNames.filter((t) => boostSet.has(t)).length : 0
    /* 2026-11-06：排序里改用加权收藏（weightOn 关掉时 weighted() 退化成原始收藏，行为等同旧版）。
       以前这里写的是 log10(x.bookmarks)*5 —— 加权收藏只当门槛用、根本没参与排序，
       所以「加权后更好的作品推荐率更高」这件事从来没落实过。 */
    /* 时间梯度进排序：同样是「差不多的作品」，新的排前面。
       分数不变，只压排序名次，所以不会把人手动打的分改掉。 */
    const recPenalty = Number.isFinite(x.recTier) ? ([0, 7, 18][x.recTier] || 0) : 0
    x.rank = Math.round((x.live * 90 + Math.log10(Math.max(1, x.weight)) * 5 + x.bias + Math.min(60, x.boost * 6)) * 100) / 100 - recPenalty - (x.bmSoft ? (x.bmGap || 8) : 0)
    /* 壁纸轮软门槛：60~99 收藏的虽然收下，但排序压后 8 分，100 以上永远排在它前面 */
    return true
  }

  /* 壁纸轮：30% 掷骰决定「这一轮要不要带一个喜爱标签」。必须在下面第一次 judge 之前算好，
     否则就是 TDZ（Cannot access 'chosenFlags' before initialization）——整轮直接 500。 */
  /* 壁纸轮不再掷「命中喜爱标签」的骰子：实测这是连跑断流的最大单因（一轮 31 件全被它挡）。
     主人要的必中口径是「壁纸类标签任意一个」（hitWallTag），不是喜爱标签。 */
  const ratioFavDice = false
  if (ratioPreset) log('快跑：壁纸轮标签口径 = ' + (ratioFavDice ? '这一轮掷到 30% —— 每张至少命中 1 个喜爱标签' : '这一轮不要求任何喜爱标签（纯看画幅+分辨率+收藏）'))
  const ratioFavFlags = ratioPreset ? { ratioFavMin: ratioFavDice ? 1 : 0 } : {}
  let passed = []
  for (const x of detailed) if (judge(x, minBm, minTagHits, ratioFavFlags)) passed.push(x)
  /* 记下这轮用掉的 id，并把没被选中的候选留给下一轮（连跑 5 轮全靠它省请求） */

  try {
    poolCache.set(poolKey, { at: Date.now(), items: Array.from(raw.values()).slice(0, 800) })
  } catch { /* 池子存不下就下次重搜 */ }
  gotCount = passed.length
  log(`快跑：详情 ${detailed.length} 件，过滤后 ${passed.length} 件`)
  if (onlyTags.length || mustTags.length || anyTags.length || minTagHits > 0 || preset.favOnly === true || targetTags.length) {
    log('快跑：卡的条件 必中标签=[' + mustTags.join('/') + '] 只刷标签=[' + onlyTags.join('/') + '] 任选标签=[' + anyTags.join('/') + '] 喜爱标签命中≥' + minTagHits
      + ' 必须命中喜爱标签=' + (preset.favOnly === true) + ' 分级=' + mode + ' 收藏≥' + minBm
      + (targetTags.length ? ' 目标标签=[' + targetTags.join('/') + ']' : ''))
  }
  /* 不管凑没凑满都把"卡在哪"打出来：只报 0 件时看不到真实瓶颈（一直在瞎猜比例还是收藏）。 */
  if (detailed.length && passed.length < 16) {
    const t0 = new Map()
    for (const x of detailed) if (x.why) t0.set(x.why, (t0.get(x.why) || 0) + 1)
    if (t0.size) log('快跑：还差 ' + (16 - passed.length) + ' 件，淘汰主因 ' + Array.from(t0.entries()).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, v]) => k + ' ×' + v).join('；'))
  }
  if (!passed.length && detailed.length) {
    const tally = new Map()
    for (const x of detailed) {
      const k = x.why || '（没记到原因）'
      tally.set(k, (tally.get(k) || 0) + 1)
    }
    log('快跑：全被筛掉了，原因 ' + Array.from(tally.entries()).map(([k, v]) => k + ' ×' + v).join('；'))
  }
  emit()

  let chosenBm = minBm
  let chosenHits = minTagHits
  let chosenFlags = ratioFavFlags
  /* 严格度：quantity 以补满 16 张为第一目标；balance 尽量满 16；strict 保持条件，但低于 10 张时会放宽到 10。
     strictLevel / strictGlobal 已提到 judge() 之前声明（那里才是它被使用的地方）。 */
  /* 主人 2026-11-06：不管什么严格度，一轮新卡片至少 8 张。低于 8 张时可以放宽软条件去凑。 */
  const MIN_CARDS = Math.min(8, target)
  const fillGoal = strictLevel === 'strict' ? Math.min(target, Math.max(MIN_CARDS, 10)) : target
  if (passed.length < fillGoal) {
    /* 软条件（喜爱标签命中数 / 新鲜度 / 未互动）先放宽。
       2026-11-07 修：收藏门槛以前「永远不放宽」，但搜索只用 date_d 最新排序，
       新品收藏中位数只有 5（第 10 页才 29），门槛 100 时数学上就凑不满 ——
       quantity 模式一轮 0 张的直接原因。现在按严格度分级：
       quantity 逐档放宽到 0（README 语义：一路放宽直到凑满）；balance 只放宽一档；
       strict 保持宁缺毋滥、门槛不动。 */
    /* 逐级降级：3→2→1→0，不能从 3 一步跳到 0。
       壁纸轮是掷骰掷出来的要求，掷到 3 却直接归零等于没掷。 */
    const baseSteps = []
    /* 命中数只影响排序（见 judge 里的 x.hitCount）：掷到 3 个天然就在最前面，
       池子里没有就用 2 个的、1 个的、0 个的，永远不淘汰任何一件。 */
    if (minTagHits > 0) baseSteps.push({ name: '命中按排序取（3→2→1→0 命中都收）', bm: minBm, hits: 0 })
    /* 新鲜度不再参与放宽（主人 2026-11-15：时间限制只听全局那个开关） */
    const openStep = { name: '放宽：不强制未互动', bm: minBm, hits: 0, favOnly: false, skipEngaged: false }
    const openFlags = { favOnly: false, skipEngaged: false }
    const bmSteps = []
    if (strictLevel !== 'strict' && minBm > 0) {
      let b = minBm
      while (b > 0) {
        b = (strictLevel === 'balance' || b >= 50) ? Math.max(0, Math.floor(b / 2)) : 0
        bmSteps.push({ name: `放宽：收藏门槛 ${minBm}→${b}`, bm: b, hits: 0, ...openFlags })
        if (strictLevel === 'balance') break
      }
    }
    /* 严格模式 = 宁缺毋滥：一条都不放宽，凑不满就少给。 */
    /* 严格模式平时宁缺毋滥；但「至少 8 张」是底线——不够 8 张时允许在软条件上退让，收藏门槛仍不动。 */
    const relaxSteps = strictLevel === 'strict'
      ? (passed.length < MIN_CARDS ? [...baseSteps, openStep] : [])
      : [...baseSteps, openStep, ...bmSteps]
    for (const step of relaxSteps) {
      if (passed.length >= fillGoal) break
      const flags = step.favOnly !== undefined ? { favOnly: step.favOnly, freshDays: step.freshDays, skipEngaged: step.skipEngaged } : chosenFlags
      const retry = []
      for (const x of detailed) if (judge(x, step.bm, step.hits, flags)) retry.push(x)
      if (retry.length > passed.length) {
        log(`快跑：候选不够（${passed.length}/${fillGoal}），放宽「${step.name}」后 ${retry.length} 件`)
        passed.length = 0
        passed.push(...retry)
        chosenBm = step.bm
        chosenHits = step.hits
        chosenFlags = flags
      }
    }
    if (passed.length < fillGoal) {
      log(`快跑：${strictLevel} 模式仍只有 ${passed.length}/${fillGoal} 件，进入第二阶段继续找`)
    }
  }
  /* 「不限时间」也要有梯度（主人 2026-11-15）：
     近的够用就只从近的里挑；不够才一层层往旧里放，绝不一上来就一堆好几年前的。
     这里只做「够用就砍掉更旧的」，不够时交给 rank 里的梯度分去排序。 */
  if (!(Number(preset.freshDays) > 0) && passed.length > 0) {
    const recentN = passed.filter((x) => (Number.isFinite(x.recTier) ? x.recTier : 2) <= 1).length
    const needN = Math.max(8, target * 2)
    if (recentN >= needN) {
      const before = passed.length
      const keep = passed.filter((x) => (Number.isFinite(x.recTier) ? x.recTier : 2) <= 1)
      passed.length = 0
      passed.push(...keep)
      log(`快跑：不限时间＝按梯度放开 —— 近 10 年内已有 ${recentN} 件够用，这次不往更旧的里翻（去掉 ${before - keep.length} 件老作）`)
    } else {
      log(`快跑：不限时间＝按梯度放开 —— 近 10 年内 ${recentN} 件不够 ${needN} 件，才允许往更旧的里找（老作排在后面）`)
    }
  }
  /* 终极兜底（主人 2026-12-12）：所有台阶走完还是 0 件，说明卡死的是「标签类」硬门槛，
     不是数量。此时放开标签门槛（黑名单 / AI 标记 / 比例 / 分辨率 / 分级一律不动），
     至少给主人一批能看的，并在卡片说明里写清楚这轮是靠放宽换来的。 */
  let tagLooseUsed = 0
  let looseFreshUsed = 0
  if (!passed.length && !probe && detailed.length) {
    /* 先自报「卡在哪」：112 件全灭时，主人和日志都该看到是比例、宽高缺失还是标签。 */
    const whyTally = new Map()
    for (const x of detailed) {
      const k = String(x?.why || (x?.skip ? '详情没取到' : '（没记到原因）')).replace(/\d+/g, 'N')
      whyTally.set(k, (whyTally.get(k) || 0) + 1)
    }
    const top = Array.from(whyTally.entries()).sort((a, b) => b[1] - a[1]).slice(0, 6)
      .map(([k, v]) => k + ' ×' + v).join('；')
    log('快跑：全部落选，淘汰原因 ' + top)
    for (const x of detailed) {
      if (x && !x.skip && judge(x, 0, 0, { ...chosenFlags, looseTags: true })) { passed.push(x); tagLooseUsed += 1 }
    }
    if (tagLooseUsed) log('快跑：所有台阶都空 —— 放宽可选标签兜底（目标与壁纸条件保留），收回 ' + tagLooseUsed + ' 件')
    else {
      /* 第二层：连「新鲜度」一起放。近 N 年这种时间闸最容易把整池清空（池子全是老作）。 */
      for (const x of detailed) {
        if (x && !x.skip && judge(x, 0, 0, { ...chosenFlags, looseTags: true, looseFresh: true })) { passed.push(x); tagLooseUsed += 1; looseFreshUsed = 1 }
      }
      if (tagLooseUsed) log('快跑：放宽标签后仍空 —— 连新鲜度一起放开兜底，收回 ' + tagLooseUsed + ' 件（这批更旧）')
    }
  }
  gotCount = passed.length
  timings.judgeMs = Math.max(0, Date.now() - tSearch - timings.searchMs - timings.looseMs)
  emit()

  // 第二阶段：补到完整候选池，而不是刚凑够一轮卡片就停；多轮只在这里集中抓一次。
  if (passed.length < collectGoal && list.length > phaseA.length) {
    phase = 'single'
    const rest = list.slice(phaseA.length)
    log(`快跑：第二阶段并发补池（还差 ${collectGoal - passed.length} 张，待检候选 ${rest.length} 件）`)
    emit()
    const SINGLE_BATCH = 12
    const phase2Why = new Map()
    for (let i = 0; i < rest.length && passed.length < collectGoal; i += SINGLE_BATCH) {
      const batch = rest.slice(i, i + SINGLE_BATCH)
      const got = await Promise.all(batch.map((it) => detailOne(it)))
      for (const x of got) {
        checked += 1
        singleChecked += 1
        if (!x || x.skip) continue
        if (judge(x, chosenBm, chosenHits, chosenFlags)) passed.push(x)
        else {
          const k = x.why || '（没记到原因）'
          phase2Why.set(k, (phase2Why.get(k) || 0) + 1)
        }
      }
      gotCount = passed.length
      emit()
    }
    if (phase2Why.size) log('快跑：第二阶段淘汰原因 ' + Array.from(phase2Why.entries()).map(([k, v]) => k + ' ×' + v).join('；'))
  }
  if (passed.length < MIN_CARDS) {
    log(`快跑：候选池扫完只有 ${passed.length} 张，没到 ${MIN_CARDS} 张的底线——多半是池子里符合「必中+任选+收藏门槛」的新作品本来就这么多；要更多得换词或降门槛。`)
  }
  timings.singleMs = Math.max(0, Date.now() - tSearch - timings.searchMs - timings.looseMs - timings.judgeMs)
  if (poolSeed.length) log(`跑多轮：本轮复用整批池 ${poolSeed.length} 件，新增详情 ${fetchTimes.length} 件`)
  if (!passed.length) return { round: '', staged: 0, scanned, checked, reason: `过滤后没有符合条件的作品（详情 ${detailed.length} 件）`, timings, rejectStats, pool: [], ...(batch ? { rest: restOut } : {}) }

  /* 同一角色别刷屏 —— 一部作品的角色一旦火起来，搜索结果会被它淹掉（实测一轮 16 件里 9 件是同一个）。
     角色名从标签里认：只把「在候选池里重复出现 >=2 次、又不是系列/通用词」的标签当角色名，
     这样「古畑ラナ」会被认出来，而「ロリ」「ブルーアーカイブ」不会。 */
  /* AI 精挑的统计，最后进 note / 返回值 */
  const visionInfo = { want: 0, picked: 0, model: '', ms: 0, error: '' }

  const maxPerChar = Number(preset.maxPerChar) || 0
  if (maxPerChar > 0 && passed.length > maxPerChar) {
    const GENERIC = /^(r-?18g?|全年齢|オリジナル|original|女の子|少女|美少女|loli|ロリ|幼女|ちっぱい|貧乳|ぺったん|白タイツ|白ストッキング|白ニーソ|白丝|水着|制服|裸足|足裏|足フェチ|足指|足|お尻|おしり|尻|ヒップ|パンツ|下着|縞パン|ショーツ|ツインテール|双马尾|おさげ|三つ編み|ロリママ|ブルーアーカイブ|ブルアカ|bluearchive|블루아카이브|碧蓝档案|ゼンレスゾーンゼロ|ゼンゼロ|zenlesszonezero|绝区零|原神|genshinimpact|ホロライブ|hololive|ごちうさ|ご注文はうさぎですか|gochiusa|点兔|アズールレーン|アズレン|azurlane|碧蓝航线|碧藍航線|プリンセスコネクト|プリコネ|princessconnect|公主连结|公主链接|users入り|\d+users入り|1girl|1boy|solo|2girls|multiple_girls|comic|illustration|fanart|cg|monochrome|sketch)$/i
    /* 只有含假名/汉字的标签才可能是角色名 —— 「1girl」「solo」这类结构标签频率极高，
       当成角色名会把整池判成同一个角色（实测 49 件剔掉 47 件，只剩 2 张卡）。 */
    const isCharLike = (k) => /[\u3040-\u30ff\u4e00-\u9fff]/.test(k)
    const freq = new Map()
    for (const x of passed) {
      for (const t of x.tags || []) {
        const k = String(t || '').trim()
        if (k && isCharTag(k)) freq.set(k, (freq.get(k) || 0) + 1)
      }
    }
    const used = new Map()
    let over = 0
    for (const x of passed) {
      const names = (x.tags || [])
        .map((t) => String(t || '').trim())
        .filter((k) => k && isCharTag(k) && (freq.get(k) || 0) >= 2)
        .sort((a, b) => (freq.get(b) || 0) - (freq.get(a) || 0))
      const hit = names[0] || ''
      if (hit) {
        const n = used.get(hit) || 0
        if (n >= maxPerChar) { x.dupChar = true; over += 1; continue }
        used.set(hit, n + 1)
      }
    }
    if (over) {
      /* 稳定排序：超配额的挪到最后，AI 优先看不同角色的；真不够再回头用它们。
         以前是「删掉再补回」，等于白去重。 */
      passed.sort((a, b) => (a.dupChar ? 1 : 0) - (b.dupChar ? 1 : 0) || (b.hitCount || 0) - (a.hitCount || 0))
      gotCount = passed.length
      log(`快跑：同角色超量 ${over} 件（每个角色优先 ${maxPerChar} 件），已排到后面`)
    }
  }

  /* 主人 2026-11-06 定的三段分工：
     strict   = 质检员（识图精挑）挑满，兜底至少 8 张；
     balance  = 质检员挑 8 张，剩下 8 张交给买手（快跑排序）；
     quantity = 全部交给买手。 */
  const QUALITY_FLOOR = Math.min(8, target)
  const pickQuota = strictLevel === 'quantity' ? 0 : (strictLevel === 'strict' ? target : QUALITY_FLOOR)
  if (visionSelect && pickQuota > 0 && passed.length) {
    const want = pickQuota
    visionInfo.want = want
    const fastKeep = strictLevel === 'strict' ? [] : passed.slice().sort((a, b) => (b.rank || 0) - (a.rank || 0)).slice(0, Math.max(0, target - want))
    const fastSet = new Set(fastKeep.map((x) => x.id))
    /* 每 7 件视为一组，按组逐层遍历；模型下载缩略图的先后不再改变评分顺序。 */
    const rankedPool = passed.filter((x) => !fastSet.has(x.id)).sort((a, b) => (b.rank || 0) - (a.rank || 0))
    const pool = interleaveCandidateGroups(rankedPool, 7).slice(0, candidatePoolTarget(target, 1))
    if (pool.length) {
      const style = gConf.tasteStyle
      const styleHint = [style?.summary, ...(Array.isArray(style?.keywords) ? style.keywords : [])]
        .filter((s) => typeof s === 'string' && s.trim()).join('；')
      const preferences = {
        targets: targetTags, boost: [...boostSet], favorites: favTags,
        liked: taste.tagRows.filter((row) => row.n > 0 && row.weight > 0).slice(0, 12).map((row) => row.tag),
        disliked: taste.tagRows.filter((row) => row.weight < 0).slice(-12).reverse().map((row) => row.tag),
      }
      visionInfo.hasStyle = Boolean(styleHint)
      phase = 'vision'
      visionInfo.pool = pool.length
      visionInfo.checked = 0
      visionInfo.preferred = 0
      emit({ stage: 'vision', visionWant: want, visionPool: pool.length, visionChecked: 0, visionPreferred: 0, visionHasStyle: visionInfo.hasStyle })
      const tVision = Date.now()
      try {
        const vr = await visionSelect({
          works: pool.map((x) => ({ id: x.id, title: x.title, artist: x.artist, tags: (x.tags || []).map((t) => t.name), bookmarks: x.bookmarks })),
          want,
          maxWorks: pool.length,
          styleHint, preferences,
          onBatch: async (_batchResults, progress) => {
            const all = Array.isArray(progress?.results) ? progress.results : []
            const preferred = all.filter((r) => r?.ai !== true && Number(r?.score) >= 5 && Number(r?.sim) >= 90).length
            visionInfo.checked = Math.max(0, Number(progress?.checked) || 0)
            visionInfo.preferred = preferred
            visionInfo.picked = Math.min(want, preferred)
            emit({ stage: 'vision', visionPicked: visionInfo.picked, visionChecked: visionInfo.checked, visionPreferred: preferred, visionHasStyle: visionInfo.hasStyle })
            /* 已找到一整轮优选就停止后续组；不够则继续遍历下一层，直到池子看完。 */
            return preferred < want
          },
        })
        visionInfo.ms = Date.now() - tVision
        visionInfo.model = String(vr?.model || '')
        visionInfo.error = String(vr?.error || '')
        const byId = new Map(pool.map((x) => [String(x.id), x]))
        const picks = []
        let aiDrop = 0
        const sorted = (vr?.results || []).slice().sort((a, b) => {
          const ap = Number(a?.sim) >= 90 ? 1 : 0
          const bp = Number(b?.sim) >= 90 ? 1 : 0
          return bp - ap || (Number(b?.score) || 0) - (Number(a?.score) || 0) || (Number(b?.sim) || 0) - (Number(a?.sim) || 0)
        })
        for (const r of sorted) {
          const x = byId.get(String(r.id))
          if (!x) continue
          if (preset.noAi !== false && r.ai === true) { x.aiVision = true; aiDrop += 1; continue }
          const sim = r.sim === null || r.sim === undefined || r.sim === '' ? NaN : Number(r.sim)
          const preferred = Number.isFinite(sim) && sim >= 90
          /* 相似度 ≥90 的优选可以占满整轮；其余只补原定的视觉名额。 */
          if (!preferred && picks.length >= want) continue
          if (picks.length >= target) continue
          x.visionPick = true
          x.visionPreferred = preferred
          x.visionSim = Number.isFinite(sim) ? sim : null
          x.visionScore = Number(r.score) || 0
          x.visionStyle = String(r.style || '')
          x.visionHighlight = String(r.highlight || '')
          x.rank = (preferred ? 2e6 : 1e6) + (preferred ? sim * 1000 : 0) + x.visionScore * 100
          picks.push(x)
        }
        visionInfo.picked = picks.length
        visionInfo.preferred = picks.filter((x) => x.visionPreferred).length
        if (picks.length) {
          const pickedSet = new Set(picks.map((x) => x.id))
          const rest = passed.filter((x) => !pickedSet.has(x.id) && !x.aiVision)
          passed.length = 0
          passed.push(...picks, ...rest)
          log(`快跑：AI 精挑 ${picks.length}/${want} 件，${visionInfo.hasStyle ? '其中画风优选 ' + visionInfo.preferred + ' 件' : '暂无画风画像，相似度未评估'}（遍历 ${visionInfo.checked || pool.length}/${pool.length} 件，${visionInfo.ms}ms${aiDrop ? `；剔除 AI ${aiDrop} 件` : ''}${visionInfo.error ? '；' + visionInfo.error : ''}）`)
        } else {
          log(`快跑：AI 精挑没有返回可用结果（${visionInfo.error || '空结果'}），回退快跑`)
        }
      } catch (e) {
        visionInfo.ms = Date.now() - tVision
        visionInfo.error = String(e?.message ?? e).slice(0, 160)
        log(`快跑：AI 精挑失败，回退快跑（${visionInfo.error}）`)
      }
      timings.visionMs = visionInfo.ms
    }
  }
  log(`快跑：本轮分工 —— 质检员（识图精挑）${pickQuota} 张 / 买手（脚本排序）${Math.max(0, target - pickQuota)} 张；严格度 ${strictLevel}`)
  if (pickQuota > 0 && visionInfo.picked < QUALITY_FLOOR) {
    log(`快跑：质检员只挑到 ${visionInfo.picked} 张（底线 ${QUALITY_FLOOR}）${visionInfo.error ? '，原因：' + visionInfo.error : ''}，不足的由买手排序补上`)
  }
  phase = 'picked'
  emit({ stage: 'picked', visionPicked: visionInfo.picked, visionChecked: visionInfo.checked || 0, visionPreferred: visionInfo.preferred || 0, visionHasStyle: visionInfo.hasStyle, visionError: visionInfo.error || '' })
  // ---- 4. 排序 + 配额
  /* 壁纸轮：收藏满 100 的一律排在前面（tier 0），60 以下的软欠账（tier 1）垫后；同档内仍按命中数与 rank 排。 */
  passed.sort((a, b) => (a.bmSoft ? 1 : 0) - (b.bmSoft ? 1 : 0) || (b.hitCount || 0) - (a.hitCount || 0) || (b.rank || 0) - (a.rank || 0) || (b.score - a.score))

  const perN = Math.max(0, Number(preset.authorPerN) || 0)
  const perMax = Math.max(1, Number(preset.authorMax) || 1)
  /* 同一作者上限：每 N 张最多 perMax 张（0 = 不限制）；uniqueAuthors 时整轮只留 1 张 */
  const capAll = preset.uniqueAuthors ? 1 : (perN > 0 ? Math.max(perMax, Math.ceil(target / perN) * perMax) : Infinity)
  const authorSeen = new Map()
  const takeFrom = (pool, want) => {
    const out = []
    for (const x of pool) {
      if (out.length >= want) break
      const k = x.artistId || x.artist
      const n = authorSeen.get(k) || 0
      if (n >= capAll) continue
      authorSeen.set(k, n + 1)
      out.push(x)
    }
    return out
  }

  /* 单一标签去饱和：第一轮限制每标签占比 ≤40%，凑不满再放开 */
  const tagCap = Math.max(4, Math.ceil(target * 0.4))
  const diversify = (list, want) => {
    const out = []
    const tagN = new Map()
    for (const x of list) {
      if (out.length >= want) break
      const tags = (x.tags || []).map(String)
      if (tags.some((t) => (tagN.get(t) || 0) >= tagCap)) continue
      out.push(x)
      for (const t of tags) tagN.set(t, (tagN.get(t) || 0) + 1)
    }
    if (out.length < want) {
      for (const x of list) {
        if (out.length >= want) break
        if (!out.includes(x)) out.push(x)
      }
    }
    return out
  }

  const mixed = !aiOnly && (mode === 'all+r18' || mode === 'r18+r18g')
  let chosen = []
  if (mixed) {
    const first = mode === 'all+r18' ? passed.filter((x) => x.rating === 'all') : passed.filter((x) => x.rating === 'r18')
    const second = mode === 'all+r18' ? passed.filter((x) => x.rating === 'r18') : passed.filter((x) => x.rating === 'r18g')
    const wantFirst = Math.round((target * (100 - share)) / 100)
    const a = takeFrom(first, wantFirst)
    const b = takeFrom(second, target - a.length)
    chosen = [...a, ...b]
    if (chosen.length < target) {
      const rest = passed.filter((x) => !chosen.includes(x))
      chosen = [...chosen, ...takeFrom(rest, target - chosen.length)]
    }
  } else {
    chosen = diversify(takeFrom(passed, target * 3), target)
  }
  /* 已关注作者保底：每轮至少 N 位不同已关注作者的新作，凑不满就少给几件 */
  const followedMin = Math.max(0, Math.min(target, Number(preset.followedMin) || 0))
  if (followedMin > 0) {
    const has = new Set(chosen.filter((x) => x.fromFollowed).map((x) => x.artistId || x.artist))
    if (has.size < followedMin) {
      const seen = new Set(has)
      const add = []
      for (const x of passed) {
        if (!x.fromFollowed || chosen.includes(x)) continue
        const k = x.artistId || x.artist
        if (seen.has(k)) continue
        seen.add(k)
        add.push(x)
        if (seen.size >= followedMin) break
      }
      if (add.length) {
        let slot = 0
        for (const x of add) {
          while (slot < chosen.length && chosen[slot].fromFollowed) slot += 1
          if (slot < chosen.length) { chosen[slot] = x; slot += 1 }
          else if (chosen.length < target) chosen.push(x)
        }
        log(`快跑：补上已关注作者作品 ${add.length} 件（目标 ${followedMin} 位不同作者）`)
      } else {
        log(`快跑：没有更多已关注作者的新作品，本轮只有 ${has.size} 位已关注作者`)
      }
    }
  }

  /* 最后兜一次作者上限：补位/保底替换都可能超配额 */
  if (capAll !== Infinity) {
    const kept = []
    const cnt = new Map()
    for (const x of chosen) {
      const k = x.artistId || x.artist
      const n = cnt.get(k) || 0
      if (n >= capAll) continue
      cnt.set(k, n + 1)
      kept.push(x)
    }
    if (kept.length !== chosen.length) log('快跑：按作者上限去重 ' + chosen.length + ' → ' + kept.length + ' 件（每作者 ≤ ' + capAll + '）')
    chosen = kept
  }

  /* 数量优先/平衡模式：作者上限导致不够时，宁可让同一作者多出现一次，也要把卡片补满 */
  if (chosen.length < fillGoal) {
    const extra = passed.filter((x) => !chosen.includes(x))
    let added = 0
    for (const x of extra) {
      if (chosen.length >= fillGoal) break
      chosen.push(x); added += 1
    }
    if (added) log('快跑：作者上限后只有 ' + (chosen.length - added) + ' 件，补同作者作品 ' + added + ' 件到 ' + chosen.length + ' 件')
  }

  /* 画风优选是明确的直通名额：作者/标签去饱和不能把 sim≥90 的作品又挤掉。 */
  const preferredChosen = passed.filter((x) => x.visionPreferred).slice(0, target)
  if (preferredChosen.length) {
    const added = preferredChosen.filter((x) => !chosen.includes(x)).length
    chosen = [...preferredChosen, ...chosen.filter((x) => !x.visionPreferred && !preferredChosen.includes(x))].slice(0, target)
    if (added) log(`快跑：画风优选直通 ${preferredChosen.length} 件（从配额淘汰中找回 ${added} 件）`)
  }

  if (!chosen.length) return { round: '', staged: 0, scanned, reason: '配额筛完没有作品' }

  if (opts.dryRun) return { round: '', staged: chosen.length, scanned, reason: '', dryRun: true, probe, vision: visionInfo, fetched: fetchTimes.length, pool: passed, rejectStats, hreload: 'p8', ...(batch ? { rest: restOut } : {}) }

  // ---- 5. 落盘
  try { writeTasteSnapshot(home, taste, { style: readJson(join(home, 'gallery.json'), {})?.config?.tasteStyle || null }) } catch { /* ignore */ }
  const now = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`
  const rand = Math.random().toString(36).slice(2, 8)
  const round = `${stamp}-fast-${rand}`
  const dir = join(picksRootOf(pixiv), round)
  const thumbDir = join(dir, 'thumbs')
  mkdirSync(thumbDir, { recursive: true })

  const fastWhy = (x) => {
    const parts = []
    if (x.prefHits.length) parts.push(`命中：${x.prefHits.slice(0, 3).join('、')}`)
    if (x.fromFollowed) parts.push('已关注画师')
    if (x.authorBreakout > 0) parts.push('画风突破作者')
    else if (x.authorScore >= 8.5) parts.push(`作者均分 ${x.authorScore.toFixed(1)}`)
    if (x.bookmarks >= 1000) parts.push(`收藏 ${x.bookmarks.toLocaleString('en-US')}`)
    // 「标签」里只放没被算进「命中」的那些，避免同一行重复出现同一批标签
    const hitLower = new Set(x.prefHits.map((n) => String(n).toLowerCase()))
    const restTags = (x.tags || []).map((t) => t.name).filter((n) => !hitLower.has(String(n).toLowerCase()))
    if (restTags.length) parts.push(`标签：${restTags.slice(0, 3).join('、')}`)
    return parts.join(' · ') || '快跑规则命中'
  }
  const items = []
  for (let i = 0; i < chosen.length; i += 1) {
    const x = chosen[i]
    const group = x.visionPreferred
      ? '画风优选'
      : x.visionPick
        ? (strictLevel === 'strict' ? 'AI 精挑' : '混合·AI')
        : (strictLevel === 'balance' ? '混合·快跑' : '快跑')
    items.push({
      id: x.id,
      kind: x.kind,
      ugoira: Boolean(x.ugoira),
      title: x.title,
      artist: x.artist,
      artistId: x.artistId,
      url: x.url,
      tags: x.tags.map((t) => t.name),
      rating: x.rating === 'all' ? 'all' : 'r18',
      xRestrict: x.xRestrict,
      pages: x.pages,
      bookmarks: x.bookmarks,
      views: x.views,
      likes: x.likes,
      comments: x.comments,
      createDate: x.createDate,
      why: x.visionPreferred
        ? `画风优选 ${x.visionSim}：${x.visionHighlight || x.visionStyle || '线条、上色与光影命中近期高分画像'}`
        : x.visionPick ? `AI 精挑：${x.visionHighlight || x.visionStyle || '画风命中'}` : fastWhy(x),
      group,
      preferred: Boolean(x.visionPreferred),
      visionSim: x.visionPick ? x.visionSim : null,
      visionScore: x.visionPick ? x.visionScore : null,
      visionStyle: x.visionPick ? x.visionStyle : '',
      score: x.score,
      weight: x.weight,
      pagesWanted: x.pages,
      status: 'candidate',
      at: new Date().toISOString(),
    })
  }

  // 缩略图：先按第 0 页取，失败/空就退回 urls.thumb（R-18 也照取，主人 2026-11-07：卡片预览不能掉）
  const tThumb = Date.now()
  let thumbMiss = 0
  const withBudget = (p, ms) => Promise.race([p, new Promise((resolve) => setTimeout(() => resolve(null), ms))])
  await mapPool(items, THUMB_CONCURRENCY, async (it) => {
    /* 先拿 250px 的小图：它走 thumb 缓存、通常几百毫秒；整页大图只在实在没有小图时兜底。
       以前先抓 1200px 整页，一张遇到限流就要等 30 秒，16 张能把“收尾”拖成十分钟。 */
    const quick = await withBudget(thumbImage(home, it.id).catch(() => null), 9000)
    if (quick && quick.length) { writeFileSync(join(thumbDir, `${it.id}.jpg`), quick); return }
    const got = await withBudget(pageImage(home, it.id, 0).catch(() => null), 12000)
    if (got?.buffer?.length) { writeFileSync(join(thumbDir, `${it.id}.jpg`), got.buffer); return }
    thumbMiss += 1
    log(`缩略图超时或失败（${it.id}），卡片页会再补`)
  })
  if (thumbMiss) log(`缩略图有 ${thumbMiss} 件没取到，打开卡片时会再补一次`)
  timings.thumbMs = Date.now() - tThumb

  /* 把这一轮真正生效的筛选条件写进卡片说明，用户不用猜我听没听 */
  const _srcTxt = source === 'followed' ? '只刷已关注' : source === 'mix' ? `兼顾（关注 ${Number(preset.followedRatio) || 0}%）` : '全站'
  const _bmTxt = chosenBm > 0
    ? `收藏≥${chosenBm}${chosenBm < minBm ? `（已从 ${minBm} 放宽）` : ''}`
    : (minBm > 0 ? `收藏门槛已放宽到底（原 ≥${minBm}）` : '不限收藏')
  const _hitsTxt = minTagHits > 0 ? `必须命中${minTagHits}` : '不限命中'
  const _blockTxt = blockTags.length ? `黑名单${blockTags.length}` : '无黑名单'
  const _charTxt = Number(preset.maxPerChar) > 0 ? `同角色≤${Number(preset.maxPerChar)}` : '同角色不限'
  const _aiTxt = preset.noAi !== false ? '排除AI生成' : '含AI生成'
  const _looseTxt = tagLooseUsed ? ` · 已放开兜底（收回 ${tagLooseUsed} 件${looseFreshUsed ? '，含更旧作品' : ''}）` : ''
  const condText = `【条件】来源${_srcTxt} · 严格度${strictLevel === 'strict' ? '严格（不放宽）' : strictLevel} · ${_bmTxt} · ${_hitsTxt} · ${_blockTxt}${_looseTxt} · ${_charTxt} · ${_aiTxt}｜`

  const doc = {
    round,
    mode: 'fast',
    createdAt: new Date().toISOString(),
    generatedAt: new Date().toISOString(),
    preset: String(preset.name || ''),
    manMode: Boolean(preset.manMode),
    note: `${condText}${visionInfo.error && !visionInfo.picked ? `⚠ AI 看画风没跑成（${String(visionInfo.error).slice(0, 60)}），这轮按快跑排序选图。` : ''}${strictLevel === 'quantity' ? '快跑模式' : '快跑 + AI 看画风'}：扫了 ${scanned} 个候选，第一阶段宽松扫描 ${Math.min(LOOSE_SCAN, list.length)} 件，第二阶段逐张检测 ${singleChecked} 件，详情共 ${detailed.length} 件，过滤后 ${passed.length} 件，AI 精挑 ${visionInfo.picked} 件，取 ${items.length} 件。`,
    vision: { mode: strictLevel, hasStyle: visionInfo.hasStyle, want: visionInfo.want, picked: visionInfo.picked, preferred: visionInfo.preferred || 0, checked: visionInfo.checked || 0, pool: visionInfo.pool || 0, model: visionInfo.model, ms: visionInfo.ms, error: visionInfo.error },
    items,
  }
  const tWrite = Date.now()
  writeFileSync(join(dir, 'candidates.json'), JSON.stringify(doc, null, 2), 'utf8')
  for (const item of items) stagedIds.add(String(item.id))
  timings.writeMs = Date.now() - tWrite
  // 后台缓存前 N 页：不阻塞本轮返回；后面的页仍等用户点“补全”再按需取。
  let prefetchN = 20
  try { prefetchN = Math.max(1, Math.min(40, Number(readJson(join(home, 'gallery.json'), {})?.config?.autoCachePages) || 20)) } catch { /* ignore */ }
  if (prefetchN > 1) {
    log(`快跑：后台缓存前 ${prefetchN} 页缩略图（不阻塞本轮返回）`)
    void warmRoundPages(home, items, prefetchN, log).catch((e) => log(`后台缓存失败：${e?.message ?? e}`))
  }
  timings.fetchTotalMs = fetchTimes.reduce((a, b) => a + b, 0)
  timings.totalMs = Date.now() - tStart
  log(`快跑完成：${round}，${items.length} 件`)

  emit({ phase: 'done' })
  return {
    round,
    staged: items.length,
    scanned,
    reason: '',
    checked,
    detailCount: detailed.length,
    looseScan: Math.min(LOOSE_SCAN, list.length),
    singleChecked,
    fetchAvgMs: Math.round(avgOf(fetchTimes)),
    slowdown: fetchTimes.length >= 10 && avgOf(fetchTimes.slice(-6)) > Math.max(250, avgOf(fetchTimes.slice(0, 6)) * 2),
    fetchCount: fetchTimes.length,
    timings,
    rejectStats,
    vision: visionInfo,
    fetchedAt: Date.now(),
    fetched: fetchTimes.length,
    /* 只保留真正没进卡片的候选，池子计数与下一轮可用数量保持一致。 */
    pool: passed.filter((x) => !chosen.includes(x)),
    /* 首轮搜到、本轮没排进详情名额的候选：交回整批账本，下一轮补差额用 */
    ...(batch ? { rest: restOut } : {}),
  }
}