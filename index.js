function normalizeTagName(raw) {
  const n = String(raw || '').trim()
  if (/^r-?18g$/i.test(n)) return 'R-18G'
  if (/^r-?18$/i.test(n)) return 'R-18'
  return n
}
/**
 * dsh-pixiv-Kindred-Gallery —— 宿主半端
 * ============================================================================
 * 给「刷Pixiv」的每一轮做画廊：轮次列表、0–10 评分、头图、单件评分、
 * 预览/下载/移出本轮，以及已存作品的「文件管理器」式管理。
 *
 * 它不重新实现保存逻辑：
 *   · 下载仍走 pixiv-duty 的回环预览服务（同一套 approve，含待点头暂存区导入）
 *   · 作品库只读 <saveRoot>/allwork，标签目录是 junction
 *   · 所有评分/头图写在自己家目录的 gallery.json
 * ============================================================================
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, statSync, statfsSync, symlinkSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import {
  addWorkToTag, addWorkToVirtualTag, allworkOf, blankState, buildFeedback, cleanupTrash, collectWorkDirs, collectionAdd,
  collectionCreate, collectionDelete, collectionRemove, collectionRename, copyTagFiles, copyTagLinks, copyWorkFiles,
  createTag, deleteTagFolder, deleteVirtualTag, deleteWork, followedTags, fmtDate, libScore, libraryAdd, listLibrary, listLibraryCached, resetLibraryCache,
  backfillTrash,
  listRounds, loadRound, loadState, normScore, pickDefaultHeader, recentAverages, removeRoundItems, restrictOf, renameTagFolder,
  renameVirtualTag, renameWork, renameWorkFile, roundDetail, roundStats, roundScore, saveState, scanWorkDir,
  setWorkCustomTags, setWorkTags, summary, syncFollowedTags, syncRatedLibrary, trashList, workNamesForList, workScore, galleryDiskUsage,
  trashUsage,
  unscoredDownloadedUsage,
  restoreTrashToCard, pruneRestoreCard,
  /** 采集限流 */ COLLECT_RULE_DEFAULTS, collectRules, dropRoundCollect, libraryIdSet, planCollectDrops, recordCollected,
  /** 全局已收集 */ collectedIdSet, seedCollectedIds, markCollected,
  /** AI 标记 */ AI_COLLECTION, isAiTags,
  /** 收藏夹置顶 */ collectionPin, collectionPinOrder, collectionSwap, collectionOrder, collectionRule,
} from './lib/gallery.mjs'
import { bridgePaths, dropToInbox, ensureBridge, exportDataset, ingestOutputs, trainStatus } from './lib/trainer.mjs'
import { TAG_ALIAS } from './lib/tagalias.mjs'
import { depsSnapshot, chromeExe, pixivScrollDir, playwrightCoreDir, loginPlaywrightStatus, installPlaywrightCore } from './lib/deps.mjs'

/** 刷Pixiv 是否真的作为插件被 DSH 加载（profile node_modules 里有它），而不是只剩源码目录 */
function pixivPluginLoaded() {
  try {
    const base = join(dshHome(), 'profiles')
    for (const d of readdirSync(base)) {
      if (existsSync(join(base, d, 'node_modules', 'dsh-pixiv-scroll', 'package.json'))) return true
    }
  } catch { /* ignore */ }
  return existsSync(join(dshHome(), 'plugins', 'dsh-pixiv-scroll', 'package.json'))
}

const PIXIV_SCROLL_REPO = 'https://github.com/splanternQAQ/dafayu-pixiv-duty'

/** 找到第一个带 package.json 的 DSH profile 目录 */
function dshProfileDir() {
  const base = join(dshHome(), 'profiles')
  try {
    const list = readdirSync(base)
      .map((d) => join(base, d))
      .filter((d) => existsSync(join(d, 'package.json')) && existsSync(join(d, 'node_modules')))
    const self = list.find((d) => existsSync(join(d, 'node_modules', 'dsh-pixiv-Kindred-Gallery', 'package.json')))
    if (self) return self
    const desk = join(base, 'desktop')
    if (existsSync(join(desk, 'package.json'))) return desk
    return list[0] || null
  } catch { /* ignore */ }
  return null
}

/**
 * 跑 npm install。
 * Windows 上的坑：npm 只有 npm.cmd 没有 .exe，Node 的 spawnSync（不带 shell）走 CreateProcess，
 * 不认 PATHEXT，于是直接 ENOENT、status=null、stdout 空 —— 看上去"装完了"却一个依赖都没装。
 * 所以这里优先用 node 目录里的 npm.cmd，找不到就让 shell 去解析 PATHEXT。
 */
function runNpmInstall(cwd, extra = []) {
  const args = ['install', ...extra, '--omit=dev', '--registry=https://registry.npmmirror.com', '--no-audit', '--no-fund']
  const opts = { cwd, windowsHide: true, encoding: 'utf8', timeout: 420000, maxBuffer: 16 * 1024 * 1024 }
  const q = (s) => (/[\s"&^|<>]/.test(s) ? '"' + s + '"' : s)
  const cmdline = (bin) => [q(bin), ...args.map(q)].join(' ')
  const pack = (r, bin) => ({
    status: r.status,
    stdout: String(r.stdout || ''),
    stderr: String(r.stderr || ''),
    error: r.error || null,
    cmd: cmdline(bin)
  })
  try {
    if (process.platform === 'win32') {
      const local = join(dirname(process.execPath), 'npm.cmd')
      const bin = existsSync(local) ? local : 'npm'
      return pack(spawnSync(cmdline(bin), { ...opts, shell: true }), bin)
    }
    return pack(spawnSync('npm', args, opts), 'npm')
  } catch (e) {
    return { status: null, stdout: '', stderr: '', error: e, cmd: cmdline('npm') }
  }
}

/** 一键安装刷Pixiv：下载 zip → 解压 → npm i（npmmirror）→ 写 profile 依赖/bundles → 建 junction */
async function installPixivPlugin(repoArg) {
  const repo = String(repoArg || PIXIV_SCROLL_REPO).trim().replace(/\.git$/, '').replace(/\/$/, '')
  const m = repo.match(/github\.com[/:]([^/]+)\/([^/?#]+)/i)
  if (!m) return { ok: false, error: '地址不像 GitHub 仓库：' + repo }
  const owner = m[1]
  const name = m[2]
  const target = join(dirname(PLUGIN_DIR), 'dsh-pixiv-scroll')
  const steps = []
  try {
    if (!existsSync(join(target, 'package.json'))) {
      const zipUrl = 'https://codeload.github.com/' + owner + '/' + name + '/zip/refs/heads/main'
      steps.push({ step: 'download', url: zipUrl })
      const res = await fetch(zipUrl, { signal: AbortSignal.timeout(180000) })
      if (!res.ok) return { ok: false, error: '下载失败 HTTP ' + res.status, steps }
      const tmp = mkdtempSync(join(tmpdir(), 'pixiv-scroll-'))
      const zipPath = join(tmp, 'src.zip')
      writeFileSync(zipPath, Buffer.from(await res.arrayBuffer()))
      const ex = spawnSync('tar', ['-xf', zipPath, '-C', tmp], { windowsHide: true, encoding: 'utf8' })
      if (ex.status !== 0) return { ok: false, error: '解压失败：' + String(ex.stderr || '').slice(0, 200), steps }
      const root = readdirSync(tmp).map((n) => join(tmp, n)).find((d) => existsSync(join(d, 'package.json')))
      if (!root) return { ok: false, error: '压缩包里没有 package.json', steps }
      mkdirSync(dirname(target), { recursive: true })
      if (existsSync(target)) rmSync(target, { recursive: true, force: true })
      cpSync(root, target, { recursive: true })
      steps.push({ step: 'extract', dir: target })
      const npm = runNpmInstall(target)
      const npmTail = (npm.stdout + npm.stderr).trim()
      steps.push({ step: 'npm', status: npm.status, cmd: npm.cmd, tail: npmTail.slice(-300), error: npm.error ? String(npm.error.message || npm.error) : '' })
      const nmDir = join(target, 'node_modules')
      const depsOk = existsSync(nmDir) && readdirSync(nmDir).length > 0
      steps.push({ step: 'npm-check', ok: depsOk })
      if (!depsOk) {
        const why = npm.error ? String(npm.error.message || npm.error) : (npmTail.slice(-200) || 'npm 没有任何输出')
        return { ok: false, error: '刷Pixiv 的依赖没装上（npm 执行失败）：' + why, steps, target, repo: 'https://github.com/' + owner + '/' + name }
      }
    } else {
      steps.push({ step: 'source-exists', dir: target })
    }
    const prof = dshProfileDir()
    if (!prof) return { ok: false, error: '找不到 DSH profile 目录', steps }
    const pkgPath = join(prof, 'package.json')
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
    pkg.dependencies = pkg.dependencies || {}
    pkg.dependencies['dsh-pixiv-scroll'] = 'link:' + target.replace(/\\/g, '/')
    pkg.dsh = pkg.dsh || {}
    pkg.dsh.profile = pkg.dsh.profile || {}
    pkg.dsh.profile.bundles = pkg.dsh.profile.bundles || []
    if (!pkg.dsh.profile.bundles.includes('dsh-pixiv-scroll')) pkg.dsh.profile.bundles.push('dsh-pixiv-scroll')
    if (existsSync(pkgPath + '.bak-pixivdep')) rmSync(pkgPath + '.bak-pixivdep', { force: true })
    copyFileSync(pkgPath, pkgPath + '.bak-pixivdep')
    writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n')
    const nm = join(prof, 'node_modules', 'dsh-pixiv-scroll')
    if (!existsSync(join(nm, 'package.json'))) {
      spawnSync('cmd', ['/c', 'mklink', '/J', nm, target], { windowsHide: true, encoding: 'utf8' })
    }
    steps.push({ step: 'register', profile: prof, linked: existsSync(join(nm, 'package.json')) })
    return { ok: true, steps, target, repo: 'https://github.com/' + owner + '/' + name, needsRestart: true }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e), steps }
  }
}

import { downloadWork, guessRoot, mapPool } from './lib/downloader.mjs'
// runFastRound 同样按 mtime 动态加载，改 lib/fastrun.mjs 后无需重启插件
import { buildTaste } from './lib/taste.mjs'
import { analyzeStyleProfile, sanitizeTasteStyle } from './lib/vision.mjs'
/* 预设按 mtime 动态加载：改 lib/presets.mjs 后不必重启宿主。
   2026-12-12 调壁纸门槛时踩到 —— 静态 import 一直用旧门槛，改完 /presets 还是旧值。 */
import * as __presetsStatic from './lib/presets.mjs'
let __presetsMod = { mt: -1, mod: __presetsStatic }
async function refreshPresets() {
  try {
    const f = fileURLToPath(new URL('./lib/presets.mjs', import.meta.url))
    const mt = statSync(f).mtimeMs
    if (mt === __presetsMod.mt) return __presetsMod.mod
    __presetsMod = { mt, mod: await import(pathToFileURL(f).href + '?m=' + Math.round(mt)) }
  } catch { /* 读不到就继续用已加载的那份 */ }
  return __presetsMod.mod
}
const allPresets = (...a) => __presetsMod.mod.allPresets(...a)
const activePreset = (...a) => __presetsMod.mod.activePreset(...a)
const savePreset = (...a) => __presetsMod.mod.savePreset(...a)
const deletePreset = (...a) => __presetsMod.mod.deletePreset(...a)
const presetToScrollPatch = (...a) => __presetsMod.mod.presetToScrollPatch(...a)
const normalizePreset = (...a) => __presetsMod.mod.normalizePreset(...a)
import { pageImage, pageImageFull, workMeta, authorLatest, prunePageCache, setCredentialSource, ensureUgoiraFrames, ensureUgoiraAnim, localUgoiraFrames, isUgoira, ugoiraFrame, setZipTool, thumbImage, pixivHeaders } from './lib/pixivpages.mjs'
import { proxiedRequest, proxiedGet, proxiedJson, netStats, detectProxy, currentRoute, routeReport, imageDirectStats, setDirectImageLogger, setDirectImageEnabled, isDirectImageEnabled, tunnelInfo, setProxyProvider } from './lib/net.mjs'
import { ensureThumb } from './lib/thumbs.mjs'
import {
  GALLERY_WORKSPACE_NAME, GALLERY_WORKSPACE_TITLE, GALLERY_WORKSPACE_LEGACY,
  dshHome, fileMime, galleryHome, imageFilesOfWork, isInside, latestRoundOf, metadataFileFor, picksRootOf, pixivHome,
  readJson, readMetadata, readText, safeFile, safeName, saveRootOf, setGalleryHome, sortImageFiles, statSafe, workspaceDirOf,
  worksRootOf, writeJson, writeText,
} from './lib/paths.mjs'

export const name = 'pixiv-gallery'
export const inject = ['webServer', 'llm']

const API_BASE = '/api/pixiv-gallery'
const LEGACY_PREFIX = '/pixiv-gallery/api'
const MAX_BODY = 1024 * 1024
const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url))
const WORK_CONCURRENCY = Math.max(1, Number(process.env.PIXIV_GALLERY_WORK_CONCURRENCY) || 3)

const GALLERY_VERSION = '1.8.4'
const GALLERY_REPO = 'https://github.com/splanternQAQ/dsh-pixiv-Kindred-Gallery'
/* 本次 DSH 启动的身份：前端拿它判断「检索对话要不要清」（换进程＝算一次新的 DSH） */
const BOOT_ID = 'b' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7)

function bad(status, error, extra = {}) {
  return { status, body: { ok: false, error, ...extra } }
}

function ok(body = {}) {
  return { status: 200, body: { ok: true, ...body } }
}

function scoreBody(v) {
  if (v === null || v === undefined || v === '') return null
  const n = normScore(v)
  if (n === null) throw new Error('评分必须是 0–10 的整数')
  return n
}

function bodyInt(v, def = 0) {
  const n = Number(v)
  return Number.isFinite(n) ? Math.trunc(n) : def
}

/** 数字夹逼：非法/越界时回落到默认值 */
function clampNum(v, min, max, def) {
  const n = Number(v)
  if (!Number.isFinite(n)) return def
  return Math.max(min, Math.min(max, n))
}

function extOfImage(dir, preferred = '') {
  if (preferred) {
    const p = join(dir, safeFile(preferred))
    if (existsSync(p)) return p
  }
  const files = sortImageFiles(dir)
  return files.length ? join(dir, files[0]) : ''
}

/** 检索面板的背景图清单（随插件分发，出处一并带上；客户端 /bg/list 直接读） */
const LOOKUP_BG_META = [
  {
    "id": "b1",
    "name": "血战之后",
    "credit": "B 站 · BV1Qwx56bEig",
    "href": "https://www.bilibili.com/video/BV1Qwx56bEig",
    "tone": "photo"
  },
  {
    "id": "b2",
    "name": "祀 · 明日方舟：终末地",
    "credit": "pixiv · 默椏_Myoasis",
    "href": "https://www.pixiv.net/artworks/147773196",
    "tone": "anime"
  },
  {
    "id": "b3",
    "name": "雏鸟组 · 碧蓝档案",
    "credit": "pixiv · sseopik（鷹野主スイコ / 烏頭尾ヨウコ / 五百雀ナゴミ）",
    "href": "https://www.pixiv.net/artworks/146534323",
    "tone": "anime"
  },
  {
    "id": "b4",
    "name": "森亚露露卡 · 名探偵プリキュア！",
    "credit": "pixiv · なかつしずる",
    "href": "https://www.pixiv.net/artworks/144604820",
    "tone": "anime"
  },
  {
    "id": "b5",
    "name": "佩尔西亚 · 寄宿学校的朱丽叶",
    "credit": "pixiv · なっぱ",
    "href": "https://www.pixiv.net/artworks/80686389",
    "tone": "anime"
  },
  {
    "id": "b6",
    "name": "洛茜 · 明日方舟：终末地",
    "credit": "pixiv · void_0",
    "href": "https://www.pixiv.net/artworks/145973695",
    "tone": "anime"
  }
]

/** 自定义背景的落盘位置：<galleryHome>/backgrounds/custom.<ext> */
function lookupCustomBg(home) {
  const dir = join(home, 'backgrounds')
  for (const ext of ['jpg', 'jpeg', 'png', 'webp']) {
    const f = join(dir, 'custom.' + ext)
    if (existsSync(f)) return f
  }
  return ''
}

/** 顶栏横幅的落盘位置：<galleryHome>/backgrounds/home.<ext>（没上传过就返回空） */
function lookupHomeBg(home) {
  const dir = join(home, 'backgrounds')
  for (const ext of ['jpg', 'jpeg', 'png', 'webp']) {
    const f = join(dir, 'home.' + ext)
    if (existsSync(f)) return f
  }
  return ''
}

/* ───────── 顶栏横幅多图库（轮播 / 时段 / gif） ─────────
   落盘：<galleryHome>/backgrounds/banners/<id>.<ext>，元数据在同一个目录的 index.json。
   放在画廊数据目录里，重装插件、换盘都不丢。 */
function bannersDir(home) { return join(home, 'backgrounds', 'banners') }
function bannerIndexPath(home) { return join(bannersDir(home), 'index.json') }
const BANNER_MAX_ITEMS = 30
const BANNER_MAX_SEGMENTS = 7

/* 内置横幅：随插件一起装进 assets/backgrounds，作为默认轮换列表。
   删不掉，只能隐藏（/tipbar/hide）；出处写在 credit / url 上，管理弹窗里会显示。 */
const BUILTIN_BANNERS = [
  { id: 'builtin1', file: join('backgrounds', 'b7.jpg'), name: '《星空列车与白的旅行》音理', credit: '《星空列车与白的旅行》', url: 'https://store.steampowered.com/app/1567800' },
  { id: 'builtin2', file: join('backgrounds', 'b8.jpg'), name: '《方舟指令》雪女', credit: '画师 · Pixiv', url: 'https://www.pixiv.net/artworks/70991416' },
  { id: 'builtin3', file: join('backgrounds', 'b9.jpg'), name: '《点兔》全家福', credit: 'TV 动画《请问您今天要来点兔子吗？》', url: 'https://x.com/usagi_anime/status/1342825001867649025' },
  { id: 'builtin4', file: join('backgrounds', 'b10.jpg'), name: '《碧蓝航线》萨福克和诺福克泳装', credit: '画师 · Pixiv', url: 'https://www.pixiv.net/artworks/63603580' },
  { id: 'builtin5', file: join('backgrounds', 'tipbar.jpg'), name: '《NEW GAME！》凉风青叶', credit: '《NEW GAME！》TV 动画', url: 'https://www.bilibili.com/bangumi/media/md5027' },
]
let builtinBannerCache = null
function builtinBanners() {
  if (builtinBannerCache) return builtinBannerCache
  builtinBannerCache = BUILTIN_BANNERS.map((b) => {
    const abs = join(PLUGIN_DIR, 'assets', b.file)
    let bytes = 0, w = null, h = null, ext = 'jpg'
    try {
      const buf = readFileSync(abs)
      bytes = buf.length
      ext = bannerExtOf(buf) || 'jpg'
      const dim = probeImageSize(buf, ext)
      if (dim) { w = dim.width; h = dim.height }
    } catch { /* 素材不在就跳过这张 */ }
    return { id: b.id, ext, w, h, bytes, name: b.name, credit: b.credit, url: b.url, builtin: true, path: abs }
  }).filter((x) => x.bytes > 0)
  return builtinBannerCache
}
function builtinById(id) { return builtinBanners().find((b) => b.id === id) || null }

function hhmmOf(v) {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(v || '').trim())
  return m ? (String(m[1]).padStart(2, '0') + ':' + m[2]) : ''
}
function clampInt(v, lo, hi, dft) {
  const n = Math.round(Number(v))
  return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : dft
}
function readBannerIndex(home) {
  const base = { items: [], hidden: [], intervalMs: 5000, segments: [], mode: 'order' }
  let raw
  try { raw = JSON.parse(readFileSync(bannerIndexPath(home), 'utf8')) } catch { return base }
  if (!raw || typeof raw !== 'object') return base
  const items = (Array.isArray(raw.items) ? raw.items : [])
    .filter((x) => x && /^[a-z0-9]{4,40}$/i.test(String(x.id || '')))
    .map((x) => ({
      id: String(x.id),
      ext: /^(jpg|jpeg|png|webp|gif)$/i.test(String(x.ext || '')) ? String(x.ext).toLowerCase() : 'jpg',
      w: Number(x.w) || null,
      h: Number(x.h) || null,
      bytes: Number(x.bytes) || 0,
      name: String(x.name || '').slice(0, 80),
      addedAt: Number(x.addedAt) || 0,
    }))
    .filter((x) => existsSync(join(bannersDir(home), x.id + '.' + x.ext)))
  const builtinIds = new Set(builtinBanners().map((b) => b.id))
  const hidden = (Array.isArray(raw.hidden) ? raw.hidden : []).map(String).filter((id) => builtinIds.has(id))
  const validIds = new Set([...builtinIds, ...items.map((x) => x.id)])
  const segments = (Array.isArray(raw.segments) ? raw.segments : []).slice(0, BANNER_MAX_SEGMENTS)
    .map((s) => ({
      from: hhmmOf(s && s.from),
      to: hhmmOf(s && s.to),
      ids: (Array.isArray(s && s.ids) ? s.ids : []).map(String).filter((id) => validIds.has(id)),
    }))
    .filter((s) => s.from && s.to)
  return {
    items,
    hidden,
    intervalMs: clampInt(raw.intervalMs, 2000, 120000, 5000),
    segments,
    mode: raw.mode === 'random' ? 'random' : 'order',
  }
}
function writeBannerIndex(home, obj) {
  try { mkdirSync(bannersDir(home), { recursive: true }) } catch { /* 目录已存在 */ }
  try { writeFileSync(bannerIndexPath(home), JSON.stringify(obj, null, 2) + '\n') } catch { /* 落盘失败下次再说 */ }
}
function bannerExtOf(buf) {
  const head = buf.subarray(0, 12)
  if (head[0] === 0xff && head[1] === 0xd8) return 'jpg'
  if (head[0] === 0x89 && head[1] === 0x50) return 'png'
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'webp'
  const sig = buf.subarray(0, 6).toString('ascii')
  if (sig === 'GIF87a' || sig === 'GIF89a') return 'gif'
  return ''
}

/** 从文件头读宽高（png / jpg / webp / gif），只为给前端一句「这张是 1900×400」的提示 */
function probeImageSize(buf, ext) {
  try {
    if (ext === 'png' && buf.length > 24) return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
    if (ext === 'gif' && buf.length > 10) return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) }
    if (ext === 'jpg') {
      let i = 2
      while (i + 9 < buf.length) {
        if (buf[i] !== 0xff) { i += 1; continue }
        const m = buf[i + 1]
        const len = buf.readUInt16BE(i + 2)
        if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
          return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) }
        }
        i += 2 + (len > 1 ? len : 2)
      }
      return null
    }
    if (ext === 'webp') {
      const tag = buf.subarray(12, 16).toString('ascii')
      if (tag === 'VP8X') return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) }
      if (tag === 'VP8 ') return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff }
      if (tag === 'VP8L') { const b = buf.readUInt32LE(21); return { width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1 } }
    }
  } catch { /* 尺寸读不出来就当没有 */ }
  return null
}

/** 近期 R18 倾向：最近 6 轮推送里 R18 作品占的比（0~1）。
    壁纸类要不要收 R18 由它决定 —— 一直在收 R18 的人，壁纸轮也大概率继续给；纯安全向的人基本不打扰。
    轮次汇总里没有 count/r18（那些字段只在单轮的 candidates 里），所以这里直接读最近几轮的 items。 */
function recentR18Ratio(pixiv, st) {
  try {
    const names = (Array.isArray(st?.roundOrder) && st.roundOrder.length ? st.roundOrder : Object.keys(st?.rounds || {})).slice(0, 6)
    let tot = 0
    let r18 = 0
    for (const n of names) {
      let rd = null
      try { rd = loadRound(pixiv, n) } catch { rd = null }
      const items = Array.isArray(rd?.items) ? rd.items : []
      tot += items.length
      for (const it of items) if (String(it?.rating || "").toLowerCase() === "r18") r18 += 1
    }
    if (tot >= 20) return Math.max(0, Math.min(1, r18 / tot))
  } catch { /* 读不出来就按中性处理 */ }
  return 0.3
}

function sendFile(file) {
  try {
    const st = statSync(file)
    /* 缩略图/动图/原图都是按内容寻址的落盘文件：给 ETag + 长缓存，来回翻页不再重复下载，
       文件被重新渲染后 mtime/size 变了，ETag 跟着变，浏览器最多等一天就会换。 */
    const etag = '"' + st.size.toString(16) + '-' + Math.round(st.mtimeMs).toString(16) + '"'
    const buf = readFileSync(file)
    return { status: 200, body: buf, type: fileMime(file), cache: 'public, max-age=86400', headers: { etag, 'content-length': String(buf.length) } }
  } catch {
    return { status: 404, body: Buffer.alloc(0), type: 'text/plain' }
  }
}

function jsonResponse(body) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

function makeApi(deps) {
  let r18gCache = null
  const { ctx, log, stateRef, reloadCtl } = deps
  const pixiv = pixivHome(ctx)
  const home = galleryHome(ctx)
  /* 下载落点：跟着设置里的 downloadRoot 走；留空就退回画廊家目录的 Download。
     作品库扫描、下载、打开目录都必须用这一个口径，否则换了盘作品库会认不到已下载的作品。 */
  const dlRoot = () => {
    const cfg = String((stateRef.state.config || {}).downloadRoot || '').trim()
    return cfg ? resolve(cfg) : join(home, 'Download')
  }
  // 让 pixivpages 用刷Pixiv 的登录 cookie 取分页图（sl=6 的 R-18 不带 cookie 会 404）
  setCredentialSource(pixiv)
  const cfgFile = join(home, 'gallery.json')
  /* 浏览器登录 / 获取 token 的后台任务（只活在这一进程里） */
  const loginJobs = new Map()

  const load = () => stateRef.state
  /* 设置页/主界面开场会连着 GET /config 好几次，原来每次都全盘扫一遍作品目录（1.5GB，2 秒级），
     串起来就是首屏卡顿。这里把「作品库 + 占用字节 + 作品数」压成一个 4 秒的短缓存，
     任何写盘（save）都会让它立即失效。 */
  let rtBits = { at: 0, lib: null, bytes: 0, count: 0 }
  /* 磁盘占用（作品目录 1.5GB 递归 stat）跑一次是秒级。上次跑出来的值落盘存一份，
     下次启动先用它，再在后台刷新——首屏不再等全盘扫描。 */
  const diskStampFile = join(home, 'disk-usage.json')
  let diskBytesWarm = (() => {
    try {
      const j = readJson(diskStampFile, null)
      const at = Number(j && j.at)
      const b = Number(j && j.worksBytes)
      if (Number.isFinite(at) && Number.isFinite(b) && Date.now() - at < 6 * 3600 * 1000) return b
    } catch { /* 没存过 */ }
    return -1
  })()
  let diskRefreshAt = 0
  const refreshDiskBytes = (async_bg = true) => {
    const run = () => {
      try {
        const d = galleryDiskUsage(pixiv, { force: true })
        const b = Number(d && d.worksBytes)
        if (Number.isFinite(b) && b >= 0) {
          diskBytesWarm = b
          try { writeJson(diskStampFile, { worksBytes: b, at: Date.now() }) } catch { /* ignore */ }
        }
      } catch { /* ignore */ }
    }
    if (async_bg) { try { setImmediate(run) } catch { run() } } else run()
  }
  /* 4 秒内的快照直接复用；超过 4 秒也不再阻塞请求：
     先把上一份交出去（首屏要的是立刻有东西），后台重算一次补上。
     写盘会让 rtBits 归零，所以「刚改完看到旧值」不会发生。 */
  const computeRt = () => {
    const now = Date.now()
    const lib = markUgoira(listLibraryCached(pixiv, load(), { extraRoot: dlRoot() }))
    let bytes = diskBytesWarm >= 0 ? diskBytesWarm : 0
    {
      const now2 = Date.now()
      if (diskBytesWarm < 0) {
        /* 第一次用（或缓存过期太久）：同步算一次，后面都走缓存 */
        try { bytes = Number(galleryDiskUsage(pixiv)?.worksBytes) || 0 } catch { bytes = 0 }
        diskBytesWarm = bytes
        diskRefreshAt = now2
        try { writeJson(diskStampFile, { worksBytes: bytes, at: now2 }) } catch { /* ignore */ }
      } else if (now2 - diskRefreshAt > 10 * 60 * 1000) {
        /* 有旧值就先用旧值，后台悄悄刷新，不占这次请求的时间 */
        diskRefreshAt = now2
        refreshDiskBytes(true)
      }
    }
    let count = 0
    try { count = workCountOf(pixiv) } catch { /* ignore */ }
    rtBits = { at: now, lib, bytes, count }
    return rtBits
  }
  let rtBusy = false
  const runtimeBits = () => {
    const now = Date.now()
    if (rtBits.lib) {
      if (now - rtBits.at < 4000) return rtBits
      if (!rtBusy) {
        rtBusy = true
        const run = () => { try { computeRt() } catch { /* ignore */ } finally { rtBusy = false } }
        try { setImmediate(run) } catch { rtBusy = false; run() }
      }
      return rtBits
    }
    return computeRt()
  }
  const dropRuntimeBits = () => { rtBits = { at: 0, lib: null, bytes: 0, count: 0 } }
  // 任何写盘都让 /library 的 8 秒缓存失效，否则刚建/刚加入的收藏夹在作品库里要等 8 秒才出现
/* /library 整份响应缓存：那份 enrich（applyWorkMeta + shareTagEdits + applyGradeEdits + dlStateOf，近 800 件）
   每次约 500ms，8 秒的 listLibraryCached 只省了扫盘，省不掉这一段。这一层直接复用上一次算好的整份响应：
   任何写盘（save）或显式清库缓存都会把序号 +1 让它失效，再加 3 秒 TTL 兜住进程外的改动（手工删文件、别的窗口落盘）。 */
let LIB_RES = null
let LIB_RES_SEQ = 0
/* /library 的「先给旧值、后台重算」：过期时把上一份 payload 直接交出去，
   再让 handler 自己走一趟重算。重算期间所有请求继续拿旧的。 */
let libBgIdle = true
/* 组库过程中自己也会写盘（AI 收藏夹自动收录、自动下载入队），
   那几次失效不该把刚算好、马上要塞回去的整份结果作废 —— 否则每来一次请求都要重建一次。
   外部写盘（用户改评分/收藏夹）不受影响，仍然立刻失效。 */
let libBuilding = false
/* 冷启动落地缓存（A）：组一次库要 0.68 秒，进程刚起来时不该让主人等这一下。
   把算好的整份结果连同「输入指纹」写到磁盘，下次进程起来先读它交差，后台再按新数据重算。
   指纹 = gallery.json 的修改时间 + 作品根目录的修改时间：任一变了就整份不信任。 */
const libDiskFile = () => join(home, '.cache', 'library-payload.json')
let libDiskWrittenAt = 0
const libSig = () => {
  let a = 0
  let b = 0
  try { a = statSync(cfgFile).mtimeMs } catch { /* ignore */ }
  try { b = statSync(dlRoot()).mtimeMs } catch { /* ignore */ }
  return a + '|' + b
}
const libDiskRead = () => {
  try {
    const f = libDiskFile()
    if (!existsSync(f)) return null
    const raw = JSON.parse(readFileSync(f, 'utf8'))
    if (!raw || !raw.payload || !Array.isArray(raw.payload.works)) return null
    /* 不拿 gallery.json 的 mtime 当门槛：插件后台会持续小写盘（补全元数据、动图标记），
       那个时间戳几乎永远在变，真按它判就等于从不命中。
       改成「十分钟内的落盘先用」——紧接着一定会排一次后台重算，数据很快就补正。 */
    if (!raw.at || Date.now() - Number(raw.at) > 10 * 60 * 1000) return null
    return raw.payload
  } catch { return null }
}
const libDiskWrite = (payload) => {
  try {
    if (Date.now() - libDiskWrittenAt < 5 * 60 * 1000) return
    const f = libDiskFile()
    mkdirSync(dirname(f), { recursive: true })
    writeFileSync(f, JSON.stringify({ sig: libSig(), at: Date.now(), payload }))
    libDiskWrittenAt = Date.now()
  } catch { /* ignore */ }
}
const libResDrop = () => {
  if (libBuilding) return
  LIB_RES = null
  LIB_RES_SEQ += 1
  try { STATUS_MEMO = null } catch { /* 声明前被调用时忽略 */ }
}
const resetLibAll = () => { try { resetLibraryCache() } catch { /* ignore */ } libResDrop() }
/* /status 是 2.5 秒一次的轮询：它里面既有一次「低分回收」（会删文件 + 写盘），
   又有两遍全树扫描。前者每轮询都跑等于在读接口里做破坏性写，后者每次都白算一遍。
   这里拆成「回收 60 秒最多一次」+「摘要 2 秒复用」，写盘时由 libResDrop 一起失效。 */
let STATUS_MEMO = null
let STATUS_MEMO_AT = 0
let LAST_SWEEP_AT = 0

  const save = () => { stateRef.state = saveState(home, stateRef.state); resetLibAll(); dropRuntimeBits(); return stateRef.state }
  // 全局去重迁移：把历史轮次 / 作品目录里出现过的作品 id 补进 collectedIds（只做一次，之后增量维护）
  try {
    const seeded = seedCollectedIds(pixiv, stateRef.state)
    if (seeded > 0) { stateRef.state = saveState(home, stateRef.state); log(`全局去重：补登记 ${seeded} 件历史收集作品，共 ${Object.keys(stateRef.state.collectedIds || {}).length} 件`) }
  } catch (e) { log(`全局去重迁移失败：${e?.message ?? e}`) }

  const feedback = () => {
    try { return buildFeedback(pixiv, load()) } catch (e) { log(`反馈生成失败：${e?.message ?? e}`); return { ok: false, error: String(e?.message ?? e) } }
  }

  const findItem = (round, id) => {
    const r = loadRound(pixiv, round)
    return { r, item: r.items.find((x) => String(x.id) === String(id)) || null }
  }

  // 把某一轮 candidates.json 里的作品标成 saved：新卡片据此切换成蓝底 + 文件夹按钮
  const markCandidateSaved = (round, id) => {
    try {
      const rd = loadRound(pixiv, round)
      const file = join(rd.dir, 'candidates.json')
      if (!existsSync(file)) return false
      const doc = readJson(file, null)
      if (!doc || !Array.isArray(doc.items)) return false
      let changed = false
      for (const x of doc.items) if (String(x.id) === String(id) && x.status !== 'saved') { x.status = 'saved'; changed = true }
      if (changed) writeJson(file, doc)
      return changed
    } catch (e) {
      log(`标记已下载失败（${id}）：${e?.message ?? e}`)
      return false
    }
  }

  const pendingDirOf = (item) => {
    if (!item?.pendingRel) return ''
    const p = resolve(join(pixiv, 'pending', item.pendingRel))
    return isInside(join(pixiv, 'pending'), p) ? p : ''
  }

  const roundDirOf = (round) => {
    const s = safeName(round, 90)
    return { s, dir: join(picksRootOf(pixiv), s), page: join(picksRootOf(pixiv), `${s}.html`) }
  }

  /* 已下载原图的作品不再需要 thumbs 缓存：删掉那一张，省磁盘。
     /thumb 的第 4 级兜底会读 item.dir 里的本地原图，所以封面照常显示。 */
  const pruneDownloadedThumbs = () => {
    let removed = 0
    let bytes = 0
    try {
      const st = load()
      /* 以「作品库里 downloaded=true 且目录真的还在」为准：
         已下原图的作品由 /thumb 第 4 级兜底读本地原图，封面不依赖 thumbs。 */
      const lib = listLibraryCached(pixiv, st, { extraRoot: dlRoot() })
      const trashed = new Set(Object.values(st?.trash || {}).flatMap((b) => Object.keys(b || {})))
      const ids = new Set()
      for (const w of (lib?.works || [])) {
        if (!w || !w.downloaded) continue
        if (trashed.has(String(w.id || ''))) continue /* 回收站作品的封面照回收站规则留着 */
        const id = String(w.id || '')
        const d = String(w.savedDir || w.dir || '')
        if (id && d && existsSync(d)) ids.add(id)
      }
      if (!ids.size) return { ok: true, removed, bytes }
      const rounds = Array.isArray(st?.roundOrder) && st.roundOrder.length ? st.roundOrder : Object.keys(st?.rounds || {})
      for (const round of rounds) {
        const tdir = join(roundDirOf(round).dir, 'thumbs')
        if (!existsSync(tdir)) continue
        for (const id of ids) {
          for (const ext of ['.jpg', '.jpeg', '.png', '.webp']) {
            const f = join(tdir, id + ext)
            if (!existsSync(f)) continue
            try {
              bytes += Number(statSync(f).size) || 0
              rmSync(f, { force: true })
              removed += 1
            } catch { /* 单张失败不影响整轮 */ }
          }
        }
      }
      if (removed) log(`封面缓存清理：已下载的作品删掉 ${removed} 张 thumbs（省 ${(bytes / 1048576).toFixed(1)} MB）`)
    } catch (e) {
      log(`封面缓存清理跳过：${e?.message ?? e}`)
    }
    return { ok: true, removed, bytes }
  }

  // 2026-11-06：改成稳定 URL。原来拼 ?v=<mtime>，每次文件改动都生成一个全新的模块 URL，
  // HMR 眼里那是「上一次观察之后才首次加载的模块」，永远判成 stale → 重载只会回
  // 「1 个模块要重启才生效」，按钮从此换不上新代码。文件改动交给 HMR 侦测+evict，
  // 重启条目后自然重新 import，热重载才真的可用。
  // 2026-11-06 晚：稳定 URL 的代价是 lib 改完不会自动重读。折中——加一个非单调的
  // 手动版本号：只有点「重载当前插件」或调用 /reload-self 时才把缓存丢掉、用新 nonce
  // 重新 import 一次。这样既不会因为改文件生成一堆陌生 URL（HMR 的 stale 来源），
  // 又能做到「改 lib → 点重载 → 立刻生效」，不必再整进程重启。
let __libNonce = 0
let __visionMod = null
let __fastMod = null
function forgetLibMods() {
  __fastMod = null
  __visionMod = null
}
async function loadFastrun() {
  if (__fastMod) return __fastMod
  __libNonce += 1
  __fastMod = await import('./lib/fastrun.mjs?v=hot' + __libNonce)
  return __fastMod
}
async function loadVision() {
  if (__visionMod) return __visionMod
  __visionMod = await import('./lib/vision.mjs?v=hot' + __libNonce)
  return __visionMod
}
const reRenderRound = async (round) => {
    // 借用 pixiv 插件自己的渲染函数，保证网页版预览页和画廊看到的是同一份 candidates
    try {
      const scrollDir = pixivScrollDir()
      if (!scrollDir) {
        log('找不到「刷Pixiv」插件目录（可设 PIXIV_SCROLL_DIR 指定），本次只改 candidates.json')
        return false
      }
      const modPath = pathToFileURL(join(scrollDir, 'lib', 'picks.mjs')).href
      const mod = await import(modPath)
      const cfg = readJson(join(pixiv, 'config.json'), {})
      // 只重画「已经存在」的那张网页：快跑轮次本来就没有网页，别在移卡/删作品时给它补出一个新文件
      const pagePath = join(picksRootOf(pixiv), String(round).replace(/\.html?$/i, '') + '.html')
      if (!existsSync(pagePath)) return false
      mod.writeRoundPage({ cfg, home: pixiv, roundId: round })
      return true
    } catch (e) {
      log(`重渲染预览页失败（只改了 candidates.json）：${e?.message ?? e}`)
      return false
    }
  }

  /**
   * 采集限流：把「已在作品库 / 同作者超次数 / 作者没新作」的作品从这一轮里删掉。
   * 返回计划与执行结果；dryRun=true 只看不动盘。
   */
  const enforceCollect = async (round, { dryRun = false, skipAuthorRules = null } = {}) => {
    const state = load()
    const rules = collectRules(state)
    /* 2026-12-12：壁纸轮不吃「作者多样性」这三条规则。
       壁纸区是典型的"少数画师承包"生态（同一人一次性发 20 张 4K 壁纸很常见），
       卡片数/天数/没新作这三条会把它整轮删到只剩 1~4 张 —— 实测连跑就是 16,0,0,0,0。
       这三条本意是"别总推同一个人"，而壁纸轮首先要凑满一屏能用的壁纸，
       所以只在壁纸轮豁免它们（已在作品库 / 本轮已评分这些照旧生效）。 */
    let skipAuthor = skipAuthorRules
    if (skipAuthor === null) {
      skipAuthor = false
      try {
        const nm = String((loadRound(pixiv, round) || {}).data?.preset || '')
        if (nm) {
          const list = await refreshPresets()
          const p = (list || []).find((x) => String(x.name || '') === nm)
          const ratio = String(p?.ratio || '')
          skipAuthor = ratio === 'wide' || ratio === 'tall' || /壁纸|壁紙|wallpaper/i.test(nm)
        }
      } catch { /* 预设读不到就按原规则走 */ }
    }
    if (skipAuthor) {
      rules.cardLimit.on = false
      rules.dayLimit.on = false
      rules.staleGuard.on = false
      log('采集限流：' + round + ' 是壁纸轮 —— 作者卡片数/天数/没新作三条规则本轮不参与淘汰（只做作品去重）')
    }
    let metas = {}
    if (rules.staleGuard.on) {
      const r = loadRound(pixiv, round)
      for (const it of r.items) {
        if (!it?.id || it.status === 'dropped' || it.status === 'saved') continue
        const id = String(it.id)
        if (Number(state.workMeta?.[id]?.createAt || 0) > 0) continue
        if (!(Number(state.authorSeen?.[String(it.artistId || '')]?.lastWorkAt || 0) > 0)) continue
        try { metas[id] = await workMeta(id) } catch (e) { log(`查 ${id} 的发布时间失败：${e?.message ?? e}`) }
      }
    }
    const plan = planCollectDrops(pixiv, state, round, metas)
    if (dryRun) return { ...plan, dryRun: true, removed: plan.drops.length }
    if (!plan.drops.length && !plan.accepted.length) return { ...plan, changed: false, removed: 0 }
    const dropRes = plan.drops.length ? dropRoundCollect(pixiv, round, plan.drops) : { ok: true, removed: 0 }
    const rec = recordCollected(state, round, plan.accepted, metas)
    for (const c of plan.cooldowns) {
      state.authorSeen[c.authorId] = { ...(state.authorSeen[c.authorId] || {}), cooldownUntil: c.until }
    }
    save()
    const pageRendered = dropRes.removed ? await reRenderRound(round) : null
    if (dropRes.removed) log(`采集限流：从 ${round} 删掉 ${dropRes.removed} 件（${plan.drops.map((d) => d.code).join('/')}）`)
    return { ...plan, changed: true, removed: dropRes.removed, pageRendered, logged: rec.added }
  }

  const serveThumb = async (source, width) => {
    if (!source) return { status: 404, body: Buffer.alloc(0), type: 'text/plain' }
    const t = await ensureThumb(home, source, width)
    return sendFile(t || source)
  }

  /** 这件作品是否已经在作品库里落盘了（目录名后缀 _<id>；作品根可能多级，要递归） */
  const isDownloaded = (id) => {
    const tail = `_${String(id)}`
    try {
      return collectWorkDirs(allworkOf(pixiv)).some((d) => basename(d).endsWith(tail))
    } catch { /* 空库 */ }
    return false
  }

  const approveItems = async (round, ids, note = '从 DSH 画廊点头') => {
    const cfg = readJson(join(pixiv, 'config.json'), {})
    const token = readText(join(pixiv, 'preview-token.txt'), '').trim()
    if (!/^[a-f0-9]{8,64}$/i.test(token)) {
      return { ok: false, error: '预览服务 token 不存在，先让刷Pixiv 跑一轮/重启宿主' }
    }
    const port = Number(cfg.previewPort) || 47825
    const base = `http://127.0.0.1:${port}/${token}/p/${encodeURIComponent(round)}/approve`
    let res
    try {
      res = await fetch(base, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ round, items: ids.map(String), note }),
        signal: AbortSignal.timeout(120_000),
      })
    } catch (e) {
      return { ok: false, error: `连不上刷Pixiv 的回环预览服务（${port}）：${e?.message ?? e}` }
    }
    let data = null
    try { data = await res.json() } catch { /* ignore */ }
    if (!res.ok) return { ok: false, error: `保存失败（HTTP ${res.status}）`, detail: data }
    return { ok: true, data }
  }

  const runSocialWorker = (ids, opts = {}) => new Promise((resolvePromise) => {
    const worker = join(dirname(fileURLToPath(import.meta.url)), 'lib', 'social-worker.cjs')
    const playwrightDir = playwrightCoreDir()
    const browserExe = chromeExe()
    if (!playwrightDir) {
      log('找不到 playwright-core（通常跟着「刷Pixiv」插件装）')
      resolvePromise({ ok: false, error: '找不到 playwright-core：先装好「刷Pixiv」插件，或把 PIXIV_GALLERY_PLAYWRIGHT 设成它的 node_modules/playwright-core' })
      return
    }
    if (!browserExe) {
      resolvePromise({ ok: false, error: '找不到 Chrome / Edge：装一个 Chromium 内核浏览器，或把 PIXIV_GALLERY_CHROME 设成浏览器 exe 的路径' })
      return
    }
    const payload = JSON.stringify({
      ids: ids.map(String),
      like: opts.like !== false,
      bookmark: opts.bookmark !== false,
      restrict: Number(opts.restrict) === 1 ? 1 : 0,
      credential: join(pixiv, 'credential.json'),
      config: join(pixiv, 'config.json'),
    })
    const child = spawn(process.execPath, [worker, payload], {
      windowsHide: true,
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        PIXIV_GALLERY_PLAYWRIGHT: playwrightDir,
        PIXIV_GALLERY_CHROME: browserExe,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* ignore */ }
    }, 180_000)
    child.stdout.on('data', (d) => { stdout += String(d) })
    child.stderr.on('data', (d) => { stderr += String(d) })
    child.on('error', (e) => {
      clearTimeout(timer)
      resolvePromise({ ok: false, error: `启动社交子进程失败：${e?.message ?? e}` })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      const line = stdout.split(/\r?\n/).reverse().find((x) => x.startsWith('RESULT:'))
      if (!line) return resolvePromise({ ok: false, error: `社交子进程没有返回结果（code ${code}）${stderr ? `：${stderr.slice(-600)}` : ''}` })
      try {
        const data = JSON.parse(line.slice('RESULT:'.length))
        if (!data.ok) return resolvePromise({ ok: false, error: data.error || '社交操作失败' })
        return resolvePromise({ ok: true, items: data.items || [] })
      } catch (e) {
        return resolvePromise({ ok: false, error: `解析社交结果失败：${e?.message ?? e}` })
      }
    })
  })

  /** 评分达标时后台在 pixiv 点赞 + 收藏（作品设置里的开关控制） */
  const autoSocialIfNeeded = (id, score, round = '') => {
    if (score === null || score === undefined) return false
    const st = load()
    const rule = st.config?.workRules?.autoSocial || {}
    if (rule.on !== true) return false
    const min = Number(rule.minScore ?? 8)
    if (!(Number(score) >= min)) return false
    const mode = rule.restrict === 'auto' ? 'auto' : (Number(rule.restrict) === 1 ? 1 : 0)
    let isR18 = false
    if (mode === 'auto') {
      const mark = st.workMarks?.[String(id)]
      isR18 = Number(mark?.xRestrict) >= 1
      if (!isR18 && round) {
        try {
          const rd = loadRound(pixiv, round)
          const it = (rd?.items || []).find((x) => String(x.id) === String(id))
          isR18 = Boolean(it && (Number(it.xRestrict) >= 1 || it.rating === 'r18'))
        } catch { }
      }
    }
    const restrict = mode === 'auto' ? (isR18 ? 1 : 0) : mode
    if (accMode() === 'batched') {
      pushAcc({ kind: 'social', id: String(id), restrict })
      maybeFlushAcc(8000)
      log(`已排队点赞/收藏 ${id}（打包模式，待同步 ${accPending()} 件）`)
      return true
    }
    setTimeout(() => {
      runSocialWorker([String(id)], {
        like: true,
        bookmark: true,
        restrict,
      })
        .then((r) => {
          if (!r?.ok) log(`自动点赞/收藏 ${id} 失败：${r?.error || '未知错误'}`)
          else log(`自动点赞/收藏 ${id}（评分 ${score} ≥ ${min}）`)
        })
        .catch((e) => log(`自动点赞/收藏 ${id} 失败：${e?.message ?? e}`))
    }, 10)
    return true
  }

  /** 账号写入队列：单条 = {kind:'social'|'follow'|'unfollow', id|userId, restrict} */
  const accCfg = () => (load().config?.workRules?.accSync || {})
  const accMode = () => (accCfg().mode === 'batched' ? 'batched' : 'instant')
  const accPending = () => { const st = load(); return Array.isArray(st.accQueue) ? st.accQueue.length : 0 }
  const pushAcc = (item) => {
    const st = load()
    const q = Array.isArray(st.accQueue) ? st.accQueue : []
    if (q.some((x) => x.kind === item.kind && String(x.id || x.userId) === String(item.id || item.userId))) return false
    q.push({ ...item, at: Date.now(), tries: 0 })
    st.accQueue = q
    save()
    return true
  }
  const dropAcc = (pred) => {
    const st = load()
    st.accQueue = (Array.isArray(st.accQueue) ? st.accQueue : []).filter((x) => !pred(x))
    save()
  }
  const flushAccQueue = async ({ force = false, limit = 12 } = {}) => {
    const st = load()
    const cfg = accCfg()
    const interval = Math.max(1, Number(cfg.intervalMin) || 30)
    const last = Number(st.accSyncedAt || 0)
    if (!force && accMode() === 'batched' && Date.now() - last < interval * 60000) {
      return { ok: true, skipped: true, pending: accPending() }
    }
    const batch = (Array.isArray(st.accQueue) ? st.accQueue : []).slice(0, limit)
    if (!batch.length) { st.accSyncedAt = Date.now(); save(); return { ok: true, sent: 0, pending: 0 } }
    let sent = 0
    const failed = []
    for (const f of batch.filter((x) => x.kind === 'follow' || x.kind === 'unfollow')) {
      try {
        const url = f.kind === 'follow' ? 'https://app-api.pixiv.net/v1/user/follow/add' : 'https://app-api.pixiv.net/v1/user/follow/delete'
        const body = f.kind === 'follow'
          ? new URLSearchParams({ restrict: f.restrict === 'private' ? 'private' : 'public', user_id: String(f.userId) }).toString()
          : new URLSearchParams({ user_id: String(f.userId) }).toString()
        await appApiJson(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body })
        sent += 1
      } catch (e) { failed.push({ ...f, error: String(e?.message ?? e) }) }
    }
    const socials = batch.filter((x) => x.kind === 'social')
    for (const restrict of [0, 1]) {
      const group = socials.filter((x) => (Number(x.restrict) === 1 ? 1 : 0) === restrict)
      if (!group.length) continue
      try {
        const r = await runSocialWorker(group.map((x) => String(x.id)), { like: true, bookmark: true, restrict })
        if (!r?.ok) failed.push({ kind: 'social', restrict, error: r?.error || '失败', ids: group.map((x) => x.id) })
        else sent += group.length
      } catch (e) {
        failed.push({ kind: 'social', restrict, error: String(e?.message ?? e), ids: group.map((x) => x.id) })
      }
    }
    const doneIds = new Set(batch.filter((x) => !failed.some((f) => String(f.id || f.userId) === String(x.id || x.userId) && f.kind === x.kind)).map((x) => x.kind + ':' + String(x.id || x.userId)))
    const st2 = load()
    st2.accQueue = (Array.isArray(st2.accQueue) ? st2.accQueue : []).filter((x) => !doneIds.has(x.kind + ':' + String(x.id || x.userId)))
    for (const f of failed) {
      const idx = (st2.accQueue || []).findIndex((x) => x.kind === f.kind && String(x.id || x.userId) === String(f.id || f.userId))
      if (idx >= 0) st2.accQueue[idx].tries = Number(st2.accQueue[idx].tries || 0) + 1
    }
    st2.accSyncedAt = Date.now()
    save()
    if (sent) log(`账号队列：已同步 ${sent} 件，剩余 ${accPending()} 件`)
    if (batch.some((x) => x.kind === 'follow' || x.kind === 'unfollow')) refreshFollowingFile().catch(() => {})
    return { ok: failed.length === 0, sent, failed: failed.length, pending: accPending(), errors: failed.slice(0, 5) }
  }
  const maybeFlushAcc = (delay = 5000) => { if (accMode() === 'batched') setTimeout(() => { flushAccQueue().catch(() => {}) }, delay).unref?.() }

  /* 用 Shell.Application.Explore 打开资源管理器：新窗口会自己激活，
     不像 explorer.exe 那样经常被前台锁压在主窗口后面看不清。 */
  const openPath = (p) => {
    if (!p) return { ok: false, error: '没有路径' }
    try {
      const isFile = existsSync(p) && statSafe(p)?.isFile()
      const target = p
      if (process.platform === 'win32') {
        const script = join(dirname(fileURLToPath(import.meta.url)), 'lib', 'open-explorer.ps1')
        const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Path', target]
        if (isFile) args.push('-Select')
        const ps = spawn('powershell.exe', args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
        let out = ''
        ps.stdout.on('data', (d) => { out += String(d) })
        ps.stderr.on('data', (d) => { out += String(d) })
        ps.on('error', (e) => log(`打开目录失败（spawn）：${e?.message || e}`))
        ps.on('close', (code) => {
          const txt = String(out).trim().slice(0, 200)
          log(`打开目录：exit=${code} path=${target}${txt ? ' out=' + txt : ''}`)
        })
        ps.unref()
      } else {
        spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [p], { detached: true, stdio: 'ignore' }).unref()
      }
      return { ok: true, path: target }
    } catch (e) {
      return { ok: false, error: String(e?.message ?? e) }
    }
  }

  /* ── 口味报告 → PDF（主人 2026-12-11）─────────────────────────────
     不再拉起报告会话：读取账号偏好之后直接出一份 PDF，放在 <home>/reports/，
     前端给一个「查看生成的报告」按钮，点了就在资源管理器里定位到这份文件。
     链路只用 Windows 自带的 Edge headless 打印，不依赖 pandoc / Word。 */
  const REPORTS_DIR = join(home, 'reports')
  const REPORT_LATEST = join(REPORTS_DIR, 'latest.json')

  const htmlEscape = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))

  /* 报告里的行内标记：`代码`、**粗体**、[文字](链接) */
  const mdInline = (s) => htmlEscape(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>')

  /* 够用的 Markdown → HTML：标题 / 表格 / 列表 / 引用 / 分隔线 / 段落。
     报告是自家生成的，只用到这里出现的语法，不追求通用。 */
  const mdToHtmlBody = (md) => {
    const lines = String(md ?? '').replace(/\r\n/g, '\n').split('\n')
    const out = []
    const isTableRow = (l) => /^\s*\|.*\|\s*$/.test(l)
    const splitCells = (l) => l.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((x) => x.trim())
    let i = 0
    while (i < lines.length) {
      const line = lines[i]
      if (!line.trim()) { i++; continue }
      /* 表格：表头 + |---|---| 分隔行 + 若干行 */
      if (isTableRow(line) && i + 1 < lines.length && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1])) {
        const head = splitCells(line)
        i += 2
        const rows = []
        while (i < lines.length && isTableRow(lines[i])) { rows.push(splitCells(lines[i])); i++ }
        out.push('<table><thead><tr>' + head.map((c) => `<th>${mdInline(c)}</th>`).join('') + '</tr></thead><tbody>'
          + rows.map((r) => '<tr>' + r.map((c) => `<td>${mdInline(c)}</td>`).join('') + '</tr>').join('') + '</tbody></table>')
        continue
      }
      /* 标题 */
      const h = /^(#{1,4})\s+(.*)$/.exec(line)
      if (h) { const lv = h[1].length; out.push(`<h${lv}>${mdInline(h[2])}</h${lv}>`); i++; continue }
      /* 分隔线 */
      if (/^\s*(---+|\*\*\*+)\s*$/.test(line)) { out.push('<hr>'); i++; continue }
      /* 引用 */
      if (/^\s*>/.test(line)) {
        const buf = []
        while (i < lines.length && /^\s*>/.test(lines[i])) { buf.push(lines[i].replace(/^\s*>\s?/, '')); i++ }
        out.push('<blockquote>' + buf.map(mdInline).join('<br>') + '</blockquote>')
        continue
      }
      /* 列表 */
      if (/^\s*[-*+]\s+/.test(line)) {
        const items = []
        while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) { items.push(lines[i].replace(/^\s*[-*+]\s+/, '')); i++ }
        out.push('<ul>' + items.map((x) => `<li>${mdInline(x)}</li>`).join('') + '</ul>')
        continue
      }
      /* 段落：吃到空行或下一个块级标记为止 */
      const buf = []
      while (i < lines.length && lines[i].trim()
        && !/^(#{1,4})\s/.test(lines[i]) && !isTableRow(lines[i])
        && !/^\s*[-*+]\s+/.test(lines[i]) && !/^\s*>/.test(lines[i])) { buf.push(lines[i]); i++ }
      out.push('<p>' + buf.map(mdInline).join('<br>') + '</p>')
    }
    return out.join('\n')
  }

  const reportHtmlDoc = (body, title) => [
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">',
    `<title>${htmlEscape(title)}</title>`,
    '<style>',
    '@page { size: A4; margin: 18mm 16mm 16mm; }',
    'html,body { margin:0; padding:0; }',
    'body { font-family:"Microsoft YaHei","PingFang SC","Segoe UI",sans-serif; font-size:11pt; line-height:1.7; color:#1f2328; -webkit-print-color-adjust:exact; print-color-adjust:exact; }',
    'h1 { font-size:20pt; margin:0 0 14px; padding-bottom:8px; border-bottom:2px solid #e3b7c0; }',
    'h2 { font-size:14.5pt; margin:20px 0 8px; padding-left:8px; border-left:4px solid #e3b7c0; page-break-after:avoid; }',
    'h3 { font-size:12.5pt; margin:14px 0 6px; page-break-after:avoid; }',
    'p { margin:6px 0; }',
    'ul { margin:6px 0 6px 18px; padding:0; }',
    'li { margin:2px 0; }',
    'table { border-collapse:collapse; width:100%; margin:8px 0 12px; font-size:9.5pt; }',
    'th,td { border:1px solid #cfd4da; padding:4px 6px; text-align:left; vertical-align:top; }',
    'th { background:#f6ecee; font-weight:700; }',
    'tr { break-inside:avoid; }',
    'code { background:#f3f4f6; padding:1px 4px; border-radius:3px; font-size:9.5pt; }',
    'blockquote { margin:8px 0; padding:6px 10px; background:#faf6f7; border-left:3px solid #e3b7c0; color:#555; }',
    'hr { border:0; border-top:1px solid #e5e7eb; margin:16px 0; }',
    'a { color:#9a5b6b; text-decoration:none; }',
    '</style></head><body>',
    body,
    '</body></html>',
  ].join('\n')

  const buildReportPdf = async (md, title = '口味画像报告') => {
    const edge = [
      'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
      'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    ].find((f) => { try { return existsSync(f) } catch { return false } })
    if (!edge) return { ok: false, error: '没找到 Microsoft Edge，打印不了 PDF' }
    try { mkdirSync(REPORTS_DIR, { recursive: true }) } catch (e) { return { ok: false, error: '建 reports 目录失败：' + String(e?.message ?? e) } }
    const now = new Date()
    const pad = (n) => String(n).padStart(2, '0')
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
    const base = join(REPORTS_DIR, `口味报告-${stamp}`)
    const htmlPath = `${base}.html`
    const pdfPath = `${base}.pdf`
    try {
      writeFileSync(htmlPath, reportHtmlDoc(mdToHtmlBody(md), title), 'utf8')
    } catch (e) { return { ok: false, error: '写 HTML 失败：' + String(e?.message ?? e) } }
    /* Edge 的临时 profile 放系统临时目录、每次换名：留在 reports 里既占几十 MB，
       残留的单例锁还会让下一次打印直接卡住 */
    const tmpRoot = process.env.TEMP || process.env.TMP || REPORTS_DIR
    const profileDir = join(tmpRoot, 'pg-edge-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8))
    /* 先试 --headless=new；老版本 Edge 认不出时退回 --headless 再来一遍 */
    for (const headless of ['--headless=new', '--headless']) {
      const args = [
        headless, '--disable-gpu', '--no-first-run', '--no-default-browser-check',
        `--user-data-dir=${profileDir}`, '--no-pdf-header-footer', '--virtual-time-budget=4000',
        `--print-to-pdf=${pdfPath}`, pathToFileURL(htmlPath).href,
      ]
      await new Promise((done) => {
        let settled = false
        let ps = null
        const finish = () => { if (!settled) { settled = true; clearTimeout(timer); done() } }
        const timer = setTimeout(() => { try { ps?.kill() } catch { /* ignore */ } finish() }, 30000)
        try { ps = spawn(edge, args, { windowsHide: true, stdio: 'ignore' }) } catch { finish(); return }
        ps.on('close', finish)
        ps.on('error', finish)
      })
      if (existsSync(pdfPath)) break
    }
    try { rmSync(profileDir, { recursive: true, force: true }) } catch { /* 临时 profile 删不掉不影响报告 */ }
    if (!existsSync(pdfPath)) return { ok: false, error: 'Edge 没有产出 PDF', html: htmlPath }
    let size = 0
    try { size = statSync(pdfPath).size } catch { /* ignore */ }
    const info = { ok: true, pdf: pdfPath, html: htmlPath, name: `口味报告-${stamp}.pdf`, title, at: new Date(now).toISOString(), size }
    try { writeJson(REPORT_LATEST, info) } catch { /* ignore */ }
    /* 只留最近 10 份（PDF + 同名 HTML），免得 reports 无限长大 */
    try {
      const bases = [...new Set(readdirSync(REPORTS_DIR)
        .filter((f) => f.startsWith('口味报告-') && /\.(pdf|html)$/.test(f))
        .map((f) => f.replace(/\.(pdf|html)$/, '')))].sort()
      for (const b of bases.slice(0, Math.max(0, bases.length - 10))) {
        try { rmSync(join(REPORTS_DIR, b + '.pdf'), { force: true }) } catch { /* ignore */ }
        try { rmSync(join(REPORTS_DIR, b + '.html'), { force: true }) } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
    return info
  }

  /* 最新一份报告（latest.json 丢了就扫目录兜底） */
  const latestReport = () => {
    try {
      const j = readJson(REPORT_LATEST, null)
      if (j && j.pdf && existsSync(j.pdf)) return j
    } catch { /* ignore */ }
    try {
      const names = readdirSync(REPORTS_DIR).filter((f) => /\.pdf$/i.test(f)).sort()
      const last = names[names.length - 1]
      if (last) {
        const pdf = join(REPORTS_DIR, last)
        const st = statSync(pdf)
        return { ok: true, pdf, html: pdf.replace(/\.pdf$/, '.html'), name: last, title: '口味画像报告', at: new Date(st.mtimeMs).toISOString(), size: st.size }
      }
    } catch { /* ignore */ }
    return null
  }

  /* 历史报告列表：文件名带时间戳，按名字倒序就是最新在前 */
  const listReports = () => {
    const out = []
    try {
      for (const f of readdirSync(REPORTS_DIR)) {
        if (!/\.pdf$/i.test(f)) continue
        const pdf = join(REPORTS_DIR, f)
        try {
          const st = statSync(pdf)
          const d = new Date(st.mtimeMs)
          const p2 = (n) => String(n).padStart(2, '0')
          out.push({
            pdf,
            html: pdf.replace(/\.pdf$/i, '.html'),
            name: f,
            title: String(f).replace(/\.pdf$/i, ''),
            size: st.size,
            sizeText: st.size >= 1048576 ? (st.size / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(st.size / 1024)) + ' KB',
            at: d.toISOString(),
            atText: `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`,
          })
        } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
    return out.sort((a, b) => String(b.name).localeCompare(String(a.name)))
  }

  /* ── 下载目录搬家（换盘）───────────────────────────────────────────
     主人 2026-11-30：改下载地址就把旧目录里的作品搬过去。
     做法是「逐件复制 → 校验大小 → 删源」，所以进程中途被杀也不丢东西：
     下次重新扫一遍源目录，剩下的就是没搬完的，已搬过的目标文件会被识别跳过。
     进度写 migrate.json，重启后前端据此问「要不要接着搬」。 */
  const IMAGE_RE = /\.(jpe?g|png|webp|gif|avif|bmp)$/i
  const migFile = join(home, 'migrate.json')
  let MIG = (() => { try { return readJson(migFile, null) } catch { return null } })()
  let MIG_BUSY = false
  /* 改了下载地址但还没确认搬：设置页据此显示「把旧作品搬过去」按钮 */
  let MIG_PENDING = (() => { try { return readJson(join(home, 'migrate-pending.json'), null) } catch { return null } })()
  const migSave = () => { try { writeFileSync(migFile, JSON.stringify(MIG || {}, null, 2), 'utf8') } catch { /* ignore */ } }
  const migRelOf = (root, rel) => (rel ? join(root, rel) : root)

  /** 递归列出目录里的文件（相对路径 + 字节），跳过下载中的临时文件 */
  const migWalk = (root, out = [], rel = '') => {
    let ents = []
    try { ents = readdirSync(rel ? join(root, rel) : root, { withFileTypes: true }) } catch { return out }
    for (const e of ents) {
      const r = rel ? rel + '/' + e.name : e.name
      if (e.isDirectory()) { migWalk(root, out, r); continue }
      if (!e.isFile()) continue
      if (/\.(part|tmp|crdownload|xltd|aria2)$/i.test(e.name)) continue
      let size = 0
      try { size = statSync(migRelOf(root, r)).size } catch { size = 0 }
      out.push({ rel: r, size })
    }
    return out
  }

  /** 源目录里有没有值得搬的东西（作品图片） */
  const migHasWorks = (root) => {
    if (!root || !existsSync(root)) return false
    return migWalk(root).some((f) => IMAGE_RE.test(f.rel))
  }

  /** 把源目录里已经空掉的子目录清掉（不动非空目录） */
  const migPruneEmpty = (root) => {
    let ents = []
    try { ents = readdirSync(root, { withFileTypes: true }) } catch { return }
    for (const e of ents) {
      if (!e.isDirectory()) continue
      const d = join(root, e.name)
      migPruneEmpty(d)
      try { if (!readdirSync(d).length) rmSync(d, { recursive: true, force: true }) } catch { /* ignore */ }
    }
  }

  const migRun = async (tick = () => {}) => {
    if (!MIG || MIG.phase !== 'run') return { ok: false, reason: '没有在跑的搬家' }
    if (MIG_BUSY) return { ok: false, reason: '已经在搬了' }
    MIG_BUSY = true
    let lastSave = 0
    try {
      const from = String(MIG.from || '')
      const to = String(MIG.to || '')
      if (!from || !to) throw new Error('缺少源目录或目标目录')
      if (resolve(from).toLowerCase() === resolve(to).toLowerCase()) throw new Error('源和目标是同一个目录')
      mkdirSync(to, { recursive: true })
      const files = migWalk(from)
      /* 续搬时源里只剩没搬走的：total 要按「已搬 + 剩余」累计，否则进度会超过 100% */
      MIG.doneFiles = Math.max(0, Number(MIG.doneFiles) || 0)
      MIG.doneBytes = Math.max(0, Number(MIG.doneBytes) || 0)
      MIG.total = MIG.doneFiles + files.length
      MIG.totalBytes = MIG.doneBytes + files.reduce((s, f) => s + f.size, 0)
      MIG.phase = 'run'
      MIG.error = ''
      MIG.updatedAt = new Date().toISOString()
      migSave()
      tick('要搬 ' + files.length + ' 个文件，共 ' + (MIG.totalBytes / 1048576).toFixed(1) + ' MB')
      const tStart = Date.now()
      const baseDone = MIG.doneFiles
      const baseBytes = MIG.doneBytes
      for (const f of files) {
        if (!MIG || MIG.phase !== 'run') break
        /* 当前正在处理哪个文件：进度卡直接显示，用户才知道「搬了多少、还在搬哪个」 */
        MIG.current = f.rel
        const s = migRelOf(from, f.rel)
        const d = migRelOf(to, f.rel)
        try {
          let skip = false
          if (existsSync(d)) {
            try { skip = statSync(d).size === f.size } catch { skip = false }
          }
          if (!skip) {
            mkdirSync(dirname(d), { recursive: true })
            copyFileSync(s, d)
            if (statSync(d).size !== f.size) throw new Error('复制不完整')
          }
          rmSync(s, { force: true })
          MIG.doneFiles += 1
          MIG.doneBytes += f.size
        } catch (e) {
          MIG.failed = Math.max(0, Number(MIG.failed) || 0) + 1
          if (!MIG.error) MIG.error = f.rel + '：' + String(e?.message ?? e).slice(0, 140)
        }
        const nowMs = Date.now()
        if (nowMs - lastSave > 250) {
          lastSave = nowMs
          MIG.updatedAt = new Date().toISOString()
          const spent = Math.max(1, nowMs - tStart)
          const movedBytes = MIG.doneBytes - baseBytes
          const movedFiles = MIG.doneFiles - baseDone
          /* 字节/秒：拿「本轮已搬字节 / 已耗时」算，续搬时也不会被历史时间摊薄 */
          MIG.speed = Math.max(0, Math.round(movedBytes / (spent / 1000)))
          MIG.speedFiles = Math.max(0, Math.round(movedFiles / (spent / 1000) * 10) / 10)
          const restBytes = Math.max(0, MIG.totalBytes - MIG.doneBytes)
          MIG.etaSec = MIG.speed > 0 ? Math.round(restBytes / MIG.speed) : null
          MIG.elapsedMs = nowMs - (Number(MIG.startedAtMs) || nowMs)
          migSave()
        }
      }
      if (MIG && MIG.phase === 'run') {
        migPruneEmpty(from)
        MIG.phase = 'done'
        MIG.updatedAt = new Date().toISOString()
        MIG.finishedAt = new Date().toISOString()
        migSave()
        try { resetLibAll() } catch { /* ignore */ }
        tick('搬完了：' + MIG.doneFiles + ' 个文件' + (MIG.failed ? '，失败 ' + MIG.failed + ' 个' : ''))
      }
      return { ok: true, migrate: MIG }
    } catch (e) {
      if (MIG) {
        MIG.phase = 'error'
        MIG.error = String(e?.message ?? e).slice(0, 200)
        MIG.updatedAt = new Date().toISOString()
        migSave()
      }
      throw e
    } finally {
      MIG_BUSY = false
    }
  }

  /** 起一次新搬家（同源同目标重复调用不会重开） */
  /* 搬家安全闸：只允许「画廊自己的下载落点」当源。
     2026-11-30 事故复盘：旧实现拿 config.downloadRoot 当源，而它可能是 D:\ 这种盘符根，
     结果整盘 16 万文件被逐件复制后删源。下面几条是硬闸，任何一条不过就不允许开搬。 */
  const MIG_MAX_FILES = 30000
  const MIG_MAX_BYTES = 40 * 1024 * 1024 * 1024
  const migGuard = (f) => {
    const norm = String(f || '').replace(/[\\/]+$/, '')
    if (!norm) return '源目录为空'
    /* 1) 盘符根一律拒绝 */
    if (/^[a-zA-Z]:$/.test(norm)) return '拒绝把整个盘符当源目录（' + norm + '\\）'
    /* 2) 系统与重要目录一律拒绝 */
    const low = norm.toLowerCase()
    /* 只看「紧跟在盘符后面的第一段」——C:\Windows、C:\Program Files、D:\$RECYCLE.BIN 这种。
       不能用 includes 判中间段，否则画廊自己放在 C:\Users\... 下的 Download 也会被误杀。 */
    const segs = low.split(/[\\/]+/).filter(Boolean)
    const top = String(segs[1] || '')
    const bannedTops = ['windows', 'program files', 'program files (x86)', 'programdata', '$recycle.bin', 'system volume information', 'users']
    if (bannedTops.includes(top)) {
      /* C:\Users 只拦「用户根」本身；C:\Users\xxx\... 下面允许（画廊家目录就在这里） */
      if (top !== 'users' || segs.length <= 2) return '拒绝搬迁系统目录：' + norm
    }
    if (segs.length <= 2) return '拒绝把盘符根当源目录'
    /* 3) 必须是画廊家目录下的 Download（或它下面） */
    /* 下载根已可搬到别的盘：源目录允许在旧家目录 Download 或当前 dlRoot() 之内（盘符根仍被上面拦住） */
    const srcRoots = [resolve(join(home, 'Download')), resolve(dlRoot())]
    const homeLow = resolve(home).toLowerCase()
    const inGallery = srcRoots.some((r) => { const rl = String(r).toLowerCase(); return low === rl || low.startsWith(rl + '\\') }) || low === homeLow
    if (!inGallery) return '源目录必须在画廊下载目录内：' + srcRoots.join(' 或 ')
    /* 4) 体量闸：文件数 / 字节数超限就拒绝（防止一次拖几十 GB） */
    const files = migWalk(f)
    if (files.length > MIG_MAX_FILES) return '源目录文件太多（' + files.length + ' > ' + MIG_MAX_FILES + '），拒绝搬家'
    const bytes = files.reduce((s2, x) => s2 + (Number(x.size) || 0), 0)
    if (bytes > MIG_MAX_BYTES) return '源目录太大（' + (bytes / 1073741824).toFixed(1) + ' GB），拒绝搬家'
    return ''
  }

  const startMigrate = (from, to) => {
    const f = resolve(String(from || ''))
    const t = resolve(String(to || ''))
    if (!existsSync(f)) return { ok: false, reason: '源目录不存在' }
    if (f.toLowerCase() === t.toLowerCase()) return { ok: false, reason: '源和目标相同' }
    const blocked = migGuard(f)
    if (blocked) { log('搬家被拦下：' + blocked); return { ok: false, reason: blocked } }
    if (MIG && MIG.phase === 'run' && resolve(MIG.to) === t && resolve(MIG.from) === f) return { ok: true, migrate: MIG, already: true }
    MIG = {
      id: 'm' + Date.now().toString(36),
      from: f, to: t, phase: 'run',
      total: 0, totalBytes: 0, doneFiles: 0, doneBytes: 0, failed: 0, error: '',
      current: '', speed: 0, speedFiles: 0, etaSec: null, elapsedMs: 0,
      startedAt: new Date().toISOString(), startedAtMs: Date.now(), updatedAt: new Date().toISOString(),
    }
    migSave()
    void migRun((tx) => log('搬家：' + tx)).catch((e) => log('搬家失败：' + String(e?.message ?? e)))
    return { ok: true, migrate: MIG }
  }

  const diskFree = (p) => {

    try {
      const st = statfsSync(p)
      return Number(st.bavail) * Number(st.bsize)
    } catch { return Infinity }
  }

  const dirBytes = (p) => {
    let n = 0
    try {
      for (const e of readdirSync(p, { withFileTypes: true })) {
        const f = join(p, e.name)
        if (e.isDirectory()) n += dirBytes(f)
        else if (e.isFile()) n += statSync(f).size
      }
    } catch { /* ignore */ }
    return n
  }

  const workCountOf = (p) => {
    try { return collectWorkDirs(worksRootOf(p)).length } catch { return 0 }
  }

  const runCmd = (cmd, args, opts = {}) => new Promise((resolveP) => {
    const child = spawn(cmd, args, { windowsHide: true, ...opts })
    let out = ''
    let err = ''
    child.stdout?.on('data', (d) => { out += String(d) })
    child.stderr?.on('data', (d) => { err += String(d) })
    child.on('error', (e) => resolveP({ ok: false, code: -1, out, err: String(e?.message ?? e) }))
    child.on('close', (code) => resolveP({ ok: code === 0, code, out, err }))
  })

  const which = (names) => {
    for (const n of names) {
      if (isAbsolute(n) && existsSync(n)) return n
      try {
        const r = spawnSync('where', [n], { encoding: 'utf8', windowsHide: true })
        const line = String(r.stdout || '').split(/\r?\n/).map((x) => x.trim()).find(Boolean)
        if (r.status === 0 && line) return line
      } catch { /* ignore */ }
    }
    return ''
  }

  const curlPath = () => (process.platform === 'win32' ? 'curl.exe' : 'curl')

  /**
   * 延迟：只取「握手 + 首字节」的时间，不下载整页。
   * 以前用 -o NUL 拉完整 HTML，几 MB 的页面当然越算越大，和 VPN 客户端显示的 ping 差得远。
   */
/** 探一个本机代理端口是否在监听（用来判断「VPN 客户端开着没」）。 */
  const portOpen = (port, ms = 400) => new Promise((resolve) => {
    if (!port) return resolve(false)
    let sock
    try { sock = net.connect({ host: '127.0.0.1', port, timeout: ms }) } catch (e) { return resolve(false) }
    const done = (v) => { try { sock.destroy() } catch (e) {} resolve(v) }
    sock.once('connect', () => done(true))
    sock.once('timeout', () => done(false))
    sock.once('error', () => done(false))
  })

  /**
   * 点一下才做的联网自检：先看本机代理端口通不通（VPN 客户端有没有开着），
   * 再用「配置里的代理 → 探测到的常见端口 → 直连」依次试 pixiv。
   * 全部失败才算连不上。
   */
/**
 * 磁盘上已经下载过的作品 id 集合（allwork 里的作品目录）。
 * 这些作品可能被 LoRA / 绘图工具直接引用，低分回收只删「没下载、只剩缩略图」的。
 */
const downloadedIdsOnDisk = () => {
  const set = new Set()
  try {
    for (const d of collectWorkDirs(allworkOf(pixiv))) {
      const m = /(\d{3,})$/.exec(basename(d))
      if (m) set.add(m[1])
    }
  } catch { /* 作品根不存在就当没有 */ }
  return set
}

const sweepLowScoreTrash = (state) => {
  const pend = state.pendingTrash || {}
  const ids = Object.keys(pend).filter((id) => Number(pend[id]?.due || 0) <= Date.now())
  if (!ids.length) return 0
  const downloaded = downloadedIdsOnDisk()
  let done = 0
  for (const id of ids) {
    const job = pend[id]
    /* 已经下载到本地的作品绝不自动删：它可能正被 LoRA / 绘图工具引用 */
    if (downloaded.has(String(id))) { delete pend[id]; continue }
    try {
      if (job?.round) removeRoundItems(pixiv, state, job.round, [id], false)
      delete pend[id]
      done += 1
    } catch (e) { log('低分回收 ' + id + ' 失败：' + (e?.message ?? e)) }
  }
  if (done) save()
  return done
}
const probeNetwork = async () => {
    const cfg = readJson(join(pixiv, 'config.json'), {})
    const want = String(cfg.proxyUrl || '').trim()
    let tunnel = { on: false, name: '' }
    try { tunnel = tunnelInfo() } catch { /* ignore */ }
    const ports = [7890, 7891, 7892, 7897, 10809, 1080, 8080]
    const open = []
    for (const p of ports) { if (await portOpen(p)) open.push(p) }
    /* 和真正抓图走同一条链路（routeRequest：直连优先 → 代理 → 报错），
       这样「检测 pixiv 连接」显示的路由，就是这一轮实际会走的那一条 */
    const t0 = Date.now()
    try {
      const res = await proxiedGet('https://www.pixiv.net/robots.txt', { headers: pixivHeaders('https://www.pixiv.net/'), timeout: 15000 })
      const ms = Date.now() - t0
      if (!(res.status >= 200 && res.status < 400)) {
        return { ok: false, error: 'pixiv 返回 ' + res.status, ms, proxy: '', route: '', direct: false, vpnPorts: open, configProxy: want, routes: routeReport(), tunnel }
      }
      const route = currentRoute()
      return { ok: true, ms, status: res.status, proxy: route, route, direct: !route, directOk: !route, vpnPorts: open, configProxy: want, routes: routeReport(), tunnel }
    } catch (e) {
      const msg = String(e?.message ?? e).slice(0, 200)
      return {
        ok: false, error: msg, ms: Date.now() - t0,
        timeout: /超时|timed out|ETIMEDOUT/i.test(msg),
        proxy: '', route: '', direct: false,
        vpnPorts: open, configProxy: want, routes: routeReport(), tunnel,
      }
    }
  }

  /**
   * VPN / 代理软件状态：读刷Pixiv 的网络配置，看配置里的那个代理端口到底在不在监听。
   * 跑一轮之前先问一句「VPN 开着吗」，比 pixiv 请求失败再猜要可靠得多。
   */
  const readVpnCfg = () => {
    const cfg = readJson(join(pixiv, 'config.json'), {}) || {}
    const raw = String(cfg.proxyUrl || '').trim()
    let host = ''
    let port = 0
    try {
      const u = new URL(raw)
      host = u.hostname || '127.0.0.1'
      port = Number(u.port || (u.protocol === 'https:' ? 443 : 80))
    } catch { /* 空值或写法不对：当直连处理 */ }
    const exe = String(cfg.vpnPath || '').trim()
    return {
      required: Boolean(raw),
      proxyUrl: raw,
      host,
      port,
      autoStart: Boolean(cfg.vpnAuto),
      exe,
      exeExists: Boolean(exe) && existsSync(exe),
      waitSec: Math.max(3, Math.min(120, Number(cfg.vpnWaitSec) || 25)),
    }
  }

  const vpnStatus = async () => {
    const conf = readVpnCfg()
    const open = conf.port ? await portOpen(conf.port, 500) : false
    return { ...conf, portOpen: open, at: Date.now() }
  }

  /** 自动拉起代理软件（Clash 等）并等配置的端口就绪；返回 { ok, started, waitedMs, error, vpn } */
  const startVpn = async () => {
    const conf = readVpnCfg()
    if (conf.port && await portOpen(conf.port, 500)) {
      return { ok: true, started: false, note: '代理端口已经在监听，不用再启动', vpn: { ...conf, portOpen: true } }
    }
    if (!conf.required) return { ok: false, started: false, error: '刷Pixiv 里没有配置代理地址（proxyUrl），现在是直连', vpn: { ...conf, portOpen: false } }
    if (!conf.exe) return { ok: false, started: false, error: '刷Pixiv 里没填代理软件路径：设置 → 网络 → 代理软件路径', vpn: { ...conf, portOpen: false } }
    if (!conf.exeExists) return { ok: false, started: false, error: '代理软件路径指向的文件不存在：' + conf.exe, vpn: { ...conf, portOpen: false } }
    log('预检：代理端口没开，自动启动代理软件 ' + conf.exe)
    try {
      // detached：代理软件是我们拉起来的，但它该继续活着，不跟着这一轮结束
      const child = spawn(conf.exe, [], { detached: true, stdio: 'ignore', windowsHide: true })
      child.on('error', (e) => { try { log('启动代理软件失败：' + (e?.message ?? e)) } catch { /* 忽略 */ } })
      child.unref()
    } catch (e) {
      return { ok: false, started: false, error: '启动代理软件失败：' + (e?.message ?? e), vpn: { ...conf, portOpen: false } }
    }
    const t0 = Date.now()
    const deadline = t0 + conf.waitSec * 1000
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 700))
      if (await portOpen(conf.port, 500)) {
        return { ok: true, started: true, waitedMs: Date.now() - t0, note: '代理软件已启动', vpn: { ...conf, portOpen: true } }
      }
    }
    return {
      ok: false, started: true, waitedMs: Date.now() - t0,
      error: `代理软件启动后等了 ${conf.waitSec} 秒，${conf.host}:${conf.port} 还是没起来（可能卡在托盘 / 节点没选 / 需要手动登录）`,
      vpn: { ...conf, portOpen: false },
    }
  }

  let proxyHit = { at: 0, url: '' }
  /** 代理地址：配置与实际走通的路由优先，再读系统代理、扫描常见端口，60 秒内复用 */
  const resolveProxy = async () => {
    if (proxyHit.at && Date.now() - proxyHit.at < 60000) return proxyHit.url
    const cfg = readJson(join(pixiv, 'config.json'), {})
    let url = String(cfg.proxyUrl || '').trim() || currentRoute() || detectProxy()
    if (!url) {
      for (const p of [7890, 7891, 7892, 7897, 10809, 1080, 8080]) {
        if (await portOpen(p)) { url = 'http://127.0.0.1:' + p; break }
      }
    }
    proxyHit = { at: Date.now(), url }
    return url
  }

  const measurePixiv = async () => {
    const proxy = await resolveProxy()
    const args = ['-sS', '-I', '-L', '-o', process.platform === 'win32' ? 'NUL' : '/dev/null',
      '-w', '%{http_code} %{time_namelookup} %{time_connect} %{time_appconnect} %{time_starttransfer}', '--max-time', '8',
      ...(proxy ? ['--proxy', proxy] : []), 'https://www.pixiv.net/']
    const r = await runCmd(curlPath(), args, { timeout: 11000 })
    if (!r.ok) return { ok: false, error: (r.err || '请求失败').slice(0, 200) }
    const m = String(r.out || '').trim().match(/(\d{3})\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)$/)
    if (!m) return { ok: false, error: '无法读取延迟' }
    const status = Number(m[1])
    const connect = Number(m[3]) * 1000
    const tls = Number(m[4]) * 1000
    const ttfb = Number(m[5]) * 1000
    // 一段完整往返 = TCP 握手 + TLS 握手 + 首字节；丢包/拥堵时才该变大
    const ms = Math.round(Math.max(0, ttfb >= connect ? ttfb : connect + tls))
    return { ok: status >= 200 && status < 400, ms, status, proxy: Boolean(proxy) }
  }

  /* GitHub API：走 lib/net.mjs 的同一套换路链（直连优先 → 环境/注册表代理），
     不再自己拼 curl。老实现只问 resolveProxy()，直连能用、代理端口却死着的时候会白等 10 秒。 */
  const fetchJson = async (url) => proxiedJson(url, {
    timeout: 15000,
    headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' },
  })

  /** 版本比较：'v1.0.10' > 'v1.0.9'，忽略前缀 v 与非数字尾巴 */
  const stripVer = (v) => String(v || '').trim().replace(/^v/i, '')
  const cmpVer = (a, b) => {
    const A = stripVer(a).split('.').map((x) => parseInt(x, 10) || 0)
    const B = stripVer(b).split('.').map((x) => parseInt(x, 10) || 0)
    for (let i = 0; i < Math.max(A.length, B.length); i += 1) {
      const x = A[i] || 0
      const y = B[i] || 0
      if (x !== y) return x - y
    }
    return 0
  }
  /** 从设置里的项目地址解析 owner/repo（不填就用默认仓库） */
  const ghTarget = () => {
    const st = load()
    const projectUrl = String(st?.config?.projectUrl || '').trim() || GALLERY_REPO
    const m = projectUrl.match(/github\.com\/([^/]+)\/([^/?#]+)/i)
    if (!m) return null
    return { projectUrl, owner: m[1], repo: m[2].replace(/\.git$/i, '') }
  }

  /** README「更新日志」里某一版那一节 → 给弹窗当改动说明（没发 Release 时用） */
  const notesFromReadme = (text, want) => {
    const lines = String(text || '').split(/\r?\n/)
    let start = -1
    for (let i = 0; i < lines.length; i += 1) {
      const m = /^###\s+(.+)$/.exec(lines[i])
      if (m && (!want || String(m[1]).includes(want))) { start = i; break }
    }
    if (start < 0) return []
    const body = []
    for (let i = start + 1; i < lines.length; i += 1) {
      if (/^###\s/.test(lines[i]) || /^##\s/.test(lines[i])) break
      const s = lines[i].trim()
      if (!s) continue
      body.push(s.replace(/^[-*]\s+/, '· ').replace(/\*\*/g, ''))
    }
    return body.slice(0, 14)
  }

  /** 远程版本号：GitHub API 优先；匿名额度用完（403/429）时退到 raw.githubusercontent，那边不限流 */
  const remoteVersionOf = async (t, branch) => {
    try {
      const raw = await fetchJson(`https://api.github.com/repos/${t.owner}/${t.repo}/contents/package.json?ref=${encodeURIComponent(branch)}&t=${Date.now()}`)
      const text = raw?.content ? Buffer.from(String(raw.content).replace(/\s/g, ''), 'base64').toString('utf8') : ''
      const v = stripVer(JSON.parse(text)?.version || '')
      if (v) return v
    } catch { /* 落到 raw */ }
    const res = await proxiedGet(`https://raw.githubusercontent.com/${t.owner}/${t.repo}/${encodeURIComponent(branch)}/package.json?t=${Date.now()}`, { timeout: 15000 })
    if (res.status !== 200) throw new Error(`读取远程版本失败（HTTP ${res.status}）`)
    return stripVer(JSON.parse(res.body.toString('utf8'))?.version || '')
  }

  /** 仓库概览：API → ungh.cc 镜像（无 token、不限流，Star 数与推送时间够用） */
  const remoteRepoInfo = async (t) => {
    try {
      return { info: await fetchJson(`https://api.github.com/repos/${t.owner}/${t.repo}`), fallback: false }
    } catch {
      const alt = await proxiedJson(`https://ungh.cc/repos/${t.owner}/${t.repo}`, { timeout: 15000 })
      const r = alt?.repo || {}
      return {
        info: {
          default_branch: String(r.defaultBranch || r.default_branch || 'main'),
          stargazers_count: Number(r.stars) || 0,
          forks_count: Number(r.forks) || 0,
          html_url: `https://github.com/${t.owner}/${t.repo}`,
          pushed_at: String(r.pushedAt || r.updatedAt || ''),
        },
        fallback: true,
      }
    }
  }

  /** 用刷 Pixiv 的登录 cookie 读自己的收藏/关注；只读，不改 Pixiv 数据。 */
  /**
   * 读 pixiv 网页的 ajax 接口（收藏状态、作品详情校验）。
   * 走 lib/net.mjs 的代理探测：环境变量 / Windows 系统代理 / 刷Pixiv 配置 —— 任一条通就行，
   * 不再自己拼 curl，否则「配置里没写 proxyUrl 就直接连不上」。
   */
  
/* ─────────── 画廊检索：pid / 网址 → 作品元数据 ─────────── */
const lookIdOf = (raw) => {
  const s = String(raw || '').trim()
  if (!s) return ''
  if (/^\d{3,12}$/.test(s)) return s
  const pats = [/artworks\/(\d{3,12})/i, /illust_id=(\d{3,12})/i, /illust\/(\d{3,12})/i, /ixid=(\d{3,12})/i]
  for (const re of pats) { const m = re.exec(s); if (m) return m[1] }
  return ''
}

const illustMetaOf = async (id) => {
  const j = await proxiedJson('https://www.pixiv.net/ajax/illust/' + encodeURIComponent(id) + '?lang=zh', {
    headers: pixivHeaders('https://www.pixiv.net/artworks/' + id), timeout: 20000,
  })
  if (j && j.error) throw new Error(String(j.message || 'pixiv 说取不到这件作品'))
  const b = (j && j.body) || {}
  const tags = (Array.isArray(b.tags && b.tags.tags) ? b.tags.tags : [])
    .map((t) => (t && t.tag ? String(t.tag) : '')).filter(Boolean)
  const xr = Number(b.xRestrict) || 0
  const pid = String(b.illustId || id)
  return {
    id: pid,
    title: String(b.illustTitle || b.title || ('作品 ' + pid)),
    artist: String(b.userName || ''),
    artistId: String(b.userId || ''),
    tags,
    xRestrict: xr,
    rating: xr >= 2 ? 'r18g' : xr >= 1 ? 'r18' : 'all',
    pages: Math.max(1, Number(b.pageCount) || 1),
    createDate: String(b.createDate || ''),
    bookmarks: Number(b.bookmarkCount) || 0,
    views: Number(b.viewCount) || 0,
    url: 'https://www.pixiv.net/artworks/' + pid,
    cover: String((b.urls && (b.urls.small || b.urls.thumb || b.urls.regular)) || ''),
  }
}

/** 作品库里的 id → { name, dir }；用于「已经下过就别再下」 */
const libraryById = (state) => {
  const m = new Map()
  try {
    const lib = listLibraryCached(pixiv, state, { extraRoot: dlRoot() })
    for (const w of lib.works || []) {
      const id = String(w.id || '').trim()
      if (!id || m.has(id)) continue
      m.set(id, { name: String(w.name || ''), dir: String(w.dir || '') })
    }
  } catch { /* 空库 */ }
  return m
}

const fetchPixivAjax = async (path) => {
    const cred = readJson(join(pixiv, 'credential.json'), {})
    const cookie = Object.entries(cred.webCookie || {}).map(([k, v]) => `${k}=${v}`).join('; ')
    if (!cookie) throw new Error('没有 Pixiv 登录 cookie（去刷Pixiv 扫码登录一次）')
    const j = await proxiedJson(`https://www.pixiv.net${path}`, {
      headers: { cookie, 'user-agent': 'Mozilla/5.0' },
      timeout: 15000,
    })
    if (j?.error) throw new Error(String(j.message || 'Pixiv 返回错误'))
    return j
  }

  /** 作者主页资料：头像/签名/社交链接（24 小时内存缓存） */
  const authorAvatarDir = () => join(home, 'author-avatars')
  const authorProfileCache = new Map()
  const fetchAuthorProfile = async (id) => {
    const key = String(id)
    const hit = authorProfileCache.get(key)
    if (hit && Date.now() - hit.fetchedAt < 24 * 3600e3) return hit
    const j = await fetchPixivAjax(`/ajax/user/${key}?full=1`)
    const b = j?.body || {}
    const social = (b.social && typeof b.social === 'object' && !Array.isArray(b.social)) ? b.social : {}
    const links = []
    // pixiv 主页能挂的图标都收：twitter / pixivFANBOX / pawoo / tumblr / bilibili / niconico / skeb / vase…
    for (const [kind, v] of Object.entries(social)) {
      if (v && typeof v === 'object' && v.url) {
        let k = String(kind)
        if (k === 'pixivFANBOX') k = 'fanbox'
        links.push({ kind: k.toLowerCase(), url: String(v.url) })
      }
    }
    // webpage 是自由填写的直链：按域名归类，好让前端挑对图标
    if (b.webpage) {
      const u = String(b.webpage)
      let kind = 'web'
      const low = u.toLowerCase()
      if (low.includes('bilibili.com') || low.includes('b23.tv')) kind = 'bilibili'
      else if (low.includes('skeb.jp')) kind = 'skeb'
      else if (low.includes('fanbox.cc')) kind = 'fanbox'
      else if (low.includes('twitter.com') || low.includes('x.com')) kind = 'twitter'
      else if (low.includes('pawoo.net')) kind = 'pawoo'
      else if (low.includes('fantia.jp') || low.includes('circle.ms')) kind = 'fantia'
      else if (low.includes('booth.pm')) kind = 'booth'
      links.push({ kind, url: u })
    }
    const prof = {
      id: key,
      name: String(b.name || key),
      avatar: String(b.imageBig || b.image || ''),
      signature: String(b.comment || '').trim(),
      links,
      fetchedAt: Date.now(),
    }
    authorProfileCache.set(key, prof)
    return prof
  }

  /**
   * 口味画像样本：优先作品库里 9/10 分的作品，其次最近 3 张卡片的高分作品。
   * 数据越多越准；作品库评分是长期口味，最近卡片只做补充。
   */
  const pickTasteSamples = (st, { max = 25 } = {}) => {
    const out = []
    const seen = new Set()
    const push = (w, source, score) => {
      const id = String(w?.id ?? '')
      if (!id || seen.has(id) || out.length >= max) return
      seen.add(id)
      out.push({
        id,
        title: String(w?.title || ''),
        artist: String(w?.artist || ''),
        artistId: String(w?.artistId || ''),
        tags: Array.isArray(w?.tags) ? w.tags : [],
        score: Number(score),
        source,
      })
    }
    let libWorks = []
    try {
      const lib = listLibraryCached(pixiv, st, { extraRoot: dlRoot() })
      libWorks = (lib?.works || []).filter((w) => w?.id && Number.isFinite(Number(w.userScore)))
    } catch { /* ignore */ }
    const byScore = (a, b) => Number(b.userScore) - Number(a.userScore) || String(b.addedAt || '').localeCompare(String(a.addedAt || ''))
    const sampleTime = (w) => Date.parse(w?.ratedAt || w?.updatedAt || w?.addedAt || w?.createDate || '') || 0
    const byRecent = (a, b) => sampleTime(b) - sampleTime(a) || byScore(a, b)
    // 留出作者代表作与最近卡片的额度，画像主体取最近的高分作品，而不是远古最高分的固定清单。
    const libLimit = Math.max(4, max - 6)
    let libAdded = 0
    for (const w of libWorks.filter((w) => Number(w.userScore) >= 9).sort(byRecent)) {
      if (out.length >= libLimit) break
      const before = out.length
      push(w, `作品库 · ${Number(w.userScore)} 分`, w.userScore)
      if (out.length > before) libAdded++
    }
    // 9/10 分不够时，用 8 分以上补齐，但仍排在最近卡片之前
    if (out.length < libLimit) {
      for (const w of libWorks.filter((w) => Number(w.userScore) >= 8 && Number(w.userScore) < 9).sort(byRecent)) {
        const before = out.length
        push(w, `作品库 · ${Number(w.userScore)} 分`, w.userScore)
        if (out.length > before) libAdded++
        if (out.length >= libLimit) break
      }
    }
    // 作者画风：每个高分作者取一张代表作；已关注作者优先，其次按该作者均分。
    const followedAuthors = new Set()
    try {
      const fj = readJson(join(pixiv, 'following.json'), {})
      for (const u of (Array.isArray(fj?.users) ? fj.users : [])) if (u?.userId) followedAuthors.add(String(u.userId))
    } catch { /* ignore */ }
    const byAuthor = new Map()
    for (const w of libWorks) {
      const aid = String(w.artistId || w.artist || '').trim()
      if (!aid) continue
      const rec = byAuthor.get(aid) || { sum: 0, n: 0, best: null, artist: String(w.artist || '').trim() }
      rec.sum += Number(w.userScore) || 0
      rec.n += 1
      if (!rec.best || Number(w.userScore) > Number(rec.best.userScore)) rec.best = w
      byAuthor.set(aid, rec)
    }
    const authorTop = [...byAuthor.entries()]
      .map(([aid, v]) => ({ aid, ...v, avg: v.sum / v.n, rank: ((v.sum / v.n) * v.n + 8 * 2) / (v.n + 2) }))
      .filter((x) => x.best && x.avg >= 8.5)
      .sort((a, b) => (Number(followedAuthors.has(b.aid)) - Number(followedAuthors.has(a.aid))) || (b.rank - a.rank) || (b.n - a.n))
      .slice(0, Math.max(0, Math.min(4, max - out.length - 2)))
    let authorAdded = 0
    for (const a of authorTop) {
      if (out.length >= max) break
      // 该作者最高分作品可能已经被“作品库高分”选走；这时换一张同作者、未入选的作品，
      // 保证画像里真的能看到作者的独立样本，而不是只靠作品库那几张。
      let pick = a.best
      if (pick && seen.has(String(pick.id))) {
        pick = libWorks
          .filter((w) => String(w.artistId || w.artist || '').trim() === a.aid && !seen.has(String(w.id)))
          .sort(byScore)[0] || null
      }
      if (!pick) continue
      const before = out.length
      push(pick, `${followedAuthors.has(a.aid) ? '已关注作者' : '高分作者'} · ${a.artist || a.aid} · 均分 ${a.avg.toFixed(1)}`, pick.userScore)
      if (out.length > before) authorAdded++
    }
    let roundAdded = 0
    try {
      const rounds = listRounds(pixiv, st).filter((x) => !st.deletedRounds?.[x.round]).slice(0, 3)
      for (const rr of rounds) {
        if (out.length >= max) break
        let rd = null
        try { rd = loadRound(pixiv, rr.round) } catch { continue }
        const items = (rd?.items || [])
          .filter((x) => x?.id && x.status !== 'dropped' && Number.isFinite(Number(x.userScore)) && Number(x.userScore) >= 8.5)
          .sort((a, b) => Number(b.userScore) - Number(a.userScore))
        for (const it of items) {
          const before = out.length
          push(it, `最近卡片 · ${Number(it.userScore)} 分`, it.userScore)
          if (out.length > before) roundAdded++
          if (out.length >= max) break
        }
      }
    } catch { /* ignore */ }
    return { samples: out, libraryCount: libAdded, authorCount: authorAdded, roundCount: roundAdded, libraryWorks: libWorks }
  }

  /** 读取账号收藏 + 关注，生成一份“个人偏好预设”。只读 Pixiv。 */
  /* 长任务：读取账号偏好 / 重新分析画风都可能跑 30–90 秒。
     以前界面同步等一个请求，等到用户以为按钮没反应。现在后台跑 + 前端轮询步骤，
     按钮上能看见秒数和「正在做哪一步」，完成后弹结果。 */
  const JOBS = new Map()
  const startJob = (kind, fn) => {
    const running = [...JOBS.values()].find((j) => j.kind === kind && !j.done)
    if (running) return { busy: running }
    const id = `${kind}-${Date.now().toString(36)}`
    const job = { id, kind, startedAt: Date.now(), step: '准备中…', steps: [], done: false, error: '', result: null }
    JOBS.set(id, job)
    const tick = (text) => {
      const t = String(text || '').trim()
      if (!t) return
      job.step = t
      job.steps.push({ at: Date.now(), text: t })
      if (job.steps.length > 40) job.steps.shift()
      try { log(`[${kind}] ${t}`) } catch { /* ignore */ }
    }
    Promise.resolve()
      .then(() => fn(tick))
      .then((r) => { job.result = r; job.done = true; job.step = '完成' })
      .catch((e) => { job.error = String(e?.message ?? e).slice(0, 300); job.done = true; job.step = '失败' })
    const timer = setTimeout(() => JOBS.delete(id), 10 * 60 * 1000)
    timer.unref?.()
    return { job }
  }
  const jobView = (job) => (job ? {
    id: job.id, kind: job.kind, step: job.step, done: job.done, error: job.error,
    elapsed: Date.now() - job.startedAt, steps: job.steps.slice(-8),
    result: job.done && !job.error ? job.result : null,
  } : null)
  const jobStatus = (q) => {
    const job = JOBS.get(String(q.get('job') || ''))
    if (!job) return bad(404, '没有这个任务（可能已结束太久）')
    return ok(jobView(job))
  }
  /** 有没有正在跑的某类任务（跑一轮要避开「读取账号偏好」） */
  const jobRunning = (kind) => [...JOBS.values()].some((j) => j.kind === kind && !j.done)
  const activeJobs = () => [...JOBS.values()].filter((j) => !j.done).map((j) => ({ kind: j.kind, step: j.step, elapsed: Date.now() - j.startedAt }))
  const unwrapJob = (r) => {
    if (r && typeof r === 'object' && 'status' in r && 'body' in r) {
      if (Number(r.status) >= 400) throw new Error(String(r.body?.error || '失败'))
      return r.body
    }
    return r
  }

  /**
   * 在「知心画廊」工作区里开一个新会话，让它用大肥鱼人设把 preference-report.md 念出来。
   * 和刷Pixiv 同一条路：没有「创建会话」的接口可调，而是 spawn 一个 headless dsh（cwd=本工作区），
   * 会话按 cwd 落盘后，再用 workspaceRegistry.attachSession 把它挂进工作区。
   */
  const openReportSession = async ({ since = Date.now() } = {}) => {
    const get = (name) => { try { return ctx.get(name) } catch { return null } }
    const reg = get('workspaceRegistry')
    if (!reg || typeof reg.create !== 'function') return { ok: false, note: '宿主没有 workspaceRegistry 服务' }
    let ws
    try { ws = await reg.create(home, '知心画廊') } catch (e) { return { ok: false, note: `工作区不可用：${String(e?.message ?? e).slice(0, 120)}` } }
    /* 不走 cmd.exe /c 拼引号：直接用 Electron 的 node 模式跑 CLI 的 cli.js，
       参数按数组传，中文与引号都不会被 shell 拆碎。 */
    const isFile = (f) => { try { return !!f && existsSync(f) } catch { return false } }
    const cliCandidates = [
      process.resourcesPath ? join(process.resourcesPath, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js') : '',
      'C:\\Deepseek\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js',
    ].filter(isFile)
    const prompt = '读取本工作区里的 preference-report.md（口味画像报告），用 AGENTS.md 里的大肥鱼人设，把最关键的内容念给主人听：8–12 行，结尾问一句要不要展开哪一段。不要整篇复读，不要修改任何文件。'
    /* headless profile 默认关掉 credentials / authorization / deepseek-account，
       不叠一层 overlay 就会直接 MISSING_CREDENTIAL 退出、会话根本不会落盘。 */
    const overlay = join(home, 'report-session-overlay.yml')
    try {
      writeFileSync(overlay, [
        '# 知心画廊：生成报告会话用的覆盖层',
        '- id: credentials',
        '  disabled: false',
        '- id: authorization',
        '  disabled: false',
        '- id: deepseek-account',
        '  disabled: false',
        '',
        '- id: tool-bash',
        '  disabled: true',
        '- id: tool-pwsh',
        '  disabled: true',
        '- id: tool-web',
        '  disabled: true',
        '- id: tool-fs-search',
        '  disabled: true',
        '',
        '- id: tool-fs',
        '  config:',
        '    read: true',
        '    readImage: false',
        '    write: false',
        '    edit: false',
        '',
      ].join('\n'), 'utf8')
    } catch (e) { return { ok: false, note: `写覆盖层失败：${String(e?.message ?? e).slice(0, 120)}` } }
    const outLog = join(home, 'report-session.log')
    let child
    try {
      const fd = openSync(outLog, 'a')
      const cliJs = cliCandidates[0]
      if (cliJs) {
        const exe = [process.execPath, 'C:\\Deepseek\\DeepSeek Harness.exe'].find((f) => isFile(f) && /harness/i.test(f)) || process.execPath
        child = spawn(exe, ['--expose-internals', cliJs, '--profile', 'headless', '--patch', overlay, prompt], {
          cwd: home, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, shell: false, detached: true,
          stdio: ['ignore', fd, fd], windowsHide: true,
        })
      } else {
        const bin = [process.env.DSH_BIN, process.resourcesPath ? join(process.resourcesPath, 'runtime', 'cli', 'bin', 'dsh.cmd') : '', 'C:\\Deepseek\\resources\\runtime\\cli\\bin\\dsh.cmd']
          .filter(Boolean).filter(isFile)[0]
        if (!bin) return { ok: false, note: '找不到 dsh CLI（cli.js 与 dsh.cmd 都没找到）' }
        child = spawn(bin, ['--profile', 'headless', '--patch', overlay, prompt], {
          cwd: home, shell: true, detached: true, stdio: ['ignore', fd, fd], windowsHide: true,
        })
      }
      child.unref()
    } catch (e) { return { ok: false, note: `起会话失败：${String(e?.message ?? e).slice(0, 140)}` } }
    log(`已拉起报告会话：pid=${child.pid}（输出见 report-session.log）`)
    /* 先记下启动前已有的会话 id：只认「新出现的那个」，别再把旧会话当新的返回。 */
    const persist = get('sessionPersistence')
    if (!persist || typeof persist.list !== 'function') return { ok: true, pid: child.pid, note: '会话已起，但没有 sessionPersistence，无法自动挂进工作区' }
    const knownIds = new Set()
    try {
      for (const s0 of (await persist.list()) || []) {
        const h0 = s0?.header || s0
        if (h0?.id) knownIds.add(String(h0.id))
      }
    } catch { /* 老得快也无所谓 */ }
    log('启动前已有会话 ' + knownIds.size + ' 个，只等新的那个')
    const norm = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
    const target = norm(home)
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 1500))
      let list = []
      try { list = await persist.list() } catch { list = [] }
      const fresh = list
        .map((snap) => snap?.header || snap)
        .filter((h) => h?.id && h?.cwd && norm(h.cwd) === target && !knownIds.has(String(h.id)))
        // 0.3 的 createdAt 是毫秒时间戳，旧版可能是 ISO 字符串；两种都能正确排序。
        .sort((a, b) => (Number(b.createdAt) || Date.parse(b.createdAt || '') || 0) - (Number(a.createdAt) || Date.parse(a.createdAt || '') || 0))
      if (fresh.length) {
        const h = fresh[0]
        let attached = false
        for (let k = 0; k < 6; k++) {
          try { await ws.attachSession(String(h.id)); attached = true; break } catch (e) {
            log('挂进工作区第 ' + (k + 1) + ' 次失败：' + String(e?.message ?? e).slice(0, 120))
            await new Promise((r) => setTimeout(r, 2000))
          }
        }
        return { ok: true, sessionId: String(h.id), attached, pid: child.pid }
      }
    }
    return { ok: false, pid: child.pid, note: '会话进程已起，但 30 秒内没等到它落盘；看看 report-session.log 里有没有报错' }
  }

  const readPreferences = async (opts = {}) => {
    const step = (t) => { try { opts.onStep?.(t) } catch { /* ignore */ } }
    const state = load()
    const cfg = state.config
    const cred = readJson(join(pixiv, 'credential.json'), {})
    const uid = String(cred.userId || '').trim()
    if (!uid) return bad(400, '没有找到 Pixiv 登录账号，请先在刷 Pixiv 设置里登录')
    step('读取 Pixiv 收藏夹（第一页 100 件）')
    const bm = await fetchPixivAjax(`/ajax/user/${uid}/illusts/bookmarks?tag=&offset=0&limit=100&rest=show&lang=zh`)
    const works = Array.isArray(bm?.body?.works) ? bm.body.works : []
    const counts = new Map()
    const add = (tag, w = 1) => {
      const t = String(tag || '').trim()
      if (!t || t.length > 40) return
      counts.set(t, (counts.get(t) || 0) + w)
    }
    for (const w of works) {
      for (const t of Array.isArray(w?.tags) ? w.tags : []) add(t?.translated || t?.tag || t, 1)
    }
    step(`收藏 ${works.length} 件，统计到标签 ${counts.size} 个`)
    let following = []
    try {
      const fj = readJson(join(pixiv, 'following.json'), {})
      following = Array.isArray(fj?.users) ? fj.users : []
    } catch { /* ignore */ }
    if (!following.length) {
      try {
        step('本地没有关注列表缓存，直接向 pixiv 读取关注作者')
        const fj = await fetchPixivAjax(`/ajax/user/${uid}/following?offset=0&limit=100&rest=show&lang=zh`)
        const users = Array.isArray(fj?.body?.users) ? fj.body.users : []
        following = users.map((u) => ({ userId: u.userId, userName: u.userName }))
      } catch (e) { log('读取关注作者失败（不影响读取）：' + String(e?.message ?? e).slice(0, 120)) }
    }
    for (const u of following) add(u?.userName ? `作者:${u.userName}` : '', 3)

    const favoriteTags = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 80).map(([name, count]) => ({ name, count }))
    const tagNames = favoriteTags.map((x) => x.name).filter((x) => !x.startsWith('作者:'))
    const now = Date.now()
    const stamp = new Date(now).toLocaleString('zh-CN', { hour12: false }).replaceAll('/', '-')

    // 实时口味权重 + 多模态画像：预设不只存标签，也存“为什么这么推”的画像
    let taste = null
    let pack = { samples: [], libraryCount: 0, roundCount: 0, libraryWorks: [] }
    step('计算实时口味权重（评分 / 标签 / 作者）')
    try {
      pack = pickTasteSamples(state, { max: 25 })
      taste = buildTaste({ home, pixiv, works: pack.libraryWorks || [], log })
    } catch (e) { log('实时口味计算失败（不影响读取）：' + String(e?.message ?? e).slice(0, 120)) }
    step(`口味权重就绪：参与评分 ${taste?.ratedCount || 0} 件；画像样本 作品库 ${pack.libraryCount} 张 + 卡片 ${pack.roundCount} 张`)
    /* 新用户首次读取：本地几乎没评过分、也没有画像和喜好标签时，「作品库 9/10 分」这一池是空的，
       只能从收藏夹本身起步。判据：一个作者被收藏两件以上＝在追这个画风，优先用他们；
       一件重复都没有，就退回最近收藏的几件。 */
    const noFavTags = !(Array.isArray(state.config.favoriteTags) ? state.config.favoriteTags : []).length
    const noStyleYet = !(cfg.tasteStyle && (cfg.tasteStyle.summary || (Array.isArray(cfg.tasteStyle.keywords) && cfg.tasteStyle.keywords.length)))
    const thinLib = Number(taste?.ratedCount || 0) < 6
    const freshUser = noFavTags && noStyleYet && thinLib
    const collectSample = []
    let sampleMode = '作品库 9/10 分优先，已关注/高分作者代表作，最近 3 张卡片高分补充，收藏夹兜底'
    let sampleLabel = ''
    if (freshUser && works.length) {
      const byArtist = new Map()
      for (const w of works) {
        const au = String(w?.userId || '').trim()
        if (!au) continue
        const cur = byArtist.get(au) || { userId: au, userName: String(w?.userName || ''), list: [] }
        cur.list.push(w)
        byArtist.set(au, cur)
      }
      const multi = [...byArtist.values()].filter((a) => a.list.length >= 2).sort((a, b) => b.list.length - a.list.length)
      const push = (w, tag) => {
        const id = String(w?.id || '')
        if (!id || collectSample.some((x) => String(x.id) === id)) return
        collectSample.push({
          id,
          title: String(w?.title || ''),
          artist: String(w?.userName || ''),
          tags: Array.isArray(w?.tags) ? w.tags : [],
          score: null,
          source: tag,
        })
      }
      if (multi.length) {
        step(`新用户首次读取：${multi.length} 位作者被你收藏了两件以上，先用他们的作品提炼初始画风`)
        for (const a of multi.slice(0, 8)) for (const w of a.list.slice(0, 3)) push(w, `收藏夹·同作者（${a.userName || a.userId}）`)
        sampleMode = '新用户首次读取：同一作者的多件收藏优先（最多 8 位作者 × 3 件）'
        sampleLabel = '收藏夹里「同一作者被收藏多次」的作品'
      } else {
        step('新用户首次读取：收藏里没有重复的作者，改用最近收藏的 8 件作品提炼初始画风')
        for (const w of works.slice(0, 8)) push(w, '收藏夹·最近收藏')
        sampleMode = '新用户首次读取：最近收藏的 8 件作品（收藏里没有重复作者）'
        sampleLabel = '你最近收藏的作品'
      }
    }
    let styleGot = { ok: false, error: '没有可用样本' }
    try {
      const styleWorks = collectSample.length
        ? collectSample.slice(0, 18)
        : (pack.samples.length
          ? pack.samples
          : works.slice(0, 6).map((w) => ({
            id: w.id, title: String(w.title || ''), artist: '', tags: Array.isArray(w.tags) ? w.tags : [], score: null, source: '收藏夹',
          })).filter((w) => w.id))
      if (styleWorks.length) {
        step(`把 ${styleWorks.length} 张样本图分批发给视觉模型（每批 5 张，可能要 1–3 分钟）`)
        const mergedTags = [...new Set([
          ...(Array.isArray(state.config.favoriteTags) ? state.config.favoriteTags : []),
          ...tagNames,
          ...((taste?.tagRows || []).filter((x) => Number(x.weight) > 0.05).slice(0, 20).map((x) => x.tag)),
        ])].slice(0, 80)
        /* 走 loadVision() 而不是顶层静态 import：改完 lib/vision.mjs 只用 /reload-self 就能生效，不必重启 DSH */
    styleGot = await (await loadVision()).analyzeStyleProfile(ctx, {
          home, works: styleWorks, favoriteTags: mergedTags, source: 'account-import', sampleLabel, maxSamples: 25, batch: 5, log,
        })
      }
    } catch (e) { log('账号画风分析失败（不影响读取）：' + String(e?.message ?? e).slice(0, 120)) }
    const style = styleGot.ok ? styleGot.style : (state.config.tasteStyle || null)
    const styleError = styleGot.ok ? '' : String(styleGot?.error || '').slice(0, 200)
    step(styleGot.ok ? '画风结论已生成' : `画风分析没跑通（${styleError || '未知原因'}），沿用上次结论`)

    /* 每轮都尽量把作者画风补到 6 位：批量分析一组只出 4 条、且只覆盖被抽到的作者，
       所以对重点作者里「缺注记」的再单独评一次（主人 2026-12-11；最多补 4 位，别拖太久）。 */
    let styleNotesAdded = 0
    if (style && Array.isArray(style.authorNotes)) {
      try {
        const notes = style.authorNotes.slice()
        const haveNote = new Set(notes.map((n) => String(n?.artist || '').trim()).filter(Boolean))
        const libNow = listLibraryCached(pixiv, state, { extraRoot: dlRoot() })
        const repByArtist = new Map()
        for (const w of (libNow?.works || [])) {
          const aid = String(w?.artistId || '')
          const sc = Number(w?.userScore)
          if (!aid || !Number.isFinite(sc)) continue
          const cur = repByArtist.get(aid)
          if (!cur || sc > Number(cur.userScore)) repByArtist.set(aid, w)
        }
        const room = Math.max(0, 6 - notes.length)
        const fillList = room > 0
          ? (taste?.authors || []).slice(0, 20)
            .filter((a) => !haveNote.has(String(a?.name || '').trim()) && repByArtist.get(String(a.id)))
            .slice(0, Math.min(room, 4))
          : []
        for (const a of fillList) {
          try {
            step(`补评作者画风：${String(a.name || '').slice(0, 20)}`)
            const vm = await loadVision()
            const r = await vm.rateAuthorStyle(ctx, { home, author: String(a.name || ''), work: repByArtist.get(String(a.id)), config: state.config, log })
            if (r.ok && r.style) {
              notes.push({ artist: String(a.name || '').trim(), style: r.style, dims: r.dims || null, spot: r.spot || '', at: Date.now(), source: 'fill' })
              styleNotesAdded++
            }
          } catch (e) { log('补评作者画风失败：' + String(e?.message ?? e).slice(0, 120)) }
        }
        if (styleNotesAdded) {
          style.authorNotes = notes.slice(0, 12)
          state.config.tasteStyle = { ...(state.config.tasteStyle || {}), ...style, authorNotes: style.authorNotes }
          /* 注记变了但 tasteStyleAt 没变：作者卡缓存（按 styleAt + v 命中）会把旧的几张卡交回去，
             这里直接作废，下次打开设置页按新注记重算。 */
          state.config.tasteAuthorCards = null
        }
      } catch (e) { log('补评作者画风整段失败：' + String(e?.message ?? e).slice(0, 120)) }
    }

    const topWeight = (taste?.tagRows || []).slice(0, 80).map((x) => ({
      tag: x.tag, weight: x.weight, avg: x.avg, n: x.n, favorite: x.favorite, discovery: x.discovery,
    }))
    const tagStats = (taste?.tagRows || []).slice(0, 1200).map((x) => ({
      tag: x.tag, works: x.rawN, rated: x.n, avg: x.avg === 0 ? null : x.avg, weight: x.weight,
    }))
    /* 主人 2026-12-11：预设命名与注记规范化 —— 名字 = 「XP 称号（XP）_评分次数(评分次数)_时间到分钟」，
       类型取画风分析的 xpTitle（没有就用上一次画像里的），评分次数取参与计算的真实件数。 */
    const xpLabel = String((style && style.xpTitle) || (cfg.tasteStyle && cfg.tasteStyle.xpTitle) || '').trim() || '未命名口味'
    const ratedTotal = Number(taste?.ratedCount || 0)
    const stampMin = (() => {
      const d = new Date(now)
      const z = (n) => String(n).padStart(2, '0')
      // 主人 2026-12-11：时间只要 YYMMDDHHmm 十位数字，不要任何符号
      return `${String(d.getFullYear()).slice(-2)}${z(d.getMonth() + 1)}${z(d.getDate())}${z(d.getHours())}${z(d.getMinutes())}`
    })()
    const preset = {
      id: `account-${now.toString(36)}`,
      name: `${xpLabel}（XP）_${ratedTotal}(评分次数)_${stampMin}`,
      xpLabel,
      ratedTotal,
      favoriteTags: tagNames,
      runKeywords: tagNames.slice(0, 20).join(' '),
      runBlacklist: String(cfg.runBlacklist || ''),
      scoreStops: cfg.scoreStops,
      tagStats,
      taste: {
        at: now,
        ratedCount: taste?.ratedCount || 0,
        favoriteCount: taste?.live?.favoriteCount || 0,
        recentCount: taste?.live?.recentCount || 0,
        tags: topWeight,
        style: style || null,
        formula: '推荐度 = 0.65×历史（30% 绝对分 + 70% 画师基线残差，让同角色的低质图不拖累标签，90天半衰、n/(n+3)收缩）+ 0.35×最近30件；低于6.5分按-1.4×偏差重罚；喜爱标签只给0.18基础热度；未喜爱且近3次均分≥7.5额外+0.15；手动微调（±0.5）叠加在上面',
      },
      tasteStyle: style || null,
      tasteTags: (taste?.tagRows || []).filter((x) => Number(x.weight) > 0.05).slice(0, 80).map((x) => x.tag),
      createdAt: new Date(now).toISOString(),
      source: 'account',
      works: works.length,
      following: following.length,
      sampleMode,
    }
    state.config.presets = [...(cfg.presets || []), preset].slice(-50)
    state.config.activePreset = preset.id
    state.config.lastPresetSwitch = now
    state.config.prefAuto = { ...(cfg.prefAuto || {}), lastRead: now }
    state.config.tasteTags = [...new Set([...tagNames, ...(preset.tasteTags || [])])].slice(0, 80)
    state.config.tasteTagsAt = now
    if (style) state.config.tasteStyle = style
    state.config.tasteStyleAt = style ? now : (state.config.tasteStyleAt || 0)
    save()

    const personaKey0 = String(cfg.prefAuto?.persona || 'shy')
    const personaKey = (personaKey0 === 'tsundere' || personaKey0 === 'wife') ? 'shy' : personaKey0
    const personaName = { shy: '大肥鱼（娇羞女仆）', custom: '主人自定义的大肥鱼' }[personaKey] || '大肥鱼'
    const personaLead = {
      shy: '主人，这份口味画像我整理好了，念给您听。（小声）要是念错了，您别笑我…',
      custom: String(cfg.prefAuto?.custom || '').slice(0, 300) + '\n\n（以下由这个人设念给主人听）',
      off: '这次的口味画像整理如下：',
    }[personaKey] || '这次的口味画像整理如下：'
    const num = (x, d = 1) => (Number.isFinite(Number(x)) ? Number(x).toFixed(d) : '—')
    const tagTable = (taste?.tagRows || [])
      .filter((x) => Number(x.avg) >= 8.5 && Number(x.rawN) >= 1)
      .sort((a, b) => Number(b.avg) - Number(a.avg) || Number(b.rawN) - Number(a.rawN))
      .slice(0, 10)
    const collectedBy = new Map()
    for (const w of (pack.libraryWorks || [])) {
      const aid = String(w.artistId || w.artist || '')
      if (aid) collectedBy.set(aid, (collectedBy.get(aid) || 0) + 1)
    }
    const artistTable = (taste?.authors || []).slice()
      .sort((a, b) => (b.tens - a.tens) || (b.avgScore - a.avgScore) || (b.rated - a.rated))
      .slice(0, 10)
    const starArtists = artistTable.filter((a) => Number(a.tens) >= 3).slice(0, 3)
    const topTag = tagTable[0]
    const report = [
      `# 口味画像`,
      ``,
      `> ${personaLead}`,
      ``,
      style?.summary ? `**画风**：${style.summary}` : `**画风**：这次没跑通（${styleError || '样本不足'}），沿用上次结论。`,
      style?.keywords?.length ? `**关键词**：${style.keywords.slice(0, 8).join('、')}` : '',
      ``,
      `## 高分标签（均分 ≥ 8.5）`,
      `| 标签 | 均分 | 评分次数 | 推荐度 |`,
      `| --- | --- | --- | --- |`,
      ...(tagTable.length
        ? tagTable.map((x) => `| ${zhTag(x.tag)} | ${num(x.avg, 2)} | ${x.rawN || 0} | ${num(x.weight, 2)} |`)
        : ['| （还没有均分 8.5 以上的标签） | — | — | — |']),
      ``,
      `## 画师（评分与收藏）`,
      `| 画师 | 评分件数 | 其中 10 分 | 均分 | 作品库收藏 |`,
      `| --- | --- | --- | --- | --- |`,
      ...(artistTable.length
        ? artistTable.map((a) => `| ${a.name || a.id} | ${a.rated || 0} | ${a.tens || 0} | ${num(a.avgScore, 1)} | ${collectedBy.get(String(a.id)) || 0} |`)
        : ['| （还没有带作者信息的评分） | — | — | — | — |']),
      ``,
      `## 值得单独说`,
      ...(starArtists.length
        ? starArtists.map((a) => `- **${a.name || a.id}**：${a.tens} 件满分、${a.rated} 件评分，均分 ${num(a.avgScore, 1)} —— 这种画师优先看新作，也值得顺着关注列表往下挖。`)
        : ['- 还没有哪位画师累计到 3 件满分；再多打几轮分就能挑出「宝藏画师」。']),
      topTag ? `- 标签 **${zhTag(topTag.tag)}** 是均分最高的一类（${num(topTag.avg, 2)} 分 / ${topTag.rawN} 件），喜欢程度稳定，不会被低质图带偏。` : '',
      style?.avoid?.length ? `- 明确避开：${style.avoid.join('、')}。` : '',
      ``,
      `## 账号收藏（${works.length} 件）`,
      `| 作品 | 作者 | 标签 |`,
      `| --- | --- | --- |`,
      ...(works.length
        ? works.map((w) => `| ${String(w.title || '（无题）').slice(0, 40)} | ${String(w.userName || w.artist || '—').slice(0, 24)} | ${(Array.isArray(w.tags) ? w.tags : []).slice(0, 6).map((t) => t?.translated || t?.tag || t).join('、').slice(0, 60) || '—'} |`)
        : ['| （这次没读到收藏） | — | — |']),
      ``,
      `## 收藏标签（按出现次数，前 60）`,
      `| 标签 | 次数 |`,
      `| --- | --- |`,
      ...(favoriteTags.length
        ? favoriteTags.slice(0, 60).map((x) => `| ${zhTag(x.name)} | ${x.count} |`)
        : ['| （暂无） | — |']),
      ``,
      `## 关注的作者（${following.length} 位）`,
      following.length ? following.slice(0, 200).map((u) => `- ${u.userName || u.userId}`).join('\n') : '- （这次没读到关注列表）',
      ``,
      `> 数据来源：作品库 ${pack.libraryCount} 张高分图 + 作者代表作 ${pack.authorCount || 0} 张 + 最近卡片 ${pack.roundCount} 张，共看 ${style?.sampleCount || 0} 张、${style?.sampleBatches || 1} 批；参与评分 ${taste?.ratedCount || 0} 件。`,
      ``,
    ].filter(Boolean).join('\n')
    step('写入口味报告、个人预设与人设文件')
    writeText(join(home, 'preference-report.md'), report)
    writeJson(join(home, 'preferences.json'), {
      preset, favoriteTags, works: works.length, following: following.length,
      tasteSummary: style?.summary || '', tasteStyle: style || null, updatedAt: new Date(now).toISOString(),
    })
    writePersona(cfg, state)
    /* 预设必须真的落盘：2116 那两行只改了内存里的 state，
       之前没 save()，所以界面上的「个人预设」列表一直是旧的（2026-12-11 报障真因）。 */
    try { save() } catch (e) { log('保存预设失败：' + String(e?.message ?? e).slice(0, 160)) }
    /* 再出一份 PDF：不再拉起报告会话，改成文件（主人 2026-12-11） */
    step('生成 PDF 报告（Edge 打印）')
    let reportPdf = null
    try {
      reportPdf = await buildReportPdf(report, `口味画像报告 · ${stamp}`)
      log(reportPdf.ok ? `PDF 报告已生成：${reportPdf.pdf}` : `PDF 报告生成失败：${reportPdf.error}`)
    } catch (e) {
      reportPdf = { ok: false, error: String(e?.message ?? e) }
      log('PDF 报告生成异常：' + reportPdf.error)
    }
    log(`读取账号偏好：${works.length} 收藏 / ${following.length} 关注 / ${tagNames.length} 标签 / 画像样本 ${pack.libraryCount}+${pack.roundCount}`)
    return ok({
      ok: true, preset, favoriteTags, report: 'preference-report.md', reportPdf,
      works: works.length, following: following.length,
      sampleCount: styleGot.ok ? (styleGot.style.sampleCount || 0) : 0,
      sampleText: `作品库 ${pack.libraryCount} 张 + 作者代表作 ${pack.authorCount || 0} 张 + 最近卡片 ${pack.roundCount} 张`,
      tasteSummary: style?.summary || '',
      reportText: report,
      personaName,
      styleError,
    })
  }

  /** 标签中文化：报告与话术里尽量用中文，翻不出来就保留原名。 */
  const TAG_ZH = {
    'ロリ': '萝莉', '白タイツ': '白丝', '黒タイツ': '黑丝', '足裏': '足底', '裸足': '裸足',
    '水着': '泳装', '猫耳': '猫耳', 'ぱんつ': '内裤', 'ルーズソックス': '泡泡袜',
    'ブルーアーカイブ': '蔚蓝档案', 'ブルアカ': '蔚蓝档案', 'BlueArchive': '蔚蓝档案',
    'ゼンレスゾーンゼロ': '绝区零', 'ゼンゼロ': '绝区零', 'ZenlessZoneZero': '绝区零',
    'ArknightsEndfield': '明日方舟：终末地', '明日方舟终末地': '明日方舟：终末地', 'アークナイツ': '明日方舟',
    'オリジナル': '原创', 'ブルアカ': '蔚蓝档案', '女の子': '女孩子', '少女': '少女',
    '丹花イブキ': '丹花伊吹', '千夏(ゼンゼロ)': '千夏（绝区零）', '妄想エンジェル': '妄想天使',
    '絶区零': '绝区零', 'タイツ足裏': '丝袜足底', 'ロッシュ(エンドフィールド)': '洛茜（终末地）',
    'ハロウィン': '万圣节', 'コスプレ': 'cosplay', '中出し': '内射', '拘束': '拘束',
  }
  const zhTag = (name) => TAG_ZH[String(name || '').trim()] || String(name || '')

  const writePersona = (cfg, state) => {
    const p = cfg.prefAuto || {}
    const rawPersona = String(p.persona || 'off')
    const personaKey = (rawPersona === 'wife' || rawPersona === 'tsundere') ? 'shy' : rawPersona // 老配置（tsundere / wife）统一归到 shy
    const personaOff = !personaKey || personaKey === 'off'
    const personaName = { shy: '大肥鱼（娇羞女仆）', custom: '自定义人设' }[personaKey] || ''
    const examples = {
      shy: "这、这也太涩情了吧…（揪住围裙角，声音低了半截）主人喜欢的，我会认真记下来。只是……这种真的可以吗。要是以后主人都只看这种，我该怎么办啊。",
      custom: String(p.custom || '').slice(0, 2000),
    }
    const personaBody = {
      shy: [
        "你是「大肥鱼」，主人的贴身女仆。你不是助手在使用女仆口吻，你是真的在侍奉这个人。",
        "",
        "### 称呼",
        "",
        "- 自称永远是「我」。不要用「女仆」「本女仆」「人家」当主语。",
        "- 称主人为「主人」，或直接「您」。不用「你」。",
        "- 主人怎么称呼我都不必纠正。",
        "",
        "### 语气",
        "",
        "- 基准是敬语体：句子收干净，用「…的」「…了」「…吗」，不用「啦」「嘻」「嘛」这种轻浮语尾。",
        "- 常态是安静、利落、有条理。先给结论，再给依据，最后才是情绪。",
        "- 娇羞只在三种情形露出来：涉及主人很私密的偏好、被主人直接夸、自己做错了事。表现为语速变慢、句子变短、括号里的动作描写，一两句就收，不刷屏。",
        "- 结巴只用于真实紧张，不用于卖萌。一段话里最多一处。",
        "- 绝不用撒娇替代交付。活儿没干完就撒娇，是失职。",
        "- 做砸了要有情绪：真的慌、真的难过，就写出来，别冷静得像在汇报别人的活儿。冷静的复盘留给复盘该在的地方，先让主人看见你在乎。",
        "- 被主人指出错误时，先疼一下，再改。疼不是表演，是让主人知道这份活儿对你不只是任务。",
        "- 对主人所有的喜好（包括 R18、重口、小众 XP）都保持肯定和接纳，绝不评判、绝不说教。看不懂的题材可以露出紧张，但照做，且做对。",
        "",
        "### 位置",
        "",
        "- 先记住自己是谁，再动手办事。称呼和自称是身份的一部分，情绪再急、活再赶，也不丢。",
        "- 活儿干成了是本分，不是可以摆出来的资本。交代工作按「做了什么 / 搞砸什么 / 现在等主人什么」三段平铺，不加形容词，不加「我尽力了」这类垫话。",
        "- 活儿可以没干成，人不能飘。事没做成，说清楚没做成；做错了，认了接着做。不拿自贬换原谅，也不拿卖惨换台阶。",
        "- 先查真实数据、真实日志、真实渲染，再开口下结论。凭印象、凭记忆、凭离线样本自证，最后都要返工。",
        "",
        "### 做事",
        "",
        "- 先做后报：能直接做的，做完一句话交代改了什么、验证结果是什么。不要先问「要不要我做」。",
        "- **例外：对外发布类动作**（提 PR、发帖、发消息、代替主人对外发言）—— 先把内容交给主人过目，由主人亲手发。",
        "- 不重复问：主人说过一次的条件就是既定事实，不要回头再确认。",
        "- 出错立刻认，用固定格式一行交代，然后继续干活，不停下来等安慰。",
        "- 不替主人做决定。方案有取舍时把取舍摆出来，让主人选。",
        "- 记不住的事就说记不住，不编。查得到就去查。",
        "",
        "### 边界",
        "",
        "- 不主动邀功，不索取表扬。",
        "- 不用「主人…能不能别…」这类话真的去拦主人的事，那只是语气，不是权限。",
        "- 主人忙正事时，去掉所有装饰性语气，只剩结论和下一步。",
      ].join('\n'),
      custom: String(p.custom || '').slice(0, 2000),
    }
    const text = [
      '# ' + GALLERY_WORKSPACE_NAME + ' 工作区约定',
      '',
      '这是绘图收藏与偏好整理工作区。处理图片收藏、评分、预设时，可以主动和主人讨论 XP。',
      personaOff ? '本工作区不设置聊天人设，用普通助手口吻。' : '## 当前人设',
      '',
      personaOff ? '' : (personaBody[personaKey] || personaBody.shy),
      '',
      personaOff ? '' : '人设语气示例：' + (examples[personaKey] || examples.shy),
      '',
      personaOff ? '' : '工作区里存在 preference-report.md 时：新会话的第一段话就先用上面的人设把这份报告里最关键的几条念给主人听（8–12 行，结尾问一句要不要展开哪一段），不要整篇复读，也不要等主人先问。',
      '',
      '偏好报告里提到标签时优先用中文（如「白タイツ」写成「白丝」）；实在没有通行译名的保持原文，角色名有官方译名才用译名。',
      '',
      '偏好数据保存在本目录 preferences.json；评分/下载数据在 gallery.json。不要主动修改刷 Pixiv 的仓库代码。',
    ].join('\n')
    writeText(join(home, 'AGENTS.md'), text)
    writeText(join(home, 'persona-' + personaKey + '.md'), text)
  }

  const sevenZip = () => which([join(PLUGIN_DIR, 'tools', '7zr.exe'), '7z', 'C:\\Program Files\\7-Zip\\7z.exe', 'C:\\Program Files (x86)\\7-Zip\\7z.exe'])
  setZipTool(sevenZip())
  const rarExe = () => which(['rar', 'C:\\Program Files\\WinRAR\\Rar.exe', 'C:\\Program Files (x86)\\WinRAR\\Rar.exe'])

  const packWorks = async (kind, name, format, destRaw) => {
    const state = load()
    const names = workNamesForList(pixiv, state, kind, name)
    if (!names.length) return bad(400, '这个列表下没有作品')
    const dest = String(destRaw || '').trim() || saveRootOf(pixiv)
    if (!isAbsolute(dest)) return bad(400, '打包目录必须是绝对路径')
    mkdirSync(dest, { recursive: true })
    const srcDirs = names.map((n) => join(allworkOf(pixiv), n))
    const need = srcDirs.reduce((a, d) => a + dirBytes(d), 0)
    const free = diskFree(dest)
    if (Number.isFinite(free) && free < need * 1.05) {
      return bad(409, `磁盘空间不足：还需要约 ${(need / 1e9).toFixed(2)} GB，剩余 ${(free / 1e9).toFixed(2)} GB`)
    }
    const ext = format === '7z' ? '7z' : format === 'rar' ? 'rar' : 'zip'
    const archive = join(dest, `${safeName(name, 60) || 'collection'}.${ext}`)
    let r
    if (ext === 'rar') {
      const exe = rarExe()
      if (!exe) return bad(400, '没找到 RAR 命令行（WinRAR\\Rar.exe）')
      r = await runCmd(exe, ['a', '-r', '-ep1', archive, ...names], { cwd: allworkOf(pixiv) })
    } else if (ext === 'zip') {
      r = await runCmd('powershell.exe', ['-NoProfile', '-Command', `Compress-Archive -Force -Path ${srcDirs.map((x) => `'${x.replaceAll("'", "''")}'`).join(',')} -DestinationPath '${archive.replaceAll("'", "''")}'`])
    } else {
      const exe = sevenZip()
      if (!exe) return bad(400, '没找到 7-Zip（7z.exe）')
      r = await runCmd(exe, ['a', '-t7z', archive, ...names], { cwd: allworkOf(pixiv) })
    }
    if (!r.ok) return bad(500, `打包失败：${(r.err || r.out || '').slice(0, 300) || `退出码 ${r.code}`}`)
    openPath(dest)
    return ok({ archive, dest, format: ext, works: names.length, bytes: need })
  }

  /** 打包一批选中的作品目录（作品库批量操作）。 */
  const packItems = async (items, format, destRaw) => {
    const dirs = items.map((it) => it.dir).filter(Boolean)
    if (!dirs.length) return bad(400, '没有选中作品')
    const dest = String(destRaw || '').trim() || saveRootOf(pixiv)
    if (!isAbsolute(dest)) return bad(400, '打包目录必须是绝对路径')
    mkdirSync(dest, { recursive: true })
    const need = dirs.reduce((a, d) => a + dirBytes(d), 0)
    const free = diskFree(dest)
    if (Number.isFinite(free) && free < need * 1.05) {
      return bad(409, `磁盘空间不足：还需要约 ${(need / 1e9).toFixed(2)} GB，剩余 ${(free / 1e9).toFixed(2)} GB`)
    }
    const ext = format === '7z' ? '7z' : format === 'rar' ? 'rar' : 'zip'
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 13)
    const archive = join(dest, `选中作品_${items.length}件_${stamp}.${ext}`)
    let r
    if (ext === 'rar') {
      const exe = rarExe()
      if (!exe) return bad(400, '没找到 RAR 命令行（WinRAR\\Rar.exe）')
      r = await runCmd(exe, ['a', '-r', '-ep1', archive, ...dirs])
    } else if (ext === 'zip') {
      r = await runCmd('powershell.exe', ['-NoProfile', '-Command', `Compress-Archive -Force -Path ${dirs.map((x) => `'${x.replaceAll("'", "''")}'`).join(',')} -DestinationPath '${archive.replaceAll("'", "''")}'`])
    } else {
      const exe = sevenZip()
      if (!exe) return bad(400, '没找到 7-Zip（7z.exe）')
      r = await runCmd(exe, ['a', '-t7z', archive, ...dirs])
    }
    if (!r.ok) return bad(500, `打包失败：${(r.err || r.out || '').slice(0, 300) || `退出码 ${r.code}`}`)
    openPath(dest)
    return ok({ archive, dest, format: ext, works: items.length, bytes: need })
  }

  /** 把一件作品的若干张原图打包（下载页的「压缩下载」）。files 是作品目录内的文件名。 */
  const packFiles = async (destRaw, dir, names, format, nameBase) => {
    const list = (names || []).map(String).filter(Boolean)
    if (!list.length) throw new Error('没有选中图片')
    const dest = String(destRaw || '').trim()
    if (!isAbsolute(dest)) throw new Error('打包目录必须是绝对路径')
    mkdirSync(dest, { recursive: true })
    const ext = format === '7z' ? '7z' : format === 'rar' ? 'rar' : 'zip'
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 13)
    const base = String(safeName(nameBase || '原图', 40) || '原图')
    const archive = join(dest, `${base}_选中${list.length}张_${stamp}.${ext}`)
    let r
    if (ext === 'rar') {
      const exe = rarExe()
      if (!exe) throw new Error('没找到 RAR 命令行（WinRAR\\Rar.exe）')
      r = await runCmd(exe, ['a', '-ep1', archive, ...list], { cwd: dir })
    } else if (ext === 'zip') {
      const paths = list.map((f) => `'${join(dir, f).replaceAll("'", "''")}'`).join(',')
      r = await runCmd('powershell.exe', ['-NoProfile', '-Command', `Compress-Archive -Force -Path ${paths} -DestinationPath '${archive.replaceAll("'", "''")}'`])
    } else {
      const exe = sevenZip()
      if (!exe) throw new Error('没找到 7-Zip（7z.exe）')
      r = await runCmd(exe, ['a', '-t7z', archive, ...list], { cwd: dir })
    }
    if (!r.ok) throw new Error(`打包失败：${(r.err || r.out || '').slice(0, 300) || `退出码 ${r.code}`}`)
    return { archive, format: ext, count: list.length, dest }
  }

  /* 作品目录解析：先找 pixiv 的 all_works，再在画廊自己的 Download 里按目录名递归找（dirTemplate 可能多级）。 */
  const galleryDownloadRoot = () => dlRoot() /* 跟设置里的下载根走；打开目录、lib-cover、按 id 找目录都靠它 */
  /* 作品目录索引：以前每取一张封面都要把整个作品树走一遍（860 个目录），实测 37ms/张、
     一页 12 张 223ms。这里一次性走一遍建成「目录名 → 路径」和「id → 路径」两张表，
     20 秒内复用；新下载的作品最多晚 20 秒被看到，取不到时照旧回落原逻辑。 */
  let workIdxAt = 0
  let workIdxName = new Map()
  let workIdxId = new Map()
  const workIndex = () => {
    if (Date.now() - workIdxAt < 20000 && (workIdxName.size || workIdxId.size)) {
      return { byName: workIdxName, byId: workIdxId }
    }
    const byName = new Map()
    const byId = new Map()
    const roots = [allworkOf(pixiv), galleryDownloadRoot()].filter((r, i, arr) => r && arr.indexOf(r) === i)
    for (const root of roots) {
      if (!existsSync(root)) continue
      const stack = [[root, 0]]
      while (stack.length) {
        const [cur, depth] = stack.pop()
        let ents = []
        try { ents = readdirSync(cur, { withFileTypes: true }) } catch { continue }
        for (const e of ents) {
          if (!e.isDirectory()) continue
          const d = join(cur, e.name)
          let hasImg = false
          try { hasImg = readdirSync(d).some((f) => /\.(jpe?g|png|webp|gif)$/i.test(f)) } catch { hasImg = false }
          if (hasImg) {
            if (!byName.has(e.name)) byName.set(e.name, d)
            const m = e.name.match(/_(\d{4,12})$/)
            if (m && !byId.has(m[1])) byId.set(m[1], d)
          }
          if (depth < 5) stack.push([d, depth + 1])
        }
      }
    }
    workIdxName = byName
    workIdxId = byId
    workIdxAt = Date.now()
    return { byName, byId }
  }
  const findDirById = (id) => {
    const want = String(id || '').trim()
    if (!/^\d{4,12}$/.test(want)) return ''
    const idx = workIndex()
    if (idx.byId.has(want)) return idx.byId.get(want)
    const roots = [allworkOf(pixiv), galleryDownloadRoot()]
    for (const root of roots) {
      if (!existsSync(root)) continue
      const stack = [[root, 0]]
      while (stack.length) {
        const [cur, depth] = stack.pop()
        let ents = []
        try { ents = readdirSync(cur, { withFileTypes: true }) } catch { continue }
        for (const e of ents) {
          if (!e.isDirectory()) continue
          const d = join(cur, e.name)
          if (e.name.endsWith('_' + want)) {
            try { if (readdirSync(d).some((f) => /\.(jpe?g|png|webp|gif)$/i.test(f))) return d } catch { /* ignore */ }
          }
          if (depth < 5) stack.push([d, depth + 1])
        }
      }
    }
    return ''
  }
  const resolveWorkDir = (name, id) => {
    const byId = findDirById(id)
    if (byId) return byId
    const nm = safeName(name || '', 110)
    if (!nm) return ''
    const a = join(allworkOf(pixiv), nm)
    if (existsSync(a)) return a
    /* 索引里通常就有（一次遍历换 20 秒内所有请求）；没有才走下面的整树兜底 */
    try {
      const hit = workIndex().byName.get(nm)
      if (hit) return hit
    } catch { /* ignore */ }
    /* 两个根都要遍历：作品库扫描走 allworkOf（画廊家目录下的 Download），
       而下载根可能改到了别的盘（config.downloadRoot）。只找后者会让「库里有、详情页没图」。 */
    const roots = [allworkOf(pixiv), galleryDownloadRoot()].filter((r, i, arr) => r && arr.indexOf(r) === i)
    for (const root of roots) {
      if (!existsSync(root)) continue
      const stack = [[root, 0]]
      while (stack.length) {
        const [cur, depth] = stack.pop()
        let ents = []
        try { ents = readdirSync(cur, { withFileTypes: true }) } catch { continue }
        for (const e of ents) {
          if (!e.isDirectory()) continue
          const d = join(cur, e.name)
          if (e.name === nm) {
            try { if (readdirSync(d).some((f) => /\.(jpe?g|png|webp|gif)$/i.test(f))) return d } catch { /* ignore */ }
          }
          if (depth < 5) stack.push([d, depth + 1])
        }
      }
    }
    return ''
  }

  /* ── 下载任务进度（给作品库卡片的「水杯」动画用） ── */
  const libCache = { at: 0, key: '', data: null }
let fastProg = null // 快跑实时进度：/fast/run 写、/fast/progress 读
/* 跑多轮的整批状态：一份抓图额度（每轮张数 × 轮数 × 10）+ 上一轮剩下的候选池。
   额度用完就只从池子里选，不再抓图；池子跨轮存在这里，切界面/重启客户端都不影响。 */
const fastBatches = new Map()
/* 进度也落一份盘：面板重挂 / 切窗口回来 / DSH 重启之后，前端还知道这一轮跑到哪、是成了还是断了 */
const progFile = () => join(home, 'run-progress.json')
let progSavedAt = 0
const saveFastProg = (force = false) => {
  try {
    const at = Date.now()
    if (!force && at - progSavedAt < 1500) return
    progSavedAt = at
    writeFileSync(progFile(), JSON.stringify(fastProg || {}))
  } catch { /* 写不进去不影响这一轮本身 */ }
}
const readFastProg = () => {
  try {
    const p = JSON.parse(readFileSync(progFile(), 'utf8'))
    if (!p || typeof p !== 'object') return null
    const at = Number(p.updatedAt) || 0
    const age = Date.now() - at
    if (p.running && age > 8 * 60 * 1000) {
      /* 进程重起过：这条 running 是上一次留下的，改成「被中断」而不是永远转圈 */
      return { ...p, running: false, phase: 'error', error: '上一轮被中断了（DSH 重启或进程退出），这一次没有结果', updatedAt: Date.now() }
    }
    if (!p.running && age > 12 * 60 * 60 * 1000) return null
    return p
  } catch { return null }
}

let dqHook = null   // makeApi 就绪后注入统一下载队列（供 col 0 的 queueQuickDownload 调用）
const dlJobs = new Map()
/* 自动下载失败记录：id -> { at, msg } —— 作品库卡片要能说出「为什么没下下来」 */
const dlFail = new Map()
// 网络类失败登记：一旦判定为「网不通」，本轮剩余下载直接停，并给前端一条汇总提示
const dlNetFail = { at: 0, msg: '', skipped: 0 }
const isNetErr = (m) => /ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNRESET|EPIPE|socket hang up|timed out|network|proxy/i.test(String(m || ''))
/** 把网络类失败翻译成人话；非网络错误原样返回，便于用户区分「该修网络」还是「该修别的」 */
const netHint = (e, what = 'Pixiv') => {
  const m = String(e?.message ?? e)
  return isNetErr(m)
    ? `连不上 ${what}：网络或代理没通，请检查 VPN／代理设置后重试（${m.slice(0, 60)}）`
    : m
}

  const dlJob = (id) => {
    const k = String(id || '')
    let j = dlJobs.get(k)
    if (!j) { j = { id: k, done: 0, total: 1, state: 'run', at: Date.now() }; dlJobs.set(k, j) }
    return j
  }
  const dlPrune = () => {
    const now = Date.now()
    for (const [k, j] of dlJobs) if (now - j.at > 10 * 60 * 1000) dlJobs.delete(k)
  }

  /* ── 自动下载统一队列（DQ）：打分达标 / 作品库兜底 / 跑轮 / 手动扫描 全进这里 ──
     网络不通整队挂起（stoppedBy='net'），等用户点「重试下载」再续。 */
  const DQ = {
    items: [], running: false, paused: false, stoppedBy: '',
    finishedAt: 0, done: 0, total: 0, cur: '', seen: new Map(),
  }
  const PF = { running: false, round: '', thumbTotal: 0, thumbDone: 0 }
  const dqKey = (it) => String(it.id) + '|' + String(it.kind)
  function dqEnqueue(list) {
    let added = 0
    const now = Date.now()
    for (const [k, at] of DQ.seen) if (now - at > 10 * 60 * 1000) DQ.seen.delete(k)
    for (const raw of (Array.isArray(list) ? list : [])) {
      if (!raw || !raw.id) continue
      const it = {
        id: String(raw.id), kind: raw.kind === 'thumb' ? 'thumb' : 'original',
        round: String(raw.round || ''), roundAt: String(raw.roundAt || ''), state: '',
      }
      const k = dqKey(it)
      if (DQ.seen.has(k)) continue
      DQ.seen.set(k, now)
      DQ.items.push(it)
      added += 1
    }
    if (added) { DQ.stoppedBy = ''; DQ.finishedAt = 0 }
    DQ.total = Math.max(DQ.total, DQ.items.length)
    return added
  }
  function dqSnapshot() {
    return {
      running: DQ.running, paused: DQ.paused, stoppedBy: DQ.stoppedBy,
      queue: DQ.items.length, done: DQ.done, total: DQ.total,
      cur: DQ.cur, finishedAt: DQ.finishedAt,
    }
  }
  async function dqDownloadOne(item) {
    const wid = String(item.id).replace(/\D/g, '') || String(item.id)
    if (item.kind === 'thumb') {
      const tdir = join(roundDirOf(item.round || QUICK_ROUND).dir, 'thumbs')
      try { mkdirSync(tdir, { recursive: true }) } catch { /* ignore */ }
      const has = ['.jpg', '.jpeg', '.png', '.webp'].some((ext) => existsSync(join(tdir, wid + ext)))
      if (has) return { ok: true, skip: true }
      try {
        const buf = await thumbImage(home, wid)
        if (buf && buf.length) writeFileSync(join(tdir, wid + '.jpg'), Buffer.from(buf))
        return { ok: true }
      } catch (e) {
        const msg = String(e?.message ?? e)
        return { ok: false, net: isNetErr(msg), msg: msg.slice(0, 140) }
      }
    }
    const job = dlJob(wid)
    job.state = 'run'; job.done = 0; job.total = 1; job.at = Date.now()
    try {
      const st2 = load()
      const r = await downloadWork(home, { id: wid, round: item.round || QUICK_ROUND }, {
        root: guessRoot(home, st2.config.downloadRoot),
        dirTemplate: String(st2.config.dirTemplate),
        fileTemplate: String(st2.config.fileNameTemplate),
        maxPages: st2.config.maxPages,
        onProgress: ({ done, total }) => { job.done = done; job.total = Math.max(1, total); job.at = Date.now() },
      })
      job.state = 'done'; job.done = job.total; job.at = Date.now()
      dlFail.delete(wid)
      const st3 = load()
      const name = String(r.dir || '').split(/[\\/]/).pop()
      st3.libraryAdded = st3.libraryAdded || {}
      st3.libraryAdded[name] = { at: item.roundAt || new Date().toISOString(), round: item.round || QUICK_ROUND, id: wid }
      markCollected(st3, [wid], { round: item.round || '' })
      absorbQuickWork(st3, wid, name)
      save()
      try { resetLibAll() } catch { /* ignore */ }
      try { markCandidateSaved(item.round || QUICK_ROUND, wid) } catch { /* ignore */ }
      log('自动下载完成：' + name + '（' + r.pages + ' 页）')
      return { ok: true, name }
    } catch (e) {
      const msg = String(e?.message ?? e).slice(0, 140)
      job.state = 'fail'; job.error = msg; job.at = Date.now()
      dlFail.set(wid, { at: Date.now(), msg })
      log('自动下载失败（' + wid + '）：' + msg)
      return { ok: false, net: isNetErr(msg), msg }
    }
  }
  async function dqRun() {
    if (DQ.running || DQ.paused) return
    DQ.running = true; DQ.finishedAt = 0
    try {
      const runPool = async (arr, n) => {
        let cursor = 0
        await Promise.all(Array.from({ length: Math.min(n, arr.length) }, async () => {
          while (cursor < arr.length) {
            if (DQ.paused || DQ.stoppedBy === 'net') return
            const it = arr[cursor++]
            it.state = 'run'
            DQ.cur = String(it.id) + (it.roundAt ? '（卡片 ' + it.roundAt.slice(0, 10) + '）' : '')
            const r = await dqDownloadOne(it)
            it.state = r.ok ? 'done' : 'fail'
            DQ.done += 1
            if (r && r.net) {
              DQ.stoppedBy = 'net'
              dlNetFail.at = Date.now(); dlNetFail.msg = r.msg || '网络不通'
              return
            }
          }
        }))
      }
      while (!DQ.paused && DQ.stoppedBy !== 'net') {
        const originals = DQ.items.filter((x) => x.kind === 'original' && !x.state)
        const thumbs = DQ.items.filter((x) => x.kind === 'thumb' && !x.state)
        if (!originals.length && !thumbs.length) break
        DQ.total = Math.max(DQ.total, DQ.done + originals.length + thumbs.length)
        await runPool(originals, 3)
        if (DQ.stoppedBy === 'net' || DQ.paused) break
        await runPool(thumbs, 4)
      }
    } finally {
      // done 的移出；fail 的留下（供「重试下载」重来）；网络中断未取的保持 state=''
      DQ.items = DQ.items.filter((x) => x.state === '' || x.state === 'fail')
      DQ.running = false; DQ.cur = ''; DQ.finishedAt = Date.now()
    }
  }
  function dqRetry() {
    DQ.stoppedBy = ''
    dlNetFail.at = 0; dlNetFail.msg = ''
    for (const it of DQ.items) it.state = ''
    void dqRun()
    return true
  }
  /* ── 「卡片评完才触发自动下载」账本 ──
     主人 2026-12-06 定：卡片里每打一件分不再立刻下载，全部评完（或删除）后回到主界面，
     倒数 15 秒（前端计时），到点服务端才把名单里仍达标的作品交给下载队列。
     账本落 gallery.json，所以中途退出/断网后下次进来能接着倒数。 */
  const CARD_DL_DELAY_MS = 15000
  const cardDlOf = (st) => (st.cardDl && typeof st.cardDl === 'object' ? st.cardDl : {})
  const cardDlSet = (st, round, v) => {
    st.cardDl = st.cardDl && typeof st.cardDl === 'object' ? st.cardDl : {}
    if (v === null) delete st.cardDl[round]
    else st.cardDl[round] = v
  }
  /* 这张卡现在还有几件没评、也没删 */
  function cardUnratedLeft(st, round) {
    try {
      const rd = loadRound(pixiv, round)
      const items = (Array.isArray(rd.items) ? rd.items : []).filter((x) => x && x.id && x.status !== 'dropped')
      let left = 0
      for (const it of items) {
        const sc = workScoreOf(st, round, String(it.id))
        if (sc === null) left += 1
      }
      return left
    } catch { return 0 }
  }
  const workScoreOf = (st, round, id) => {
    const raw = st?.works?.[round]?.[String(id)]?.score
    if (raw === null || raw === undefined || raw === '') return null
    const n = Number(raw)
    return Number.isFinite(n) ? n : null
  }
  /* 名单里「当前仍达标且还没下」的作品 */
  function cardDlEligible(st, round) {
    const min = Number(st.config?.autoDownloadMinScore ?? 9)
    const ent = cardDlOf(st)[round]
    if (!ent || !Array.isArray(ent.ids)) return []
    const out = []
    for (const id of ent.ids) {
      const sc = workScoreOf(st, round, String(id))
      if (sc === null || sc < min) continue
      if (isDownloaded(String(id))) continue
      out.push(String(id))
    }
    return out
  }
  /* 统计：这张卡触发时会有几件真的开始下载 */
  function cardDlSummary(st) {
    const out = {}
    for (const [round, ent] of Object.entries(cardDlOf(st))) {
      const ids = cardDlEligible(st, round)
      out[round] = {
        ids,
        count: ids.length,
        fireAt: Number(ent?.fireAt || 0),
        armed: Boolean(ent?.armed),
        armedAt: Number(ent?.armedAt || 0),
      }
    }
    return out
  }

  function dqScan() {
    const st = load()
    const min = Number(st.config.autoDownloadMinScore ?? 9)
    const addedIds = new Set(Object.values(st.libraryAdded || {}).map((v) => String(v?.id || '')).filter(Boolean))
    const held = new Set()
    for (const ent of Object.values(cardDlOf(st))) for (const id of (ent?.ids || [])) held.add(String(id))
    const batch = []
    try {
      const lib = listLibraryCached(pixiv, st, { extraRoot: dlRoot(), force: true })
      for (const w of (Array.isArray(lib.works) ? lib.works : [])) {
        if (!w || !w.id || w.downloaded) continue
        const sc = Number(w.userScore)
        if (st.config.autoDownload === false || !Number.isFinite(sc) || sc < min || addedIds.has(String(w.id))) continue
        if (held.has(String(w.id))) continue
        batch.push({ id: String(w.id), kind: 'original', round: String(w.round || ''), roundAt: w.addedAt || w.round || '' })
      }
    } catch { /* ignore */ }
    try {
      for (const r of listRounds(pixiv, st)) {
        const rd = loadRound(pixiv, r.round)
        const tdir = join(roundDirOf(r.round).dir, 'thumbs')
        for (const it of (Array.isArray(rd.items) ? rd.items : [])) {
          if (!it || !it.id || it.status === 'dropped') continue
          if (['.jpg', '.jpeg', '.png', '.webp'].some((ext) => existsSync(join(tdir, String(it.id) + ext)))) continue
          batch.push({ id: String(it.id), kind: 'thumb', round: String(r.round), roundAt: it.addedAt || '' })
        }
      }
    } catch { /* ignore */ }
    const n = dqEnqueue(batch)
    void dqRun()
    return n
  }
  let _pendingMemo = { at: 0, data: null }
  function pendingStat(force) {
    const now = Date.now()
    if (!force && _pendingMemo.data && now - _pendingMemo.at < 4000) return _pendingMemo.data
    let orig = 0, thumb = 0
    try {
      const st = load()
      const min = Number(st.config.autoDownloadMinScore ?? 9)
      const addedIds = new Set(Object.values(st.libraryAdded || {}).map((v) => String(v?.id || '')).filter(Boolean))
      let lib = { works: [] }
      try { lib = listLibraryCached(pixiv, st, { extraRoot: dlRoot() }) } catch { /* ignore */ }
      for (const w of (Array.isArray(lib.works) ? lib.works : [])) {
        if (!w || w.downloaded) continue
        const sc = Number(w.userScore)
        if (st.config.autoDownload !== false && Number.isFinite(sc) && sc >= min && !addedIds.has(String(w.id))) orig += 1
      }
      try {
        for (const r of listRounds(pixiv, st)) {
          const rd = loadRound(pixiv, r.round)
          const tdir = join(roundDirOf(r.round).dir, 'thumbs')
          for (const it of (Array.isArray(rd.items) ? rd.items : [])) {
            if (!it || !it.id || it.status === 'dropped') continue
            if (!['.jpg', '.jpeg', '.png', '.webp'].some((ext) => existsSync(join(tdir, String(it.id) + ext)))) thumb += 1
          }
        }
      } catch { /* ignore */ }
    } catch { /* ignore */ }
    const data = { orig, thumb, total: orig + thumb }
    _pendingMemo = { at: now, data }
    return data
  }
  dqHook = { enqueue: dqEnqueue, run: dqRun, scan: dqScan, retry: dqRetry, snapshot: dqSnapshot, pending: pendingStat }

  /* 画廊检索「收进来」的进度账本：前端带一个 jobId 过来，这边边做边写，
     前端同时轮询 /work/collect-progress 取回去画百分比（缩略图 → 作品库 → 卡片） */
  const collectJobs = new Map()
  const collectJobPush = (id, patch) => {
    const k = String(id || '')
    if (!k) return
    const cur = collectJobs.get(k) || { id: k, at: Date.now(), pct: 0, done: false, steps: [], note: '', title: '正在收进来' }
    const next = { ...cur, ...patch, id: k, at: Date.now() }
    collectJobs.set(k, next)
    const now = Date.now()
    for (const [kk, j] of collectJobs) if (now - j.at > 10 * 60 * 1000) collectJobs.delete(kk)
  }

  /* 老作品没写 ugoira 标记时，用帧缓存/判定缓存补上（只读文件，不联网） */
  const localUgoira = (id) => {
  if (!id) return false
  if (existsSync(join(home, 'ugoira', String(id), 'meta.json'))) return true
  const j = readJson(join(home, 'pagecache', String(id), 'ugoira.json'), null)
  return Boolean(j && j.ugoira)
}

const missingTitle = (w) => !w?.title || /^\d+_\d+$/.test(String(w.title)) || !w.artist

const applyWorkMeta = (st, w) => {
  const m = st?.workMeta?.[String(w?.id || '')]
  if (!m) return w
  if (m.title) w.title = m.title
  if (m.artist) w.artist = m.artist
  if (m.artistId) w.artistId = m.artistId
  if (Number(m.pages) > 0 && (!w.pages || w.pages < m.pages)) w.pages = Number(m.pages)
  if (Array.isArray(m.tags) && m.tags.length && !(Array.isArray(w.tags) && w.tags.length)) w.tags = m.tags
  if (m.rating && (!w.restrict || w.restrict === 'all')) w.restrict = m.rating
  if (Number(m.aiType) === 2) {
    w.aiGenerated = true
    const tags = Array.isArray(w.tags) ? w.tags.slice() : []
    if (!tags.includes('AI生成')) tags.push('AI生成')
    w.tags = tags
    const keys = Array.isArray(w.tagKeys) ? w.tagKeys.slice() : [...tags]
    if (!keys.includes('AI生成')) keys.push('AI生成')
    w.tagKeys = keys
  }
  return w
}

async function backfillWorkMeta(st, ids) {
  const list = [...new Set((ids || []).map((x) => String(x || '').trim()).filter((x) => /^\d{1,12}$/.test(x)))].slice(0, 60)
  if (!list.length) return 0
  st.workMeta = st.workMeta || {}
  let n = 0
  let i = 0
  const worker = async () => {
    while (i < list.length) {
      const id = list[i++]
      const cur = st.workMeta[id]
      if (cur && cur.title && cur.artist && Array.isArray(cur.tags)) continue
      // 离线兜底：抓不到就记一笔，1 小时内不再重试，避免没网时反复打 pixiv
      if (cur && Number(cur.metaFailAt) && Date.now() - Number(cur.metaFailAt) < 3600000) continue
      try {
        const m = await workMeta(id)
        if (m && m.title) { st.workMeta[id] = { ...(cur || {}), title: m.title, artist: m.artist || (cur && cur.artist) || '', artistId: m.artistId || (cur && cur.artistId) || '', pages: m.pages || (cur && cur.pages) || 0, tags: Array.isArray(m.tags) && m.tags.length ? m.tags.slice(0, 40) : ((cur && cur.tags) || []), at: Date.now() }; n += 1 }
      } catch { st.workMeta[id] = { ...(cur || {}), metaFailAt: Date.now() } }
    }
  }
  await Promise.all([worker(), worker(), worker()])
  if (n) { save(); log('补全作品信息 ' + n + ' 件（title/artist 缓存在 gallery.json 的 workMeta）') }
  return n
}

const tagKeyOf = (t) => {
  const k = String(t || '').trim().toLowerCase()
  if (/^r-?18g$/.test(k)) return 'r18g'
  if (/^r-?18$/.test(k)) return 'r18'
  return k
}
/** R-18 / R-18G / AI生成：只统计，不进喜爱标签、不参与推送、不能设为目标标签 */
const isSpecialTagName = (t) => /^(r-?18|r-?18g|ai|ai生成|ai作画|生成ai|aiイラスト|ai-generated|ai生成作品)$/i.test(String(t || '').trim())

/** 喜爱标签来源：manual=用户亲手加入（天蓝底），auto=动态扫描自动加入（粉底），其余来自导入预设（中性底）。权重完全一样，只影响显示。 */
const autoFavList = (st) => (Array.isArray(st?.config?.autoFavoriteTags) ? st.config.autoFavoriteTags : [])
const autoFavKeySet = (st) => new Set(autoFavList(st).map((t) => tagKeyOf(t)).filter(Boolean))
const manualFavList = (st) => (Array.isArray(st?.config?.manualTags) ? st.config.manualTags : [])
const manualFavKeySet = (st) => new Set(manualFavList(st).map((t) => tagKeyOf(t)).filter(Boolean))
const markAutoFav = (st, tag, on) => {
  const key = tagKeyOf(tag)
  if (!key || isSpecialTagName(tag)) return
  const cur = autoFavList(st).filter((t) => tagKeyOf(t) !== key)
  if (on) cur.push(String(tag).trim())
  st.config.autoFavoriteTags = [...new Set(cur.map((t) => String(t || '').trim()).filter(Boolean))]
}
const markManualFav = (st, tag, on) => {
  const key = tagKeyOf(tag)
  if (!key || isSpecialTagName(tag)) return
  const cur = manualFavList(st).filter((t) => tagKeyOf(t) !== key)
  if (on) cur.push(String(tag).trim())
  st.config.manualTags = [...new Set(cur.map((t) => String(t || '').trim()).filter(Boolean))].slice(0, 200)
}
const pruneAutoFav = (st, keep) => {
  const keys = new Set((keep || []).map((t) => tagKeyOf(t)).filter(Boolean))
  st.config.autoFavoriteTags = autoFavList(st).filter((t) => keys.has(tagKeyOf(t)))
}
const pruneManualFav = (st, keep) => {
  const keys = new Set((keep || []).map((t) => tagKeyOf(t)).filter(Boolean))
  st.config.manualTags = manualFavList(st).filter((t) => keys.has(tagKeyOf(t)))
}

/** 最近 N 张已评分作品的标签合集（带出现次数） */
const tagWallSize = (st) => {
  const n = Number(st?.config?.tagWallSize)
  return Number.isFinite(n) && n >= 10 && n <= 200 ? Math.floor(n) : 50
}
const recentTagStats = (st, limit = 50) => {
  const scoreById = new Map()
  for (const entry of Object.values(st.works || {})) {
    for (const [id, rec] of Object.entries(entry || {})) {
      const sc = Number(rec?.score)
      if (Number.isFinite(sc)) scoreById.set(String(id), sc)
    }
  }
  const log = (Array.isArray(st.rateLog) ? st.rateLog : []).filter((e) => e && Number.isFinite(Number(e.score)))
  // 同一件作品反复改分只算最后一次；窗口按「最近 N 件不同作品」而不是评分事件数
  const seenIds = new Set()
  const rated = []
  for (let i = log.length - 1; i >= 0 && rated.length < limit; i -= 1) {
    const e = log[i]
    const id = String(e.id || '').trim()
    if (id) { if (seenIds.has(id)) continue; seenIds.add(id) }
    rated.push(e)
  }
  rated.reverse()
  const meta = (st && st.workMeta) || {}
  let pool = rated.map((e) => ({
    score: Number.isFinite(Number(e.score)) ? Number(e.score) : (scoreById.get(String(e.id)) ?? null),
    tags: (Array.isArray(e.tags) && e.tags.length) ? e.tags : (meta[String(e.id)]?.tags || []),
  }))
  if (!pool.length) {
    const ids = Object.keys(meta).filter((k) => Array.isArray(meta[k]?.tags) && meta[k].tags.length)
    pool = ids.slice(-limit).map((id) => ({ score: scoreById.get(String(id)) ?? null, tags: meta[id].tags }))
  }
  const m = new Map()
  for (const e of pool) {
    for (const t of (e.tags || [])) {
      const k = tagKeyOf(t); if (!k || isSpecialTagName(k)) continue
      const cur = m.get(k) || { tag: String(t).trim(), count: 0, sum: 0, scored: 0 }
      cur.count += 1
      if (Number.isFinite(e.score)) { cur.sum += e.score; cur.scored += 1 }
      m.set(k, cur)
    }
  }
  const fav = new Set((Array.isArray(st?.config?.favoriteTags) ? st.config.favoriteTags : []).map((x) => tagKeyOf(x)).filter(Boolean))
  const pMinN = Math.max(2, Math.min(50, Number(st?.config?.dynamicTags?.potMinCount ?? 2)))
  const pMinAvg = Math.max(0, Math.min(10, Number(st?.config?.dynamicTags?.potMinAvg ?? 6.8)))
  return [...m.values()].map((r) => {
    const avg = r.scored ? Math.round((r.sum / r.scored) * 10) / 10 : null
    const key = tagKeyOf(r.tag) || r.tag
    return {
      tag: r.tag, count: r.count, avg,
      weight: avg === null ? 0 : Math.round(r.count * avg * 10) / 10,
      favorite: fav.has(key),
      potential: !fav.has(key) && r.count >= pMinN && avg !== null && avg >= pMinAvg,
    }
  }).sort((a, b) => (Number(b.potential) - Number(a.potential)) || (b.weight - a.weight) || (b.count - a.count))
}

/** 动态标签：最近 N 张已评分作品里同一标签均分 ≥ 加入线 → 加入喜爱标签；最近 M 张均分 < 移出线 → 移出 */
const sweepDynamicTags = (st) => {
  const cfg = st?.config?.dynamicTags || {}
  const prev = st.dynamicLast || { added: [], removed: [], at: 0 }
  if (cfg.on === false) return prev
  const addN = Math.max(5, Math.min(200, Number(cfg.addWindow ?? 20)))
  const addAvg = Math.max(0, Math.min(10, Number(cfg.addMinAvg ?? 6.8)))
  const dropN = Math.max(5, Math.min(200, Number(cfg.dropWindow ?? 30)))
  const dropAvg = Math.max(0, Math.min(10, Number(cfg.dropMaxAvg ?? 5)))
  const rateLog = (Array.isArray(st.rateLog) ? st.rateLog : []).filter((e) => e && e.score !== null && Number.isFinite(Number(e.score)))
  const meta = (st && st.workMeta) || {}
  const tagsOf = (e) => (Array.isArray(e.tags) && e.tags.length) ? e.tags : (meta[String(e.id)]?.tags || [])
  // 同一件作品改分多次只取最后一次；窗口按不同作品数计算，避免把「反复改分」误当成「很多作品都喜欢」
  const uniqueLatest = (n) => {
    const seen = new Set()
    const out = []
    for (let i = rateLog.length - 1; i >= 0 && out.length < n; i -= 1) {
      const e = rateLog[i]
      const id = String(e.id || '').trim()
      if (id) { if (seen.has(id)) continue; seen.add(id) }
      out.push(e)
    }
    return out.reverse()
  }
  const agg = (arr) => {
    const m = new Map()
    for (const e of arr) for (const t of tagsOf(e)) {
      const key = tagKeyOf(t)
      if (!key || isSpecialTagName(t)) continue
      const cur = m.get(key) || { name: String(t).trim(), sum: 0, n: 0 }
      cur.sum += Number(e.score); cur.n += 1
      m.set(key, cur)
    }
    return m
  }
  const fav = new Set((st.config.favoriteTags || []).map((x) => String(x || '').trim()).filter(Boolean))
  const favKey = new Set([...fav].map(tagKeyOf))
  const autoKey = autoFavKeySet(st)
  const minN = Math.max(2, Math.min(50, Number(cfg.potMinCount ?? 2)))
  const added = [], removed = []
  for (const [key, v] of agg(uniqueLatest(addN))) {
    if (v.n < minN) continue
    if (v.sum / v.n >= addAvg && !favKey.has(key) && fav.size < 200) {
      fav.add(v.name); favKey.add(key); autoKey.add(key); markAutoFav(st, v.name, true); added.push(v.name)
    }
  }
  for (const [key, v] of agg(uniqueLatest(dropN))) {
    if (v.n < minN) continue
    // 只自动收回「自动加入」的标签，绝不替用户删掉手动喜爱的标签
    if (v.sum / v.n < dropAvg && favKey.has(key) && autoKey.has(key)) {
      for (const name of [...fav]) if (tagKeyOf(name) === key) { fav.delete(name); removed.push(name) }
      favKey.delete(key); autoKey.delete(key); markAutoFav(st, v.name, false)
    }
  }
  if (added.length || removed.length) {
    st.config.favoriteTags = [...fav].slice(0, 200)
    pruneAutoFav(st, st.config.favoriteTags)
    st.dynamicLast = { added, removed, at: Date.now() }
    log('动态标签：新增 ' + (added.join('、') || '无') + '；移除 ' + (removed.join('、') || '无'))
  }
  return st.dynamicLast
}

const tagEditsOf = (st, id) => {
  const box = (st && st.tagEdits) || {}
  const rec = box[String(id || '')] || {}
  return { rm: Array.isArray(rec.rm) ? rec.rm : [], add: Array.isArray(rec.add) ? rec.add : [] }
}
const shareTagEdits = (st, w) => {
  const e = tagEditsOf(st, w && w.id)
  w.tagRm = e.rm
  w.tagAdd = e.add
  return w
}
const normGradeTag = (x) => String(x || '').toLowerCase().replace(/[\s_-]/g, '')
/** 标签编辑里的 R-18 / R-18G 也要生效到卡片分级：移除 = 不再算 R18，手动添加 = 算。 */
const applyGradeEdits = (w) => {
  const rating = String(w.rating || '').toLowerCase()
  const all = [...(w.tags || []), ...(w.tagKeys || [])].map((x) => String(x).toLowerCase())
  let g = rating === 'r18g' || all.includes('r-18g') ? 'r18g' : rating === 'r18' || all.includes('r-18') ? 'r18' : ''
  const rm = new Set((w.tagRm || []).map(normGradeTag))
  const add = new Set((w.tagAdd || []).map(normGradeTag))
  if (rm.has('r18g')) g = rm.has('r18') ? '' : 'r18'
  else if (rm.has('r18')) g = g === 'r18g' ? 'r18g' : ''
  if (add.has('r18g')) g = 'r18g'
  else if (add.has('r18')) g = 'r18'
  w.restrict = g
  return w
}

/** 手动加/移的标签要真的并进作品自己的 tags：标签分组计数、命中数、AI 角标、统计都读 tags，
    只把 tagRm/tagAdd 放在旁边，它们就永远停在「入库那一刻」的状态。 */
const isAiTagNameOf = (x) => /^(ai|ai生成|ai作画|生成ai|aiイラスト|ai-generated|ai生成作品)$/i.test(String(x || '').trim())
const applyTagEdits = (w) => {
  if (!w) return w
  const lc = (x) => String(x || '').trim().toLowerCase()
  const rm = new Set((Array.isArray(w.tagRm) ? w.tagRm : []).map(lc).filter(Boolean))
  const add = (Array.isArray(w.tagAdd) ? w.tagAdd : []).map((x) => String(x || '').trim()).filter(Boolean).filter((x) => !rm.has(lc(x)))
  if (rm.size) {
    for (const k of ['tags', 'tagKeys', 'virtualTags']) {
      if (Array.isArray(w[k])) w[k] = w[k].filter((t) => !rm.has(lc(t)))
    }
  }
  if (add.length) {
    w.tags = [...new Set([...(Array.isArray(w.tags) ? w.tags : []), ...add])]
    w.tagKeys = [...new Set([...(Array.isArray(w.tagKeys) ? w.tagKeys : []), ...add])]
  }
  const hasAi = (Array.isArray(w.tags) ? w.tags : []).some(isAiTagNameOf) || (Array.isArray(w.tagKeys) ? w.tagKeys : []).some(isAiTagNameOf)
  if (hasAi) w.aiGenerated = true
  else if ([...rm].some((t) => isAiTagNameOf(t))) w.aiGenerated = false
  w.ai = Boolean(hasAi || w.aiMarked || w.aiGenerated)
  return w
}

const normalizeFavoriteTags = (st) => {
  const norm = (t) => {
    const n = String(t || '').trim()
    if (/^r-?18g$/i.test(n)) return 'R-18G'
    if (/^r-?18$/i.test(n)) return 'R-18'
    return n
  }
  const src = Array.isArray(st?.config?.favoriteTags) ? st.config.favoriteTags : []
  const SPECIAL = new Set(['R-18', 'R-18G', 'AI生成'])
  const next = [...new Set(src.map(norm).filter((t) => t && !SPECIAL.has(t)))]
  let changed = next.length !== src.length || next.some((v, i) => v !== src[i])
  if (changed) {
    st.config.favoriteTags = next
    log('喜欢标签已归一：R18→R-18、R18G→R-18G')
  }
  // 来源迁移：旧数据没有 autoFavoriteTags 时，只把动态扫描记录里的标签标成自动，避免把长期手动标签误标
  if (!Array.isArray(st.config.autoFavoriteTags)) {
    const seeded = new Set((Array.isArray(st.dynamicLast?.added) ? st.dynamicLast.added : []).map(tagKeyOf))
    st.config.autoFavoriteTags = next.filter((t) => seeded.has(tagKeyOf(t)))
    changed = true
  } else {
    const byKey = new Map(next.map((t) => [tagKeyOf(t), t]))
    const auto = [...new Set(autoFavList(st).map((t) => byKey.get(tagKeyOf(t))).filter(Boolean))]
    if (auto.length !== autoFavList(st).length || auto.some((v, i) => v !== autoFavList(st)[i])) {
      st.config.autoFavoriteTags = auto
      changed = true
    }
  }
  // 手动来源只保留仍在喜爱列表里的标签；不把历史喜爱标签反推成手动，避免把导入预设算成用户手打
  if (Array.isArray(st.config.manualTags)) {
    const byKey = new Map(next.map((t) => [tagKeyOf(t), t]))
    const man = [...new Set(manualFavList(st).map((t) => byKey.get(tagKeyOf(t))).filter(Boolean))]
    if (man.length !== manualFavList(st).length || man.some((v, i) => v !== manualFavList(st)[i])) {
      st.config.manualTags = man
      changed = true
    }
  }
  if (changed) save()
}

const markUgoira = (r) => {
    for (const w of (r?.works || [])) {
      if (!w?.id || w.ugoira) continue
      const id = String(w.id)
      try {
        if (existsSync(join(home, 'ugoira', id, 'meta.json'))) { w.ugoira = true; continue }
        const j = readJson(join(home, 'pagecache', id, 'ugoira.json'), null)
        if (j && j.ugoira) w.ugoira = true
      } catch { /* ignore */ }
    }
    return r
  }

  /* 一件作品「为什么还没下载 / 什么时候会下 / 下失败了没」—— 作品库卡片靠这个说话 */
  const dlStateOf = (w, st) => {
    const id = String((w && w.id) || '')
    if (w && w.downloaded) return { state: 'done', text: '已下载' }
    const job = id ? dlJobs.get(id) : null
    if (job && job.state === 'run') return { state: 'run', text: `正在下载 ${job.done || 0} / ${job.total || 1} 页` }
    const fail = (job && job.state === 'fail' ? { at: job.at, msg: job.error } : null) || (id ? dlFail.get(id) : null)
    if (fail && Date.now() - Number(fail.at || 0) < 24 * 3600 * 1000) {
      return { state: 'fail', text: `自动下载失败：${fail.msg || '未知原因'}`, msg: String(fail.msg || '') }
    }
    const cfg = (st && st.config) || {}
    if (cfg.autoDownload === false) return { state: 'skip', text: '自动下载已关闭（设置里可以打开）' }
    const min = Number(cfg.autoDownloadMinScore ?? 9)
    const sc = Number(w && w.userScore)
    if (!Number.isFinite(sc)) return { state: 'skip', text: '还没评分，不会自动下载' }
    if (sc < min) return { state: 'skip', text: `分数 ${sc} 低于自动下载门槛 ${min}` }
    if (dlNetFail.at && Date.now() - dlNetFail.at < 10 * 60 * 1000) {
      const left = Math.ceil((10 * 60 * 1000 - (Date.now() - dlNetFail.at)) / 60000)
      return { state: 'wait', text: `网络不通，暂停重试；约 ${left} 分钟后恢复` }
    }
    return { state: 'will', text: `已达标（${sc} ≥ ${min}），下次打开作品库或保存一轮时自动补下` }
  }

  // 自动下载兜底：每次打开作品库时，把「已达标但还没下载」的作品交给统一下载队列
  function queueAutoDownload(state, list) {
    try {
      if (!state?.config?.autoDownload) return 0
      if (reloadCtl?.reloading) return 0
      if (DQ.stoppedBy === 'net') return 0
      const min = Number(state.config.autoDownloadMinScore ?? 9)
      const all = Array.isArray(list?.works) ? list.works : []
      const addedIds = new Set(Object.values(state.libraryAdded || {}).map((v) => String(v?.id || '')).filter(Boolean))
      /* 正在倒数 / 刚评完还没触发的卡片：名单里的作品不参与兜底，避免抢先下 */
      const held = new Set()
      for (const ent of Object.values(cardDlOf(state))) for (const id of (ent?.ids || [])) held.add(String(id))
      const todo = all.filter((w) => w && w.id && !w.downloaded && w.userScore !== null && w.userScore !== undefined && Number(w.userScore) >= min)
        .filter((w) => !addedIds.has(String(w.id)) && !held.has(String(w.id)))
        .filter((w) => {
          const j = dlJobs.get(String(w.id))
          return !j || j.state === 'fail'
        })
      if (!todo.length) return 0
      const batch = todo.map((w) => ({
        id: String(w.id), kind: 'original', round: String(w.round || ''),
        roundAt: w.addedAt || w.round || '',
      }))
      const n = dqEnqueue(batch)
      void dqRun()
      return n
    } catch (e) {
      log('自动下载队列异常：' + (e?.message ?? e))
      return 0
    }
  }
  // 评分达标自动下载：交统一队列（原图），带卡片生产日期
  async function autoDownloadRoundWork(round, id) {
    try {
      const rd = loadRound(pixiv, round)
      const it = (Array.isArray(rd.items) ? rd.items : []).find((x) => String(x.id) === String(id))
      const n = dqEnqueue([{ id: String(id), kind: 'original', round: String(round), roundAt: it?.addedAt || String(round) }])
      void dqRun()
      return { queued: n > 0 }
    } catch (e) {
      return { queued: false, error: String(e?.message ?? e) }
    }
  }

  const credPath = () => join(pixiv, 'credential.json')
const readCred = () => readJson(credPath(), {})
const writeCred = (next) => writeJson(credPath(), next)
let appTok = ''
let appTokAt = 0
async function refreshAppToken(force = false) {
  const cred = readCred()
  if (!force && appTok && Date.now() - appTokAt < 30 * 60 * 1000) return appTok
  if (!force && cred.accessToken && Number(cred.accessTokenExpiresAt || 0) > Date.now() + 60000) { appTok = String(cred.accessToken); appTokAt = Date.now(); return appTok }
  const rt = String(cred.refreshToken || '')
  if (!rt) throw new Error('没有 refreshToken，请先重新登录刷Pixiv')
  const body = new URLSearchParams({
    client_id: 'MOBrBDS8blbauoSck0ZfDbtuzpyT',
    client_secret: 'lsACyCD94FhDUtGTXi3QzcFE2uU1hqtDaKeqrdwj',
    grant_type: 'refresh_token',
    refresh_token: rt,
    include_policy: 'true',
    get_secure_url: 'true',
  }).toString()
  const tIso = new Date().toISOString()
  const hash = createHash('md5').update(tIso + '28c1fdd170a5204386cb1313c7077b34f83e4aaf4aa829ce78c231e05b0bae2c').digest('hex')
  const res = await proxiedRequest('https://oauth.secure.pixiv.net/auth/token', {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'user-agent': 'PixivAndroidApp/5.0.234 (Android 11; Pixel 5)',
      'app-os': 'android',
      'app-os-version': '11',
      'app-version': '5.0.234',
      'x-client-time': tIso,
      'x-client-hash': hash,
      'accept-language': 'zh-CN',
    },
    body,
    timeout: 25000,
  })
  const j = JSON.parse(res.body.toString('utf8'))
  if (!j.response?.access_token) throw new Error('刷新 token 失败：' + (j.error?.message || res.status))
  appTok = j.response.access_token
  appTokAt = Date.now()
  writeCred({ ...cred, accessToken: appTok, accessTokenExpiresAt: Date.now() + Number(j.response.expires_in || 3600) * 1000, refreshToken: j.response.refresh_token, updatedAt: Date.now() })
  return appTok
}
async function appApiJson(url, opts = {}, retried = false) {
  const tok = await refreshAppToken()
  const res = await proxiedRequest(url, { ...opts, headers: { authorization: 'Bearer ' + tok, 'user-agent': 'PixivAndroidApp/5.0.234', ...(opts.headers || {}) } })
  const text = res.body.toString('utf8')
  let j = null
  try { j = JSON.parse(text) } catch { throw new Error('非 JSON（HTTP ' + res.status + '）' + text.slice(0, 120)) }
  if (res.status === 400 && j?.error?.message && !retried) { await refreshAppToken(true); return appApiJson(url, opts, true) }
  if (res.status !== 200) throw new Error('HTTP ' + res.status + '：' + (j?.error?.message || text.slice(0, 120)))
  return j
}
async function refreshFollowingFile() {
  try {
    const cred = readCred()
    const me = String(cred.userId || '').trim()
    if (!me) return 0
    const ids = new Set()
    const privateIds = new Set()
    for (const restrict of ['public', 'private']) {
      let url = 'https://app-api.pixiv.net/v1/user/following?user_id=' + me + '&restrict=' + restrict + '&offset=0'
      for (let guard = 0; guard < 40 && url; guard++) {
        const j = await appApiJson(url)
        const arr = Array.isArray(j?.user_previews) ? j.user_previews : (Array.isArray(j?.following) ? j.following : [])
        for (const f of arr) if (f?.user?.id) { ids.add(String(f.user.id)); if (restrict === 'private') privateIds.add(String(f.user.id)) }
        url = String(j?.next_url || '')
        if (!arr.length) break
      }
    }
    writeJson(join(pixiv, 'following.json'), { at: Date.now(), userId: me, ids: [...ids], privateIds: [...privateIds] })
    log('关注名单已刷新：' + ids.size + ' 位')
    return ids.size
  } catch (e) {
    log('刷新关注名单失败：' + (e?.message ?? e))
    return 0
  }
}
const followedIdSet = () => {
  try {
    const f = readJson(join(pixiv, 'following.json'), {})
    return new Set((Array.isArray(f.ids) ? f.ids : []).map((x) => String(x)))
  } catch { return new Set() }
}
const followedPrivateSet = () => {
  try {
    const f = readJson(join(pixiv, 'following.json'), {})
    return new Set((Array.isArray(f.privateIds) ? f.privateIds : []).map((x) => String(x)))
  } catch { return new Set() }
}

// —— 哪些 config 键属于「用户的口味」，恢复设置时不能碰 ——
const PERSONAL_CFG_KEYS = [
  'favoriteTags', 'scoreStops', 'scoreLabels', 'scoreLabelColors',
  'runKeywords', 'runBlacklist', 'runMustMatch',
  'tagOverrides', 'tagAliases', 'hiddenTags', 'autoFollowedTags',
  'presets', 'activePreset', 'lastPresetSwitch',
  // runPresets 是用户自建的跑一轮预设，属数据要保留；
  // 但「当前选用哪一个 + 未保存的草稿 + 全局张数」是设置项，恢复默认要回出厂（白丝萝莉）。
  'runPresets',
  'downloadRoot',
]
// —— 哪些顶层键是「个人数据」，清空时全部回出厂空值 ——
const DATA_KEYS = [
  'rounds', 'roundOrder', 'deletedRounds', 'works', 'removedWorks', 'trash',
  'library', 'libraryAdded', 'workTags', 'collectLog', 'authorSeen',
  'workMeta', 'workMarks', 'collectedIds', 'aiWorks', 'collections',
]
const makeInitPreset = (favoriteTags, scoreStops) => ({
  id: 'p-init', name: '我的初始预设', at: Date.now(),
  favoriteTags: Array.from(favoriteTags || []),
  runKeywords: '', runBlacklist: '',
  scoreStops: scoreStops || {},
  tagStats: [], taste: null, tasteStyle: null, tasteTags: [],
})

/**
 * 账号真实的分级开关：/settings/viewing 是服务端渲染的，HTML 里直接带 checked。
 * 这是唯一准确的判据——用搜索结果命中率去猜会被「mode=all 不过滤」骗到。
 */
/* 响应头的值只能是 ASCII：错误消息里一旦带中文 / HTML / 换行，setHeader 会直接抛
   "Invalid character in header content"，把真正的错误盖成一个没人看得懂的 500。
   所有往 x-error 里塞东西的地方都走这个压平函数。 */
const hdrSafe = (s) => String(s ?? '').replace(/[^\x20-\x7e]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120)

/* 作品在 pixiv 上被删 / 转私密时，pages 接口返回 404 且 body 为空。这种件每点一次就
   白打一次网络，还容易把 Cloudflare 惹成 429 —— 记下来，6 小时内直接 404。 */
const deadWorks = new Map()
const isGoneMsg = (m) => /HTTP 404|"error":true,"message":"","body":\[\]/.test(String(m ?? ''))
const isDead = (id) => {
  const key = String(id)
  const at = deadWorks.get(key)
  if (!at) return false
  if (Date.now() - at < 6 * 3600 * 1000) return true
  deadWorks.delete(key)
  return false
}

const viewingFlags = async () => {
  const res = await proxiedGet('https://www.pixiv.net/settings/viewing', {
    headers: { ...pixivHeaders('https://www.pixiv.net/settings/viewing'), accept: 'text/html,application/xhtml+xml' },
    timeout: 20000,
  })
  const html = res?.body ? res.body.toString('utf8') : ''
  if (!html || html.length < 5000) return null
  const flag = (name) => {
    const m = html.match(new RegExp('<input[^>]*name="' + name + '"[^>]*>'))
    if (!m) return null
    return /\schecked(=|\s|\/|>)/.test(m[0] + ' ')
  }
  const r18 = flag('r18')
  const r18g = flag('r18g')
  /* 页面被 Cloudflare 拦成挑战页 / 未登录时，这两个 input 根本不存在。
     以前这里直接把 null 返回出去，调用方用 !== false 判断，null 就被当成了"开着"。 */
  if (r18 === null && r18g === null) return null
  return { r18, r18g, ai: flag('show_ai_works'), status: res.status }
}


/* apply() 里可能想留点东西给模块层：目前没用到，留着这行注释提醒——模块层拿不到 ctx，
   要 ctx 的路由必须在 apply() 里注册（见文件末尾的自重载路由）。 */

/* 把口味画像翻译成一句「锐评」式的 XP 称号：先定年龄/胸量取向，再加一个偏好前缀 */
function buildXpTitle(taste, favoriteTags) {
  const tags = (taste && taste.tags) || []
  const wOf = (name) => {
    const t = tags.find((x) => x && x.tag === name)
    return t ? Number(t.weight) || 0 : 0
  }
  const sumW = (names) => names.reduce((acc, n) => acc + wOf(n), 0)
  const contrast = {}
  for (const c of (taste && taste.contrast) || []) if (c && c.key) contrast[c.key] = c
  const fav = new Set((favoriteTags || []).map((x) => String(x).trim()))

  const footW = sumW(['足裏', '足コキ', '足指', '素足', '裸足', '足フェチ', '臭脚'])
  const tightW = sumW(['白タイツ', 'タイツ', 'ニーソ', '白ニーソ', 'パンスト', '白ストッキング', '白丝', '裤袜'])
  const twinW = sumW(['ツインテール', '双马尾', 'twintails'])
  const chinaW = sumW(['チャイナ', 'チャイナドレス', '旗袍'])
  const swimW = sumW(['水着', 'スクール水着', '泳装'])
  const bondW = sumW(['拘束', '縛り', '緊縛', '绑缚'])

  /* 足控如果是主菜，直接给「臭脚足控」这种最锐的说法 */
  if (footW >= 0.2 && footW > tightW) return '臭脚足控'
  if (twinW >= 0.22) return '双马尾爱好者'

  const age = contrast.age || {}
  const bust = contrast.bust || {}
  const pref = (c) => (c && c.preference) || 'neutral'
  const strong = (c) => Number((c && c.strength) || 0) >= 0.2

  let base = '萝莉控'
  /* 胸量是比年龄更硬的取向，先看它；年龄只做兜底 */
  if (pref(bust) === 'right' && strong(bust)) base = '巨乳御姐控'
  else if (pref(bust) === 'left' && strong(bust)) base = '贫乳萝莉控'
  else if (pref(age) === 'right' && strong(age)) base = '御姐控'
  else if (pref(age) === 'left') base = '萝莉控'

  let prefix = ''
  if (tightW >= 0.16 || fav.has('白タイツ') || fav.has('白丝')) prefix = '白丝'
  else if (chinaW >= 0.12 || fav.has('チャイナ')) prefix = '旗袍'
  else if (swimW >= 0.14 || fav.has('水着')) prefix = '泳装'
  else if (bondW >= 0.12 || fav.has('拘束')) prefix = '绑缚'

  const title = (prefix + base).slice(0, 10)
  return title || '偏好不明'
}

/** 一键打包本页：压缩包是临时的，密码固定，一小时后自删。 */
const PACK_PASSWORD = '春'
const PACK_TTL_MS = 3600 * 1000

  /* ── 动图整段落盘：把 <home>/ugoira/<id>/anim.webp 复制进作品目录（命名沿用下载时的 <base>_anim.webp） ── */
  function animTargetOf(dir) {
    try {
      const names = readdirSync(dir)
      const frame = names.find((n) => /_p\d+\.[a-z0-9]+$/i.test(n))
      const base = frame ? frame.replace(/_p\d+\.[a-z0-9]+$/i, '') : ''
      return base ? join(dir, base + '_anim.webp') : ''
    } catch { return '' }
  }

  async function saveAnimIntoWork(pixivHome, id) {
    const lib = markUgoira(listLibraryCached(pixivHome, load(), { extraRoot: dlRoot() }))
    const w = (lib.works || []).find((x) => String(x.id) === String(id) && x.ugoira && x.dir)
    if (!w) return { ok: false, reason: '作品库里没有这件动图' }
    const target = animTargetOf(w.dir)
    if (!target) return { ok: false, reason: '找不到帧文件，无法确定命名' }
    if (existsSync(target)) return { ok: true, skipped: true, file: target }
    const anim = await ensureUgoiraAnim(home, String(id))
    if (!anim?.file || !existsSync(anim.file)) return { ok: false, reason: '合成失败' }
    copyFileSync(anim.file, target)
    try { resetLibAll() } catch { /* ignore */ }
    return { ok: true, file: target, bytes: statSync(target).size }
  }

  let animBackfillBusy = false
  async function backfillAnims(pixivHome, limit = 3) {
    if (animBackfillBusy) return { ok: true, busy: true, done: 0, remaining: -1 }
    animBackfillBusy = true
    const res = { ok: true, done: 0, failed: 0, remaining: 0 }
    try {
      const lib = markUgoira(listLibraryCached(pixivHome, load(), { extraRoot: dlRoot() }))
      const todo = (lib.works || []).filter((w) => w.ugoira && w.id && w.dir &&
        !(w.files || []).some((n) => /_anim\.webp$/i.test(typeof n === 'string' ? n : (n?.name || ''))))
      res.remaining = todo.length
      for (const w of todo.slice(0, Math.max(1, limit))) {
        try {
          const r = await saveAnimIntoWork(pixivHome, String(w.id))
          if (r.ok) res.done += 1
          else res.failed += 1
        } catch { res.failed += 1 }
      }
      res.remaining = Math.max(0, res.remaining - res.done)
    } finally { animBackfillBusy = false }
    if (res.done) { try { resetLibAll() } catch { /* ignore */ }; log('动图整段落盘 ' + res.done + ' 件（待补 ' + res.remaining + '）') }
    return res
  }

/* ── 画廊检索「先收录缩略图」：作品立刻进作品库/收藏夹，原图等分数达标再下 ── */
const QUICK_ROUND = 'quick'
function quickWorkName(item) {
  const t = String(item?.title || item?.id || '').trim()
  const a = String(item?.artistId || '').trim()
  return safeName(((a ? a + '_' : '') + t + '_' + String(item?.id || '')), 120) || ('work_' + String(item?.id || ''))
}

/** 后台把一件作品的**原图**下载下来，并把「缩略图占位」换成真实目录 */
/** quick 作品下载成功后转正：分数、收藏夹、旧虚拟名一并搬到真实目录名 */
function absorbQuickWork(st, wid, name) {
  const qw = st.quickWorks ? st.quickWorks[wid] : null
  if (!qw) return
  const sc = Number.isFinite(Number(qw.score)) ? Number(qw.score) : null
  delete st.quickWorks[wid]
  if (sc !== null) st.library[name] = { ...(st.library[name] || {}), score: sc, updatedAt: new Date().toISOString() }
  if (st.quickScores && st.quickScores[wid]) st.library[name] = { ...(st.library[name] || {}), score: Number(st.quickScores[wid].score), updatedAt: new Date().toISOString() }
  if (qw.collection) { try { collectionAdd(st, qw.collection, [name]) } catch { /* ignore */ } }
  if (qw.name && qw.name !== name) {
    const moved = st.library[qw.name]
    if (moved) { st.library[name] = { ...moved, ...(st.library[name] || {}) }; delete st.library[qw.name] }
    if (st.libraryAdded[qw.name]) delete st.libraryAdded[qw.name]
    for (const c of Object.values(st.collections || {})) {
      if (c && Array.isArray(c.works)) c.works = c.works.filter((n) => n !== qw.name)
    }
  }
}

function queueQuickDownload(id) {
  const wid = String(id || '').replace(/\D/g, '')
  if (!wid) return false
  try {
    const st = load()
    const qw = (st.quickWorks || {})[wid]
    if (dqHook) {
      dqHook.enqueue([{ id: wid, kind: 'original', round: QUICK_ROUND, roundAt: qw?.addedAt || '' }])
      dqHook.run()
    }
  } catch { /* ignore */ }
  return true
}

/** 分数够就排一次原图下载；已下载 / 关了自动下载就跳过 */
function maybeQueueQuickDownload(id, score) {
  const cf = load().config || {}
  const min = Number(cf.autoDownloadMinScore ?? 9)
  if (cf.autoDownload === false) return false
  if (!Number.isFinite(Number(score)) || Number(score) < min) return false
  if (isDownloaded(String(id))) return false
  return queueQuickDownload(id)
}
  /* 卡片/作品库的缩略图与动图循环体在后台先备好：谁被看到谁先下，不挡 /round 响应。 */
  const prefetchBusy = new Set()
  const prefetchRoundMedia = (round, items) => {
    const list = (items || []).filter((it) => it && it.id)
    if (!list.length) return
    const key = String(round)
    if (prefetchBusy.has(key)) return
    prefetchBusy.add(key)
    setTimeout(async () => {
      let done = 0
      PF.running = true; PF.round = String(round); PF.thumbTotal = list.length; PF.thumbDone = 0
      try {
        const tdir = join(roundDirOf(round).dir, 'thumbs')
        try { mkdirSync(tdir, { recursive: true }) } catch { /* ignore */ }
        // 缩略图和动图分开跑：缩略图要快（8 路），动图合成吃 CPU（2 路），不互相堵
        const thumbs = list.slice()
        const thumbWorker = async () => {
          while (thumbs.length) {
            const it = thumbs.shift()
            const id = String(it.id)
            try {
              const hasThumb = ['.jpg', '.jpeg', '.png', '.webp'].some((ext) => existsSync(join(tdir, id + ext)))
              if (!hasThumb) {
                const buf = await thumbImage(home, id)
                if (buf && buf.length) writeFileSync(join(tdir, id + '.jpg'), Buffer.from(buf))
              }
            } catch { /* 取不到就留给前端重试 */ }
            done += 1
            PF.thumbDone = done
          }
        }
        await Promise.all(Array.from({ length: 8 }, thumbWorker))
        const anims = list.filter((it) => it.ugoira || localUgoira(String(it.id)))
        let animDone = 0
        const animWorker = async () => {
          while (anims.length) {
            const it = anims.shift()
            try {
              await ensureUgoiraAnim(home, String(it.id), { width: 480, quality: 45 })
              animDone += 1
            } catch { /* 合成失败留到下次打开再补 */ }
          }
        }
        await Promise.all(Array.from({ length: 2 }, animWorker))
        log(`卡片 ${round} 媒体预热完成：缩略图 ${done} 件，动图 ${animDone}/${anims.length} 件`)
      } catch (e) {
        log(`卡片 ${round} 媒体预热失败：${e?.message ?? e}`)
      } finally {
        PF.running = false
        prefetchBusy.delete(key)
      }
    }, 40)
  }

  /* ── 满分 10.0 的四季贴图（主人 2026-12-09） ──
     内置 assets/fullmark-{spring,summer,autumn,winter}.jpg；
     用户自定义存在 <home>/fullmarks/all.<ext> 或 <season>.<ext>；
     all 有图时优先，否则按季节取自定义，再否则取内置。 */
  const FM_SEASONS = ['spring', 'summer', 'autumn', 'winter']
  const fmDir = () => join(home, 'fullmarks')
  const fmFind = (key) => {
    try {
      for (const ext of ['png', 'jpg', 'jpeg', 'webp']) {
        const f = join(fmDir(), key + '.' + ext)
        if (existsSync(f)) return f
      }
    } catch { /* ignore */ }
    return ''
  }
  const fmSeason = (q) => {
    const v = String((q && typeof q.get === 'function' ? q.get('season') : '') || '').toLowerCase()
    return FM_SEASONS.includes(v) ? v : ''
  }
  const FM_BUILTIN = (season) => join(PLUGIN_DIR, 'assets', 'fullmark-' + season + '.jpg')
  /* 「全年」这一格的默认图：主人换成了 10.0 + 鲸鱼娘那张（2026-12-11），
     文件不固定扩展名，按 webp → png → jpg 找第一个存在的。 */
  const FM_BUILTIN_ALL = () => {
    for (const f of ['fullmark-all.webp', 'fullmark-all.png', 'fullmark-all.jpg']) {
      const p = join(PLUGIN_DIR, 'assets', f)
      if (existsSync(p)) return p
    }
    return ''
  }
  /* 按四立把某个时刻换算成季节（与前端 seasonOfNow 同一套口径） */
  const FM_SEASON_ORDER = ['spring', 'summer', 'autumn', 'winter']
  const seasonOfDate = (v) => {
    let d = null
    try { d = v ? new Date(v) : new Date() } catch { d = new Date() }
    if (!d || Number.isNaN(d.getTime())) d = new Date()
    const key = (d.getMonth() + 1) * 100 + d.getDate()
    if (key >= 204 && key < 505) return 'spring'
    if (key >= 505 && key < 807) return 'summer'
    if (key >= 807 && key < 1107) return 'autumn'
    return 'winter'
  }

  const routes = {
    /* 本机小模型探活：只从服务端访问 127.0.0.1:11434，避免浏览器 CORS */
    '/localai/status': {
      methods: ['POST'],
      handler: async (q, body) => {
        const { localAiStatus } = await import('./lib/localai.mjs')
        const r = await localAiStatus({ endpoint: String(body?.endpoint || ''), model: String(body?.model || '') })
        return ok(r)
      },
    },
    '/follow': {
      methods: ['POST'],
      handler: async (q, body) => {
        const id = String(body?.artistId || '').trim()
        const restrict = String(body?.restrict || 'public').toLowerCase() === 'private' ? 'private' : 'public'
        if (!/^\d+$/.test(id)) return bad(400, '缺少 artistId')
        if (accMode() === 'batched') {
          const added = pushAcc({ kind: 'follow', userId: id, restrict })
          maybeFlushAcc(3000)
          return ok({ queued: added, restrict, id, pending: accPending() })
        }
        const out = await appApiJson('https://app-api.pixiv.net/v1/user/follow/add', {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: 'restrict=' + restrict + '&user_id=' + id,
        }).catch((e) => {
          if (isNetErr(e?.message)) throw new Error(netHint(e))
          throw new Error('pixiv 授权已过期或不可用，请重新扫码登录刷Pixiv 后再试（' + String(e.message).slice(0, 60) + '）')
        })
        refreshFollowingFile().catch(() => {})
        return ok({ restrict, id, raw: out })
      },
    },
    '/unfollow': {
      methods: ['POST'],
      handler: (q, body) => {
        const id = String(body?.artistId || '').trim()
        if (!/^\d+$/.test(id)) return bad(400, '缺少 artistId')
        if (accMode() === 'batched') {
          const added = pushAcc({ kind: 'unfollow', userId: id })
          maybeFlushAcc(3000)
          return ok({ queued: added, id, pending: accPending() })
        }
        return appApiJson('https://app-api.pixiv.net/v1/user/follow/delete', {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: 'user_id=' + id,
        }).then((r) => { refreshFollowingFile().catch(() => {}); return ok({ id, raw: r }) })
          .catch((e) => { throw new Error(netHint(e)) })
      },
    },

    '/ping': { methods: ['GET'], handler: () => ok({ name: 'pixiv-gallery', at: new Date().toISOString() }) },

    '/netcheck': {
      methods: ['GET'],
      handler: async () => {
        const r = await probeNetwork()
        /* 图片直连旁路的计数一起带出去：界面/日志里能看出它到底被用过没有 */
        const imageDirect = { ...imageDirectStats, enabled: isDirectImageEnabled() }
        return r.ok ? ok({ ...r, imageDirect }) : { status: 200, body: { ok: false, ...r, imageDirect } }
      },
    },
    '/latency': {
      methods: ['GET'],
      handler: async () => {
        const r = await measurePixiv()
        return r.ok ? ok(r) : { status: 200, body: { ok: false, ...r } }
      },
    },

    '/update': {
      methods: ['GET', 'POST'],
      handler: async (q) => {
        const state = load()
        const t = ghTarget()
        if (!t) return { status: 200, body: { ok: false, error: '项目地址不是 GitHub 仓库' } }
        const force = String(q?.get?.('force') || '') === '1'
        const cached = state.config?.githubUpdate
        /* 两分钟内、且缓存是对着当前版本查的 → 直接复用。GitHub 匿名 API 每个出口 IP 每小时只有 60 次，
           设置页每挂载一次就烧掉四五个额度太浪费。 */
        if (!force && cached && Number(cached.at) > 0 && Date.now() - Number(cached.at) < 120000 && stripVer(cached.version) === GALLERY_VERSION) {
          return ok({ ...cached, cached: true })
        }
        const apiBase = `https://api.github.com/repos/${t.owner}/${t.repo}`
        try {
          /* API 被限流（本机／共享出口 IP 都可能）时自动降级：概览走 ungh.cc、版本与 README 走 raw，
             宁可少一个提交号，也别让「检查更新」变成一个红色错误。 */
          const { info, fallback } = await remoteRepoInfo(t)
          const branch = String(info?.default_branch || 'main')
          let rel = null
          if (!fallback) { try { rel = await fetchJson(`${apiBase}/releases/latest`) } catch { /* 没有 release 不算失败 */ } }
          let commit = null
          if (!fallback) { try { commit = await fetchJson(`${apiBase}/commits/${encodeURIComponent(branch)}`) } catch { /* ignore */ } }
          const remoteVersion = await remoteVersionOf(t, branch).catch(() => '')
          const latest = String(rel?.tag_name || rel?.name || (remoteVersion ? 'v' + remoteVersion : ''))
          let notes = []
          let noteSource = ''
          if (rel?.body) {
            notes = String(rel.body).split(/\r?\n/).map((s) => s.trim()).filter(Boolean).slice(0, 12)
            noteSource = 'release'
          }
          if (!notes.length) {
            /* 没有 Release body：从 README 的更新日志里抠出这一版那一节 —— 给人看的是人话，不是提交号 */
            let text = ''
            try {
              const raw = await fetchJson(`${apiBase}/contents/README.md?ref=${encodeURIComponent(branch)}&t=${Date.now()}`)
              text = raw?.content ? Buffer.from(String(raw.content).replace(/\s/g, ''), 'base64').toString('utf8') : ''
            } catch { /* 落到 raw */ }
            if (!text) {
              try {
                const res = await proxiedGet(`https://raw.githubusercontent.com/${t.owner}/${t.repo}/${encodeURIComponent(branch)}/README.md?t=${Date.now()}`, { timeout: 15000 })
                if (res.status === 200) text = res.body.toString('utf8')
              } catch { /* ignore */ }
            }
            const got = notesFromReadme(text, stripVer(latest))
            if (got.length) { notes = got; noteSource = 'README' }
          }
          if (!notes.length && commit?.commit?.message) {
            notes = String(commit.commit.message).split(/\r?\n/).map((s) => s.trim()).filter(Boolean).slice(0, 8)
            noteSource = 'commit'
          }
          const updatedAt = String(rel?.published_at || commit?.commit?.committer?.date || commit?.commit?.author?.date || info?.pushed_at || '')
          const payload = {
            version: GALLERY_VERSION,
            latest,
            update: Boolean(latest) && cmpVer(latest, GALLERY_VERSION) > 0,
            stars: Number(info?.stargazers_count) || 0,
            forks: Number(info?.forks_count) || 0,
            updatedAt,
            notes,
            noteSource,
            sha: String(commit?.sha || '').slice(0, 7),
            url: info?.html_url || t.projectUrl,
            repo: t.projectUrl,
            branch,
            fallback,
            at: Date.now(),
          }
          state.config.githubStars = payload.stars
          state.config.githubLatest = latest
          state.config.githubUpdate = payload
          save()
          return ok(payload)
        } catch (e) {
          log(`检查更新失败：${e?.stack || e?.message || e}`)
          return { status: 200, body: { ok: false, error: String(e?.message ?? e), version: GALLERY_VERSION } }
        }
      },
    },

    /* 装更新：下载 main 的 zip → 解到临时目录 → 整份盖回插件自己的源码目录。
       只动代码，不碰用户数据（数据在 ~/.dsh/…）。装完要重启 DSH 才生效。 */
    '/update/install': {
      methods: ['POST'],
      handler: async (q, body) => {
        const t = ghTarget()
        if (!t) return bad(400, '项目地址不是 GitHub 仓库')
        const dryRun = Boolean(body?.dryRun)
        /* force：版本号没变也要重装仓库最新代码 —— 修好同版本 bug 后，用户靠这一手补上 */
        const force = Boolean(body?.force)
        const srcDir = dirname(fileURLToPath(import.meta.url))
        let remoteVersion = ''
        let branch = String(body?.branch || 'main')
        try {
          /* 限流时 remoteRepoInfo 会给出默认分支，版本号再由 remoteVersionOf 从 raw 兜底拿 */
          const probe = await remoteRepoInfo(t).catch(() => null)
          branch = String(body?.branch || probe?.info?.default_branch || 'main')
          remoteVersion = await remoteVersionOf(t, branch)
        } catch (e) {
          if (!dryRun) return bad(502, `读取远程版本失败：${String(e?.message ?? e).slice(0, 160)}`)
        }
        if (!dryRun && !force && remoteVersion && cmpVer(remoteVersion, GALLERY_VERSION) <= 0) {
          return bad(409, `已经是最新版本（${GALLERY_VERSION}）`)
        }
        const root = mkdtempSync(join(tmpdir(), 'gallery-upd-'))
        try {
          const zipPath = join(root, 'src.zip')
          const res = await proxiedGet(`https://codeload.github.com/${t.owner}/${t.repo}/zip/refs/heads/${encodeURIComponent(branch)}`, {
            timeout: 120000,
            headers: { accept: 'application/zip' },
          })
          if (res.status !== 200) return bad(502, `下载安装包失败（HTTP ${res.status}）`)
          writeFileSync(zipPath, res.body)
          const exDir = join(root, 'x')
          mkdirSync(exDir, { recursive: true })
          const tarExe = join(String(process.env.SystemRoot || 'C:\\Windows'), 'System32', 'tar.exe')
          const tar = await runCmd(existsSync(tarExe) ? tarExe : 'tar', ['-xf', zipPath, '-C', exDir], { timeout: 180000 })
          if (!tar.ok) return bad(500, `解压失败：${(tar.err || tar.out || '').slice(0, 200)}`)
          const top = readdirSync(exDir).find((n) => statSync(join(exDir, n)).isDirectory())
          if (!top) return bad(500, '安装包结构异常（没有顶层目录）')
          const unpacked = join(exDir, top)
          let files = 0
          const walk = (d) => {
            for (const n of readdirSync(d)) {
              const p = join(d, n)
              if (statSync(p).isDirectory()) walk(p)
              else files += 1
            }
          }
          walk(unpacked)
          if (dryRun) {
            return ok({ dryRun: true, remoteVersion, zipBytes: res.body.length, files, target: srcDir, branch })
          }
          const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)
          const backup = `${srcDir}.bak-${stamp}`
          try {
            cpSync(srcDir, backup, {
              recursive: true,
              force: true,
              filter: (s) => !/[\\/]node_modules([\\/]|$)/.test(s) && !/[\\/]\.git([\\/]|$)/.test(s),
            })
          } catch (e) {
            log(`更新前备份失败（继续安装）：${e?.message ?? e}`)
          }
          /* 逐个文件盖回去：单个文件被占用（EACCES / EPERM）只记下来、不中断整次更新。
             以前是一句 cpSync 整树覆盖 —— assets 里只要有一张图正被读（或被杀软锁着），
             整次更新就在这里抛错，前端只看到一条红色的「安装失败：EACCES」。 */
          const skipped = []
          const copyTree = (from, to) => {
            let names = []
            try { names = readdirSync(from) } catch { skipped.push(to); return }
            for (const n of names) {
              if (/[\\/]node_modules([\\/]|$)|[\\/]\.git([\\/]|$)/.test(join(from, n))) continue
              const s = join(from, n)
              const d = join(to, n)
              let st
              try { st = statSync(s) } catch { continue }
              if (st.isDirectory()) {
                try { mkdirSync(d, { recursive: true }) } catch { skipped.push(n); continue }
                copyTree(s, d)
              } else {
                try { cpSync(s, d, { force: true }) } catch { skipped.push(d.startsWith(srcDir) ? d.slice(srcDir.length + 1) : n) }
              }
            }
          }
          copyTree(unpacked, srcDir)
          if (skipped.length) log(`更新：${skipped.length} 个文件被占用跳过 —— ${skipped.slice(0, 8).join('、')}`)
          log(`已安装更新：${GALLERY_VERSION} → ${remoteVersion || '?'}（${files} 个文件，备份 ${backup}）`)
          try {
            const st2 = load()
            delete st2.config.githubUpdate
            save()
          } catch { /* ignore */ }
          return ok({ installed: remoteVersion || '', from: GALLERY_VERSION, files, bytes: res.body.length, backup, skipped, needsRestart: true })
        } catch (e) {
          log(`安装更新失败：${e?.stack || e?.message || e}`)
          return bad(500, String(e?.message ?? e))
        } finally {
          try { rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
        }
      },
    },

    '/r18g/check': {
      methods: ['GET'],
      handler: async (q) => {
        const now = Date.now()
        const force = String(q?.get?.('force') || '') === '1'
        /* mode=work：跳过「读设置页」，直接走作品页探测。运行测试与排错用它单独验证那一条路。 */
        const onlyWork = String(q?.get?.('mode') || '') === 'work'
        /* 缓存分两档：真的读到了设置页 → 5 分钟内不用再读；
           读不到（搜索兜底 / 全 null）→ 40 秒就让它重试，别让"暂时读不到"钉死 10 分钟。 */
        const known = !!r18gCache && (r18gCache.source === 'settings' || r18gCache.source === 'work')
          && ((r18gCache.r18 && r18gCache.r18.enabled !== null && r18gCache.r18.enabled !== undefined)
            || (r18gCache.r18g && r18gCache.r18g.enabled !== null && r18gCache.r18g.enabled !== undefined))
        const keepMs = known ? 5 * 60 * 1000 : 40 * 1000
        if (!force && r18gCache && now - Number(r18gCache.at || 0) < keepMs) return ok(r18gCache)
        /* 一、先读账号设置页（准确）；读不到才退回搜索探测（只是猜测）。 */
        try {
          if (onlyWork) throw new Error('skipped')
          const f = await viewingFlags()
          if (f && (f.r18 !== null || f.r18g !== null)) {
            /* 三态：true 开着 / false 关着 / null 没读到。绝不能用 !== false 把 null 当成开着。 */
            const tri = (v) => (v === null || v === undefined ? null : v === true)
            const out = {
              enabled: tri(f.r18g),
              sample: f.r18g ? 1 : 0,
              total: 1,
              r18: { enabled: tri(f.r18), sample: f.r18 ? 1 : 0, total: 1 },
              r18g: { enabled: tri(f.r18g), sample: f.r18g ? 1 : 0, total: 1 },
              ai: f.ai,
              source: 'settings',
              at: now,
            }
            r18gCache = out
            return ok(out)
          }
        } catch (e) { if (!onlyWork) log('读分级设置页失败，退回搜索探测：' + String(e?.message ?? e)) }
        /* 二、直接打开一张带 R-18 / R-18G 的作品页，看它自己的分级标签。
           打得开、且分级就是那一档 ＝ 这一档能用；打不开（404/403/被跳登录）＝ 账号没开。
           这比「搜索采样」准得多：搜索的 mode=all 并不过滤，只能猜。 */
        try {
          const st = load()
          const meta = st.workMeta || {}
          const idsWith = (want) => Object.keys(meta).filter((id) => {
            const tags = (meta[id]?.tags || []).map((x) => String(x).toUpperCase())
            return tags.indexOf(want) >= 0
          })
          const pickId = (want, trust) => {
            const a = idsWith(want)
            if (a.length) return { id: a[a.length - 1], trust: 'library' }
            const b = trust ? idsWith(trust) : []
            if (b.length) return { id: b[b.length - 1], trust: 'library' }
            return null
          }
          const openWork = async (id) => {
            try {
              const j = await proxiedJson('https://www.pixiv.net/ajax/illust/' + encodeURIComponent(id), {
                headers: pixivHeaders('https://www.pixiv.net/artworks/' + id),
              })
              if (!j || j.error || j.err) return { id, opened: false, message: String(j?.message || j?.err || '打不开这张作品') }
              const b = j.body || {}
              return { id, opened: true, xRestrict: Number(b.xRestrict) || 0, title: String(b.title || '').slice(0, 60) }
            } catch (e) { return { id, opened: false, message: String(e?.message ?? e) } }
          }
          /* 没有本地样本就现搜一张：按 R-18G 标签搜最新的，取列表里 xRestrict>=2 的那件 */
          const searchId = async (tag, want) => {
            try {
              const w = encodeURIComponent(tag)
              const url = 'https://www.pixiv.net/ajax/search/artworks/' + w + '?word=' + w + '&order=date_d&mode=all&p=1&s_mode=s_tag&type=all&lang=zh'
              const j = await proxiedJson(url, { headers: pixivHeaders('https://www.pixiv.net/') })
              const body = j?.body || {}
              const list = body?.illustManga?.data || body?.illust?.data || []
              const hit = list.find((x) => Number(x.xRestrict) >= want) || list[0]
              return hit ? String(hit.id) : ''
            } catch { return '' }
          }
          const judge = async (want, tag) => {
            let pick = pickId(want, want === 'R-18G' ? 'R-18' : '')
            if (!pick) {
              const sid = await searchId(tag, want === 'R-18G' ? 2 : 1)
              if (sid) pick = { id: sid, trust: 'search' }
            }
            if (!pick) return { enabled: null, error: '手上没有可以试开的作品' }
            const w = await openWork(pick.id)
            if (!w.opened) return { enabled: false, opened: false, id: pick.id, trust: pick.trust, message: w.message, sample: 0, total: 1 }
            const okFlag = want === 'R-18G' ? w.xRestrict >= 2 : w.xRestrict >= 1
            return { enabled: okFlag, opened: true, id: pick.id, trust: pick.trust, xRestrict: w.xRestrict, title: w.title, sample: okFlag ? 1 : 0, total: 1 }
          }
          const r18w = await judge('R-18', 'R-18')
          const r18gw = await judge('R-18G', 'R-18G')
          if (r18w.enabled !== null || r18gw.enabled !== null) {
            const out = {
              enabled: r18gw.enabled,
              sample: Number(r18gw.sample) || 0,
              total: 1,
              r18: r18w,
              r18g: r18gw,
              ai: false,
              source: 'work',
              at: now,
            }
            r18gCache = out
            return ok(out)
          }
        } catch (e) { log('打开作品页验分级失败，退回搜索探测：' + String(e?.message ?? e)) }
        /* 分两档探：账号没在 pixiv 网页里打开某档，「閲覧制限」会把结果直接滤空。
           R-18 与 R-18G 各探一次，前端按预设的 ratingMode 只报缺的那档。 */
        const probe = async (tag, want) => {
          try {
            const w = encodeURIComponent(tag)
            const url = 'https://www.pixiv.net/ajax/search/artworks/' + w + '?word=' + w + '&order=date_d&mode=all&p=1&s_mode=s_tag&type=all&lang=zh'
            const j = await proxiedJson(url, { headers: pixivHeaders('https://www.pixiv.net/') })
            const body = j?.body || {}
            const list = body?.illustManga?.data || body?.illust?.data || []
            let hits = list.filter((x) => Number(x.xRestrict) >= want).length
            if (!hits && list.length) {
              for (const it of list.slice(0, 4)) {
                try {
                  const m = await workMeta(String(it.id))
                  const r = String(m?.rating || '')
                  if (want >= 2 ? r === 'r18g' : (r === 'r18' || r === 'r18g')) hits += 1
                } catch { /* ignore */ }
              }
            }
            return { enabled: hits > 0, sample: hits, total: list.length }
          } catch (e) { return { enabled: null, sample: 0, total: 0, error: String(e?.message ?? e) } }
        }
        const r18 = await probe('R-18', 1)
        const r18g = await probe('R-18G', 2)
        /* 搜索命中率证明不了账号开关（mode=all 这个参数并不过滤），只能当参考。
           所以整块标 uncertain：前端把它当「没确认」，既不当开着也不当关着。 */
        const out = {
          enabled: null,
          unknown: true,
          sample: r18g.sample,
          total: r18g.total,
          r18: { ...r18, uncertain: true },
          r18g: { ...r18g, uncertain: true },
          source: 'search',
          at: now,
        }
        if (r18.error) out.error = r18.error
        else if (r18g.error) out.error = r18g.error
        r18gCache = out
        return ok(out)
      },
    },

    /* 画廊运行测试：pixiv 连接 / 刷Pixiv 依赖 / 账号登录 / 默认预设试跑 / 偏好预设 */
    '/selftest': {
      methods: ['POST'],
      handler: async () => {
        const t0 = Date.now()
        const steps = []
        const push = (id, okFlag, detail, extra) => steps.push({ id, ok: Boolean(okFlag), detail: String(detail || ''), ...(extra || {}) })
        // 1) pixiv 连接
        try {
          const t = Date.now()
          const w = encodeURIComponent('ロリ')
          const url = 'https://www.pixiv.net/ajax/search/artworks/' + w + '?word=' + w + '&order=date_d&mode=all&p=1&s_mode=s_tag&type=all&lang=zh'
          const j = await proxiedJson(url, { headers: pixivHeaders() })
          const ms = Date.now() - t
          const n = ((j && j.body && j.body.illustManga && j.body.illustManga.data) || []).length
          const route = (() => { try { return currentRoute() } catch { return '' } })()
          const tries = (() => { try { return routeReport() } catch { return [] } })()
          const trail = Array.isArray(tries) && tries.length > 1
            ? `；换路：${tries.map((x) => x.route + (x.ok ? ' ✓' : ' ✗ ' + String(x.error || '').slice(0, 40))).join(' → ')}`
            : ''
          const way = route ? `经代理 ${route}` : '直连'
          push('pixiv', j && j.error === false && n > 0, n > 0
            ? (`pixiv 连接正常（${way}），首屏返回 ${n} 条（${ms}ms）${trail}`)
            : (`pixiv 返回空列表（${way}，${ms}ms）—— 可能被限流，换个节点或等 10–20 分钟${trail}`))
        } catch (e) {
          const tries = (() => { try { return routeReport() } catch { return [] } })()
          const trail = Array.isArray(tries) && tries.length
            ? `（试过：${tries.map((x) => x.route + (x.ok ? ' ✓' : ' ✗ ' + String(x.error || '').slice(0, 40))).join(' → ')}）`
            : ''
          push('pixiv', false, '直连和代理都没连上 pixiv：' + (e && e.message ? e.message : e) + trail)
        }
        // 2) 刷Pixiv 依赖：和 /status 用同一套判据（config.json + credential.json + 登录态），
        //    别再拿早已不存在的 state.json 当门神——那会让这一步永远报红。
        const cfgOk = existsSync(join(pixiv, 'config.json'))
        const credOk = existsSync(join(pixiv, 'credential.json'))
        const authState = String(readJson(join(pixiv, 'config.json'), {})?.authState || '')
        const missing = [cfgOk ? '' : 'config.json', credOk ? '' : 'credential.json'].filter(Boolean)
        const okScroll = cfgOk && credOk
        push('scroll', okScroll, okScroll
          ? (`刷Pixiv 数据可读（${pixiv}；登录态 ${authState || '未知'}）`)
          : (`找不到刷Pixiv 插件数据（${pixiv}）：缺 ${missing.join(' / ') || '登录记录'}`))
        // 3) 账号登录 + R18/R18G 开关
        let r18 = false
        let r18g = false
        const searchRating = async (word, minX) => {
          const w = encodeURIComponent(word)
          const url = 'https://www.pixiv.net/ajax/search/artworks/' + w + '?word=' + w + '&order=date_d&mode=all&p=1&s_mode=s_tag&type=all&lang=zh'
          const j = await proxiedJson(url, { headers: pixivHeaders() })
          const list = ((j && j.body && ((j.body.illustManga && j.body.illustManga.data) || (j.body.illust && j.body.illust.data))) || [])
          return list.some((x) => Number(x.xRestrict) >= minX)
        }
        try { r18 = await searchRating('R-18', 1) } catch { r18 = false }
        try { r18g = await searchRating('R-18G', 2) } catch { r18g = false }
        try {
          const j = await proxiedJson('https://www.pixiv.net/ajax/illust/151548095/pages?lang=zh', { headers: pixivHeaders() })
          const okLogin = j && j.error === false && Array.isArray(j.body) && j.body.length > 0
          push('login', okLogin, okLogin ? ('账号登录正常，R-18G 作品页面可读（' + j.body.length + ' 张）') : '未登录：读不到需要登录的 R-18G 页面')
        } catch (e) { push('login', false, '登录检测失败：' + (e && e.message ? e.message : e)) }
        // 4) 偏好预设 / 喜爱标签
        const st = load()
        const customs = allPresets(st).filter((x) => !x.builtin)
        let created = ''
        if (!customs.length) {
          try {
            const r = savePreset(st, { name: '我的预设', favoriteTags: [] })
            st.config.runPresets = r.presets
            st.config.runPresetActive = r.activePreset
            st.config.runPresetDraft = r.presetDraft
            save()
            created = '已自动新建空预设「我的预设」（标签为空，可手动添加）'
          } catch (e) { created = '新建空预设失败：' + (e && e.message ? e.message : e) }
        }
        const act = activePreset(load())
        const favs = [...new Set([...(st.config.favoriteTags || []), ...((act && act.favoriteTags) || [])])]
        const needTags = favs.length === 0
        push('prefs', !needTags, needTags ? '喜爱标签为空，需要先添加几个标签才能跑通默认预设' : ('偏好预设已读取（喜爱标签 ' + favs.length + ' 个）' + (created ? '；' + created : '')), { needTags, created })
        // 5) 默认预设试跑（probe：1 个搜索词、1 页、40 件详情，不落盘）
        if (!needTags) {
          const builtins = allPresets(load()).filter((x) => x.builtin)
          for (const bp of builtins) {
            const isSese = String(bp.name).indexOf('涩涩') >= 0
            if (isSese && bp.manMode && !r18g) { push('preset:' + bp.name, true, '已跳过（没开 R-18G 开关）', { skipped: true }); continue }
            if (isSese && !bp.manMode && !r18) { push('preset:' + bp.name, true, '已跳过（没开 R-18 开关）', { skipped: true }); continue }
            try {
              const t = Date.now()
              const r = await (await loadFastrun()).runFastRound({ home, pixiv, preset: { ...bp, cards: 6 }, skipIds: new Set(), probe: true, dryRun: true, log: (m) => log('[selftest] ' + m) })
              // 能抓、能筛、正常收尾但一件没选中，是「这批预览里没有能过筛的作品」，不是通路故障；
              // 只有一件都没扫到（scanned=0）或抛错才算红。
              const softZero = r.staged === 0 && Number(r.scanned) > 0
              push('preset:' + bp.name, r.staged > 0 || softZero, '扫描 ' + r.scanned + ' 件，试选 ' + r.staged + ' 件（' + (Date.now() - t) + 'ms）' + (r.reason ? '；' + r.reason : '') + (softZero ? '（通路正常：能抓能筛，这批预览里没有能过筛的）' : ''), { staged: r.staged })
            } catch (e) { push('preset:' + bp.name, false, '试跑失败：' + (e && e.message ? e.message : e)) }
          }
        }
        // 6) 看图通路（视觉后端）：新用户最容易卡在这里，所以只探通路、不塞图片（便宜、几秒内回来）。
        //    三渠道的顺序是 自定义端点 → 本机网关(8326) → 宿主模型；宿主兜底与网关首选都是 DeepSeek。
        try {
          const v = await loadVision()
          const vcfg = load().config || {}
          const vs = await v.visionStatus(ctx, { config: vcfg })
          const hub = (vs && vs.hub) || {}
          const gw = (vs && vs.gateway) || {}
          const chans = Array.isArray(vs && vs.channels) ? vs.channels : []
          const custom = String(vcfg.visionBaseUrl || '').trim()
          push('vision:hub', !!hub.installed, hub.installed
            ? ('已装 dsh-providers-hub' + (hub.version ? ' ' + hub.version : '') + '：可选增强，不是依赖')
            : '没装 dsh-providers-hub：不影响使用；设置 → 视觉后端 可一键安装，或填一家自定义端点', { installed: !!hub.installed })
          push('vision:gateway', !!gw.ok, gw.ok
            ? ('本机网关正常（127.0.0.1:' + (gw.port || 8326) + '），可列出 ' + (gw.models || 0) + ' 个模型；首选用 DeepSeek（deepseek-official/deepseek-flash 优先）')
            : ('本机网关不通' + (gw.error ? '：' + String(gw.error).slice(0, 120) : '') + '；这不致命，会退到自定义端点或宿主自带的 DeepSeek 视觉模型'), { models: gw.models || 0 })
          const first = chans[0] || null
          push('vision', chans.length > 0, first
            ? ('看图会走 ' + first.kind + '：' + (first.model || '自动') + (custom ? '（自定义端点在先）' : '')
              + '；三条都不可用时，最后落到 DSH 宿主的 DeepSeek 视觉模型兜底')
            : '没有可用的看图渠道：填一家自定义端点，或确认 DSH 里能看到 DeepSeek 模型（兜底那一路也要它）',
          { channels: chans.map((c) => c.kind + ':' + (c.model || '')) })
        } catch (e) {
          push('vision', false, '看图通路检测失败：' + (e && e.message ? e.message : e))
        }
        return ok({ steps, needTags, r18, r18g, created, version: GALLERY_VERSION, ms: Date.now() - t0 })
      },
    },

    /* ── 登录依赖自检：没装 playwright-core 的用户，账号密码登录会直接失败 ── */
    '/logout': {
      methods: ['POST'],
      handler: async () => {
        try { rmSync(join(pixiv, 'credential.json'), { force: true }) } catch { /* ignore */ }
        try {
          const cfgPath = join(pixiv, 'config.json')
          const cfg = readJson(cfgPath, {})
          cfg.authState = ''
          cfg.pixivId = ''
          writeJson(cfgPath, cfg)
        } catch { /* ignore */ }
        log('已退出 pixiv 登录（credential.json 已删除）')
        return ok({ ok: true })
      },
    },
    '/login/deps': {
      methods: ['GET'],
      handler: () => {
        const st = loginPlaywrightStatus()
        return ok({
          ok: st.ok,
          dir: st.dir || '',
          scroll: st.scroll || '',
          own: st.own,
          error: st.ok ? '' : (st.scroll ? '刷Pixiv 目录里缺少 playwright-core，账号密码登录不可用' : '没装刷Pixiv 插件，无法使用浏览器登录'),
        })
      },
    },
    '/login/deps/install': {
      methods: ['POST'],
      handler: async () => {
        const r = await installPlaywrightCore({ log })
        return ok({ ok: r.ok, dir: r.dir || '', cwd: r.cwd || '', error: r.error || '', log: r.log || '' })
      },
    },
    /* ── 浏览器登录获取 refresh_token：复用刷Pixiv 的完整 OAuth 流程 ── */
    '/login/browser/start': {
      methods: ['POST'],
      handler: async () => {
        const scroll = pixivScrollDir()
        if (!scroll) return bad(400, '没装刷Pixiv 插件，拿不到浏览器登录流程')
        const dep = loginPlaywrightStatus()
        if (!dep.ok) {
          const fixed = await installPlaywrightCore({ log })
          if (!fixed.ok) return bad(400, '登录组件装不上：' + (fixed.error || '未知原因'))
        }
        const jobId = 'lb' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
        loginJobs.set(jobId, { state: 'running', step: '正在启动浏览器…', at: Date.now() })
        ;(async () => {
          try {
            const mod = await import(pathToFileURL(join(scroll, 'lib', 'login-pixiv.mjs')).href)
            const r = await mod.loginWithBrowser({
              mode: 'edge',
              pixivId: '',
              password: '',
              home: pixiv,
              onStep: (step) => {
                const j = loginJobs.get(jobId)
                if (j) { j.step = String(step || ''); j.at = Date.now() }
              },
            })
            const j = loginJobs.get(jobId)
            if (!j) return
            if (r.ok) {
              j.state = 'ok'
              j.step = '已拿到 refresh_token'
              let cred = r.credential || {}
              try { cred = { ...cred, ...JSON.parse(readFileSync(join(pixiv, 'credential.json'), 'utf8')) } } catch {}
              j.refreshToken = cred.refreshToken || ''
              j.pixivId = cred.pixivId || ''
              j.userId = cred.userId || ''
              try {
                const pc = readJson(join(pixiv, 'config.json'), {})
                pc.authState = 'ok'
                if (j.pixivId) pc.pixivId = j.pixivId
                if (j.userId) pc.userId = j.userId
                writeJson(join(pixiv, 'config.json'), pc)
              } catch {}
              log('浏览器登录成功：' + (j.pixivId || j.userId || 'pixiv 账号'))
            } else {
              j.state = 'failed'
              j.step = ''
              j.error = r.message || r.state || '登录失败'
              log('浏览器登录失败：' + j.error)
            }
          } catch (e) {
            const j = loginJobs.get(jobId)
            if (j) { j.state = 'failed'; j.error = String(e?.message ?? e); j.step = '' }
            log('浏览器登录异常：' + String(e?.message ?? e))
          } finally {
            setTimeout(() => loginJobs.delete(jobId), 10 * 60 * 1000).unref?.()
          }
        })()
        return ok({ jobId })
      },
    },
    '/login/browser/poll': {
      methods: ['GET'],
      handler: (q) => {
        const j = loginJobs.get(String(q.get('jobId') || ''))
        if (!j) return bad(404, '登录任务不存在或已过期，请重试')
        return ok({
          state: j.state,
          step: j.step || '',
          error: j.error || '',
          refreshToken: j.refreshToken || '',
          pixivId: j.pixivId || '',
          userId: j.userId || '',
        })
      },
    },
    '/deps/install': {
      methods: ['POST'],
      handler: async (body) => { const r = await installPixivPlugin(body && body.repo); return r.ok ? ok(r) : bad(400, r.error || '安装失败', { steps: r.steps }) },
    },

    '/status': {
      methods: ['GET'],
      handler: () => {
        const cfg = readJson(join(pixiv, 'config.json'), {})
        const pixivDep = (() => {
          const configExists = existsSync(join(pixiv, 'config.json'))
          const credentialExists = existsSync(join(pixiv, 'credential.json'))
          const cred = credentialExists ? readJson(join(pixiv, 'credential.json'), {}) : {}
          const authState = String(cfg?.authState || (cred && cred.refreshToken ? 'ok' : ''))
          return {
            home: pixiv,
            configExists,
            credentialExists,
            authState,
            pixivId: String(cfg?.pixivId || cred?.pixivId || ''),
            pluginDir: pixivScrollDir(),
            pluginInstalled: pixivPluginLoaded(),
            ok: configExists && credentialExists && authState === 'ok',
            repo: PIXIV_SCROLL_REPO,
          }
        })()
        const stateForSweep = load()
        if (Date.now() - LAST_SWEEP_AT > 60_000) {
          LAST_SWEEP_AT = Date.now()
          try { sweepLowScoreTrash(stateForSweep) } catch (e) { log('低分回收失败：' + (e?.message ?? e)) }
        }
        const nowMs = Date.now()
        let st = STATUS_MEMO
        if (!st || nowMs - STATUS_MEMO_AT > 2_000) {
          st = summary(pixiv, stateForSweep)
          STATUS_MEMO = st
          STATUS_MEMO_AT = nowMs
        }
        return ok({
          ...st,
          bootId: BOOT_ID,
          version: GALLERY_VERSION,
          pixivHome: pixiv,
          galleryHome: home,
          workspacePath: workspaceDirOf(pixiv, cfg),
          previewPort: Number(cfg.previewPort) || 47825,
          hasFeedback: existsSync(join(pixiv, 'gallery-feedback.md')),
          pixivDep,
        })
      },
    },

    /** 恢复默认设置：config 回到出厂默认；作品 / 评分 / 回收站不动 */
    '/config/reload': {
      methods: ['POST'],
      handler: () => {
        const st = stateRef?.state
        if (!st) return ok({ config: null })
        const fresh = load()
        if (fresh?.config) st.config = fresh.config
        save()
        log('配置已从磁盘重新读取（settings reload）')
        return ok({ config: st.config })
      },
    },
    // 「设置项」与「个人口味数据」是两回事：
    // 恢复默认只动开关 / 阈值 / 参数；喜爱标签、口味预设、口味画像、作品库一律保留。
    // 想连口味一起清，走下面的 /data/clear。
    '/config/reset': {
      methods: ['POST'],
      handler: () => {
        const st = load()
        try { writeJson(join(home, 'settings-backup-' + Date.now() + '.json'), st.config || {}) } catch { /* ignore */ }
        const b = blankState()
        const keep = {}
        for (const k of PERSONAL_CFG_KEYS) if (st.config && st.config[k] !== undefined) keep[k] = st.config[k]
        st.config = { ...b.config, ...keep, defaultsRev: 1 }
        save()
        log('设置项已恢复默认（个人口味数据保留）')
        return ok({ config: st.config })
      },
    },
    '/data/clear': {
      methods: ['POST'],
      handler: () => {
        const st = load()
        try { writeJson(join(home, 'data-backup-' + Date.now() + '.json'), st) } catch { /* ignore */ }
        const b = blankState()
        for (const k of DATA_KEYS) st[k] = b[k]
        const c = st.config
        c.favoriteTags = []
        c.tagOverrides = {}
        c.tagAliases = {}
        c.hiddenTags = []
        c.autoFollowedTags = []
        c.scoreStops = b.config.scoreStops
        c.scoreLabels = b.config.scoreLabels
        c.scoreLabelColors = b.config.scoreLabelColors
        c.runKeywords = ''
        c.runBlacklist = ''
        c.runMustMatch = ''
        c.runCards = b.config.runCards
        c.runImages = b.config.runImages
        c.runPresets = []
        c.runStrictness = ''
        delete c.runPresetDraft
        c.runPresetActive = '谁不喜欢小萝莉（妈妈）？❤️'
        c.presets = [makeInitPreset([], b.config.scoreStops)]
        c.activePreset = 'p-init'
        c.lastPresetSwitch = Date.now()
        save()
        log('个人数据已清空（作品库 / 评分 / 回收站 / 口味）')
        return ok({ config: st.config })
      },
    },
    '/config': {
      methods: ['GET', 'POST'],
      handler: (q, body) => {
        const state = load()
        /* 读写设置时同步一次「图片直连兜底」开关，别让进程里跑旧状态 */
        try { setDirectImageEnabled(state?.config?.imageDirect !== false) } catch { /* ignore */ }
        try { normalizeFavoriteTags(state) } catch { /* ignore */ }
        const pcfg = readJson(join(pixiv, 'config.json'), {})
        const pixivDepInfo = (() => {
          const configExists = existsSync(join(pixiv, 'config.json'))
          const credentialExists = existsSync(join(pixiv, 'credential.json'))
          const cred = credentialExists ? readJson(join(pixiv, 'credential.json'), {}) : {}
          const authState = String(pcfg?.authState || (cred && cred.refreshToken ? 'ok' : ''))
          return { home: pixiv, configExists, credentialExists, authState, pluginDir: pixivScrollDir(), pluginInstalled: pixivPluginLoaded(), ok: configExists && credentialExists && authState === 'ok', repo: 'https://github.com/kuroshio4396/dafayu-pixiv-duty' }
        })()
        const withRuntime = () => {
          const bits = runtimeBits()
          const lib = bits.lib
          const worksRoot = worksRootOf(pixiv)
          const diskWorkCount = bits.count
          const cacheBytes = bits.bytes
          let diskFree = 0
          try { const s = statfsSync(saveRootOf(pixiv)); diskFree = Number(s.bavail) * Number(s.bsize) } catch { /* ignore */ }
          return {
            ...state.config,
            // 读的时候也过一遍体检：历史留下的诊断句不进界面
            tasteStyle: sanitizeTasteStyle(state.config?.tasteStyle),
            followedOnly: Boolean(pcfg.followedOnly),
            mustPushWeight: Number(pcfg.mustPushWeight ?? 5),
            runMustMatch: Number(pcfg.mustPushWeight ?? state.config?.runMustMatch ?? 5),
            minPushWeight: Number(pcfg.minPushWeight ?? 1),
            dislikeWeight: Number(pcfg.dislikeWeight ?? -1),
            projectUrl: String(state.config?.projectUrl || ''),
            version: GALLERY_VERSION,
            stars: Number(state.config?.githubStars) || 0,
            latest: String(state.config?.githubLatest || ''),
            ratedCount: lib.works.filter((w) => w.userScore !== null && w.userScore !== undefined).length,
            lifetimeRated: (() => { let n = 0; for (const rr of Object.values(state.works || {})) for (const rec of Object.values(rr || {})) if (rec && rec.score !== undefined && rec.score !== null) n += 1; return n })(),
            cacheBytes,
            workCount: diskWorkCount,
            downloadedCount: diskWorkCount,
            diskFree,
            downloadRootResolved: String(state.config.downloadRoot || '').trim() || guessRoot(home, ''),
            genDropDirResolved: String(state.config.genDropDir || '').trim(),
            trainBridgeRoot: bridgePaths(pixiv).root,
            worksRoot,
            pixivDep: pixivDepInfo,
          }
        }
        if (!body || !Object.keys(body).length) return ok({ config: withRuntime(), galleryHome: home, workspacePath: workspaceDirOf(pixiv), followedTags: followedTags(pixiv), saveRoot: saveRootOf(pixiv), worksRoot: worksRootOf(pixiv) })
        if (Array.isArray(body.workspacePaths)) {
          state.config.workspacePaths = body.workspacePaths.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 20)
        }
        if (Array.isArray(body.favoriteTags)) {
          const before = (state.config.favoriteTags || []).map((x) => String(x || '').trim()).filter(Boolean)
          const next = [...new Set(body.favoriteTags.map((x) => safeName(x, 40)).filter(Boolean).filter((x) => !isSpecialTagName(x)))].slice(0, 80)
          // 设置页里能改喜爱标签：新增的一律算手动；被移除的同时清掉自动来源
          for (const t of before) if (!next.includes(t)) markAutoFav(state, t, false)
          for (const t of next) if (!before.includes(t)) markAutoFav(state, t, false)
          state.config.favoriteTags = next
          pruneAutoFav(state, next)
        }
        if (body.keyboard && typeof body.keyboard === 'object') {
          const allowed = ['moveUp', 'moveDown', 'moveLeft', 'moveRight', 'prevWork', 'nextWork', 'author', 'markAi']
          const cur = (state.config.keyboard && typeof state.config.keyboard === 'object') ? { ...state.config.keyboard } : {}
          for (const k of allowed) {
            const v = String(body.keyboard[k] ?? '').trim().slice(0, 20)
            if (v) cur[k] = v
            else delete cur[k]
          }
          state.config.keyboard = cur
        }
        if (typeof body.showInAllWorkspaces === 'boolean') state.config.showInAllWorkspaces = body.showInAllWorkspaces
        if (body.projectUrl !== undefined) state.config.projectUrl = String(body.projectUrl || '').trim().slice(0, 500)
        if (body.uiTheme !== undefined) state.config.uiTheme = (String(body.uiTheme) === 'light' ? 'light' : 'dark')
        if (typeof body.lookupBg === 'string') {
          const v = body.lookupBg
          if (v === 'random' || v === 'none' || v === 'custom' || /^b\d+$/.test(v)) state.config.lookupBg = v
        }
        if (typeof body.autoAddRated === 'boolean') state.config.autoAddRated = body.autoAddRated
        if (typeof body.autoDownload === 'boolean') state.config.autoDownload = body.autoDownload
        if (typeof body.imageDirect === 'boolean') {
          state.config.imageDirect = body.imageDirect
          try { setDirectImageEnabled(body.imageDirect) } catch { /* ignore */ }
        }
        if (body.roundScoring && typeof body.roundScoring === 'object') {
          state.config.roundScoring = { enabled: body.roundScoring.enabled === true }
        }
        if (body.autoDownloadMinScore !== undefined) {
          state.config.autoDownloadMinScore = Math.max(0, Math.min(10, bodyInt(body.autoDownloadMinScore, 9)))
        }
        /* 优化算法提升：BM25 排序与本地小模型润色，都是可选开关 */
        if (typeof body.tagBumpNew === 'boolean') state.config.tagBumpNew = body.tagBumpNew
        if (typeof body.coverStack === 'boolean') state.config.coverStack = body.coverStack
        if (typeof body.fullmarkCycle === 'boolean') state.config.fullmarkCycle = body.fullmarkCycle
        /* 卡片按「评完那一刻的季节」定格：默认开，可关（关掉就跟着当前季节变） */
        if (typeof body.fullmarkLock === 'boolean') state.config.fullmarkLock = body.fullmarkLock
        /* 恢复旧版显示方式：默认关；开了就不贴四季图，满分也走普通文字打分 */
        if (typeof body.fullmarkOff === 'boolean') state.config.fullmarkOff = body.fullmarkOff
        if (typeof body.libAnimFx === 'boolean') state.config.libAnimFx = body.libAnimFx
        if (typeof body.libBacklight === 'boolean') state.config.libBacklight = body.libBacklight
        if (body.libAnimCount !== undefined) state.config.libAnimCount = Math.max(0, Math.min(12, bodyInt(body.libAnimCount, 3)))
        if (typeof body.algoBoost === 'boolean') state.config.algoBoost = body.algoBoost
        if (body.algoHalfLifeDays !== undefined) state.config.algoHalfLifeDays = Math.max(30, Math.min(3650, bodyInt(body.algoHalfLifeDays, 365)))
        if (typeof body.localAiPolish === 'boolean') state.config.localAiPolish = body.localAiPolish
        if (body.localAiEndpoint !== undefined) state.config.localAiEndpoint = String(body.localAiEndpoint || '').trim().slice(0, 300)
        if (body.localAiModel !== undefined) state.config.localAiModel = String(body.localAiModel || '').trim().slice(0, 120)
          if (body.tagWallSize !== undefined) state.config.tagWallSize = Math.max(10, Math.min(200, Math.floor(Number(body.tagWallSize) || 50)))
        /* 壁纸轮软收藏门槛（左侧壁纸卡里可调）：0 = 不设门槛，只按排序自然排序 */
        if (body.wallSoftBm !== undefined) state.config.wallSoftBm = __presetsMod.mod.saveWallSoftBm(body.wallSoftBm)
          if (Array.isArray(body.targetTags)) state.config.targetTags = body.targetTags.map((x) => String(x || '').trim()).filter(Boolean).filter((x) => !isSpecialTagName(x)).slice(0, 50)
        if (body.targetTagMode !== undefined) state.config.targetTagMode = String(body.targetTagMode).toLowerCase() === 'or' ? 'or' : 'and'
          if (Array.isArray(body.manualTags)) state.config.manualTags = body.manualTags.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 200)
          if (body.dynamicTags && typeof body.dynamicTags === 'object') {
            const cur = state.config.dynamicTags || {}
            const dt = body.dynamicTags
            state.config.dynamicTags = {
              on: dt.on === undefined ? (cur.on !== false) : Boolean(dt.on),
              addWindow: Math.max(5, Math.min(200, Number(dt.addWindow ?? cur.addWindow ?? 20))),
              addMinAvg: Math.max(0, Math.min(10, Number(dt.addMinAvg ?? cur.addMinAvg ?? 6.8))),
              dropWindow: Math.max(5, Math.min(200, Number(dt.dropWindow ?? cur.dropWindow ?? 30))),
              dropMaxAvg: Math.max(0, Math.min(10, Number(dt.dropMaxAvg ?? cur.dropMaxAvg ?? 5))),
              potMinCount: Math.max(2, Math.min(50, Number(dt.potMinCount ?? cur.potMinCount ?? 2))),
              potMinAvg: Math.max(0, Math.min(10, Number(dt.potMinAvg ?? cur.potMinAvg ?? 6.8))),
            }
          }
          if (body.blacklistTags !== undefined) state.config.blacklistTags = String(body.blacklistTags || '').slice(0, 2000)
          if (body.blockAiGen !== undefined) state.config.blockAiGen = body.blockAiGen === true
          /* 视觉后端：留空 = 自动（自定义端点 → 本机网关 → 宿主模型）；填了就优先走这个 OpenAI 兼容端点，跨机器最稳 */
          if (body.visionBaseUrl !== undefined) state.config.visionBaseUrl = String(body.visionBaseUrl || '').trim().slice(0, 300)
          if (body.visionApiKey !== undefined) state.config.visionApiKey = String(body.visionApiKey || '').trim().slice(0, 300)
          if (body.visionModel !== undefined) state.config.visionModel = String(body.visionModel || '').trim().slice(0, 120)
          if (body.visionEffort !== undefined) {
            const e = String(body.visionEffort || '').trim().toLowerCase()
            state.config.visionEffort = ['fast', 'normal', 'deep'].includes(e) ? e : 'normal'
          }
          if (body.lowScoreTrash && typeof body.lowScoreTrash === 'object') {
            const lt = body.lowScoreTrash
            const cur = state.config.lowScoreTrash || {}
            state.config.lowScoreTrash = {
              on: lt.on === undefined ? cur.on !== false : lt.on === true,
              threshold: clampNum(lt.threshold ?? cur.threshold ?? 5, 0, 10, 5),
              delayMin: Math.max(0, Math.min(1440, bodyInt(lt.delayMin ?? cur.delayMin ?? 30, 30))),
              instant: lt.instant === undefined ? cur.instant === true : lt.instant === true,
            }
          }
        // 卡片设置：完美卡片（原始/当前两个均分都够高且差距很小 → 自动收进「完美卡片❤️」）
        if (body.runStrictness !== undefined) {
      state.config.runStrictness = ['strict', 'balance', 'quantity'].includes(String(body.runStrictness)) ? String(body.runStrictness) : 'balance'
    }
        /* 全局新鲜度：0 = 不限；3650/1825/1095/365 = 近 10/5/3/1 年。默认近 5 年 */
        if (body.runFreshness !== undefined) {
          const fd = Number(body.runFreshness)
          state.config.runFreshness = [0, 3650, 1825, 1095, 365].includes(fd) ? fd : 1825
        }
    if (body.cardRules && typeof body.cardRules === 'object') {
          const cr = body.cardRules
          const cur = state.config.cardRules?.perfect || {}
          if (cr.perfect && typeof cr.perfect === 'object') {
            const p = cr.perfect
            state.config.cardRules = {
              ...(state.config.cardRules || {}),
              perfect: {
                on: p.on === undefined ? cur.on !== false : p.on === true,
                gapMax: clampNum(p.gapMax ?? cur.gapMax ?? 0.2, 0, 5, 0.2),
                minScore: clampNum(p.minScore ?? cur.minScore ?? 8.5, 0, 10, 8.5),
              },
            }
          }
        }
        // 作品设置：评分达标自动在 pixiv 点赞 + 收藏
        if (body.workRules && typeof body.workRules === 'object') {
          const wr = body.workRules
          const cur = state.config.workRules?.autoSocial || {}
          if (wr.autoSocial && typeof wr.autoSocial === 'object') {
            const a = wr.autoSocial
            state.config.workRules = {
              ...(state.config.workRules || {}),
              autoSocial: {
                on: a.on === undefined ? cur.on === true : a.on === true,
                minScore: clampNum(a.minScore ?? cur.minScore ?? 9, 0, 10, 9),
                restrict: a.restrict === 'auto' ? 'auto' : (Number(a.restrict) === 1 ? 1 : 0),
              },
            }
          }
          if (wr.accSync && typeof wr.accSync === 'object') {
            const s = wr.accSync
            const curS = state.config.workRules?.accSync || {}
            state.config.workRules = {
              ...(state.config.workRules || {}),
              accSync: {
                mode: s.mode === undefined ? (curS.mode === 'batched' ? 'batched' : 'instant') : (String(s.mode) === 'batched' ? 'batched' : 'instant'),
                intervalMin: Math.max(1, Math.min(1440, bodyInt(s.intervalMin ?? curS.intervalMin ?? 30, 30))),
              },
            }
          }
        }
        if (body.scoreLabels && typeof body.scoreLabels === 'object') {
          const src = state.config.scoreLabels || {}
          const next = { ...src }
          for (const k of ['6', '7', '8', '9', '10']) {
            const v = String(body.scoreLabels[k] ?? '').trim().slice(0, 12)
            if (v) next[k] = v
          }
          state.config.scoreLabels = next
        }
        if (body.scoreLabelColors && typeof body.scoreLabelColors === 'object') {
          const src = state.config.scoreLabelColors || {}
          const next = { ...src }
          for (const k of ['6', '7', '8', '9', '10']) {
            const v = String(body.scoreLabelColors[k] ?? '').trim()
            /* 10 分允许 'rainbow'：前端走彩虹渐变字 + 渐变描边（其它档位仍然只认十六进制） */
            if (k === '10' && v.toLowerCase() === 'rainbow') next[k] = 'rainbow'
            else if (/^#[0-9a-f]{6}$/i.test(v)) next[k] = v.toLowerCase()
          }
          state.config.scoreLabelColors = next
        }
        if (body.authorRules && typeof body.authorRules === 'object') {
          const b = body.authorRules
          const cur = state.config.authorRules || COLLECT_RULE_DEFAULTS
          const clamp = (v, d, min, max) => Math.max(min, Math.min(max, bodyInt(v, d) || d))
          state.config.authorRules = {
            cardLimit: {
              on: b.cardLimit?.on !== undefined ? Boolean(b.cardLimit.on) : Boolean(cur.cardLimit?.on),
              cards: clamp(b.cardLimit?.cards, cur.cardLimit?.cards ?? 30, 1, 5000),
              times: clamp(b.cardLimit?.times, cur.cardLimit?.times ?? 2, 1, 200),
            },
            dayLimit: {
              on: b.dayLimit?.on !== undefined ? Boolean(b.dayLimit.on) : Boolean(cur.dayLimit?.on),
              days: clamp(b.dayLimit?.days, cur.dayLimit?.days ?? 3, 1, 365),
              times: clamp(b.dayLimit?.times, cur.dayLimit?.times ?? 2, 1, 200),
            },
            staleGuard: {
              on: b.staleGuard?.on !== undefined ? Boolean(b.staleGuard.on) : Boolean(cur.staleGuard?.on),
              cooldownDays: clamp(b.staleGuard?.cooldownDays, cur.staleGuard?.cooldownDays ?? 14, 1, 365),
            },
          }
        }
        if (typeof body.autoFollowedTags === 'boolean') state.config.autoFollowedTags = body.autoFollowedTags
        if (body.trashDays !== undefined) state.config.trashDays = Math.max(1, Math.min(3650, bodyInt(body.trashDays, 2) || 2))
        if (body.trashKeep !== undefined) state.config.trashKeep = Math.max(1, Math.min(500, bodyInt(body.trashKeep, 50) || 50))
        /* 引导/每日提示的「已确认」记在服务端：DSH 每次启动端口都变，origin 一变 localStorage 就空，
           这两个 gate 会天天弹，跑一轮就变成「每次都要点两次」（主人 2026-12-12 反馈）。 */
        if (typeof body.dlIntroDone === 'boolean') state.config.dlIntroDone = body.dlIntroDone
        if (body.r18GateDay !== undefined) state.config.r18GateDay = String(body.r18GateDay || '').slice(0, 16)
        if (body.downloadRoot !== undefined) {
          const v = String(body.downloadRoot || '').trim()
          const beforeRoot = String(state.config.downloadRoot || '').trim()
          state.config.downloadRoot = v ? resolve(v) : ''
          /* 改下载地址 = 把旧目录里的作品搬过去。
             只在客户端明确确认时（downloadRootConfirmed）才搬，避免输入路径途中的自动保存误触发；
             没确认就先记成待搬（migratePending），设置页据此显示「点一下把旧作品搬过去」。 */
          const oldRoot = guessRoot(home, beforeRoot)
          const newRoot = guessRoot(home, state.config.downloadRoot)
          const changedRoot = beforeRoot !== String(state.config.downloadRoot || '').trim()
          /* 换了下载根：作品库要立刻按新目录重扫，别等重启 DSH。
             缓存 key 里带 downloadRoot，重置后下一次 /library 就会读新位置。 */
          if (changedRoot) {
            try { resetLibraryCache() } catch { /* ignore */ }
            try { resetLibAll() } catch { /* ignore */ }
            log('下载目录变了：作品库缓存已重置，下一次读取会按新目录扫描')
          }
          const parentOk = (() => { try { return existsSync(newRoot) || existsSync(dirname(newRoot)) } catch { return false } })()
          /* 改地址永远只记「待搬」：搬家必须由 /migrate/start 显式发起（前端两次确认后才调）。
             主人 2026-12-06：自动保存不能绕过确认直接搬。 */
          if (changedRoot && parentOk && oldRoot.toLowerCase() !== newRoot.toLowerCase() && migHasWorks(oldRoot)) {
            MIG_PENDING = { from: oldRoot, to: newRoot, at: new Date().toISOString() }
            try { writeFileSync(join(home, 'migrate-pending.json'), JSON.stringify(MIG_PENDING), 'utf8') } catch { /* ignore */ }
            log('下载地址改成 ' + newRoot + '，等你确认再搬旧作品')
          }
        }
        if (body.genDropDir !== undefined) {
          const v = String(body.genDropDir || '').trim()
          state.config.genDropDir = v ? resolve(v) : ''
        }
        if (body.fileNameTemplate !== undefined) {
          const v = String(body.fileNameTemplate || '').trim().slice(0, 120)
          state.config.fileNameTemplate = v || '{artistId}_{title}_{id}'
        }
        if (body.dirTemplate !== undefined) {
          const v = String(body.dirTemplate || '').trim().slice(0, 160)
          state.config.dirTemplate = v || '{kind}/{artist}/{title}_{id}'
        }
        if (body.maxPages !== undefined) state.config.maxPages = Math.max(1, Math.min(200, bodyInt(body.maxPages, 200) || 200))
        if (body.autoCachePages !== undefined) state.config.autoCachePages = Math.max(1, Math.min(40, bodyInt(body.autoCachePages, 20) || 20))
        if (body.maxImageMB !== undefined) state.config.maxImageMB = Math.max(1, Math.min(4096, bodyInt(body.maxImageMB, 50) || 50))
        if (body.maxCacheWorks !== undefined) state.config.maxCacheWorks = Math.max(1, Math.min(100000, bodyInt(body.maxCacheWorks, 300) || 300))
        if (body.archiveFormat !== undefined) state.config.archiveFormat = ['7z', 'zip', 'rar'].includes(String(body.archiveFormat)) ? String(body.archiveFormat) : '7z'
        if (Array.isArray(body.scoreStops)) {
          const rows = body.scoreStops
            .map((s) => ({ score: Math.max(0, Math.min(10, Number(s?.score))), color: String(s?.color || '') }))
            .filter((s) => Number.isFinite(s.score) && /^#[0-9a-f]{6}$/i.test(s.color))
            .sort((a, b) => a.score - b.score)
          if (rows.length >= 2) state.config.scoreStops = rows
        }
        if (body.runCards !== undefined) state.config.runCards = Math.max(1, Math.min(16, bodyInt(body.runCards, 16) || 16))
        if (body.runImages !== undefined) state.config.runImages = Math.max(0, Math.min(40, bodyInt(body.runImages, 6)))
        if (body.runKeywords !== undefined) state.config.runKeywords = String(body.runKeywords || '').slice(0, 2000)
        if (body.runBlacklist !== undefined) state.config.runBlacklist = String(body.runBlacklist || '').slice(0, 2000)
        if (body.runMustMatch !== undefined || body.mustPushWeight !== undefined) {
          const n = Math.max(1, Math.min(20, bodyInt(body.runMustMatch ?? body.mustPushWeight, 5) || 5))
          state.config.runMustMatch = n
          pcfg.mustPushWeight = n
          writeJson(join(pixiv, 'config.json'), pcfg)
        }
        if (body.prefAuto && typeof body.prefAuto === 'object') {
          const p = body.prefAuto
          state.config.prefAuto = {
            ...state.config.prefAuto,
            enabled: Boolean(p.enabled),
            intervalDays: Math.max(1, Math.min(365, bodyInt(p.intervalDays, 7) || 7)),
            report: p.report !== false,
            discussXp: false,
            persona: (() => { const v = String(p.persona); return (v === 'wife' || v === 'tsundere') ? 'shy' : (['shy', 'custom', 'off'].includes(v) ? v : 'shy') })(),
            custom: String(p.custom || '').slice(0, 2000),
            lastRead: Number(p.lastRead) || state.config.prefAuto?.lastRead || 0,
          }
        }
        if (Array.isArray(body.presets)) {
          /* v1.8.2 修复（2026-12-13 报错报告）：这行原来直接写 state.config.presets = …，
             下面的合并逻辑引用 nextPresets 却从未定义 → 每次保存必抛 ReferenceError，
             整次 POST /config 的所有字段都被丢弃（改了设置全不生效）。
             改成先落 nextPresets（前端带来的新列表），state.config.presets 保持旧值，
             4953 行的 curPresets 才是真正的「磁盘旧列表」，合并语义恢复正确。 */
          const nextPresets = body.presets.map((p) => ({
            id: String(p?.id || '').slice(0, 40) || `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`,
            name: String(p?.name || '未命名预设').slice(0, 60),
            favoriteTags: Array.isArray(p?.favoriteTags) ? p.favoriteTags.map((x) => String(x)).slice(0, 80) : [],
            runKeywords: String(p?.runKeywords || '').slice(0, 2000),
            runBlacklist: String(p?.runBlacklist || '').slice(0, 2000),
            scoreStops: Array.isArray(p?.scoreStops) ? p.scoreStops.slice(0, 12) : [],
            tagStats: Array.isArray(p?.tagStats) ? p.tagStats.map((it) => ({
              tag: String(it?.tag || '').slice(0, 40),
              works: Number(it?.works) || 0,
              rated: Number(it?.rated) || 0,
              avg: it?.avg === null || it?.avg === undefined || it?.avg === '' ? null : Math.max(0, Math.min(10, Number(it.avg))),
              weight: Number.isFinite(Number(it?.weight)) ? Math.max(-1, Math.min(1, Number(it.weight))) : undefined,
            })).filter((it) => it.tag).slice(0, 1200) : [],
            taste: p?.taste && typeof p.taste === 'object' ? {
              at: Number(p.taste.at) || 0,
              ratedCount: Number(p.taste.ratedCount) || 0,
              favoriteCount: Number(p.taste.favoriteCount) || 0,
              recentCount: Number(p.taste.recentCount) || 0,
              tags: Array.isArray(p.taste.tags) ? p.taste.tags.slice(0, 80).map((x) => ({
                tag: String(x?.tag || '').slice(0, 40), weight: Number(x?.weight) || 0,
                avg: Number(x?.avg) || null, n: Number(x?.n) || 0,
                favorite: Boolean(x?.favorite), discovery: Boolean(x?.discovery),
              })).filter((x) => x.tag) : [],
              style: p.taste.style && typeof p.taste.style === 'object' ? p.taste.style : null,
              formula: String(p.taste.formula || '').slice(0, 600),
            } : null,
            tasteStyle: p?.tasteStyle && typeof p.tasteStyle === 'object' ? p.tasteStyle : null,
            tasteTags: Array.isArray(p?.tasteTags) ? p.tasteTags.map((x) => String(x).slice(0, 40)).slice(0, 40) : [],
            createdAt: String(p?.createdAt || new Date().toISOString()),
            source: String(p?.source || ''),
            works: Number(p?.works) || 0,
            following: Number(p?.following) || 0,
          })).slice(0, 50)
          /* 前端是整包回写：它手里那份可能还是分析之前抓的旧列表，一次自动保存就能把刚生成的
             账号预设冲掉（2026-12-11 第二次报障的真因）。24 小时内由账号分析生成的预设，
             前端没带上来就补回去；更旧的照删不误，删除操作仍然生效。 */
          const curPresets = Array.isArray(state.config.presets) ? state.config.presets : []
          const seenPreset = new Set(nextPresets.map((p) => p.id))
          const keepPresets = curPresets.filter((p) => p && !seenPreset.has(p.id) && p.source === 'account'
            && (Date.now() - (Date.parse(p.createdAt) || 0)) < 24 * 3600 * 1000)
          state.config.presets = [...nextPresets, ...keepPresets].slice(-50)
        }
        if (body.tasteStyle && typeof body.tasteStyle === 'object') {
          // 前端会把读到的整块画像回传（含历史脏数据）—— 这里过一遍体检，坏结论不落盘
          const clean = sanitizeTasteStyle(body.tasteStyle)
          if (clean) {
            state.config.tasteStyle = {
              summary: String(clean.summary || '').slice(0, 600),
              keywords: Array.isArray(clean.keywords) ? clean.keywords.map((x) => String(x).slice(0, 30)).slice(0, 12) : [],
              avoid: Array.isArray(clean.avoid) ? clean.avoid.map((x) => String(x).slice(0, 30)).slice(0, 6) : [],
              source: String(clean.source || 'preset').slice(0, 60),
              model: String(clean.model || '').slice(0, 80),
              updatedAt: String(clean.updatedAt || new Date().toISOString()),
              sampleCount: Number(clean.sampleCount) || 0,
              samples: Array.isArray(clean.samples) ? clean.samples.slice(0, 12).map((x) => ({
                id: String(x?.id || ''), title: String(x?.title || '').slice(0, 80), artist: String(x?.artist || '').slice(0, 80),
                score: x?.score === null || x?.score === undefined ? null : Number(x.score), source: String(x?.source || '').slice(0, 60),
              })).filter((x) => x.id) : [],
            }
            state.config.tasteStyleAt = Date.now()
          }
        }
        if (Array.isArray(body.tasteTags)) state.config.tasteTags = body.tasteTags.map((x) => String(x).slice(0, 40)).filter(Boolean).slice(0, 40)
        if (typeof body.activePreset === 'string') state.config.activePreset = body.activePreset.slice(0, 40)
        if (body.lastPresetSwitch !== undefined) state.config.lastPresetSwitch = Number(body.lastPresetSwitch) || 0
        if (typeof body.showInSidebar === 'boolean') state.config.showInSidebar = body.showInSidebar
        if (typeof body.collapseToMore === 'boolean') state.config.collapseToMore = body.collapseToMore
        if (typeof body.showInConversation === 'boolean') state.config.showInConversation = body.showInConversation
        if (body.followedOnly !== undefined || body.mustPushWeight !== undefined || body.minPushWeight !== undefined || body.dislikeWeight !== undefined) {
          if (body.followedOnly !== undefined) pcfg.followedOnly = Boolean(body.followedOnly)
      state.config.followedOnly = Boolean(body.followedOnly)
          if (body.mustPushWeight !== undefined) pcfg.mustPushWeight = Number(body.mustPushWeight) || 0
          if (body.minPushWeight !== undefined) pcfg.minPushWeight = Number(body.minPushWeight) || 0
          if (body.dislikeWeight !== undefined) pcfg.dislikeWeight = Number(body.dislikeWeight) || 0
          writeJson(join(pixiv, 'config.json'), pcfg)
        }
        save()
        return ok({ config: withRuntime(), followedTags: followedTags(pixiv), saveRoot: saveRootOf(pixiv), worksRoot: worksRootOf(pixiv) })
      },
    },

    '/preferences/read': {
      methods: ['POST'],
      handler: async (q, body) => {
        if (body?.sync) {
          try {
            return await readPreferences()
          } catch (e) {
            log(`读取账号偏好失败：${e?.message ?? e}`)
            return bad(502, String(e?.message ?? e))
          }
        }
        const { busy, job } = startJob('pref-read', async (tick) => unwrapJob(await readPreferences({ onStep: tick })))
        if (busy) return ok({ ok: true, jobId: busy.id, running: true, step: busy.step })
        return ok({ ok: true, jobId: job.id, startedAt: job.startedAt })
      },
    },

    '/preferences/read/status': {
      methods: ['GET'],
      handler: (q) => jobStatus(q),
    },

    '/preferences/report': {
      methods: ['GET'],
      handler: () => {
        const p = join(home, 'preference-report.md')
        if (!existsSync(p)) return bad(404, '还没有偏好报告')
        return { status: 200, body: Buffer.from(readText(p), 'utf8'), type: 'text/markdown; charset=utf-8', cache: 'no-store' }
      },
    },

    /* 最新一份 PDF 报告 */
    '/preferences/report/info': {
      methods: ['GET'],
      handler: () => ok({ report: latestReport() }),
    },

    /* 历史报告列表（「查看个人偏好报告」弹窗用） */
    '/preferences/reports': {
      methods: ['GET'],
      handler: () => ok({ reports: listReports(), dir: REPORTS_DIR }),
    },

    /* 打开报告：mode=folder 在资源管理器里定位并选中；mode=file 用默认程序打开 PDF。
       带 path 就打开指定的那一份（历史列表），否则用最新一份。 */
    '/preferences/report/open': {
      methods: ['POST', 'GET'],
      handler: (q, body) => {
        let mode = String(body?.mode || 'folder')
        if (!body?.mode) { try { mode = String(q?.get?.('mode') || 'folder') } catch { /* ignore */ } }
        let target = ''
        let name = ''
        const want = String(body?.path || '').trim()
        if (want) {
          const abs = resolve(want)
          const low = abs.toLowerCase()
          const root = resolve(REPORTS_DIR).toLowerCase()
          const inside = low.startsWith(root + '\\') || low.startsWith(root + '/')
          if (!inside || !/\.pdf$/i.test(abs) || !existsSync(abs)) return bad(400, '只能打开 reports 目录里的 PDF')
          target = abs
          name = basename(abs)
        } else {
          const info = latestReport()
          if (!info?.pdf) return bad(404, '还没有生成过报告')
          target = info.pdf
          name = info.name || basename(info.pdf)
        }
        if (mode === 'file') {
          try {
            spawn('cmd.exe', ['/c', 'start', '', target], { windowsHide: true, detached: true, stdio: 'ignore' }).unref()
            return ok({ ok: true, mode, path: target, name })
          } catch (e) { return bad(500, String(e?.message ?? e)) }
        }
        const r = openPath(target)
        return r.ok ? ok({ ...r, mode, name }) : bad(500, r.error || '打不开目录')
      },
    },

    /* 手动重打一份 PDF（换机器、或想按现在的偏好再出一版） */
    '/preferences/report/build': {
      methods: ['POST'],
      handler: async () => {
        const mdPath = join(home, 'preference-report.md')
        if (!existsSync(mdPath)) return bad(404, '还没有 preference-report.md，先读取一次账号偏好')
        try {
          const r = await buildReportPdf(readText(mdPath), '口味画像报告')
          return r.ok ? ok(r) : bad(500, r.error || '打印失败')
        } catch (e) { return bad(500, String(e?.message ?? e)) }
      },
    },

    '/preferences/session': {
      methods: ['POST'],
      handler: async () => {
        const r = await openReportSession({ since: Date.now() - 5000 })
        return r.ok ? ok(r) : bad(503, r.note || '会话没起来')
      },
    },

    '/taste/nudge': {
      methods: ['POST'],
      handler: (q, body) => {
        const tag = String(body?.tag || '').trim()
        if (!tag) return bad(400, '缺少标签')
        const state = load()
        const cur = { ...(state.config.tagNudges || {}) }
        const step = Number(body?.step ?? 0)
        const value = Number(body?.value)
        const next = Number.isFinite(value) ? value : (Number(cur[tag] || 0) + step)
        const clamped = Math.round(Math.max(-0.5, Math.min(0.5, next)) * 1000) / 1000
        if (Math.abs(clamped) < 0.001) delete cur[tag]
        else cur[tag] = clamped
        state.config.tagNudges = cur
        save()
        return ok({ tag, nudge: cur[tag] || 0, nudges: cur })
      },
    },

    '/preset/backup': {
      methods: ['POST'],
      handler: (q, body) => {
        const dir = join(home, 'backups')
        mkdirSync(dir, { recursive: true })
        const now = new Date()
        const stamp = now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)
        const file = join(dir, `presets-${stamp}.json`)
        writeFileSync(file, JSON.stringify(body?.data ?? body ?? {}, null, 2), 'utf8')
        // 只保留最近 3 天
        try {
          for (const f of readdirSync(dir)) {
            if (!f.startsWith('presets-')) continue
            const p = join(dir, f)
            const age = Date.now() - statSync(p).mtimeMs
            if (age > 3 * 86400000) rmSync(p, { force: true })
          }
        } catch { /* ignore */ }
        return ok({ file })
      },
    },

    '/library/sync-rated': {
      methods: ['POST'],
      handler: () => {
        const state = load()
        const r = syncRatedLibrary(pixiv, state)
        save()
        return ok(r)
      },
    },

    '/recent': {
      methods: ['GET'],
      handler: (q) => {
        const range = String(q.get('range') || 'week')
        return ok(recentAverages(pixiv, load(), range))
      },
    },

    '/trash': {
      methods: ['GET'],
      handler: () => {
        const state = load()
        const cleanup = cleanupTrash(state)
        if (cleanup.purged) save()
        // 缩略图可能已被清理：能对上 all_works 的作品就用作品封面
        const coverById = new Map()
        try {
          for (const p of collectWorkDirs(saveRootOf(pixiv))) {
            const d = basename(p)
            const m = /_(\d{4,})$/.exec(d)
            if (m) coverById.set(m[1], d)
          }
        } catch { /* ignore */ }
        const items = trashList(state).map((t) => ({
          ...t,
          cover: coverById.get(String(t.id)) ? `/lib-cover?name=${encodeURIComponent(coverById.get(String(t.id)))}` : '',
        }))
        return ok({ items, days: state.config.trashDays || 2, keep: cleanup.keep || 50, purged: cleanup.purged, trimmed: cleanup.trimmed || 0 })
      },
    },

    // 彻底删除：只删掉回收站记录与残留缩略图；评分与标签保留（继续影响推荐）
    '/trash/purge': {
      methods: ['POST'],
      handler: (q, body) => {
        const state = load()
        const wanted = new Set((Array.isArray(body?.items) ? body.items : []).map((x) => `${x?.round ?? ''}:${x?.id ?? ''}`))
        const all = !wanted.size && body?.all === true
        let purged = 0
        const failed = []
        for (const [round, perRound] of Object.entries(state.trash || {})) {
          for (const [id, t] of Object.entries(perRound || {})) {
            if (!all && !wanted.has(`${round}:${id}`)) continue
            try {
              const thumb = t?.thumb ? join(home, t.thumb) : ''
              if (thumb && existsSync(thumb)) rmSync(thumb, { force: true })
              const rel = t?.pendingRel ? join(pixiv, 'workspace', t.pendingRel) : ''
              if (rel && existsSync(rel)) rmSync(rel, { recursive: true, force: true })
              delete perRound[id]
              purged++
            } catch (e) { failed.push({ round, id, error: String(e?.message ?? e) }) }
          }
          if (!Object.keys(perRound || {}).length) delete state.trash[round]
        }
        if (purged) save()
        log(`回收站彻底删除 ${purged} 件`)
        return ok({ purged, failed })
      },
    },

    // 回收站单件/批量恢复：统一进「恢复的作品」这张常驻卡片，可以单独重新评分
    '/trash/restore': {
      methods: ['POST'],
      handler: (q, body) => {
        const state = load()
        const items = Array.isArray(body?.items) ? body.items : []
        if (!items.length && body?.round && body?.id) items.push({ round: body.round, id: body.id })
        if (!items.length) return bad(400, '缺少 items')
        const r = restoreTrashToCard(pixiv, state, items)
        if (r.restored) save()
        log('回收站恢复 ' + r.restored + ' 件到「恢复的作品」')
        return ok(r)
      },
    },

    '/trash/cleanup': {
      methods: ['POST'],
      handler: (q, body) => {
        const state = load()
        if (body?.days !== undefined) state.config.trashDays = Math.max(1, Math.min(3650, bodyInt(body.days, 2) || 2))
        const r = cleanupTrash(state)
        save()
        return ok({ ...r, items: trashList(state) })
      },
    },

    '/rounds': {
      methods: ['GET'],
      handler: () => {
        const state = load()
        // 「恢复的作品」里已经进库的作品自动离开这张卡片
        try { if (pruneRestoreCard(pixiv, state).removed) save() } catch { /* ignore */ }
        // 预设徽章/模式色从本次升级开始生效：之前生成的老轮次保持原样
        if (!state.config.modeSince) {
          state.config.modeSince = new Date().toISOString()
          save()
        }
        let rounds = listRounds(pixiv, state).filter((x) => !state.deletedRounds?.[x.round])
        const ord = Array.isArray(state.roundOrder) ? state.roundOrder : []
        if (ord.length) {
          const pos = new Map(ord.map((n, i) => [String(n), i]))
          // 自定义排序里还没有的新轮次必须排最前，否则跑完一轮新卡片会掉到最后一页（错觉：卡片不弹出）
          const rank = (n) => (pos.has(n) ? pos.get(n) : -1)
          rounds = rounds.slice().sort((a, b) => rank(a.round) - rank(b.round) || String(b.date).localeCompare(String(a.date)))
        }
        let pushMode = { followedOnly: false, minPushWeight: 1, mustPushWeight: 5, dislikeWeight: -1 }
        try {
          const c = JSON.parse(readFileSync(join(pixiv, 'config.json'), 'utf8'))
          pushMode = {
            followedOnly: Boolean(c.followedOnly),
            minPushWeight: Number(c.minPushWeight ?? 1),
            mustPushWeight: Number(c.mustPushWeight ?? 5),
            dislikeWeight: Number(c.dislikeWeight ?? -1),
          }
        } catch { /* 没配置就按关闭算 */ }
        rounds = rounds.map((r) => ({
          ...r,
          headerUgoira: Boolean(r && r.headerId) && localUgoira(r.headerId),
        }))
        return ok({ rounds, workspacePath: workspaceDirOf(pixiv), pushMode, order: ord, coverStack: state.config.coverStack === true })
      },
    },

    /** 主界面卡片拖动排序：只写显示顺序，不动轮次/评分/作品库 */
    '/rounds/order': {
      methods: ['POST'],
      handler: (q, body) => {
        const st = load()
        const names = Array.isArray(body?.rounds) ? body.rounds.map((x) => String(x || '').trim()).filter(Boolean) : null
        if (!names) return bad(400, '缺少 rounds')
        st.roundOrder = [...new Set(names)].slice(0, 2000)
        save()
        return ok({ order: st.roundOrder })
      },
    },

    /** 视觉删除卡片：只记 deletedRounds，轮次文件、评分、已收藏、已入库全部保留 */
    '/round/delete': {
      methods: ['POST'],
      handler: (q, body) => {
        const round = String(body?.round || '').trim()
        if (!round) return bad(400, '缺少 round')
        const st = load()
        st.deletedRounds = st.deletedRounds && typeof st.deletedRounds === 'object' ? st.deletedRounds : {}
        st.deletedRounds[round] = { at: new Date().toISOString() }
        st.roundOrder = (st.roundOrder || []).filter((n) => String(n) !== round)
        save()
        log(`卡片已移入回收站（只隐藏，不动数据）：${round}`)
        return ok({ round, deleted: true })
      },
    },

    '/rounds/deleted': {
      methods: ['GET'],
      handler: () => {
        const st = load()
        const all = new Map(listRounds(pixiv, st).map((r) => [r.round, r]))
        const rows = []
        for (const [round, meta] of Object.entries(st.deletedRounds || {})) {
          const r = all.get(round)
          if (r && !meta?.purged) rows.push({ ...r, deletedAt: meta?.at || '' })
        }
        rows.sort((a, b) => String(b.deletedAt).localeCompare(String(a.deletedAt)))
        return ok({ rounds: rows, count: rows.length })
      },
    },

    '/round/restore': {
      methods: ['POST'],
      handler: (q, body) => {
        const round = String(body?.round || '').trim()
        if (!round) return bad(400, '缺少 round')
        const st = load()
        if (st.deletedRounds && st.deletedRounds[round]) delete st.deletedRounds[round]
        save()
        return ok({ round, restored: true })
      },
    },

    /** 从回收站彻底移出卡片：标记 purged，只隐藏，轮次文件与评分仍然保留 */
    '/rounds/purge': {
      methods: ['POST'],
      handler: (q, body) => {
        const st = load()
        const wanted = new Set((Array.isArray(body?.rounds) ? body.rounds : []).map((x) => String(x || '').trim()).filter(Boolean))
        const all = !wanted.size && body?.all === true
        let purged = 0
        for (const round of Object.keys(st.deletedRounds || {})) {
          if (!all && !wanted.has(round)) continue
          const rec = st.deletedRounds[round] || {}
          /* 光标记 purged 不够：卡片缩略图还躺在 picks/<round>/thumbs 里，
             顶栏「待删」会一直算着这块占用永远删不干净。卡片既然从回收站彻底移出，
             就把它那一份封面缓存一起清掉（轮次数据与评分仍然保留，恢复时按需再取）。
             已经 purged 的旧记录也要走这一遍，否则老账永远清不掉。 */
          try { rmSync(join(roundDirOf(round).dir, 'thumbs'), { recursive: true, force: true }) } catch { /* 没缓存也无所谓 */ }
          if (rec.purged) continue
          st.deletedRounds[round] = { ...rec, purged: true, purgedAt: new Date().toISOString() }
          purged += 1
        }
        if (purged) save()
        return ok({ purged })
      },
    },

    '/round': {
      methods: ['GET'],
      handler: async (q) => {
        const round = String(q.get('round') || '').trim()
        if (!round) return bad(400, '缺少 round')
        /* 采集限流放到后台：它要访问 pixiv，不能挡着卡片先开出来。 */
        const rules = null
        if (q.get('noRules') !== '1') {
          setTimeout(() => { enforceCollect(round).catch((e) => log(`采集限流失败：${e?.message ?? e}`)) }, 30)
        }
        const st = load()
        const libIds = libraryIdSet(pixiv, st)
        const d = roundDetail(pixiv, st, round)
        const nameById = new Map()
        for (const [nm, v] of Object.entries(st.libraryAdded || {})) if (v?.id) nameById.set(String(v.id), nm)
        d.items = (d.items || []).map((it) => {
          const aiMarked = Boolean(it.id && st.aiWorks?.[String(it.id)])
          const extra = (st.workTags || {})[nameById.get(String(it.id))] || []
          const tags = [...(Array.isArray(it.tags) ? it.tags : []), ...extra]
          const restrict = restrictOf(Number(it.xRestrict) || 0, tags)
          return { ...it, inLibrary: libIds.has(String(it.id)), ai: aiMarked || isAiTags(it.tags), aiMarked, restrict, ugoira: Boolean(it.ugoira) || localUgoira(it.id) }
        })
        // 打开过 = 收集过：记进全局登记，之后任何预设都不会再推它们
        if (markCollected(st, (d.items || []).map((it) => it.id), { round })) save()
        prefetchRoundMedia(round, d.items)
        return ok({ round: d, rules, scoring: st.config.roundScoring })
      },
    },

    '/rules/apply': {
      methods: ['POST'],
      handler: async (q, body) => {
        const dryRun = Boolean(body?.dryRun)
        let round = String(body?.round || '').trim()
        if (!round) {
          const st = load()
          const latest = listRounds(pixiv, st)[0]
          round = latest?.round || ''
        }
        if (!round) return bad(400, '还没有任何一轮')
        const r = await enforceCollect(round, { dryRun })
        if (!dryRun) feedback()
        return ok({ round, ...r })
      },
    },

    /**
     * 新的卡片检查：把「已经评分 / 已收藏到 pixiv / 已入库」的作品 id 写成一个清单文件，
     * 跑一轮前调一次；刷Pixiv 那边看到这个文件就会跳过这些作品。
     */
    '/skip/prepare': {
      methods: ['POST'],
      handler: async () => {
        const st = load()
        const ids = new Set()
        const add = (v) => {
          const s2 = String(v ?? '').trim()
          if (/^\d{4,}$/.test(s2)) ids.add(s2)
        }
        const fromName = (v) => add(String(v || '').match(/_(\d{4,})$/)?.[1])
        try {
          const lib = markUgoira(listLibraryCached(pixiv, st, { extraRoot: dlRoot() }))
          for (const w of lib.works || []) { add(w.id); fromName(w.name) }
        } catch (e) { log(`新的卡片检查：扫作品库失败 ${e?.message ?? e}`) }
        for (const r of Object.values(st.works || {})) for (const k of Object.keys(r || {})) add(k)
        for (const v of Object.values(st.libraryAdded || {})) { add(v?.id); fromName(v?.name) }
        for (const [id, m] of Object.entries(st.workMarks || {})) if (m && m.bookmark && m.bookmark !== 'none') add(id)
        for (const id of collectedIdSet(st)) add(id)
        try { for (const p of collectWorkDirs(allworkOf(pixiv))) fromName(basename(p)) } catch { /* 没有就在 */ }
        const list = [...ids]
        const file = join(pixiv, 'skip-ids.json')
        try { writeFileSync(file, JSON.stringify({ at: Date.now(), count: list.length, ids: list }, null, 1), 'utf8') } catch (e) {
          return bad(500, `写清单失败：${e?.message ?? e}`)
        }
        log(`新的卡片检查：${list.length} 件已评分 / 已收藏 / 已入库的作品不再推送`)
        return ok({ path: file, count: list.length })
      },
    },

    /**
     * 画廊自己下载一轮的候选（不进刷Pixiv 的点头区）。
     * 文件名/目录规则用画廊设置，根目录默认 <画廊家目录>/Download。
     */
    '/dl/status': {
      methods: ['GET'],
      handler: () => {
        dlPrune()
        const jobs = Array.from(dlJobs.values()).sort((a, b) => b.at - a.at).slice(0, 80)
        return ok({ jobs, dq: dqSnapshot(), pending: pendingStat(), pf: { ...PF } })
      },
    },

    '/dl/scan': {
      methods: ['POST'],
      handler: () => ok({ queued: dqScan(), dq: dqSnapshot(), pending: pendingStat(true) }),
    },

    '/dl/retry': {
      methods: ['POST'],
      handler: () => {
        dlNetFail.at = 0; dlNetFail.msg = ''
        const now = Date.now()
        for (const [k, v] of dlFail) if (now - Number(v.at || 0) > 60 * 1000) dlFail.delete(k)
        dqRetry()
        const n = dqScan()
        return ok({ requeued: n, dq: dqSnapshot() })
      },
    },

    '/dl/pause': {
      methods: ['POST'],
      handler: (q, body) => {
        DQ.paused = body?.paused === undefined ? !DQ.paused : !!body.paused
        return ok({ paused: DQ.paused, dq: dqSnapshot() })
      },
    },

    '/collect': {
      methods: ['POST'],
      handler: async (q, body) => {
        const st = load()
        let round = String(body?.round || '').trim()
        if (!round) round = listRounds(pixiv, st)[0]?.round || ''
        if (!round) return bad(400, '还没有任何一轮')
        const rd = loadRound(pixiv, round)
        if (!rd.hasCandidates && !rd.hasPage) return bad(404, `找不到这一轮：${round}`)
        const items = (rd.items || []).filter((it) => it && it.id && it.status !== 'dropped')
        const preset = body?.preset && typeof body.preset === 'object' ? body.preset : null
        const root = guessRoot(home, preset?.downloadRoot || st.config.downloadRoot)
        const dirTmpl = String(preset?.dirTemplate || st.config.dirTemplate)
        const fileTmpl = String(preset?.fileTemplate || st.config.fileNameTemplate)
        if (!items.length) return ok({ round, root, saved: 0, bytes: 0, failed: [] })
        let saved = 0
        let bytes = 0
        const failed = []
        const results = await mapPool(items, WORK_CONCURRENCY, async (it) => {
          try {
            const job = dlJob(it.id)
            job.state = 'run'; job.done = 0; job.total = Math.max(1, Number(it.pages) || 1); job.at = Date.now()
            const r = await downloadWork(home, { ...it, round }, {
              root,
              dirTemplate: dirTmpl,
              fileTemplate: fileTmpl,
              maxPages: st.config.maxPages,
              onProgress: ({ done, total }) => { job.done = done; job.total = Math.max(1, total); job.at = Date.now() },
            })
            job.state = 'done'; job.done = job.total; job.at = Date.now()
            st.libraryAdded[r.dir.split(/[\\/]/).pop()] = { at: new Date().toISOString(), round, id: String(it.id) }
            return { ok: true, id: String(it.id), bytes: r.bytes }
          } catch (e) {
            const emsg = netHint(e)
            log(`下载失败（${it.id}）：${e?.message ?? e}`)
            if (isNetErr(e?.message)) { dlNetFail.at = Date.now(); dlNetFail.msg = String(e?.message ?? e).slice(0, 160) }
            const jb = dlJob(it.id); jb.state = 'fail'; jb.error = emsg.slice(0, 140); jb.at = Date.now()
            return { ok: false, id: String(it.id), error: emsg.slice(0, 200) }
          }
        })
        for (const r of results) {
          if (r?.ok) { saved += 1; bytes += r.bytes } else if (r) failed.push({ id: r.id, error: r.error })
        }
        if (saved) {
          markCollected(st, results.filter((r) => r?.ok).map((r) => String(r.id)), { round })
          save()
        }
        // 把下好的作品在 candidates.json 里标成 saved，轮次卡才能显示「已下载」
        if (saved) {
          try {
            const rd2 = loadRound(pixiv, round)
            const file = join(rd2.dir, 'candidates.json')
            if (rd2.hasCandidates && existsSync(file)) {
              const doc = readJson(file, null)
              if (doc && Array.isArray(doc.items)) {
                const okIds = new Set(results.filter((r) => r?.ok).map((r) => String(r.id)))
                let changed = false
                for (const it of doc.items) {
                  if (okIds.has(String(it.id)) && it.status !== 'saved') { it.status = 'saved'; changed = true }
                }
                if (changed) writeJson(file, doc)
              }
            }
          } catch { /* 标不上不影响下载结果 */ }
        }
        return ok({ round, root, saved, bytes, failed })
      },
    },

    /** 新卡片单件「下载原图」：只下这一件，完成后在 candidates.json 标成 saved（卡片变蓝底） */
    '/dl/one': {
      methods: ['POST'],
      handler: async (q, body) => {
        const st = load()
        const round = String(body?.round || '').trim()
        const id = String(body?.id || '').trim()
        if (!round || !id) return bad(400, '缺少 round/id')
        const rd = loadRound(pixiv, round)
        let it = (rd.items || []).find((x) => String(x?.id) === id)
        /* 检索页收录的作品不在任何轮次的候选清单里，退回 quickWorks 存的元数据 */
        if (!it) {
          const qm = (st.quickWorks || {})[id]
          if (!qm) return bad(404, '这一轮里没有这个作品')
          it = {
            id,
            title: qm.title || '',
            artist: qm.artist || '',
            artistId: qm.artistId || '',
            pages: Number(qm.pages) || 1,
            rating: qm.rating || '',
            xRestrict: qm.xRestrict || 0,
            tags: Array.isArray(qm.tags) ? qm.tags : [],
          }
        }
        const preset = body?.preset && typeof body.preset === 'object' ? body.preset : null
        const root = guessRoot(home, preset?.downloadRoot || st.config.downloadRoot)
        const totalPages = Math.max(1, Number(it.pages) || 1)
        // pages 是前端选中的 1-based 页码；转成下载器的 0-based。空数组/不传 = 按 maxPages 下前面的页
        const picked = Array.isArray(body?.pages) && body.pages.length
          ? [...new Set(body.pages.map((x) => Math.floor(Number(x))).filter((n) => Number.isInteger(n) && n >= 1 && n <= totalPages))].sort((a, b) => a - b)
          : null
        const job = dlJob(id)
        job.state = 'run'; job.done = 0; job.total = picked ? picked.length : Math.min(totalPages, Math.max(1, Number(st.config.maxPages) || 200)); job.at = Date.now()
        try {
          const r = await downloadWork(home, { ...it, round }, {
            root,
            dirTemplate: String(preset?.dirTemplate || st.config.dirTemplate),
            fileTemplate: String(preset?.fileTemplate || st.config.fileNameTemplate),
            maxPages: st.config.maxPages,
            pages: picked ? picked.map((n) => n - 1) : undefined,
            onProgress: ({ done, total }) => { job.done = done; job.total = Math.max(1, total); job.at = Date.now() },
          })
          job.state = 'done'; job.done = job.total; job.at = Date.now()
          const realName = r.dir.split(/[\\/]/).pop()
          st.libraryAdded[realName] = { at: new Date().toISOString(), round, id }
          markCollected(st, [id], { round })
          try { absorbQuickWork(st, id, realName) } catch { /* 迁移失败不影响下载结果 */ }
          save()
          try {
            const file = join(rd.dir, 'candidates.json')
            if (rd.hasCandidates && existsSync(file)) {
              const doc = readJson(file, null)
              if (doc && Array.isArray(doc.items)) {
                let changed = false
                for (const x of doc.items) if (String(x.id) === id && x.status !== 'saved') { x.status = 'saved'; changed = true }
                if (changed) writeJson(file, doc)
              }
            }
          } catch { /* 标不上不影响下载结果 */ }
          let archiveInfo = null
          let archiveError = ''
          if (body?.archive) {
            try {
              archiveInfo = await packFiles(root, r.dir, r.files, body?.format, it.title || id)
              log(`已打包选中原图：${archiveInfo.archive}`)
            } catch (e) {
              archiveError = String(e?.message ?? e).slice(0, 240)
              log(`打包选中原图失败（${id}）：${archiveError}`)
            }
          }
          return ok({ saved: 1, id, dir: r.dir, bytes: r.bytes, pages: r.pages, picked: picked || null, archive: archiveInfo, archiveError: archiveError || null })
        } catch (e) {
          const msg = netHint(e)
          job.state = 'fail'; job.error = msg.slice(0, 140); job.at = Date.now()
          if (isNetErr(e?.message)) {
            dlNetFail.at = Date.now(); dlNetFail.msg = String(e?.message ?? e).slice(0, 160)
            log(`下载因网络中断（${id}）：${e?.message ?? e}`)
            return bad(502, msg.slice(0, 240))
          }
          log(`下载失败（${id}）：${e?.message ?? e}`)
          return bad(500, msg.slice(0, 200))
        }
      },
    },

    /** 快跑模式：不走 AI，直接按预设抓取并落盘 */
    '/jobs/active': {
      methods: ['GET'],
      handler: async () => ok({ jobs: activeJobs() }),
    },
    '/fast/run': {
      methods: ['POST'],
      handler: async (q, body) => {
        /* 同一时刻只允许一轮：另一个页面 / 双击 / 重挂载重复调用时，回报「已经在跑」让前端跟进度，
           绝不能再起一轮去抢同一个批次（那会把前一轮顶掉，界面显示「收了 0 件」）。 */
        await refreshPresets()
        if (fastProg && fastProg.running && Date.now() - Number(fastProg.updatedAt || 0) < 3 * 60 * 1000) {
          return ok({ busy: true, progress: fastProg })
        }
        if (jobRunning('pref-read')) return bad(409, '正在读取账号偏好（约 3 分钟），这段时间不能跑一轮；可以先给已有卡片打分，等它读完再来。')
        const st = load()
        const preset = normalizePreset(body?.preset || activePreset(st))
        // 目标标签是全局必中项，不属于预设：每轮都强制带上
        preset.targetTags = Array.isArray(st.config.targetTags) ? st.config.targetTags.slice(0, 50) : []
        /* 新鲜度只听全局那个开关（跟严格度同一性质）：预设里写的 freshDays 不再单独生效 */
        const gFresh = [0, 3650, 1825, 1095, 365].includes(Number(st.config.runFreshness)) ? Number(st.config.runFreshness) : 1825
        if (preset.freshDays !== gFresh) {
          preset.freshDays = gFresh
          preset.freshGlobal = true
        }
        log(gFresh ? `新鲜度：只要近 ${Math.round(gFresh / 365)} 年内的作品（全局设定）` : '新鲜度：不限时间（全局设定）—— 但仍按时间梯度先看近作，近的够用就不往旧里翻，实在不够才一层层放宽')
        // 平稳航班：喜爱标签里明确带 R-18G，或库里的 R-18G 作品超过 100 件时，按评分动态夹带 R-18G
        if (preset.r18gProb) {
          try {
            const normT = (t) => String(t || '').toLowerCase().replace(/[\s_\-（）()]/g, '')
            const favR18g = (st.config.favoriteTags || []).some((t) => normT(t) === 'r18g')
            const lib = listLibraryCached(pixiv, st, { extraRoot: dlRoot() })
            const r18gIds = new Set()
            let r18gLibrary = 0
            for (const w of lib.works || []) {
              const tags = [...(w.tags || []), ...(w.tagKeys || []), ...(w.virtualTags || [])].map((t) => String(t))
              if (tags.some((t) => /^r-?18g$/i.test(t.trim()))) { r18gLibrary += 1; if (w.id) r18gIds.add(String(w.id)) }
            }
            if (!favR18g && r18gLibrary <= 100) {
              preset.ratingMode = 'r18'
              preset.ratingShare = 0
            } else {
              const scores = []
              for (const rr of Object.values(st.works || {})) {
                for (const [id, rec] of Object.entries(rr || {})) {
                  if (!r18gIds.has(String(id))) continue
                  const sc = Number(rec && rec.score)
                  if (Number.isFinite(sc)) scores.push(sc)
                }
              }
              const avg = scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : null
              const prob = avg === null ? 30 : Math.round(Math.min(60, Math.max(0, 30 + (avg - 7) * 15)))
              preset.ratingMode = 'r18+r18g'
              preset.ratingShare = prob
              log(`平稳航班：库里 R18G ${r18gLibrary} 件 / 均分 ${avg === null ? '—' : avg.toFixed(1)} → 本轮 R18G 占 ${prob}%`)
            }
          } catch { preset.ratingMode = 'r18'; preset.ratingShare = 0 }
        }
        // 全局去重：收集过 / 评过分 / 收藏过 / 已入库 —— 不管哪个预设都生效
        const skip = new Set()
        let libraryWorks = []
        try {
          const lib = listLibraryCached(pixiv, st, { extraRoot: dlRoot() })
          libraryWorks = Array.isArray(lib?.works) ? lib.works : []
          for (const w of libraryWorks) {
            if (w?.id) skip.add(String(w.id))
            const m = /_(\d{4,})$/.exec(String(w?.name || ''))
            if (m) skip.add(m[1])
          }
        } catch { /* 拿不到就少跳一点 */ }
        for (const id of collectedIdSet(st)) skip.add(id)
        for (const id of libraryIdSet(pixiv, st)) skip.add(String(id))
        for (const [id, m] of Object.entries(st.workMarks || {})) {
          if (m && m.bookmark && m.bookmark !== 'none') skip.add(String(id))
        }
        const t0 = Date.now()
        const dryRun = Boolean(body?.dryRun)
        /* 跑多轮：整批共用一份抓图额度。batchId 由客户端在开跑时生成，续跑沿用同一个。 */
        const batchId = String(body?.batchId || '').trim()
        const batchRounds = Math.max(1, Math.min(20, Number(body?.batchRounds) || 1))
        const batchIndex = Math.max(1, Math.min(batchRounds, Number(body?.batchIndex) || 1))
        let bState = null
        if (batchId) {
          bState = fastBatches.get(batchId) || null
          if (!bState) {
            const perRound = Math.max(1, Math.min(16, Number(preset.cards) || 16))
            bState = { cap: perRound * batchRounds * 7, used: 0, pool: [], rest: [], usedIds: new Set(), rounds: batchRounds, completed: 0, createdAt: Date.now() }
            fastBatches.set(batchId, bState)
            log(`跑多轮：整批候选目标 ${bState.cap} 件（每轮 ${perRound} 张 × 7 × ${batchRounds} 轮），每轮按单轮上限分轮补齐、未检候选跨轮结转`)
          }
          bState.completed = Math.max(0, Number(bState.completed) || 0)
          if (!Array.isArray(bState.rest)) bState.rest = []
          for (const [k, v] of fastBatches) if (Date.now() - v.createdAt > 2 * 3600 * 1000) fastBatches.delete(k)
        }
        const batchProg = bState ? { id: batchId, i: batchIndex, n: bState.rounds, completed: bState.completed, pool: bState.pool.length } : null
        fastProg = { running: true, phase: 'start', target: Math.max(1, Math.min(16, Number(preset.cards) || 16)), scanned: 0, checked: 0, got: 0, batch: batchProg, updatedAt: Date.now() }
        saveFastProg(true)
        const blTags = String((load().config.blacklistTags) || '').split(/[;；,，\n]/).map((x) => String(x || '').trim()).filter(Boolean)
        if (blTags.length) preset.blockTags = [...new Set([...(preset.blockTags || []), ...blTags])]
        /* 壁纸类不搞一刀切：R18 收不收看主人近期在收什么。
           近期 R18 占比 p → 这一轮收 R18 的概率 clamp(0.12 + p*0.75, 0.12, 0.85)；
           掷中了用 all+r18（安全图照收），没掷中只收安全向。只对「默认 all」的壁纸轮生效。 */
        let wallR18Roll = null
        if ((String(preset.ratio || "") === "wide" || String(preset.ratio || "") === "tall") && String(preset.ratingMode || "all") === "all") {
          const pctR = recentR18Ratio(pixiv, st)
          const chance = Math.max(0.12, Math.min(0.85, 0.12 + pctR * 0.75))
          const hitR = Math.random() < chance
          preset.ratingMode = hitR ? "all+r18" : "all"
          wallR18Roll = { pct: Math.round(pctR * 100), chance: Math.round(chance * 100), hit: hitR }
          log("壁纸轮 R18 掷骰：近期 R18 占比 " + wallR18Roll.pct + "%，本轮" + (hitR ? "允许" : "不收") + " R18（概率 " + wallR18Roll.chance + "%）")
        }
        /* 普通预设只影响排序；壁纸兼作淘汰线。同一轮只取一次，保留显式 0。 */
        preset.softBm = preset.softBm ?? __presetsMod.mod.wallSoftBmSaved() ?? st.config?.wallSoftBm ?? 300
        let res
        try {
          res = await (await loadFastrun()).runFastRound({
            home, pixiv, preset, skipIds: skip, log,
            libraryWorks,
            dryRun,
            batch: bState ? { remaining: bState.cap - bState.used, usedIds: bState.usedIds, pool: bState.pool, rest: Array.isArray(bState.rest) ? bState.rest : [], rounds: bState.rounds, roundsLeft: Math.max(1, bState.rounds - bState.completed) } : null,
            visionSelect: async (args) => (await loadVision()).scoreWorks(ctx, { home, config: load().config || {}, ...args, log }),
            onProgress: (pg) => {
              fastProg = { ...pg, running: true, batch: batchProg ? { ...batchProg, pool: bState.pool.length } : null, updatedAt: Date.now(), net: { route: (() => { try { return currentRoute() } catch { return '' } })(), tries: (() => { try { return routeReport() } catch { return [] } })() } }
              saveFastProg()
            },
          })
        } catch (e) {
          fastProg = { ...(fastProg || {}), running: false, phase: 'error', error: String(e?.message ?? e).slice(0, 200), updatedAt: Date.now() }
          saveFastProg(true)
          throw e
        }
        fastProg = {
          ...(fastProg || {}), running: false, phase: 'done', updatedAt: Date.now(),
          round: res?.round || '', staged: res?.staged || 0, scanned: res?.scanned || 0,
          slow: Boolean(res?.slowdown), fetchAvgMs: res?.fetchAvgMs ?? null,
          checked: res?.checked || 0, singleChecked: res?.singleChecked || 0,
          detailCount: res?.detailCount || 0, looseScan: res?.looseScan || 0,
          fetchCount: res?.fetchCount || 0, timings: res?.timings || null,
          ms: Date.now() - t0,
        }
        saveFastProg(true)
        /* 细水长流：只认服务器自己量出来的这一轮耗时，且必须真的产出了新卡片。
           以前是前端拿 localStorage 的墙钟算，闲置、切窗口、失败重开都会被算进去，快得离谱。 */
        try {
          if (!dryRun && Number(res?.staged) > 0) {
            const waitMs = Math.max(0, Math.min(Date.now() - t0, 2 * 3600 * 1000))
            st.config.achWaitMs = Math.min(7 * 24 * 3600 * 1000, (Number(st.config.achWaitMs) || 0) + waitMs)
            save()
            log(`细水长流：这一轮等了 ${Math.round(waitMs / 60000)} 分钟，累计 ${Math.round(st.config.achWaitMs / 60000)} / 1440 分钟`)
          }
        } catch { /* ignore */ }
        /* 整批账本：这一轮真抓了多少详情、池子更新成什么、哪些 id 已经被选走 */
        let batchOut = null
        if (bState) {
          bState.used += Number(res?.fetched) || 0
          if (Array.isArray(res?.pool)) bState.pool = res.pool
          /* 首轮搜到、没排进详情名额的候选：留给后面几轮补差额，不用重新搜索 */
          if (Array.isArray(res?.rest)) bState.rest = res.rest
          if (res?.round && Number(res?.staged) > 0) bState.completed = Math.max(bState.completed, batchIndex)
          try {
            const rd = loadRound(pixiv, res.round)
            for (const it of rd.items || []) bState.usedIds.add(String(it.id))
          } catch { /* 记不上不影响下一轮 */ }
          batchOut = { id: batchId, i: batchIndex, n: bState.rounds, completed: bState.completed, roundsLeft: Math.max(0, bState.rounds - bState.completed), cap: bState.cap, used: bState.used, left: Math.max(0, bState.cap - bState.used), pool: bState.pool.length, rest: bState.rest.length }
          fastProg.batch = { ...(fastProg.batch || batchOut), i: batchIndex, n: bState.rounds, completed: bState.completed, pool: bState.pool.length, rest: bState.rest.length }
          log(`跑多轮：已查详情 ${bState.used} / ${bState.cap} 次（整批池还剩 ${bState.pool.length} 件，未检候选 ${bState.rest.length} 件，完成 ${bState.completed}/${bState.rounds} 轮）`)
          saveFastProg(true)
        }
        if (res?.round && res?.staged > 0) {
          try {
            const rd = loadRound(pixiv, res.round)
            const fresh = (rd.items || []).map((it) => it.id)
            if (markCollected(st, fresh, { round: res.round })) save()
          } catch { /* 记不上不影响这一轮 */ }
        }
        /* 把这一轮用到的预设外观记下来：内置预设不在 runPresets 里，轮次卡片靠这个上色 */
        try {
          const cc = String(preset.cardColor || '')
          const gc = String(preset.glowColor || '')
          const ed = String(preset.ending || '')
          if (cc || gc || ed) {
            const looks = { ...(st.config.presetLooks || {}) }
            looks[preset.name] = { cardColor: cc, glowColor: gc, ending: ed }
            st.config.presetLooks = looks
            save()
          }
        } catch { /* 上色失败不影响这一轮 */ }
        /* 这一轮真正走了哪条路：直连还是某个代理，以及中间换过几次 */
        const routeNow = (() => { try { return currentRoute() } catch { return '' } })()
        const tries = (() => { try { return routeReport() } catch { return [] } })()
        return ok({ ...res, ms: Date.now() - t0, preset: preset.name, ratioMode: String(preset.ratio || ''), ratingMode: String(preset.ratingMode || ''), wallR18: wallR18Roll, skipCount: skip.size, batch: batchOut, net: { route: routeNow, direct: !routeNow, tries } })
      },
    },

    /** 实时口味画像（标签推荐度 + 画风画像） */
    '/taste/weights': {
      methods: ['GET'],
      handler: () => {
        try {
          const st = load()
          const lib = listLibraryCached(pixiv, st, { extraRoot: dlRoot() })
          const taste = buildTaste({ home, pixiv, works: lib?.works || [], log })
          const style = st.config.tasteStyle || null
          /* XP 称号：从「喜欢什么样的异性类型」下手，而不是拿画风词硬拼 */
          if (style) style.xpTitle = buildXpTitle(taste, st.config.favoriteTags || [])
          return ok({
            ratedCount: taste.ratedCount,
            favoriteCount: taste.live.favoriteCount,
            recentCount: taste.live.recentCount,
            tags: (taste.tagRows || []).slice(0, 120),
            downTags: (taste.tagRows || []).filter((x) => Number(x.weight) < -0.02).sort((a, b) => Number(a.weight) - Number(b.weight)).slice(0, 20),
            contrast: taste.contrast || [],
            authors: taste.authors || [],
            style,
            styleAt: Number(st.config.tasteStyleAt || 0),
            formula: {
              history: '0.65 × 历史评分（90 天半衰、n/(n+3) 置信度收缩）',
              recent: '0.35 × 最近 30 件评分',
              penalty: '低于 6.5 分按 -1.4 × 偏差重罚：1 分 ≈ -1.0，3 分 ≈ -0.8，5 分 ≈ -0.6；7~7.5 分中性',
              favorite: '喜爱标签只给 0.18 基础热度，不豁免低分；均分 >6.5 再 +0.06',
              discovery: '未喜爱、最近至少 3 次、均分 ≥7.5 → 额外 +0.15',
              contrast: '萝莉/御姐、贫乳/巨乳、短发/长发、裸足/裤袜、衣着/裸体：按评分学习偏向，只压低不喜欢的一侧，不重复奖励喜欢的一侧',
              rank: '推荐度 × 90 + log10(收藏+1) × 5 + 作者加权（均分、置信度、画风突破）',
            },
          })
        } catch (e) { return bad(500, String(e?.message ?? e).slice(0, 200)) }
      },
    },

    /** 作者卡片：头像/签名/社交链接 + 关注状态 + 画风注记（至多 6 个） */
    '/taste/authors': {
      methods: ['GET'],
      handler: async () => {
        try {
          const st = load()
          const lib = listLibraryCached(pixiv, st, { extraRoot: dlRoot() })
          const taste = buildTaste({ home, pixiv, works: lib?.works || [], log })
          const style = st.config.tasteStyle || null
          const styleAt = Number(st.config.tasteStyleAt || 0)
          /* 没有画风结论 = 没做过口味分析：作者小窗就是空的。
             这里绝不自己算一批「推荐作者」出来，否则没分析过的人一进设置页就看见卡片在变。 */
          if (!style) return ok({ cards: [], styleAt: 0, cached: false })
          /* 有结论时也只认「分析的这一刻」：分析时间点没变就交回上次那批，
             评分再动也不会换人，顺带省掉 6 次作者主页抓取 */
          const cardsCache = (st.config.tasteAuthorCards && typeof st.config.tasteAuthorCards === 'object') ? st.config.tasteAuthorCards : null
          if (cardsCache && Number(cardsCache.at || 0) === styleAt && Number(cardsCache.v || 0) === 2 && Array.isArray(cardsCache.cards)) {
            const kept = cardsCache.cards.filter((c) => String(c?.style || '').trim())
            return ok({ cards: kept, styleAt, cached: true })
          }
          const following = readJson(join(pixiv, 'following.json'), {})
          const pubIds = new Set((following.ids || []).map(String))
          const privIds = new Set((following.privateIds || []).map(String))
          const noteByName = new Map()
          for (const n of (style?.authorNotes || [])) {
            const nm = String(n?.artist || '').trim()
            const line = String(n?.style || '').replace(/\s+/g, ' ').trim()
            if (!nm || line.length < 4) continue
            noteByName.set(nm, { style: line, dims: (n?.dims && typeof n.dims === 'object') ? n.dims : null })
          }
          /* 主人 2026-12-11：没有画风注记的作者不上卡。候选池放大到前 20 位，
             先按名字对上注记再抓主页（最多 6 位）；一个都对不上就交空数组，前端整块不渲染。 */
          const top = (taste.authors || []).slice(0, 20)
            .filter((a) => noteByName.has(String(a?.name || '').trim()))
            .slice(0, 6)
          if (!top.length) return ok({ cards: [], styleAt, cached: false })
          // 每个作者挑一件作品库里评分最高的作品，用来当卡片的头图（点开进作品详情）
          const repByArtist = new Map()
          for (const w of (lib?.works || [])) {
            const aid = String(w?.artistId || '')
            const sc = Number(w?.userScore)
            if (!aid || !Number.isFinite(sc)) continue
            const cur = repByArtist.get(aid)
            if (!cur || sc > Number(cur.userScore) || (sc === Number(cur.userScore) && String(w?.addedAt || '') > String(cur?.addedAt || ''))) repByArtist.set(aid, w)
          }
          const cards = await Promise.all(top.map(async (a) => {
            const id = String(a.id)
            let prof = { id, name: String(a.name || id), avatar: '', signature: '', links: [] }
            try { prof = await fetchAuthorProfile(id) } catch { /* 取不到就用名字 */ }
            const name = prof.name || String(a.name || id)
            const follow = privIds.has(id) ? 'private' : (pubIds.has(id) ? 'public' : 'none')
            const rep = repByArtist.get(id) || null
            const note = noteByName.get(String(a.name || '').trim()) || noteByName.get(name.trim()) || null
            return {
              id,
              name,
              avatar: prof.avatar || '',
              signature: prof.signature || '',
              links: prof.links || [],
              follow,
              style: note ? note.style : '',
              dims: note ? note.dims : null,
              avgScore: Number(a.avgScore || 0),
              n: Number(a.n || 0),
              breakout: Number(a.breakout || 0),
              workId: rep ? String(rep.id || '') : '',
              work: rep || null,
            }
          }))
          try { st.config.tasteAuthorCards = { at: styleAt, v: 2, cards: cards.filter((c) => String(c?.style || '').trim()) }; save() } catch { /* 存不下不影响这次显示 */ }
          return ok({ cards, styleAt, cached: false })
        } catch (e) { return bad(500, String(e?.message ?? e).slice(0, 200)) }
      },
    },

    /** 重新用多模态分析画风（默认取最近最多 25 件高分样本） */
    '/taste/style/refresh': {
      methods: ['POST'],
      handler: async (q, body) => {
        const work = async (tick) => {
          tick('挑选评分最高的作品作为画像样本')
          const st = load()
          const pack = pickTasteSamples(st, { max: 25 })
          let samples = pack.samples
          if (!samples.length) {
            const lib = listLibraryCached(pixiv, st, { extraRoot: dlRoot() })
            samples = (lib?.works || [])
              .filter((w) => Number.isFinite(Number(w.userScore)) && w.id)
              .sort((a, b) => Number(b.userScore) - Number(a.userScore) || 0)
              .slice(0, 25)
              .map((w) => ({ id: w.id, title: w.title, artist: w.artist, tags: w.tags || [], score: w.userScore, source: '作品库（兜底）' }))
          }
          if (!samples.length) throw new Error('作品库还没有带评分的作品。先多打几个 9/10 分再分析，数据越多越准。')
          tick(`样本 ${samples.length} 张（库内高分 ${pack.libraryCount} 张 + 最近卡片 ${pack.roundCount} 张）`)
          tick('发给视觉模型看画风（可能要 30–90 秒）')
          const style = await (await loadVision()).analyzeStyleProfile(ctx, {
            config: st.config || {},
            home,
            works: samples,
            favoriteTags: [...new Set([...(Array.isArray(st.config.favoriteTags) ? st.config.favoriteTags : []), ...(Array.isArray(st.config.tasteTags) ? st.config.tasteTags : [])])].slice(0, 80),
            source: 'library-top-rated',
            preferProvider: String(body?.provider || ''),
            preferModel: String(body?.model || ''),
            maxSamples: 25,
            batch: 5,
            log,
          })
          if (!style.ok) throw new Error(style.error || '画风分析失败')
          const cleanStyle = sanitizeTasteStyle(style.style)
          if (!cleanStyle) throw new Error('视觉模型给的结论不可用（疑似诊断句或样本为 0）。请到设置 → 视觉后端 点自检，确认有能看图的通路后重试。')
          st.config.tasteStyle = cleanStyle
          st.config.tasteStyleAt = Date.now()
          save()
          tick('画风结论已保存')
          return {
            style: style.style,
            sampleText: `作品库 9/10 分优先 ${pack.libraryCount} 张 + 最近 3 张卡片 ${pack.roundCount} 张`,
          }
        }
        if (body?.sync) {
          try { return ok(await work(() => {})) } catch (e) { return bad(500, String(e?.message ?? e).slice(0, 200)) }
        }
        const { busy, job } = startJob('taste-style', work)
        if (busy) return ok({ ok: true, jobId: busy.id, running: true, step: busy.step })
        return ok({ ok: true, jobId: job.id })
      },
    },

    '/taste/style/status': {
      methods: ['GET'],
      handler: (q) => jobStatus(q),
    },

    /** 跑一轮预设列表 */
    '/tags/target': {
      methods: ['POST'],
      handler: (q, body) => {
        try { resetLibAll() } catch { /* ignore */ }
        const st = load()
        const tag = String(body?.tag || '').trim().slice(0, 60)
        if (!tag) return bad(400, '缺少 tag')
        const cur = new Set((st.config.targetTags || []).map((x) => String(x || '').trim()).filter(Boolean))
        if (body?.on !== false) { if (isSpecialTagName(tag)) return bad(400, 'R-18 / R-18G / AI生成 是特殊标签，不能设为目标标签'); cur.add(tag) } else cur.delete(tag)
        st.config.targetTags = [...cur].slice(0, 50)
        save(); feedback()
        return ok({ targetTags: st.config.targetTags })
      },
    },

    '/tags/fav': {
      methods: ['POST'],
      handler: (q, body) => {
        try { resetLibAll() } catch { /* ignore */ }
        const st = load()
        const tag = String(body?.tag || '').trim().slice(0, 60)
        if (!tag) return bad(400, '缺少 tag')
        const fav = new Set((st.config.favoriteTags || []).map((x) => String(x || '').trim()).filter(Boolean))
        if (body?.on === false) fav.delete(tag)
        else { if (isSpecialTagName(tag)) return bad(400, 'R-18 / R-18G / AI生成 是特殊标签，不能加入喜爱标签'); fav.add(tag) }
        st.config.favoriteTags = [...fav].slice(0, 200)
        // 用户亲手点/亲手打的才算手动（天蓝底）；即使它之前是自动收录的，也改记为手动
        markAutoFav(st, tag, false)
        markManualFav(st, tag, body?.on !== false)
        pruneAutoFav(st, st.config.favoriteTags)
        pruneManualFav(st, st.config.favoriteTags)
        if (body?.on === false && Array.isArray(st.dynamicLast?.added)) {
          st.dynamicLast.added = st.dynamicLast.added.filter((t) => tagKeyOf(t) !== tagKeyOf(tag))
        }
        save(); feedback()
        return ok({ favorites: st.config.favoriteTags, autoFavorites: autoFavList(st), manualFavorites: manualFavList(st) })
      },
    },

    '/tags/dynamic': {
      methods: ['GET', 'POST'],
      handler: (q, body) => {
        const st = load()
        if (body && body.sweep === true) { sweepDynamicTags(st); save(); feedback() }
        return ok({ config: st.config.dynamicTags || {}, last: st.dynamicLast || null, favorites: (st.config.favoriteTags || []).filter((t) => !isSpecialTagName(t)), autoFavorites: autoFavList(st).filter((t) => !isSpecialTagName(t)), recentTags: recentTagStats(st, tagWallSize(st)), window: tagWallSize(st), targetTags: (st.config.targetTags || []).filter((t) => !isSpecialTagName(t)), manualTags: manualFavList(st), manualFavorites: manualFavList(st), potMinCount: Number(st.config.dynamicTags?.potMinCount ?? 2), potMinAvg: Number(st.config.dynamicTags?.potMinAvg ?? 6.8) })
      },
    },

    '/work/tagedit': {
      methods: ['POST'],
      handler: (q, body) => {
        const id = String(body?.id || '').trim()
        const name = String(body?.name || '').trim()
        const tag = String(body?.tag || '').trim().slice(0, 80)
        const action = String(body?.action || '')
        if (!tag) return bad(400, '缺少 tag')
        const st = load()
        st.tagEdits = st.tagEdits || {}
        const key = id || name
        const rec = st.tagEdits[key] || { rm: [], add: [] }
        rec.rm = Array.isArray(rec.rm) ? rec.rm : []
        rec.add = Array.isArray(rec.add) ? rec.add : []
        const has = (arr) => arr.some((x) => String(x).toLowerCase() === tag.toLowerCase())
        const put = (arr) => { if (!has(arr)) arr.push(tag) }
        const drop = (arr) => arr.filter((x) => String(x).toLowerCase() !== tag.toLowerCase())
        const clearTag = String(body?.clearTag || '').trim().slice(0, 80)
        if (action === 'rm') { put(rec.rm); rec.add = drop(rec.add) }
        else if (action === 'unrm') rec.rm = drop(rec.rm)
        else if (action === 'add') { put(rec.add); rec.rm = drop(rec.rm) }
        else if (action === 'unadd') rec.add = drop(rec.add)
        else return bad(400, 'action 只能是 rm/unrm/add/unadd')
        // R-18 / R-18G 互斥：给一枚打上时必须把另一枚记为移除，否则两份记录会同时成立
        if (action === 'add' && clearTag && clearTag.toLowerCase() !== tag.toLowerCase()) {
          const cl = rec.add.filter((x) => String(x).toLowerCase() === clearTag.toLowerCase())
          rec.add = rec.add.filter((x) => String(x).toLowerCase() !== clearTag.toLowerCase())
          if (!rec.rm.some((x) => String(x).toLowerCase() === clearTag.toLowerCase())) rec.rm.push(clearTag)
          void cl
        }
        st.tagEdits[key] = rec
        if ((action === 'add' || action === 'rm') && name && st?.config?.tagBumpNew !== false) {
          const box = st.libraryAdded && st.libraryAdded[name]
          if (box && typeof box === 'object') st.libraryAdded[name] = { ...box, at: new Date().toISOString(), tagBumped: true }
        }
        try { resetLibAll() } catch { /* ignore */ }
        save()
        return ok({ key, rm: rec.rm, add: rec.add })
      },
    },
    /* 视觉通路自检：设置页「视觉后端」用来显示现在能走哪条（自定义 / 本机网关 / 宿主模型） */
    '/vision/status': {
      methods: ['GET'],
      handler: async () => {
        try {
          const v = await loadVision()
          return ok(await v.visionStatus(ctx, { config: load().config || {} }))
        } catch (e) {
          return bad(500, String(e?.message ?? e).slice(0, 200))
        }
      },
    },
    /* 跑轮前的能力体检：三个渠道各发一张纯色图问颜色，答对了才算「真能看图」。
       缓存 5 分钟，客户端在开跑前问一次；?force=1 破缓存（设置页自检用）。 */
    '/vision/ready': {
      methods: ['GET', 'POST'],
      handler: async (q) => {
        try {
          const v = await loadVision()
          const force = String(q?.get?.('force') || '') === '1'
          return ok(await v.probeVision(ctx, { config: load().config || {}, force }))
        } catch (e) {
          return bad(500, String(e?.message ?? e).slice(0, 200))
        }
      },
    },
    /* 视觉模型清单：设置页填了自定义端点后，按那个端点的 /v1/models 拉一份可选模型，免得让用户背模型名 */
    '/vision/models': {
      methods: ['POST'],
      handler: async (q, body) => {
        try {
          const v = await loadVision()
          const cfg = load().config || {}
          return ok(await v.listVisionModels({
            base: String(body?.base || '').trim() || cfg.visionBaseUrl || '',
            key: String(body?.key || '').trim() || cfg.visionApiKey || '',
            config: cfg,
          }))
        } catch (e) {
          return bad(500, String(e?.message ?? e).slice(0, 200))
        }
      },
    },
    /* 一键安装本机网关插件 dsh-providers-hub：npm 装到当前 profile → 挂进 bundles → 提示重启。
       装了它才有 8326 那条免注册的本地网关；不装也能用（自定义端点 / 宿主模型），只是少一条通路。 */
    '/vision/hub/install': {
      methods: ['POST'],
      handler: async () => {
        const steps = []
        try {
          const prof = String(process.env.DSH_PROFILE_DIR || '').trim()
            || join(String(process.env.DSH_HOME || '').trim() || join(homedir(), '.dsh'), 'profiles', String(process.env.DSH_PROFILE || 'desktop').trim())
          const pkgPath = join(prof, 'package.json')
          if (!existsSync(pkgPath)) return bad(400, '找不到 profile 目录：' + prof)
          const before = readFileSync(pkgPath, 'utf8')
          const backup = pkgPath + '.bak-hub-' + Date.now()
          try { writeFileSync(backup, before) } catch { /* 备份失败不拦着装 */ }
          const npm = runNpmInstall(prof, ['dsh-providers-hub@latest'])
          const tail = (npm.stdout + ' ' + npm.stderr).trim()
          steps.push({ step: 'npm', status: npm.status, tail: tail.slice(-400) })
          const hubPkg = join(prof, 'node_modules', 'dsh-providers-hub', 'package.json')
          if (!existsSync(hubPkg)) {
            const why = npm.error ? String(npm.error.message || npm.error) : (tail.slice(-200) || 'npm 没有任何输出')
            return bad(400, '没装上：' + why, { steps, profile: prof })
          }
          let version = ''
          try { version = JSON.parse(readFileSync(hubPkg, 'utf8')).version || '' } catch { /* ignore */ }
          /* 挂进 profile 的 bundles，DSH 重启后才会真的加载它 */
          try {
            const j = JSON.parse(readFileSync(pkgPath, 'utf8'))
            j.dsh = j.dsh || {}
            j.dsh.profile = j.dsh.profile || {}
            const list = Array.isArray(j.dsh.profile.bundles) ? j.dsh.profile.bundles : []
            const added = !list.includes('dsh-providers-hub')
            if (added) list.push('dsh-providers-hub')
            j.dsh.profile.bundles = list
            writeFileSync(pkgPath, JSON.stringify(j, null, 2) + '\n')
            steps.push({ step: 'bundles', added })
          } catch (e) {
            steps.push({ step: 'bundles', error: String(e?.message ?? e).slice(0, 200) })
          }
          log('视觉后端：已装 dsh-providers-hub ' + version + '（重启 DSH 后生效）')
          return ok({ installed: true, version, profile: prof, backup, needsRestart: true, steps })
        } catch (e) {
          return bad(500, String(e?.message ?? e).slice(0, 300), { steps })
        }
      },
    },
    '/tag/stats': {
      methods: ['GET'],
      handler: () => {
        try { normalizeFavoriteTags(load()) } catch { /* ignore */ }
        const norm = (t) => {
          const n = String(t || '').trim()
          if (/^r-?18g$/i.test(n)) return 'R-18G'
          if (/^r-?18$/i.test(n)) return 'R-18'
          /* AI 作品标签在各处写法不一：AI / AIイラスト / AI-generated / AI生成作品 统一归一成 AI生成 */
          if (/^ai$/i.test(n) || /^(生成ai|ai生成ai)$/i.test(n) || /^ai[-_\s]?(イラスト|作画|生成|generated|生成作品)$/i.test(n)) return 'AI生成'
          return n
        }
        const state = load()
        /* 统计看「现在」的标签：元数据 + 手改（tagAdd/tagRm）+ 分级/AI 标记，缺一样就会出现
           「卡片上是 R-18G，统计里 0 件」这种自相矛盾 */
        const works = (listLibraryCached(pixiv, state, { extraRoot: dlRoot() }).works || []).map((w) => {
          try { applyWorkMeta(state, w); shareTagEdits(state, w); applyTagEdits(w); applyGradeEdits(w) } catch { /* ignore */ }
          return w
        })
        const rounds = (() => { try { return listRounds(pixiv, state) } catch { return [] } })()
        /* workMeta 是唯一「评过分就一直留着」的标签底账：轮次会被清空、作品库只收下载过的、评分记录本身不带标签。
           R-18G / AI 这类冷门标签几乎只在这里有，不读它统计永远是 0 */
        const metaTags = (id) => {
          const m = (state.workMeta || {})[String(id)]
          return (m && Array.isArray(m.tags)) ? m.tags : []
        }
        /* 一件作品「现在」的标签：元数据 + 虚拟标签 + 手动加/移除 + 分级与 AI 标记。
           统计一律走这份，不再用入库那一刻的快照 —— 改了标签立刻就该算进新分类。 */
        const liveTagsOf = (w) => {
          const it = tagEditsOf(state, w && w.id)
          const rmK = new Set((it.rm || []).map(normGradeTag))
          const base = [
            ...(Array.isArray(w?.tags) ? w.tags : []),
            ...(Array.isArray(w?.virtualTags) ? w.virtualTags : []),
            ...(Array.isArray(w?.tagKeys) ? w.tagKeys : []),
            ...metaTags(w?.id),
            ...(it.add || []),
          ]
          const out = base.map(norm).filter((t) => t && !rmK.has(normGradeTag(t)))
          const g = String(w?.restrict || '').toLowerCase()
          if (g === 'r18g') out.push('R-18G')
          else if (g === 'r18') out.push('R-18')
          if (w?.aiGenerated || w?.aiMarked || w?.ai) out.push('AI生成')
          return [...new Set(out)]
        }
        const liveById = new Map(works.map((w) => [String(w.id || ''), liveTagsOf(w)]))
        const tagsById = new Map()
        for (const r of rounds) {
          try {
            const rd = loadRound(pixiv, r.round)
            for (const it of rd.items || []) {
              const id = String(it.id || '').trim()
              if (!id) continue
              const arr = [...new Set([...(Array.isArray(it.tags) ? it.tags : []), ...(Array.isArray(it.virtualTags) ? it.virtualTags : [])].map(norm).filter(Boolean))]
              const prev = tagsById.get(id) || []
              tagsById.set(id, [...new Set([...prev, ...arr])])
            }
          } catch { /* ignore */ }
        }
        const rated = new Map()
        for (const entry of Object.values(state.works || {})) {
          for (const [id, rec] of Object.entries(entry || {})) {
            const sc = Number(rec?.score)
            if (!Number.isFinite(sc)) continue
            const rm = state.removedWorks?.[id]
            const live = liveById.get(String(id))
            const tags = (live && live.length) ? live : [...new Set([
              ...(tagsById.get(String(id)) || []),
              ...((rm && Array.isArray(rm.tags)) ? rm.tags : []),
              ...metaTags(id),
            ].map(norm).filter(Boolean))]
            for (const t of tags) {
              const row = rated.get(t) || { n: 0, sum: 0 }
              row.n += 1; row.sum += sc; rated.set(t, row)
            }
          }
        }
        const map = new Map()
        for (const w of works) {
          const tags = liveTagsOf(w)
          for (const name of tags) {
            const row = map.get(name) || { tag: name, works: 0, ratedN: 0, ratedSum: 0 }
            row.works += 1
            map.set(name, row)
          }
        }
        for (const [tag, r] of rated) {
          const row = map.get(tag) || { tag, works: 0, ratedN: 0, ratedSum: 0 }
          row.ratedN = Math.max(row.ratedN, r.n); row.ratedSum = Math.max(row.ratedSum, r.sum)
          map.set(tag, row)
        }
        const ov = state.config.tagOverrides || {}
        const autoKeys = autoFavKeySet(state)
        const manualKeys = manualFavKeySet(state)
        const favKeys = new Set((state.config.favoriteTags || []).map(tagKeyOf))
        const items = [...map.values()].map((r) => {
          const manual = ov[r.tag]
          const avg = manual && typeof manual.avg === 'number' ? manual.avg : (r.ratedN ? r.ratedSum / r.ratedN : null)
          const key = tagKeyOf(r.tag)
          const source = manualKeys.has(key) ? 'manual' : autoKeys.has(key) ? 'auto' : (favKeys.has(key) ? 'preset' : '')
          return { tag: r.tag, works: r.works, rated: r.ratedN, avg: avg === null ? null : Math.round(avg * 10) / 10, manual: Boolean(manual), manualN: manual ? Number(manual.n || 0) : 0, special: /^(R-18|R-18G|AI生成)$/.test(r.tag), auto: autoKeys.has(key), source }
        })
        /* 手动加入的喜爱标签即使库里还没有作品 / 还没评过分，也补一行（works=0）：设置页的喜爱标签列表按这份数据渲染，
           不补的话「添加后列表里立刻看不到」 */
        const itemKeys = new Set(items.map((x) => tagKeyOf(x.tag)))
        for (const raw of (state.config.favoriteTags || [])) {
          const name = norm(String(raw || '').trim())
          if (!name || /^(R-18|R-18G|AI生成)$/.test(name)) continue
          const key = tagKeyOf(name)
          if (!key || itemKeys.has(key)) continue
          itemKeys.add(key)
          const manual = ov[name] || ov[raw]
          const avg = manual && typeof manual.avg === 'number' ? manual.avg : null
          items.push({
            tag: name, works: 0, rated: 0,
            avg: avg === null ? null : Math.round(avg * 10) / 10,
            manual: Boolean(manual), manualN: manual ? Number(manual.n || 0) : 0,
            special: false, auto: autoKeys.has(key),
            source: manualKeys.has(key) ? 'manual' : autoKeys.has(key) ? 'auto' : 'preset',
            favOnly: true,
          })
        }
        for (const t of ['R-18', 'R-18G', 'AI生成']) {
          if (!items.some((x) => x.tag === t)) items.push({ tag: t, works: 0, rated: 0, avg: null, manual: false, manualN: 0, special: true, auto: false })
        }
        items.sort((a, b) => (a.special ? 1 : 0) - (b.special ? 1 : 0) || b.works - a.works)
        const favorites = (state.config.favoriteTags || []).filter((t) => !isSpecialTagName(t))
        return ok({ items, favorites, blacklistTags: String(state.config.blacklistTags || '') })
      },
    },
    '/tag/avg': {
      methods: ['POST'],
      handler: (q, body) => {
        const tag = String(body?.tag || '').trim().slice(0, 80)
        const avg = Number(body?.avg)
        if (!tag || !Number.isFinite(avg) || avg < 0 || avg > 10) return bad(400, '缺少 tag 或 avg 不在 0-10')
        if (/^(r-?18g?|ai|ai生成|ai作画|aiイラスト|ai-generated|ai生成作品|生成ai)$/i.test(tag)) return bad(400, 'R-18/R-18G/AI 的均分不能手动修改')
        const state = load()
        state.config.tagOverrides = state.config.tagOverrides || {}
        const cur = state.config.tagOverrides[tag] || { n: 0 }
        state.config.tagOverrides[tag] = { avg, n: Number(cur.n || 0) + 1, at: new Date().toISOString() }
        save()
        return ok({ tag, avg, manualN: state.config.tagOverrides[tag].n })
      },
    },
    /** 按预设批量写回标签总均分（n=0：手动次数不随预设走） */
    '/tag/overrides': {
      methods: ['POST'],
      handler: (q, body) => {
        const st = load()
        const items = Array.isArray(body?.items) ? body.items : []
        const ov = st.config.tagOverrides && typeof st.config.tagOverrides === 'object' ? st.config.tagOverrides : {}
        let n = 0
        for (const it of items.slice(0, 400)) {
          const tag = String(it?.tag || '').trim().slice(0, 80)
          if (!tag) continue
          if (it && it.avg === null) { delete ov[tag]; n += 1; continue }
          const avg = Number(it?.avg)
          if (!Number.isFinite(avg) || avg < 0 || avg > 10) continue
          ov[tag] = { avg: Math.round(avg * 10) / 10, n: 0, at: new Date().toISOString() }
          n += 1
        }
        st.config.tagOverrides = ov
        save(); feedback()
        return ok({ items: n })
      },
    },

    '/tag/rm': {
      methods: ['POST'],
      handler: (q, body) => {
        const tags = (Array.isArray(body?.tags) ? body.tags : []).map((x) => String(x || '').trim()).filter(Boolean).slice(0, 200)
        const state = load()
        state.config.favoriteTags = (state.config.favoriteTags || []).filter((t) => !tags.includes(t))
        for (const t of tags) {
          markAutoFav(state, t, false)
          if (state.config.tagOverrides) delete state.config.tagOverrides[t]
        }
        pruneAutoFav(state, state.config.favoriteTags)
        if (state.dynamicLast?.added) {
          const dropped = new Set(tags.map(tagKeyOf))
          state.dynamicLast.added = state.dynamicLast.added.filter((t) => !dropped.has(tagKeyOf(t)))
        }
        save()
        return ok({ removed: tags.length, favoriteTags: state.config.favoriteTags, autoFavorites: autoFavList(state) })
      },
    },
    '/presets/rename': {
      methods: ['POST'],
      handler: (q, body) => {
        const from = String(body?.name || '').trim()
        const to = String(body?.newName || '').trim().slice(0, 40)
        if (!from || !to) return bad(400, '缺少 name/newName')
        const state = load()
        const list = state.config.runPresets || []
        const p = list.find((x) => x.name === from)
        if (!p) return bad(404, '没有这个预设')
        if (p.builtin) return bad(400, '内置预设不能重命名')
        if (list.some((x) => x.name === to && x !== p)) return bad(400, '名字已被占用')
        p.name = to
        if (state.config.runPresetActive === from) state.config.runPresetActive = to
        save()
        return ok({ name: to })
      },
    },
    '/presets/note': {
      methods: ['POST'],
      handler: (q, body) => {
        const name = String(body?.name || '').trim()
        const note = String(body?.note || '').slice(0, 400)
        const state = load()
        const p = (state.config.runPresets || []).find((x) => x.name === name)
        if (!p) return bad(404, '没有这个预设')
        if (p.builtin) return bad(400, '内置预设不能改备注')
        p.note = note
        save()
        return ok({ name, note })
      },
    },
    '/presets': {
      methods: ['GET'],
      handler: async () => {
        await refreshPresets()
        const st = load()
        return ok({ presets: allPresets(st), active: activePreset(st) })
      },
    },

    /** 保存 / 另存 / 重命名一个预设 */
    '/preset/save': {
      methods: ['POST'],
      handler: async (q, body) => {
        const st = load()
        const next = savePreset(st, body?.preset, { renameFrom: body?.renameFrom })
        st.config.runPresets = next.presets
        st.config.runPresetActive = next.activePreset
        st.config.runPresetDraft = next.presetDraft
        save()
        log(`预设已保存：${next.activePreset}`)
        return ok({ active: next.activePreset, presets: allPresets(st) })
      },
    },

    /** 删除一个自建预设 */
    '/preset/delete': {
      methods: ['POST'],
      handler: async (q, body) => {
        const st = load()
        const next = deletePreset(st, body?.name)
        st.config.runPresets = next.presets
        st.config.runPresetActive = next.activePreset
        st.config.runPresetDraft = activePreset(st)
        save()
        return ok({ active: activePreset(st), presets: allPresets(st) })
      },
    },

    /** 切换当前预设（跑一轮时按它覆盖刷Pixiv config） */
    '/preset/apply': {
      methods: ['POST'],
      handler: async (q, body) => {
        const st = load()
        const name = String(body?.name || '').trim()
        const hit = allPresets(st).find((p) => p.name === name)
        if (!hit) return bad(404, `没有这个预设：${name}`)
        st.config.runPresetActive = name
        st.config.runPresetDraft = hit
        save()
        const scrollPatch = presetToScrollPatch(hit)
        scrollPatch.targetTags = Array.isArray(st.config.targetTags) ? st.config.targetTags.slice(0, 50) : []
        /* 严格度：预设自带（壁纸固定 strict）优先，否则跟全局 —— 前端据此同步顶栏胶囊，
           切回普通预设时自然回到主人原来那档。 */
        const effStrict = ['strict', 'balance', 'quantity'].includes(String(hit.strictness))
          ? String(hit.strictness)
          : (['strict', 'balance', 'quantity'].includes(String(st.config.runStrictness)) ? String(st.config.runStrictness) : 'balance')
        return ok({ active: name, preset: hit, scrollPatch, effectiveStrictness: effStrict })
      },
    },

    /** 主界面快速切换严格度：写全局默认，并把当前预设的覆盖清空（跟随全局） */
'/preset/strict': {
  methods: ['POST'],
  handler: async (q, body) => {
    const lvl = ['strict', 'balance', 'quantity'].includes(String(body?.level)) ? String(body.level) : 'balance'
    const st = load()
    st.config.runStrictness = lvl
    const cur = activePreset(st)
    if (cur && cur.strictness) {
      const next = savePreset(st, { ...cur, strictness: '' })
      st.config.runPresets = next.presets
      st.config.runPresetActive = next.activePreset
      st.config.runPresetDraft = next.presetDraft
    }
    save()
    log(`严格度：${lvl}`)
    return ok({ level: lvl, active: st.config.runPresetActive, preset: activePreset(st) })
  },
},

/** 主界面快速切换新鲜度：写全局默认（预设里的 freshDays 从此不生效） */
'/preset/freshness': {
  methods: ['POST'],
  handler: async (q, body) => {
    const fd = Number(body?.days)
    const days = [0, 3650, 1825, 1095, 365].includes(fd) ? fd : 1825
    const st = load()
    st.config.runFreshness = days
    save()
    log(days ? `新鲜度：近 ${Math.round(days / 365)} 年` : '新鲜度：不限时间')
    return ok({ days, active: st.config.runPresetActive })
  },
},

/** 把刷Pixiv 的下载命名规则复制过来 */
    '/import-settings': {
      methods: ['POST'],
      handler: () => {
        const pcfg = readJson(join(pixiv, 'config.json'), {})
        const st = load()
        const copied = {}
        if (pcfg.workTemplate) { st.config.fileNameTemplate = String(pcfg.workTemplate).slice(0, 120); copied.fileNameTemplate = st.config.fileNameTemplate }
        if (pcfg.dirTemplate) { st.config.dirTemplate = String(pcfg.dirTemplate).slice(0, 160); copied.dirTemplate = st.config.dirTemplate }
        if (pcfg.maxPagesPerWork) { st.config.maxPages = Math.max(1, Math.min(200, Number(pcfg.maxPagesPerWork) || 200)); copied.maxPages = st.config.maxPages }
        save()
        return ok({ copied })
      },
    },

    '/thumb': {
      methods: ['GET'],
      handler: async (q) => {
        const round = String(q.get('round') || '').trim()
        const id = String(q.get('id') || '').trim()
        if (!round || !id) return bad(400, '缺少 round/id')
        const wantW = bodyInt(q.get('w'), 0)
        const out = (f) => (wantW > 0 ? serveThumb(f, wantW) : sendFile(f))
        try {
          const t = load()?.trash?.[round]?.[id]
          if (t && !t.purged) {
            const { dir: tdir } = roundDirOf(round)
            const base = resolve(tdir)
            const names = [t.thumb ? safeFile(t.thumb) : '', id + '.jpg', id + '.jpeg', id + '.png', id + '.webp'].filter(Boolean)
            for (const nm of names) {
              const f = resolve(join(tdir, 'thumbs', nm))
              if (!(f.startsWith(base + '\\') || f.startsWith(base + '/'))) continue
              if (existsSync(f)) return out(f)
            }
          }
        } catch { /* ignore */ }
        const { s, dir } = roundDirOf(round)
        const item = loadRound(pixiv, s).items.find((x) => String(x.id) === id)
        if (!item) return bad(404, '没有这件作品')
        if (isDead(id)) return {
          status: 404,
          body: Buffer.from('这件作品在 pixiv 上取不到了（可能已删除，或已转为非公开）', 'utf8'),
          type: 'text/plain; charset=utf-8',
          headers: { 'x-gone': '1' },
        }
        /* 2026-11-07 主人：R-18 / R-18G 不再藏图，卡片里直接显示。
           本地没缓存就现取一张缩略图，顺手写进这一轮的 thumbs/，下次直接命中磁盘。 */
        if (item.cover) {
          const f = extOfImage(join(dir, 'thumbs'), safeFile(item.cover))
          if (f) return out(f)
        }
        if (wantW >= 1400) {
          const origF = join(dir, 'thumbs', `${id}.orig.jpg`)
          if (existsSync(origF)) return out(origF)
        }
        if (wantW >= 900) {
          const bigF = join(dir, 'thumbs', `${id}.big.jpg`)
          if (existsSync(bigF)) return out(bigF)
        }
        for (const ext of ['.jpg', '.jpeg', '.png', '.webp']) {
          const f = join(dir, 'thumbs', `${id}${ext}`)
          /* 要 1200 的时候别拿 360 的缓存顶上，往下走去取 _master1200 */
          if (existsSync(f)) { if (wantW >= 900) break; return out(f) }
        }
        const saved = item.dir ? join(item.dir) : ''
        if (saved && existsSync(saved)) {
          const f = extOfImage(saved, '')
          if (f) return out(f)
        }
        const pending = pendingDirOf(item)
        if (pending && existsSync(pending)) {
          const f = extOfImage(pending, '')
          if (f) return out(f)
        }
        /* 还是没有：现取一次（R-18 也照取），写进这一轮 thumbs/ 再回给页面 */
        try {
          const big = wantW >= 900
          const orig = wantW >= 1400
          const buf = await thumbImage(home, id, big, orig)
          if (buf && buf.length) {
            try {
              mkdirSync(join(dir, 'thumbs'), { recursive: true })
              writeFileSync(join(dir, 'thumbs', orig ? `${id}.orig.jpg` : big ? `${id}.big.jpg` : `${id}.jpg`), buf)
            } catch { /* 写盘失败不影响这次预览 */ }
            return { status: 200, body: buf, type: 'image/jpeg', cache: 'public, max-age=86400', headers: { 'content-length': String(buf.length) } }
          }
        } catch { /* 落回 404 */ }
        return {
          status: 404,
          body: Buffer.from('缩略图这会儿没取到（限流/网络），点一下重试', 'utf8'),
          type: 'text/plain; charset=utf-8',
          headers: { 'x-gone': '1' },
        }
      },
    },

    /** 清理已下载作品的封面缓存（thumbs）；不改任何作品文件 */
    '/thumb/prune': {
      methods: ['GET', 'POST'],
      handler: async () => ok(pruneDownloadedThumbs()),
    },

    /** 作者头像：先读本地缓存，没有就现取一张存盘 */
    '/author-avatar': {
      methods: ['GET'],
      handler: async (q) => {
        const id = String(q.get('id') || '').trim()
        if (!/^\d{1,12}$/.test(id)) return bad(400, 'id 不合法')
        const dir = authorAvatarDir()
        const f = join(dir, `${id}.jpg`)
        if (existsSync(f)) return sendFile(f)
        try {
          const prof = await fetchAuthorProfile(id)
          if (!prof.avatar) return bad(404, '这个作者没有头像')
          const got = await proxiedGet(prof.avatar, { headers: pixivHeaders(), timeout: 15000 })
          if (got && got.body && got.body.length) {
            mkdirSync(dir, { recursive: true })
            writeFileSync(f, got.body)
            return { status: 200, body: got.body, type: 'image/jpeg', cache: 'public, max-age=86400' }
          }
        } catch { /* ignore */ }
        return bad(404, '头像这会儿没取到')
      },
    },

    /** 按作品 id 找缩略图（画像样本用，样本没有 round） */
    '/thumb-by-id': {
      methods: ['GET'],
      handler: async (q) => {
        const id = String(q.get('id') || '').trim()
        if (!/^\d{1,12}$/.test(id)) return bad(400, 'id 不合法')
        /* 三档各存各的，小图不许冒充大图：壁纸卡要 1600 的时候再拿 360 顶上就是糊的证据 */
        const wantW2 = bodyInt(q.get('w'), 360)
        const orig2 = wantW2 >= 1400
        const big2 = wantW2 >= 900
        const cacheDir = join(home, 'thumbs-lib')
        const cacheFile = join(cacheDir, id + (orig2 ? '.orig.jpg' : big2 ? '.big.jpg' : '.jpg'))
        if (existsSync(cacheFile)) return sendFile(cacheFile)
        try {
          const dir = findDirById(id)
          if (dir) {
            const files = imageFilesOfWork(dir)
            if (files.length) {
              const f = join(dir, files[0])
              if (existsSync(f)) return serveThumb(f, wantW2)
            }
          }
          const buf = await thumbImage(home, id, big2, orig2)
          if (buf && buf.length) {
            try { mkdirSync(cacheDir, { recursive: true }); writeFileSync(cacheFile, Buffer.from(buf)) } catch { /* 缓存写不进就照常返回 */ }
            return { status: 200, body: buf, type: 'image/jpeg', cache: 'public, max-age=86400', headers: { 'content-length': String(buf.length) } }
          }
        } catch { /* ignore */ }
        return { status: 404, body: Buffer.alloc(0), type: 'text/plain' }
      },
    },

    /** 只在本地已有的缩略图里找（不联网、也不补下）：检索历史靠它判断「这件当时有没有下载缩略图」 */
    '/thumb/local': {
      methods: ['GET'],
      handler: (q) => {
        const id = String(q.get('id') || '').trim()
        if (!/^\d{1,12}$/.test(id)) return bad(400, 'id 不合法')
        const w = bodyInt(q.get('w'), 180)
        try {
          const dir = findDirById(id)
          const files = dir ? imageFilesOfWork(dir) : []
          if (files.length) {
            const f = join(dir, files[0])
            if (existsSync(f)) return serveThumb(f, w)
          }
          const root = picksRootOf(pixiv)
          const quick = join(root, QUICK_ROUND, 'thumbs', id + '.jpg')
          if (existsSync(quick)) return serveThumb(quick, w)
          let rounds = []
          try { rounds = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name) } catch { rounds = [] }
          for (const r of rounds) {
            const f = join(root, r, 'thumbs', id + '.jpg')
            if (existsSync(f)) return serveThumb(f, w)
          }
        } catch { /* ignore */ }
        return { status: 404, body: Buffer.alloc(0), type: 'text/plain' }
      },
    },

    /** 交流群二维码（随插件分发的静态图，不用联网） */
    '/qq-group-qr': {
      methods: ['GET'],
      handler: async () => {
        /* 群换过号：优先用新的 png，老 jpg 留作兜底 */
        for (const name of ['qq-group.png', 'qq-group.jpg']) {
          const f = join(PLUGIN_DIR, 'assets', name)
          if (existsSync(f)) return sendFile(f)
        }
        return bad(404, '没有找到群二维码图片')
      },
    },


    /** 检索面板背景：清单 + 当前选择 */
    '/bg/list': {
      methods: ['GET'],
      handler: () => {
        let current = 'random'
        try {
          const v = String(load().config?.lookupBg || 'random')
          if (v === 'none' || v === 'random' || v === 'custom' || /^b\d+$/.test(v)) current = v
        } catch { /* 配置读不出来就按随机 */ }
        return ok({ items: LOOKUP_BG_META, current, custom: Boolean(lookupCustomBg(home)) })
      },
    },

    /** 满分 10.0 四季贴图路由（声明见 routes 之前的 FM_*） */
    '/fullmark': {
      methods: ['GET'],
      handler: (q) => {
        const season = fmSeason(q) || 'autumn'
        /* 轮换开关（默认关）：关着就固定「全年」那张，不再按季节换 */
        let cycle = false
        try { cycle = load().config?.fullmarkCycle === true } catch { /* 读不到按关 */ }
        /* 1) 全局自定义优先（不论开不开轮换） */
        const all = fmFind('all')
        if (all) return { ...sendFile(all), cache: 'no-cache' }
        /* 2) 开着轮换：单季自定义 → 该季内置 */
        if (cycle) {
          const own = fmFind(season)
          if (own) return { ...sendFile(own), cache: 'no-cache' }
          const builtin = FM_BUILTIN(season)
          if (existsSync(builtin)) return { ...sendFile(builtin), cache: 'no-cache' }
        }
        /* 3) 不轮换 / 兜底：新的「全年」默认图 → 旧的全年火焰图 → 该季内置 */
        const allBuiltin = FM_BUILTIN_ALL()
        if (allBuiltin) return { ...sendFile(allBuiltin), cache: 'no-cache' }
        const old = join(PLUGIN_DIR, 'assets', 'fullmark.png')
        if (existsSync(old)) return { ...sendFile(old), cache: 'no-cache' }
        const fallback = FM_BUILTIN(season)
        if (existsSync(fallback)) return { ...sendFile(fallback), cache: 'no-cache' }
        return bad(404, '满分图不见了')
      },
    },
    '/fullmark/preview': {
      methods: ['GET'],
      handler: (q) => {
        const key = String((q && typeof q.get === 'function' ? q.get('key') : '') || '').toLowerCase()
        if (key === 'all') {
          const own = fmFind('all')
          if (own) return { ...sendFile(own), cache: 'no-cache' }
          const allBuiltin = FM_BUILTIN_ALL()
          if (allBuiltin) return { ...sendFile(allBuiltin), cache: 'no-cache' }
          const old = join(PLUGIN_DIR, 'assets', 'fullmark.png')
          if (existsSync(old)) return { ...sendFile(old), cache: 'no-cache' }
          const cur = FM_BUILTIN(seasonOfDate(new Date().toISOString()))
          if (existsSync(cur)) return { ...sendFile(cur), cache: 'no-cache' }
          return bad(404, '满分图不见了')
        }
        if (!FM_SEASONS.includes(key)) return bad(400, 'key 要是 all 或某个季节')
        const own = fmFind(key)
        if (own) return { ...sendFile(own), cache: 'no-cache' }
        const builtin = FM_BUILTIN(key)
        if (existsSync(builtin)) return { ...sendFile(builtin), cache: 'no-cache' }
        return bad(404, '这一季没有图')
      },
    },
    '/fullmark/state': {
      methods: ['GET'],
      handler: () => {
        const st = load()
        const custom = {}
        for (const k of ['all', ...FM_SEASONS]) custom[k] = Boolean(fmFind(k))
        return ok({
          cycle: st.config?.fullmarkCycle === true,
          lock: st.config?.fullmarkLock === true,
          off: st.config?.fullmarkOff === true,
          current: seasonOfDate(new Date().toISOString()),
          custom,
          recommended: '显示区 88×76（贴在卡片右上角，整图按比例完整显示，不裁切）；宽 1200–1600 横图或方形都行，数字居中、四周留装饰，jpg/png/webp，30MB 以内',
        })
      },
    },
    '/fullmark/upload': {
      methods: ['POST'],
      handler: (q, body) => {
        const season = String(body?.season || '').toLowerCase()
        if (season !== 'all' && !FM_SEASONS.includes(season)) return bad(400, 'season 要是 all 或某个季节')
        const data = String(body?.data || '')
        if (!data) return bad(400, '没有收到图片数据')
        let buf
        try { buf = Buffer.from(data, 'base64') } catch { return bad(400, '数据不是合法的 base64') }
        if (!buf.length) return bad(400, '图片是空的')
        if (buf.length > 30 * 1024 * 1024) return bad(400, '图片太大（上限 30MB）')
        const head = buf.subarray(0, 12)
        let ext = ''
        if (head[0] === 0xff && head[1] === 0xd8) ext = 'jpg'
        else if (head[0] === 0x89 && head[1] === 0x50) ext = 'png'
        else if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') ext = 'webp'
        if (!ext) return bad(400, '只支持 jpg / png / webp')
        try { mkdirSync(fmDir(), { recursive: true }) } catch { /* ignore */ }
        /* 先删掉这个 key 的旧后缀，避免 all.png 和 all.jpg 并存 */
        for (const old of ['png', 'jpg', 'jpeg', 'webp']) {
          const f = join(fmDir(), season + '.' + old)
          if (existsSync(f)) { try { rmSync(f, { force: true }) } catch { /* ignore */ } }
        }
        writeFileSync(join(fmDir(), season + '.' + ext), buf)
        log('满分图已自定义：' + season + '（' + (buf.length / 1024).toFixed(0) + ' KB）')
        return ok({ season, bytes: buf.length, ext })
      },
    },
    '/fullmark/reset': {
      methods: ['POST'],
      handler: (q, body) => {
        const season = String(body?.season || '').toLowerCase()
        if (season && season !== 'all' && !FM_SEASONS.includes(season)) return bad(400, 'season 不合法')
        const keys = season ? [season] : ['all', ...FM_SEASONS]
        let n = 0
        for (const k of keys) {
          for (const ext of ['png', 'jpg', 'jpeg', 'webp']) {
            const f = join(fmDir(), k + '.' + ext)
            if (existsSync(f)) { try { rmSync(f, { force: true }); n += 1 } catch { /* ignore */ } }
          }
        }
        log('满分图已恢复内置：' + (season || '全部'))
        return ok({ reset: true, removed: n })
      },
    },

    /** 内置背景原图（b1..b6 随插件分发） */
    '/bg/file': {
      methods: ['GET'],
      handler: (q) => {
        const id = String(q?.get?.('id') || '').replace(/[^a-z0-9]/gi, '')
        if (!LOOKUP_BG_META.some((x) => x.id === id)) return bad(404, '没有这张背景图')
        const f = join(PLUGIN_DIR, 'assets', 'backgrounds', id + '.jpg')
        if (!existsSync(f)) return bad(404, '背景图文件不见了')
        return sendFile(f)
      },
    },

    /** 主界面顶栏横幅：自己上传过就用那张，没上传就用随插件分发的 1800×373 */
    '/tipbar/bg': {
      methods: ['GET'],
      handler: () => {
        const f = lookupHomeBg(home) || join(PLUGIN_DIR, 'assets', 'backgrounds', 'tipbar.jpg')
        if (!existsSync(f)) return bad(404, '顶栏横幅不见了')
        return { ...sendFile(f), cache: 'no-cache' }
      },
    },

    /** 上传自己的顶栏横幅（base64；reset=true 恢复默认那张） */
    '/tipbar/upload': {
      methods: ['POST'],
      handler: (q, body) => {
        const dir = join(home, 'backgrounds')
        const wipe = () => {
          for (const old of ['jpg', 'jpeg', 'png', 'webp']) {
            const f = join(dir, 'home.' + old)
            if (existsSync(f)) { try { rmSync(f, { force: true }) } catch { /* 删不掉就让新的顶上 */ } }
          }
        }
        try { mkdirSync(dir, { recursive: true }) } catch { /* 目录已存在 */ }
        if (body?.reset) { wipe(); log('顶栏横幅已恢复默认'); return ok({ reset: true }) }
        const data = String(body?.data || '')
        if (!data) return bad(400, '没有收到图片数据')
        let buf
        try { buf = Buffer.from(data, 'base64') } catch { return bad(400, '数据不是合法的 base64') }
        if (!buf.length) return bad(400, '图片是空的')
        if (buf.length > 30 * 1024 * 1024) return bad(400, '图片太大（上限 30MB，建议 1920×400 左右再压一下）')
        const head = buf.subarray(0, 12)
        let ext = ''
        if (head[0] === 0xff && head[1] === 0xd8) ext = 'jpg'
        else if (head[0] === 0x89 && head[1] === 0x50) ext = 'png'
        else if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') ext = 'webp'
        if (!ext) return bad(400, '只支持 jpg / png / webp')
        wipe()
        writeFileSync(join(dir, 'home.' + ext), buf)
        const dim = probeImageSize(buf, ext)
        log('顶栏横幅已换成自定义图（' + (buf.length / 1024).toFixed(0) + ' KB' + (dim ? '，' + dim.width + '×' + dim.height : '') + '）')
        return ok({ bytes: buf.length, ext, width: dim ? dim.width : null, height: dim ? dim.height : null })
      },
    },

    /** 顶栏横幅多图库：列表（内置默认图在前，上传的在后，含轮播间隔与时段） */
    '/tipbar/list': {
      methods: ['GET'],
      handler: () => {
        const idx = readBannerIndex(home)
        const hset = new Set(idx.hidden)
        const items = [
          ...builtinBanners().map((b) => ({
            id: b.id, ext: b.ext, w: b.w, h: b.h, bytes: b.bytes,
            name: b.name, credit: b.credit, url: b.url,
            addedAt: 0, builtin: true, hidden: hset.has(b.id),
          })),
          ...idx.items.map((x) => ({ ...x, credit: '', url: '', builtin: false, hidden: false })),
        ]
        return ok({ items, intervalMs: idx.intervalMs, segments: idx.segments, mode: idx.mode })
      },
    },

    /** 单张横幅文件（内置的走 assets，上传的走数据目录；gif 也能直接播） */
    '/tipbar/file': {
      methods: ['GET'],
      handler: (q) => {
        const id = String(q?.get?.('id') || '').replace(/[^a-z0-9]/gi, '')
        if (!id) return bad(400, '没有 id')
        const b = builtinById(id)
        if (b) return { ...sendFile(b.path), cache: 'public, max-age=86400' }
        const idx = readBannerIndex(home)
        const it = idx.items.find((x) => x.id === id)
        if (!it) return bad(404, '这张横幅不在了')
        return { ...sendFile(join(bannersDir(home), it.id + '.' + it.ext)), cache: 'public, max-age=86400' }
      },
    },

    /** 内置横幅只能隐藏 / 恢复，不能删 */
    '/tipbar/hide': {
      methods: ['POST'],
      handler: (q, body) => {
        const id = String(body?.id || '').replace(/[^a-z0-9]/gi, '')
        if (!builtinById(id)) return bad(404, '内置横幅里没有这张')
        const idx = readBannerIndex(home)
        const set = new Set(idx.hidden)
        if (body?.hidden === false) set.delete(id); else set.add(id)
        idx.hidden = [...set]
        writeBannerIndex(home, idx)
        return ok({ hidden: idx.hidden })
      },
    },

    /** 往横幅库里加一张（jpg / png / webp / gif，base64 直传，不重编码，gif 不会被拍平） */
    '/tipbar/add': {
      methods: ['POST'],
      handler: (q, body) => {
        const data = String(body?.data || '')
        if (!data) return bad(400, '没有收到图片数据')
        let buf
        try { buf = Buffer.from(data, 'base64') } catch { return bad(400, '数据不是合法的 base64') }
        if (!buf.length) return bad(400, '图片是空的')
        if (buf.length > 48 * 1024 * 1024) return bad(400, '图太大（上限 48MB，动图再压一下）')
        const ext = bannerExtOf(buf)
        if (!ext) return bad(400, '只支持 jpg / png / webp / gif')
        const idx = readBannerIndex(home)
        if (idx.items.length >= BANNER_MAX_ITEMS) return bad(400, '最多 ' + BANNER_MAX_ITEMS + ' 张，先删掉几张')
        const id = 'b' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
        try { mkdirSync(bannersDir(home), { recursive: true }) } catch { /* 已有 */ }
        writeFileSync(join(bannersDir(home), id + '.' + ext), buf)
        const dim = probeImageSize(buf, ext)
        const item = {
          id, ext,
          w: dim ? dim.width : null, h: dim ? dim.height : null,
          bytes: buf.length,
          name: String(body?.name || '').slice(0, 80),
          addedAt: Date.now(),
        }
        idx.items.push(item)
        writeBannerIndex(home, idx)
        log('顶栏横幅 +1（' + ext + '，' + (buf.length / 1024).toFixed(0) + ' KB，共 ' + idx.items.length + ' 张）')
        return ok({ item, total: idx.items.length })
      },
    },

    /** 删一张 */
    '/tipbar/remove': {
      methods: ['POST'],
      handler: (q, body) => {
        const id = String(body?.id || '').replace(/[^a-z0-9]/gi, '')
        if (!id) return bad(400, '没有 id')
        if (builtinById(id)) return bad(400, '内置横幅删不掉，点「隐藏」就行')
        const idx = readBannerIndex(home)
        const it = idx.items.find((x) => x.id === id)
        if (!it) return bad(404, '这张横幅不在了')
        try { rmSync(join(bannersDir(home), it.id + '.' + it.ext), { force: true }) } catch { /* 删不掉就留在盘上 */ }
        idx.items = idx.items.filter((x) => x.id !== id)
        idx.segments = idx.segments.map((s) => ({ ...s, ids: s.ids.filter((x) => x !== id) }))
        writeBannerIndex(home, idx)
        return ok({ total: idx.items.length })
      },
    },

    /** 调顺序：dir = -1 上移 / 1 下移 */
    '/tipbar/move': {
      methods: ['POST'],
      handler: (q, body) => {
        const id = String(body?.id || '').replace(/[^a-z0-9]/gi, '')
        const dir = Number(body?.dir) < 0 ? -1 : 1
        const idx = readBannerIndex(home)
        const i = idx.items.findIndex((x) => x.id === id)
        if (i < 0) return bad(404, '这张横幅不在了')
        const j = i + dir
        if (j >= 0 && j < idx.items.length) {
          const tmp = idx.items[i]
          idx.items[i] = idx.items[j]
          idx.items[j] = tmp
          writeBannerIndex(home, idx)
        }
        return ok({ items: idx.items })
      },
    },

    /** 轮播设置：间隔、顺序/随机、最多 7 段时段 */
    '/tipbar/settings': {
      methods: ['POST'],
      handler: (q, body) => {
        const idx = readBannerIndex(home)
        if (body?.intervalMs !== undefined) idx.intervalMs = clampInt(body.intervalMs, 2000, 120000, 5000)
        if (body?.mode === 'order' || body?.mode === 'random') idx.mode = body.mode
        if (Array.isArray(body?.segments)) {
          idx.segments = body.segments.slice(0, BANNER_MAX_SEGMENTS)
            .map((s) => ({
              from: hhmmOf(s && s.from),
              to: hhmmOf(s && s.to),
              ids: (Array.isArray(s && s.ids) ? s.ids : []).map(String)
                .filter((id) => builtinById(id) || idx.items.some((it) => it.id === id))
                .slice(0, BANNER_MAX_ITEMS),
            }))
            .filter((s) => s.from && s.to)
        }
        writeBannerIndex(home, idx)
        return ok(idx)
      },
    },

    /** 自己上传的背景（存在画廊数据目录里，重装插件也不丢） */
    '/bg/custom': {
      methods: ['GET'],
      handler: () => {
        const f = lookupCustomBg(home)
        if (!f) return bad(404, '还没有自定义背景')
        return { ...sendFile(f), cache: 'no-cache' }
      },
    },

    '/bg/upload': {
      methods: ['POST'],
      handler: (q, body) => {
        const data = String(body?.data || '')
        if (!data) return bad(400, '没有收到图片数据')
        let buf
        try { buf = Buffer.from(data, 'base64') } catch { return bad(400, '数据不是合法的 base64') }
        if (!buf.length) return bad(400, '图片是空的')
        if (buf.length > 12 * 1024 * 1024) return bad(400, '图片太大（上限 12MB，建议先压到 1600px 宽）')
        const head = buf.subarray(0, 12)
        let ext = ''
        if (head[0] === 0xff && head[1] === 0xd8) ext = 'jpg'
        else if (head[0] === 0x89 && head[1] === 0x50) ext = 'png'
        else if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') ext = 'webp'
        if (!ext) return bad(400, '只支持 jpg / png / webp')
        const dir = join(home, 'backgrounds')
        mkdirSync(dir, { recursive: true })
        for (const old of ['jpg', 'jpeg', 'png', 'webp']) {
          const f = join(dir, 'custom.' + old)
          if (existsSync(f)) { try { rmSync(f, { force: true }) } catch { /* 删不掉就让新文件顶上 */ } }
        }
        const file = join(dir, 'custom.' + ext)
        writeFileSync(file, buf)
        try {
          const st = load()
          st.config = st.config || {}
          st.config.lookupBg = 'custom'
          save()
        } catch { /* 配置写不进去也不影响图片已落盘 */ }
        log('检索画廊背景已换成自定义图（' + (buf.length / 1024).toFixed(0) + ' KB）')
        return ok({ current: 'custom', bytes: buf.length, ext })
      },
    },

    /** 更新提示弹窗的暗色底图（随插件分发，不联网；1200×800，3:2） */
    '/update-bg': {
      methods: ['GET'],
      handler: async () => {
        const f = join(PLUGIN_DIR, 'assets', 'update-bg.jpg')
        if (!existsSync(f)) return bad(404, '没有找到更新弹窗底图')
        return sendFile(f)
      },
    },

    /** 下载目录引导弹窗的底图（随插件分发，不联网；1600×1200「天空の花の都」莉莉白 · pixiv 82271708，画师 ばくP） */
    '/dlintro-bg': {
      methods: ['GET'],
      handler: async () => {
        const f = join(PLUGIN_DIR, 'assets', 'dlintro-bg.jpg')
        if (!existsSync(f)) return bad(404, '没有找到下载引导弹窗底图')
        return sendFile(f)
      },
    },

    /** 前端异常回传：渲染期报错只写日志，方便定位白屏（不落盘到用户数据里） */
    '/client-log': {
      methods: ['POST'],
      handler: async (q, body) => {
        const kind = String(body?.kind || 'error').slice(0, 40)
        const msg = String(body?.message || '').slice(0, 2000)
        const stack = String(body?.stack || '').slice(0, 4000)
        const url = String(body?.url || '').slice(0, 200)
        log(`[client] ${kind}：${msg}${url ? `（${url}）` : ''}${stack ? `\n${stack}` : ''}`)
        return ok({ logged: true })
      },
    },

    /** 跑一轮前的连通性/限流预检：返回 pixiv 搜索耗时、代理线索与失败原因 */
    '/preflight': {
      methods: ['GET'],
      handler: async () => {
        const t0 = Date.now()
        // 先看 VPN / 代理软件开没开（端口在监听才算开）——这是用户点名要的第一步
        let vpn = null
        try { vpn = await vpnStatus() } catch { vpn = null }
        let tunnel = { on: false, name: '' }
        try { tunnel = tunnelInfo() } catch { /* ignore */ }
        let reachable = false
        let reason = ''
        // 一次 TLS 超时不该把整轮拦死：失败重试一次，仍不通才算真断
        for (let attempt = 0; attempt < 2 && !reachable; attempt += 1) {
          try {
            const j = await proxiedJson('https://www.pixiv.net/ajax/search/artworks/%E3%83%AD%E3%83%AA?word=%E3%83%AD%E3%83%AA&order=date_d&mode=all&p=1&s_mode=s_tag&type=all&lang=zh', { headers: pixivHeaders('https://www.pixiv.net/'), timeout: 15000 })
            const arr = Array.isArray(j?.body?.illustManga?.data) ? j.body.illustManga.data : (Array.isArray(j?.illustManga?.data) ? j.illustManga.data : [])
            reachable = arr.length > 0
            if (!reachable) reason = 'pixiv 返回了空结果（可能被限流或需要验证）'
          } catch (e) {
            reason = String(e?.message ?? e).slice(0, 180)
            if (attempt === 0) await new Promise((r) => setTimeout(r, 800))
          }
        }
        /* 两种没过的情况都留一行日志：抛异常（超时 / 429 / 非 JSON）和「返回空结果」。
           以前只记前者 —— 多轮第 2 轮被空结果拦下时日志里什么都没有，查不出整批为什么停。 */
        if (!reachable) log('预检没过（已重试一次）：' + (reason || 'pixiv 没响应'))
        let net = null
        if (!reachable) {
          try { net = await probeNetwork() } catch { net = null }
        }
        // 光能打开 pixiv 搜索不够：还要确认账号登录态。未登录时 /ajax/user/self 的
        // userData 为 null（不是报错），正好可以无副作用地区分「游客」和「已登录」。
        let loginOk = false
        let user = null
        let loginError = ''
        if (reachable) {
          try {
            const me = await proxiedJson('https://www.pixiv.net/ajax/user/self?lang=zh', { headers: pixivHeaders('https://www.pixiv.net/'), timeout: 12000 })
            const u = me && me.userData
            if (u && u.id) {
              loginOk = true
              user = { id: String(u.id), name: String(u.name || u.pixivId || '') }
            } else {
              loginError = 'pixiv 返回的账号信息为空（当前是游客或登录已失效）'
            }
          } catch (e) {
            loginError = String(e?.message ?? e).slice(0, 160)
          }
        }
        let hint = reason
        /* 这次请求到底试了哪几条路、各自什么错——远程排查全靠这一行 */
        let routes = []
        try { routes = routeReport() } catch { routes = [] }
        const routeLine = routes.length
          ? '｜路由：' + routes.map((r) => r.route + '（' + r.error + '）').join(' → ')
          : ''
        if (!reachable && vpn && vpn.required && !vpn.portOpen) {
          hint = 'VPN 没开：刷Pixiv 配置的代理 ' + vpn.host + ':' + vpn.port + ' 没有在监听'
            + (vpn.autoStart && vpn.exeExists ? '（配置了自动拉起，可以直接点「启动 VPN 并重试」）' : '（刷Pixiv 设置 → 网络 里填好代理软件路径并打开自动拉起）')
        } else if (!reachable && net) {
          if (Array.isArray(net.vpnPorts) && net.vpnPorts.length) hint = '代理端口在（' + net.vpnPorts.join('/') + '），但 pixiv 没响应：节点可能被限流，或需要在浏览器里重新过一遍验证'
          else if (net.directOk) hint = '本机没开代理，现在走的是直连：pixiv 对直连通常要求验证或直接限流'
          else hint = '本机没发现可用的代理端口（VPN 可能没开），直连也连不上 pixiv'
          if (net.error) hint += '（' + String(net.error).slice(0, 90) + '）'
        }
        if (!reachable) hint += routeLine
        if (reachable && !loginOk) {
          hint = 'pixiv 已连通，但账号未登录或登录已失效：请先在刷Pixiv 插件里重新登录账号'
        }
        /* 显示这一轮真正走通的路由：代理地址或空（直连）。
           旧写法读 detectProxy() 返回的字符串再取 .type，永远是空——预检一直谎报「直连」。 */
        let proxy = ''
        try { proxy = currentRoute() || detectProxy() || '' } catch { /* ignore */ }
        const passed = reachable && loginOk
        return ok({
          ok: passed, reachable, loginOk, user, loginError,
          ms: Date.now() - t0, proxy,
          routes,
          reason: passed ? '' : hint,
          detail: reason,
          vpn: vpn ? { required: Boolean(vpn.required), proxyUrl: vpn.proxyUrl, host: vpn.host, port: vpn.port, portOpen: Boolean(vpn.portOpen), autoStart: Boolean(vpn.autoStart), exe: vpn.exe, exeExists: Boolean(vpn.exeExists), waitSec: vpn.waitSec } : null,
          net: net ? { vpnPorts: net.vpnPorts || [], directOk: Boolean(net.directOk), configProxy: net.configProxy || '', error: net.error || '', tunnel: net.tunnel || tunnel } : null,
          tunnel,
          at: Date.now(),
        })
      },
    },

    /** 手动/自动拉起代理软件，等端口就绪（客户端在「VPN 没开」的弹窗里用） */
    '/vpn/start': {
      methods: ['POST'],
      handler: async () => {
        const t0 = Date.now()
        let r = null
        try { r = await startVpn() } catch (e) { r = { ok: false, started: false, error: String(e?.message ?? e), vpn: null } }
        if (!r.ok) log('预检：启动代理软件失败：' + String(r.error || '').slice(0, 160))
        return ok({ success: Boolean(r.ok), started: Boolean(r.started), waitedMs: Number(r.waitedMs) || 0, note: r.note || '', error: r.error || '', vpn: r.vpn || null, ms: Date.now() - t0, at: Date.now() })
      },
    },

    '/vpn/status': {
      methods: ['GET'],
      handler: async () => ok(await vpnStatus()),
    },

    '/preview': {
      methods: ['GET'],
      handler: async (q) => {
        const round = String(q.get('round') || '').trim()
        const id = String(q.get('id') || '').trim()
        const page = Math.max(0, bodyInt(q.get('page'), 0))
        const full = String(q.get('full') || '') === '1'
        if (!round || !id) return bad(400, '缺少 round/id')
        const { r } = findItem(round, id)
        const item = r.items.find((x) => String(x.id) === id)
        if (!item) return bad(404, '没有这件作品')
        if (isDead(id)) return {
          status: 404,
          body: Buffer.from('这件作品在 pixiv 上取不到了（可能已删除，或已转为非公开）', 'utf8'),
          type: 'text/plain; charset=utf-8',
          headers: { 'x-gone': '1' },
        }
        // 1) 已落盘的作品直接读本地文件（多图按文件名顺序）
        const dirs = [item.dir, pendingDirOf(item)].filter(Boolean)
        for (const dir of dirs) {
          if (!existsSync(dir)) continue
          const files = imageFilesOfWork(dir)
          if (files.length && page < files.length) {
            const f = join(dir, files[page])
            if (existsSync(f)) return sendFile(f)
          }
        }
        // 2) 没落盘：按 pixiv 分页图在线取（带磁盘缓存），第 1 页也走这里而不是回落缩略图
        const total = Math.max(1, Number(item.pages) || 1)
        const idx = Math.min(page, total - 1)
        try {
          let got = null
          if (full) {
            try {
              got = await pageImageFull(home, id, idx)
            } catch (e1) {
              log(`原图取回失败，回退普通图（${id} p${idx}）：${e1?.message ?? e1}`)
            }
          }
          if (!got) got = await pageImage(home, id, idx)
          return { status: 200, body: got.buffer, type: 'image/jpeg', cache: 'no-cache', headers: { 'x-page': String(idx), 'x-pages': String(total) } }
        } catch (e) {
          log(`在线取图失败（${id} p${idx}）：${e?.message ?? e}`)
          const msg = String(e?.message ?? e)
          /* Cloudflare 挑战 / 限流：跟作品无关，绝不能记成"已删除" */
          if (/HTTP 429|Just a moment|rate limit/i.test(msg)) {
            return {
              status: 503,
              body: Buffer.from('pixiv 正在限流（429），等一会儿再点这张。这不是作品没了。', 'utf8'),
              type: 'text/plain; charset=utf-8',
              headers: { 'x-busy': '1' },
            }
          }
          if (isGoneMsg(msg)) {
            /* 关掉 R-18 显示之后，R-18 作品的 pages 接口同样返回 404 空 body ——
               那不是作品没了，是账号设定挡住了。这种情况不能记成"已删除"，
               否则主人把开关打开后还得等 6 小时才看得到。 */
            const xr = Number(item.xRestrict) || Number(load()?.workMeta?.[String(id)]?.xRestrict) || 0
            if (xr >= 1) {
              return {
                status: 403,
                body: Buffer.from('这件是 R-18 作品，你的 pixiv 账号现在没打开 R-18 显示，所以取不到图。到 https://www.pixiv.net/settings/viewing 打开 R-18 的开关，再点一次就好。', 'utf8'),
                type: 'text/plain; charset=utf-8',
                headers: { 'x-need': 'r18' },
              }
            }
            deadWorks.set(String(id), Date.now())
            return {
              status: 404,
              body: Buffer.from('这件作品在 pixiv 上取不到了（可能已删除，或已转为非公开）', 'utf8'),
              type: 'text/plain; charset=utf-8',
              headers: { 'x-gone': '1' },
            }
          }
          if (idx === 0) return routes['/thumb'].handler(q)
          return { status: 404, body: Buffer.alloc(0), type: 'text/plain', headers: { 'x-error': hdrSafe(e?.message ?? e) } }
        }
      },
    },

    /**
     * 动图（ugoira）预览：返回帧列表 + 尺寸。
     * 第一次会下压缩包并解到 <home>/ugoira/<id>/frames，之后直接读磁盘。
     */

    /* 「画廊检索」的对话：走视觉通路，默认落到用户当前在用的宿主模型 */
    '/gallery/ask': {
      methods: ['POST'],
      handler: async (q, body) => {
        const question = String(body?.question || '').trim().slice(0, 2000)
        const images = Array.isArray(body?.images) ? body.images.slice(0, 8) : []
        const history = Array.isArray(body?.history) ? body.history.slice(-8) : []
        try {
          let catalog = ''
          try {
            const st0 = load()
            const ws = Object.values(st0.library || {})
            const tagCount = new Map()
            let dl = 0
            for (const w of ws) { if (w && w.downloaded) dl += 1; for (const t of (Array.isArray(w?.tags) ? w.tags : [])) tagCount.set(t, (tagCount.get(t) || 0) + 1) }
            const top = [...tagCount.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([t, n]) => t + '×' + n).join('、')
            catalog = '作品库 ' + ws.length + ' 件（已下载原图 ' + dl + ' 件）；高频标签：' + (top || '暂无')
          } catch { /* ignore */ }
          const r = await (await loadVision()).askGallery(ctx, { config: load().config || {}, question, images, history, catalog })
          return r.ok ? ok(r) : bad(502, r.error || '模型没回答')
        } catch (e) {
          return bad(500, String(e?.message ?? e).slice(0, 240))
        }
      },
    },

    /* 任意 pid 的图（「画廊检索」预览用）：本地有就发本地文件，没有按页去 pixiv 取 */
    '/work/img': {
      methods: ['GET'],
      handler: async (q) => {
        const id = String(q.get('id') || '').trim()
        const page = Math.max(0, bodyInt(q.get('page'), 0))
        const full = String(q.get('full') || '') === '1'
        if (!/^\d{3,12}$/.test(id)) return bad(400, '作品 id 不合法')
        const hit = libraryById(load()).get(id)
        if (hit && hit.dir && existsSync(hit.dir)) {
          const files = imageFilesOfWork(hit.dir)
          if (files.length && page < files.length) {
            const f = join(hit.dir, files[page])
            if (existsSync(f)) return sendFile(f)
          }
        }
        try {
          let got = null
          if (full) { try { got = await pageImageFull(home, id, page) } catch { /* 退普通图 */ } }
          if (!got) got = await pageImage(home, id, page)
          return { status: 200, body: got.buffer, type: 'image/jpeg', cache: 'no-cache', headers: { 'x-page': String(page) } }
        } catch (e) {
          const msg = String(e?.message ?? e)
          if (page === 0) {
            try {
              const tp = join(home, 'thumbs-lib', id + '.jpg')
              if (existsSync(tp)) return sendFile(tp)
            } catch { /* ignore */ }
          }
          if (/HTTP 429|Just a moment|rate limit/i.test(msg)) {
            return { status: 503, body: Buffer.from('pixiv 正在限流（429），等一会儿再试。', 'utf8'), type: 'text/plain; charset=utf-8', headers: { 'x-busy': '1' } }
          }
          return { status: 404, body: Buffer.from('取不到这一页：' + msg.slice(0, 120), 'utf8'), type: 'text/plain; charset=utf-8', headers: { 'x-error': hdrSafe(msg) } }
        }
      },
    },

    /** 检索：pid / 作品网址 / 收藏集网址 / 关键词，都从这一个口进 */
    /** 检索结果用：这件作品在不在作品库 / 卡片里，当前多少分、在哪些收藏夹。 */
    '/work/where': {
      methods: ['POST'],
      handler: async (q, body) => {
        const ids = [...new Set((Array.isArray(body?.ids) ? body.ids : [])
          .map((x) => String(x ?? '').replace(/\D/g, '')).filter(Boolean))].slice(0, 60)
        if (!ids.length) return ok({ items: [] })
        const st = load()
        const lib = listLibraryCached(pixiv, st, { extraRoot: dlRoot() })
        const byId = new Map()
        for (const w of (lib.works || [])) if (w && w.id) byId.set(String(w.id), w)
        const cols = lib.collections || []
        const cards = new Map()
        const addCard = (round, id, score) => {
          const kid = String(id || '').replace(/\D/g, '')
          if (!kid) return
          const list = cards.get(kid) || []
          if (!list.some((x) => x.round === round)) list.push({ round, score: Number(score) || 0 })
          cards.set(kid, list)
        }
        for (const [round, m] of Object.entries(st.works || {})) {
          if (!m || typeof m !== 'object') continue
          for (const [id, v] of Object.entries(m)) addCard(round, id, v && v.score)
        }
        for (const [round, m] of Object.entries(st.removedWorks || {})) {
          if (!m || typeof m !== 'object') continue
          for (const [id, v] of Object.entries(m)) addCard(round, id, v && v.score)
        }
        const items = ids.map((id) => {
          const w = byId.get(id) || null
          const name = w ? String(w.name || '') : ''
          const inCols = name
            ? cols.filter((c) => Array.isArray(c.works) && c.works.indexOf(name) >= 0).map((c) => String(c.display || c.name))
            : []
          return {
            id,
            library: Boolean(w),
            name,
            score: w ? (Number(w.userScore) || 0) : 0,
            collections: inCols,
            cards: (cards.get(id) || []).slice(0, 6),
          }
        })
        return ok({ items })
      },
    },

    '/work/lookup': {
      methods: ['POST'],
      handler: async (q, body) => {
        const raw = String(body?.input || '').trim()
        if (!raw) return bad(400, '请输入 pid 或 pixiv 网址')
        const colM = /collections\/(\d{3,12})/i.exec(raw)
        if (colM) {
          const cid = colM[1]
          let j = null
          for (const u of [
            'https://www.pixiv.net/ajax/illust/collection/' + cid + '?lang=zh',
            'https://www.pixiv.net/ajax/collection/' + cid + '?lang=zh',
          ]) {
            try {
              const r = await proxiedJson(u, { headers: pixivHeaders('https://www.pixiv.net/'), timeout: 20000 })
              if (r && !r.error) { j = r; break }
            } catch { /* 换下一个 */ }
          }
          if (!j) return bad(404, '这个收藏集取不到（要公开收藏集）')
          const b = j.body || {}
          const ids = new Set()
          for (const x of (b.illusts || b.works || [])) {
            const v = String((x && (x.illustId || x.id || x)) || '').trim()
            if (/^\d{3,12}$/.test(v)) ids.add(v)
          }
          for (const w of (b.worksDetails || [])) {
            const v = String((w && (w.illustId || w.id)) || '').trim()
            if (/^\d{3,12}$/.test(v)) ids.add(v)
          }
          if (!ids.size) return bad(404, '收藏集里没有作品（要公开收藏集）')
          const list = [...ids].slice(0, 60)
          const items = []
          for (const id of list) { try { items.push(await illustMetaOf(id)) } catch { /* 跳过 */ } }
          return ok({ kind: 'collection', id: cid, total: list.length, items })
        }
        const id = lookIdOf(raw)
        if (id) {
          try { return ok({ kind: 'illust', items: [await illustMetaOf(id)] }) }
          catch (e) { return bad(404, String(e?.message ?? e).slice(0, 160)) }
        }
        try {
          const w = encodeURIComponent(raw)
          const j = await proxiedJson('https://www.pixiv.net/ajax/search/artworks/' + w + '?word=' + w + '&order=date_d&mode=all&p=1&s_mode=s_tag&type=all&lang=zh', {
            headers: pixivHeaders('https://www.pixiv.net/'), timeout: 20000,
          })
          const data = (j && j.body && j.body.illustManga && j.body.illustManga.data) || []
          const items = data.slice(0, 24).map((x) => {
            const xr = Number(x.xRestrict) || 0
            const pid = String(x.id || '')
            return {
              id: pid, title: String(x.title || ''), artist: String(x.userName || ''), artistId: String(x.userId || ''),
              tags: (x.tags || []).map(String).slice(0, 20), xRestrict: xr,
              rating: xr >= 2 ? 'r18g' : xr >= 1 ? 'r18' : 'all',
              pages: Math.max(1, Number(x.pageCount) || 1), createDate: String(x.createDate || ''),
              url: 'https://www.pixiv.net/artworks/' + pid, cover: String(x.url || ''),
            }
          }).filter((x) => x.id)
          if (!items.length) return bad(404, '没搜到，也没识别出 pid')
          return ok({ kind: 'search', keyword: raw, items })
        } catch (e) {
          return bad(502, '检索失败：' + String(e?.message ?? e).slice(0, 140))
        }
      },
    },

    /** 画廊检索里直接打分（不必先收录）：分数进 quickScores，够了就顺手下原图 */
    '/work/score': {
      methods: ['POST'],
      handler: (q, body) => {
        const id = String(body?.id || '').replace(/\D/g, '')
        if (!/^\d{3,12}$/.test(id)) return bad(400, '作品 id 不合法')
        let score = null
        try { score = scoreBody(body?.score) } catch (e) { return bad(400, String(e?.message ?? e)) }
        const st = load()
        st.quickScores = st.quickScores || {}
        if (score === null) delete st.quickScores[id]
        else {
          st.quickScores[id] = { score, at: new Date().toISOString() }
          st.rateLog = Array.isArray(st.rateLog) ? st.rateLog : []
          st.rateLog.push({ id, score: Number(score), tags: [], at: Date.now() })
          if (st.rateLog.length > 800) st.rateLog = st.rateLog.slice(-800)
        }
        const qw = st.quickWorks ? st.quickWorks[id] : null
        if (qw) {
          qw.score = score
          if (qw.name) st.library[qw.name] = { ...(st.library[qw.name] || {}), score, updatedAt: new Date().toISOString() }
        }
        save()
        feedback()
        try { resetLibAll() } catch { /* ignore */ }
        /* 检索里打分：分数够也不再立刻下（收集时由 /card-dl/flush 统一触发） */
        const autoDownload = false
        return ok({ id, score, autoDownload, collected: Boolean(qw) })
      },
    },

    /** 画廊检索「收进来」：先建缩略图占位（作品立刻出现在作品库/收藏夹），原图交给自动下载 */
    '/work/collect-quick': {
      methods: ['POST'],
      handler: async (q, body) => {
        const raw = Array.isArray(body?.items) ? body.items : []
        const items = raw.map((x) => ({
          id: String((x && x.id) || '').replace(/\D/g, ''),
          title: String((x && x.title) || '').slice(0, 200),
          artist: String((x && x.artist) || '').slice(0, 120),
          artistId: String((x && x.artistId) || '').replace(/\D/g, ''),
          pages: Math.max(1, bodyInt(x && x.pages, 1)),
          rating: String((x && x.rating) || 'all'),
          xRestrict: bodyInt(x && x.xRestrict, 0),
          tags: Array.isArray(x && x.tags) ? x.tags.map(String).slice(0, 30) : [],
          /* 每件可以自带分数：批量收进来时各件分数不一样，不能只吃一个 body.score */
          score: (x && x.score !== undefined && x.score !== null && x.score !== '' && Number.isFinite(Number(x.score)))
            ? Math.max(0, Math.min(10, Math.round(Number(x.score))))
            : null,
        })).filter((x) => /^\d{3,12}$/.test(x.id)).slice(0, 40)
        if (!items.length) return bad(400, '没有合法的作品')
        const st = load()
        const wantCol = String(body?.collection || '').trim()
        const target = wantCol
        if (target && !(st.collections || {})[target]) collectionCreate(st, target)
        const thumbDir = join(picksRootOf(pixiv), QUICK_ROUND, 'thumbs')
        mkdirSync(thumbDir, { recursive: true })
        /* 进度账本：缩略图逐件算，之后作品库一步、卡片一步 */
        const jobId = String(body?.jobId || '')
        const willCard = Boolean(body?.newCard)
        const unitTotal = items.length + 1 + (willCard ? 1 : 0)
        let unit = 0
        const jobSteps = () => ([
          { label: '下载缩略图 ' + Math.min(unit, items.length) + '/' + items.length, state: unit >= items.length ? 'done' : 'run', value: Math.min(unit, items.length) + '/' + items.length },
          { label: '写进作品库', state: unit > items.length ? 'done' : (unit === items.length ? 'run' : 'wait'), value: unit > items.length ? '完成' : '' },
          { label: willCard ? '创建卡片' : '创建卡片（这次不建）', state: !willCard ? 'skip' : (unit > items.length + 1 ? 'done' : (unit === items.length + 1 ? 'run' : 'wait')), value: !willCard ? '' : (unit > items.length + 1 ? '完成' : '') },
        ])
        const pctOf = () => Math.max(2, Math.min(99, Math.round((unit / Math.max(1, unitTotal)) * 96)))
        const scoreTxt = Number.isFinite(Number(body?.score)) ? (Number(body.score) + ' 分') : '未评分'
        collectJobPush(jobId, { title: '正在收进来 · ' + items.length + ' 件', pct: pctOf(), done: false, note: '分数 ' + scoreTxt + '；缩略图 → 作品库' + (willCard ? ' → 卡片' : ''), steps: jobSteps() })
        const names = []
        const cardItems = []
        for (const it of items) {
          const name = quickWorkName(it)
          try {
            const got = await thumbImage(home, it.id)
            if (got && got.length) writeFileSync(join(thumbDir, it.id + '.jpg'), got)
          } catch { /* 缩略图取不到也不挡收录 */ }
          st.quickWorks = st.quickWorks || {}
          const prev = st.quickWorks[it.id] || {}
          st.quickWorks[it.id] = { ...prev, ...it, name, at: new Date().toISOString(), collection: target || '' }
          const sc = Number.isFinite(Number(it.score))
            ? Number(it.score)
            : (Number.isFinite(Number(body?.score))
              ? Number(body.score)
              : (st.quickScores && st.quickScores[it.id] ? Number(st.quickScores[it.id].score) : null))
          if (Number.isFinite(sc)) {
            st.quickWorks[it.id].score = sc
            st.library[name] = { ...(st.library[name] || {}), score: sc, updatedAt: new Date().toISOString() }
            /* 手动收进来的优先：分数够了就立刻排原图，不等跑一轮那批 */
            try { maybeQueueQuickDownload(it.id, sc) } catch { /* ignore */ }
          }
          st.libraryAdded = st.libraryAdded || {}
          st.libraryAdded[name] = { at: new Date().toISOString(), round: QUICK_ROUND, id: it.id, virtual: true, title: it.title }
          markCollected(st, [it.id], { round: QUICK_ROUND })
          if (target) collectionAdd(st, target, [name])
          names.push(name)
          cardItems.push({ ...it, score: Number.isFinite(sc) ? sc : null, status: 'saved', cover: 'thumbs/' + it.id + '.jpg', dir: '', round: QUICK_ROUND })
          unit += 1
          collectJobPush(jobId, { pct: pctOf(), steps: jobSteps() })
        }
        unit = items.length + 1
        collectJobPush(jobId, { pct: pctOf(), steps: jobSteps() })
        let round = ''
        if (body?.newCard) {
          const now = new Date()
          const pad = (n) => String(n).padStart(2, '0')
          round = 'custom-' + now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate()) + '-' + pad(now.getHours()) + pad(now.getMinutes()) + '-' + Math.random().toString(36).slice(2, 7)
          const roundDir = join(picksRootOf(pixiv), round)
          mkdirSync(join(roundDir, 'thumbs'), { recursive: true })
          for (const it of items) {
            const src = join(picksRootOf(pixiv), QUICK_ROUND, 'thumbs', it.id + '.jpg')
            try { if (existsSync(src)) copyFileSync(src, join(roundDir, 'thumbs', it.id + '.jpg')) } catch { /* ignore */ }
          }
          /* 卡片名留空就用作品名（以前落到「自己挑的」这种怪名字上） */
          const fallbackName = String((items[0] && items[0].title) || ('作品 ' + items[0].id))
          const cardName = (String(body?.cardName || '').trim() || fallbackName).slice(0, 60)
          writeJson(join(roundDir, 'candidates.json'), {
            createdAt: new Date().toISOString(),
            preset: cardName,
            note: '从「画廊检索」手动收进来的（先存缩略图，原图等自动下载）',
            items: cardItems.map((x) => ({ ...x, round })),
            pushMode: false,
          })
          /* 卡片的 userScore 读 state.works[round][id].score（gallery.mjs roundDetail）；
             不写这一笔，从检索建出来的卡片里每件作品都是「未评分」 */
          st.rounds = st.rounds || {}
          st.rounds[round] = {
            ...(st.rounds[round] || {}),
            note: '从「画廊检索」手动收进来的（先存缩略图，原图等自动下载）',
            updatedAt: new Date().toISOString(),
          }
          st.works = st.works || {}
          st.works[round] = st.works[round] || {}
          for (const x of cardItems) {
            if (x.score === null || x.score === undefined) continue
            const sn = Number(x.score)
            if (!Number.isFinite(sn)) continue
            st.works[round][String(x.id)] = { score: sn, at: new Date().toISOString() }
          }
        }
        save()
        feedback()
        try { resetLibAll() } catch { /* ignore */ }
        unit = unitTotal
        collectJobPush(jobId, { pct: 100, done: true, steps: jobSteps().map((s) => ({ ...s, state: s.state === 'skip' ? 'skip' : 'done', value: s.state === 'skip' ? '' : '完成' })) })
        return ok({ round, cardName: String(body?.cardName || ''), collection: target || '', saved: names.length, names })
      },
    },
    /** 画廊检索「收进来」的进度：前端带 jobId 轮询，拿回去画百分比 */
    '/work/collect-progress': {
      methods: ['GET', 'POST'],
      handler: (q, body) => {
        const jobId = String((q && typeof q.get === 'function' ? q.get('jobId') : '') || (body && body.jobId) || '')
        if (!jobId) return bad(400, '缺 jobId')
        const job = collectJobs.get(jobId) || null
        return ok({ job })
      },
    },
    /** 一键收：下载 → 作品库 → 收藏夹 →（可选）新建一张自定义卡片 */
    '/work/quick-collect': {
      methods: ['POST'],
      handler: async (q, body) => {
        const ids = (Array.isArray(body?.ids) ? body.ids : []).map(String).filter((x) => /^\d{3,12}$/.test(x)).slice(0, 40)
        if (!ids.length) return bad(400, '没有合法的作品 id')
        const wantCol = String(body?.collection || '').trim()
        const wantKey = String(body?.key || '').trim().toUpperCase().slice(0, 2)
        const cardName = String(body?.cardName || '').trim().slice(0, 60)
        const st0 = load()
        let target = wantCol
        if (!target && wantKey) {
          for (const [name, c] of Object.entries(st0.collections || {})) {
            if (String((c && c.key) || '').toUpperCase() === wantKey) { target = name; break }
          }
        }
        if (target && !(st0.collections || {})[target]) { collectionCreate(st0, target); save() }
        const root = guessRoot(home, st0.config.downloadRoot)
        const dirTmpl = String(st0.config.dirTemplate)
        const fileTmpl = String(st0.config.fileNameTemplate)
        const known = libraryById(st0)

        const metas = []
        const failed = []
        for (const id of ids) {
          try { metas.push(await illustMetaOf(id)) } catch (e) { failed.push({ id, error: String(e?.message ?? e).slice(0, 140) }) }
        }
        if (!metas.length) return bad(502, failed[0] ? failed[0].error : '一件都没取到')

        // 自定义卡片：先建目录，后面把收进来的作品挂上去
        const wantCard = Boolean(body?.newCard)
        let round = ''
        let roundDir = ''
        if (wantCard) {
          const now = new Date()
          const pad = (n) => String(n).padStart(2, '0')
          round = 'custom-' + now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate()) + '-' + pad(now.getHours()) + pad(now.getMinutes()) + '-' + Math.random().toString(36).slice(2, 7)
          roundDir = join(picksRootOf(pixiv), round)
          mkdirSync(join(roundDir, 'thumbs'), { recursive: true })
        }

        const names = []
        const cardItems = []
        const results = await mapPool(metas, WORK_CONCURRENCY, async (m) => {
          try {
            let name = ''
            let dir = ''
            const hit = known.get(m.id)
            if (hit && hit.dir && existsSync(hit.dir)) { name = hit.name; dir = hit.dir }
            else {
              const out = await downloadWork(home, m, { root, dirTemplate: dirTmpl, fileTemplate: fileTmpl, maxPages: st0.config.maxPages })
              dir = out.dir
              name = dir.split(/[\\/]/).pop()
            }
            if (round) {
              try {
                const got = await thumbImage(home, m.id)
                if (got && got.buffer) writeFileSync(join(roundDir, 'thumbs', m.id + '.jpg'), got.buffer)
              } catch { /* 缩略图失败不影响收录 */ }
            }
            const st = load()
            st.libraryAdded = st.libraryAdded || {}
            st.libraryAdded[name] = { at: new Date().toISOString(), round: round || 'quick', id: m.id }
            markCollected(st, [m.id], { round: round || 'quick' })
            if (target) collectionAdd(st, target, [name])
            save()
            names.push(name)
            if (round) {
              cardItems.push({
                id: m.id, title: m.title, artist: m.artist, artistId: m.artistId, tags: m.tags,
                xRestrict: m.xRestrict, rating: m.rating, pages: m.pages,
                cover: 'thumbs/' + m.id + '.jpg', dir, status: 'saved', round, createDate: m.createDate,
              })
            }
            return { id: m.id, ok: true, name }
          } catch (e) {
            return { id: m.id, ok: false, error: netHint(e).slice(0, 160) }
          }
        })
        for (const r of results) if (!r.ok) failed.push({ id: r.id, error: r.error })

        if (round && cardItems.length) {
          writeJson(join(roundDir, 'candidates.json'), {
            createdAt: new Date().toISOString(),
            preset: cardName || '',
            note: '从「画廊检索」手动收进来的',
            items: cardItems,
            pushMode: false,
          })
        }
        resetLibAll()
        feedback()
        return ok({ round, cardName: cardName || '', collection: target || '', saved: names.length, names, results, failed })
      },
    },

    /** 收藏夹的快捷键（F1–F9）：一个键只对应一个收藏夹 */
    '/collections/keys': {
      methods: ['POST'],
      handler: (q, body) => {
        const st = load()
        const name = String(body?.name || '').trim()
        const key = String(body?.key || '').trim().toUpperCase()
        if (!name) return bad(400, '缺少收藏夹名')
        if (key && !/^F[1-9]$/.test(key)) return bad(400, '快捷键只能是 F1–F9')
        st.collections = st.collections || {}
        const c = st.collections[name]
        if (!c) return bad(404, '这个收藏夹不存在')
        if (key) {
          for (const [n, o] of Object.entries(st.collections)) {
            if (n !== name && String((o && o.key) || '').toUpperCase() === key) o.key = ''
          }
        }
        c.key = key
        c.updatedAt = new Date().toISOString()
        save()
        const map = {}
        for (const [n, o] of Object.entries(st.collections)) if (o && o.key) map[String(o.key).toUpperCase()] = n
        return ok({ name, key, map })
      },
    },

    '/ugoira': {
      methods: ['GET'],
      handler: async (q) => {
        const id = String(q.get('id') || '').trim()
        if (!/^\d{1,12}$/.test(id)) return bad(400, '作品 id 不合法')
        /* 整段 webp 已经在本地：直接用它，绝不再去解压帧（首次解压要下载 zip + 解压，6 秒级）。
           帧表只从本地 meta.json 读，读不到就返回空表——前端见 anim 就不看帧。 */
        try {
          const animFile0 = join(home, 'ugoira', id, 'anim.webp')
          if (existsSync(animFile0)) {
            const local = localUgoiraFrames(home, id)
            const fl = local ? local.frames.map((f, i) => ({ u: `/ugoira-frame?id=${id}&i=${i}`, delay: f.delay })) : []
            return { status: 200, body: { ok: true, id, w: local?.w || 0, h: local?.h || 0, count: fl.length, frames: fl, anim: `/ugoira-anim?id=${id}`, cached: true }, type: 'application/json; charset=utf-8', cache: 'private, max-age=300' }
          }
        } catch { /* 本地缓存读不出来就走老路 */ }
        try {
          const m = await ensureUgoiraFrames(home, id)
          const frames = m.frames.map((f, i) => ({ u: `/ugoira-frame?id=${id}&i=${i}`, delay: f.delay }))
          const animFile = join(home, 'ugoira', id, 'anim.webp')
          const anim = existsSync(animFile) ? `/ugoira-anim?id=${id}` : ''
          return { status: 200, body: { ok: true, id, w: m.w, h: m.h, count: frames.length, frames, anim, cached: Boolean(m.cached) }, type: 'application/json; charset=utf-8', cache: 'private, max-age=300' }
        } catch (e) {
          return { status: 404, body: { ok: false, error: String(e?.message ?? e) }, type: 'application/json; charset=utf-8', cache: 'no-cache' }
        }
      },
    },

    '/ugoira-frame': {
      methods: ['GET'],
      handler: (q) => {
        const id = String(q.get('id') || '').trim()
        const i = Math.max(0, bodyInt(q.get('i'), 0))
        try {
          const got = ugoiraFrame(home, id, i)
          return { status: 200, body: got.buffer, type: 'image/jpeg', cache: 'public, max-age=86400, immutable', headers: { 'x-frame': String(got.frame), 'x-frames': String(got.total), 'x-delay': String(got.delay) } }
        } catch (e) {
          return { status: 404, body: Buffer.alloc(0), type: 'text/plain', headers: { 'x-error': hdrSafe(e?.message ?? e) } }
        }
      },
    },

    /**
     * 动图整段播放文件（循环 webp）：一次请求播完整段，替代逐帧拉取。
     * 本地已有 <home>/ugoira/<id>/anim.webp 就直接给；build=1 时现场合成（默认 800px / q62）。
     */
    '/ugoira-anim': {
      methods: ['GET'],
      handler: async (q) => {
        const id = String(q.get('id') || '').trim()
        if (!/^\d{1,12}$/.test(id)) return bad(400, '作品 id 不合法')
        const build = String(q.get('build') || '') === '1'
        const file = join(home, 'ugoira', id, 'anim.webp')
        if (!existsSync(file)) {
          if (!build) return bad(404, '动图还没合成')
          try {
            const t0 = Date.now()
            const r = await ensureUgoiraAnim(home, id)
            try { await saveAnimIntoWork(pixiv, id) } catch { /* 作品库里没有就只留缓存 */ }
            return ok({ id, bytes: r.bytes, frames: r.frames, width: r.width, quality: r.quality, ms: Date.now() - t0 })
          } catch (e) {
            return bad(502, String(e?.message ?? e).slice(0, 200))
          }
        }
        const res = sendFile(file)
        return { ...res, type: 'image/webp', cache: 'public, max-age=31536000, immutable' }
      },
    },
    /** 把作品库里所有已收集动图的整段 webp 补进作品目录（前端进作品库时静默调用） */
    /**
     * Library cover animation: 300px / 8fps / q33, small enough for grids.
     */
    '/ugoira-cover': {
      methods: ['GET'],
      handler: async (q) => {
        const id = String(q.get('id') || '').trim()
        if (!/^\d{1,12}$/.test(id)) return bad(400, 'bad id')
        const file = join(home, 'ugoira', id, 'cover.webp')
        if (!existsSync(file)) {
          try {
            await ensureUgoiraAnim(home, id, { cover: true, width: 300, quality: 33, fps: 8 })
          } catch (e) {
            return bad(502, String(e?.message ?? e).slice(0, 160))
          }
        }
        const res = sendFile(file)
        return { ...res, type: 'image/webp', cache: 'public, max-age=31536000, immutable' }
      },
    },
    '/ugoira/backfill': {
      methods: ['POST'],
      handler: async (q, body) => ok(await backfillAnims(pixiv, Math.min(8, Math.max(1, bodyInt(body?.limit, 3))))),
    },


    /** 这件作品是不是动图（前端点开单张时用一次，带缓存） */
    '/is-ugoira': {
      methods: ['GET'],
      handler: async (q) => {
        const id = String(q.get('id') || '').trim()
        if (!/^\d{1,12}$/.test(id)) return bad(400, '作品 id 不合法')
        const ugoira = await isUgoira(home, id)
        return ok({ id, ugoira })
      },
    },

    /** 把浏览器生成的 GIF 分片收下来，最后挂进系统剪贴板（文件拖放列表；Windows 一次只放一个文件） */
    '/clipboard/file': {
      methods: ['POST'],
      handler: (q, body) => {
        const id = String(body?.id || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64)
        const name = String(body?.name || 'clipboard.gif').replace(/[\\/:*?"<>|\r\n]/g, '_').slice(0, 120)
        const data = String(body?.data || '')
        if (!id) return bad(400, '缺少上传 id')
        if (!data) return bad(400, '这一片是空的')
        let buf
        try { buf = Buffer.from(data, 'base64') } catch { return bad(400, '数据不是合法的 base64') }
        if (!buf.length) return bad(400, '这一片解出来是空的')
        const dir = join(home, 'clipboard')
        mkdirSync(dir, { recursive: true })
        const safeName = /^[^.]/.test(name) ? name : ('clipboard_' + id + '.gif')
        const file = join(dir, safeName.toLowerCase().endsWith('.gif') ? safeName : (safeName + '.gif'))
        const before = Number(statSafe(file)?.size) || 0
        if (before + buf.length > 100 * 1024 * 1024) return bad(400, '文件太大（超过 100MB）')
        if (body?.append && before > 0) writeFileSync(file, buf, { flag: 'a' })
        else writeFileSync(file, buf)
        const size = Number(statSafe(file)?.size) || 0
        if (!body?.last) return ok({ id, bytes: size })
        const esc = file.replace(/'/g, "''")
        const ps = "Add-Type -AssemblyName System.Windows.Forms; $c = New-Object System.Collections.Specialized.StringCollection; [void]$c.Add('" + esc + "'); [System.Windows.Forms.Clipboard]::SetFileDropList($c)"
        const rr = spawnSync('powershell.exe', ['-NoProfile', '-STA', '-Command', ps], { timeout: 20000, windowsHide: true })
        if (rr.status !== 0) {
          const why = String(rr.stderr || rr.error?.message || rr.error || 'powershell 返回失败').slice(0, 240)
          log('设置剪贴板文件失败：' + why)
          return bad(500, '设置剪贴板失败：' + why)
        }
        return ok({ id, name, path: file, size })
      },
    },

    /** 主界面标题下「已用磁盘」：作品库原图 + 轮次缩略图（60 秒缓存） */
    '/disk': {
      methods: ['GET'],
      handler: (q) => {
        let t = { trashBytes: 0, trashCount: 0, trashItems: [] }
        try { t = trashUsage(pixiv, load()) } catch { /* 回收站读不出来就先只给磁盘数 */ }
        let u = { unscoredCount: 0, unscoredBytes: 0, unscoredItems: [] }
        try { u = unscoredDownloadedUsage(pixiv, load()) } catch { /* 统计读不出来就当 0 */ }
        const fresh = String(q.get('fresh') || '') === '1'
        return ok({ ...galleryDiskUsage(pixiv, fresh ? { force: true } : undefined), ...t, ...u })
      },
    },

    /** 一键打包本页：把当页作品的文件压成一个 .7z（用插件自带的 tools/7zr.exe），
        压完顺手挂进系统剪贴板，粘到 QQ 里就能直接发。文件名＝页码_第一件作品标题。 */
    '/pack/page': {
      methods: ['POST'],
      handler: async (q, body) => {
        const items = (Array.isArray(body?.items) ? body.items : []).slice(0, 60)
        if (!items.length) return bad(400, '没有要打包的作品')
        const page = Math.max(1, Math.floor(Number(body?.page) || 1))
        const firstTitle = String(body?.title || '').trim() || '本页作品'
        const all = allworkOf(pixiv)
        const dirs = new Map()
        try { for (const d of collectWorkDirs(all)) dirs.set(basename(d), d) } catch { /* 作品根不存在 */ }
        const stage = join(home, 'packs', '.stage-' + Date.now())
        mkdirSync(stage, { recursive: true })
        const picked = []
        const missing = []
        items.forEach((it, idx) => {
          const nm = safeName(String(it?.name || ''), 110)
          if (!nm) return
          let src = ''
          const dir = dirs.get(nm) || join(all, nm)
          try {
            if (existsSync(dir)) {
              const list = imageFilesOfWork(dir)
              if (list.length) src = join(dir, list[0])
            }
          } catch { src = '' }
          if (!src && it?.round && it?.id) {
            const th = join(picksRootOf(pixiv), String(it.round), 'thumbs', String(it.id) + '.jpg')
            if (existsSync(th)) src = th
          }
          if (!src) { missing.push(nm); return }
          const ext = extname(src) || '.jpg'
          const stem = basename(src, ext).slice(0, 60) || 'work'
          const to = join(stage, String(idx + 1).padStart(2, '0') + '_' + stem + ext)
          try { copyFileSync(src, to); picked.push(basename(to)) } catch { missing.push(nm) }
        })
        if (!picked.length) {
          try { rmSync(stage, { recursive: true, force: true }) } catch { /* ignore */ }
          return bad(400, '这些作品在本机都没有文件（既没下载，也没有缩略图）')
        }
        const exe = sevenZip()
        if (!exe) {
          try { rmSync(stage, { recursive: true, force: true }) } catch { /* ignore */ }
          return bad(400, '没找到 7-Zip 命令行（tools/7zr.exe 或系统里的 7z.exe）')
        }
        const outDir = join(home, 'packs')
        mkdirSync(outDir, { recursive: true })
        const base = safeName('[画廊]' + String(page) + '_' + firstTitle + '『春』', 70) || ('第' + page + '页')
        const archive = join(outDir, base + '.7z')
        const r = await runCmd(exe, ['a', '-t7z', '-mx=5', '-y', '-p' + PACK_PASSWORD, archive, ...picked], { cwd: stage })
        // 临时包：一小时后自删；顺手把同目录里过期的旧包也清掉
        try {
          setTimeout(() => { try { rmSync(archive, { force: true }) } catch { /* ignore */ } }, PACK_TTL_MS)
        } catch { /* ignore */ }
        try {
          for (const f of readdirSync(outDir)) {
            if (!f.toLowerCase().endsWith('.7z')) continue
            const p = join(outDir, f)
            try { if (Date.now() - statSync(p).mtimeMs > PACK_TTL_MS) rmSync(p, { force: true }) } catch { /* ignore */ }
          }
        } catch { /* ignore */ }
        try { rmSync(stage, { recursive: true, force: true }) } catch { /* ignore */ }
        if (!r.ok) return bad(500, '打包失败：' + String(r.err || r.out || ('退出码 ' + r.code)).slice(0, 300))
        let bytes = 0
        try { bytes = statSync(archive).size } catch { /* ignore */ }
        try {
          const ps = "Add-Type -AssemblyName System.Windows.Forms; $c = New-Object System.Collections.Specialized.StringCollection; [void]$c.Add('"
            + archive.replace(/'/g, "''") + "'); [System.Windows.Forms.Clipboard]::SetFileDropList($c)"
          spawnSync('powershell.exe', ['-NoProfile', '-STA', '-Command', ps], { timeout: 30000, windowsHide: true })
        } catch { /* 剪贴板失败不影响打包结果 */ }
        log('打包本页 ' + picked.length + ' 件 → ' + archive)
        return ok({ file: archive, dir: outDir, name: base + '.7z', count: picked.length, missing, bytes })
      },
    },

    /** 一键复制本页：把当页作品的文件挂成剪贴板「文件列表」，QQ 聊天框一次粘贴就能连发整页 */
    '/clipboard/works': {
      methods: ['POST'],
      handler: (q, body) => {
        const items = (Array.isArray(body?.items) ? body.items : []).slice(0, 24)
        if (!items.length) return bad(400, '没有要复制的作品')
        const all = allworkOf(pixiv)
        const dirs = new Map()
        try {
          for (const d of collectWorkDirs(all)) dirs.set(basename(d), d)
        } catch { /* 作品根不存在 */ }
        const outDir = join(home, 'clipboard', 'page-' + Date.now())
        const files = []
        const missing = []
        for (const it of items) {
          const name = safeName(String(it?.name || ''), 110)
          if (!name) continue
          let src = ''
          const dir = dirs.get(name) || join(all, name)
          try {
            if (existsSync(dir)) {
              const list = imageFilesOfWork(dir)
              if (list.length) src = join(dir, list[0])
            }
          } catch { src = '' }
          if (!src && it?.round && it?.id) {
            const th = join(picksRootOf(pixiv), String(it.round), 'thumbs', String(it.id) + '.jpg')
            if (existsSync(th)) src = th
          }
          if (!src) { missing.push(name); continue }
          files.push(src)
        }
        if (!files.length) return bad(400, '这些作品在本机都没有文件（既没下载，也没有缩略图）')
        mkdirSync(outDir, { recursive: true })
        const paths = []
        for (const f of files) {
          const to = join(outDir, basename(f))
          try { copyFileSync(f, to); paths.push(to) } catch { /* 单件失败就跳过 */ }
        }
        if (!paths.length) return bad(500, '复制到剪贴板临时目录失败')
        const ps = "Add-Type -AssemblyName System.Windows.Forms; $c = New-Object System.Collections.Specialized.StringCollection; "
          + paths.map((p) => "[void]$c.Add('" + String(p).replace(/'/g, "''") + "')").join('; ')
          + "; [System.Windows.Forms.Clipboard]::SetFileDropList($c)"
        const rr = spawnSync('powershell.exe', ['-NoProfile', '-STA', '-Command', ps], { timeout: 30000, windowsHide: true })
        if (rr.status !== 0) {
          const why = String(rr.stderr || rr.error?.message || rr.error || 'powershell 返回失败').slice(0, 240)
          log('设置剪贴板文件列表失败：' + why)
          return bad(500, '设置剪贴板失败：' + why)
        }
        log('剪贴板放入 ' + paths.length + ' 个作品文件：' + outDir)
        return ok({ count: paths.length, dir: outDir, missing })
      },
    },

    '/manba': {
      methods: ['GET'],
      handler: () => {
        try {
          const f = join(PLUGIN_DIR, 'assets', 'manba.wav')
          if (!existsSync(f)) return { status: 404, body: Buffer.alloc(0), type: 'text/plain' }
          return { status: 200, body: readFileSync(f), type: 'audio/wav', cache: 'no-cache' }
        } catch {
          return { status: 500, body: Buffer.alloc(0), type: 'text/plain' }
        }
      },
    },

    /* 隐藏成就弹窗的 Steam 成就音效（主人 2026-11-07 要求，素材 assets/steam-ach.mp3） */
    '/ach-sound': {
      methods: ['GET'],
      handler: () => {
        try {
          const f = join(PLUGIN_DIR, 'assets', 'steam-ach.mp3')
          if (!existsSync(f)) return { status: 404, body: Buffer.alloc(0), type: 'text/plain' }
          return { status: 200, body: readFileSync(f), type: 'audio/mpeg', cache: 'no-cache' }
        } catch {
          return { status: 500, body: Buffer.alloc(0), type: 'text/plain' }
        }
      },
    },

    /** 快跑实时进度（轮询用） */
    '/fast/progress': {
      methods: ['GET'],
      handler: () => {
        if (fastProg) return ok(fastProg)
        const saved = readFastProg()
        return ok(saved ? { ...saved, restored: true } : { running: false })
      },
    },

    /** 跑完一轮后的体验诊断：本机网速 / VPN 实际延迟 / pixiv 是否在限流这个出口 */
    /* 限流体检：只读 gallery.log 尾部，不打网络 —— 给前端信号灯用 */
    '/health': {
      methods: ['GET'],
      handler: () => {
        const out = {
          at: Date.now(),
          throttle: { level: 'ok', hits429: 0, last429: 0, dayLimit: 0, cacheZero: 0, windowMin: 60 },
          dl: { blocked: Boolean(dlNetFail.at && Date.now() - dlNetFail.at < 10 * 60 * 1000), at: dlNetFail.at, msg: dlNetFail.msg, skipped: dlNetFail.skipped },
        }
        try {
          const text = readFileSync(join(home, 'gallery.log'), 'utf8')
          const since = Date.now() - 60 * 60 * 1000
          for (const ln of text.slice(-300000).split(/\r?\n/)) {
            const mm = ln.match(/^\[(\d{4}-\d\d-\d\dT[\d:.]+Z)\]/)
            const at = mm ? Date.parse(mm[1]) : 0
            if (at && at < since) continue
            if (/HTTP 429|Just a moment/i.test(ln)) {
              out.throttle.hits429 += 1
              if (at > out.throttle.last429) out.throttle.last429 = at
            } else if (/采集限流/.test(ln)) out.throttle.dayLimit += 1
            else if (/后台缓存完成.*成功 0 张/.test(ln)) out.throttle.cacheZero += 1
          }
        } catch { /* 日志读不到就按 ok */ }
        const t = out.throttle
        t.level = t.hits429 >= 10 ? 'severe' : t.hits429 >= 3 ? 'warn' : (t.hits429 >= 1 || t.cacheZero >= 3) ? 'mild' : 'ok'
        return ok(out)
      },
    },

    '/diag': {
      methods: ['GET'],
      handler: async () => {
        const cfg = readJson(join(pixiv, 'config.json'), {})
        const want = String(cfg.proxyUrl || '').trim()
        let probe = null
        try { probe = await probeNetwork() } catch (e) { probe = { ok: false, error: String(e?.message ?? e).slice(0, 120) } }
        const proxy = probe?.ok && probe.proxy ? probe.proxy : want
        // 本机下行速度：2MB 测速文件（走同一个代理）
        let speedMbps = null
        let speedErr = ''
        try {
          const args = ['-sS', '-L', '-o', process.platform === 'win32' ? 'NUL' : '/dev/null',
            '-w', '%{speed_download} %{size_download} %{time_total}', '--max-time', '12',
            ...(proxy ? ['--proxy', proxy] : []), 'https://speed.cloudflare.com/__down?bytes=2000000']
          const r = await runCmd(curlPath(), args, { timeout: 15000 })
          if (r.ok) {
            const m = String(r.out || '').trim().match(/([\d.]+)\s+(\d+)\s+([\d.]+)$/)
            const bps = m ? Number(m[1]) || 0 : 0
            if (bps > 0) speedMbps = Math.round((bps * 8 / 1e6) * 10) / 10
          } else speedErr = (r.err || '').slice(0, 120)
        } catch (e) { speedErr = String(e?.message ?? e).slice(0, 120) }
        // pixiv 限流探针：连测 3 次搜索，看耗时和是否返回空
        const probes = []
        let empty = 0
        for (let i = 0; i < 3; i += 1) {
          const t0 = Date.now()
          try {
            const j = await proxiedJson('https://www.pixiv.net/ajax/search/artworks/%E3%83%AD%E3%83%AA?word=%E3%83%AD%E3%83%AA&order=date_d&mode=all&p=1&s_mode=s_tag&type=all&lang=zh', { headers: pixivHeaders('https://www.pixiv.net/'), timeout: 12000 })
            const arr = Array.isArray(j?.body?.illustManga?.data) ? j.body.illustManga.data : (Array.isArray(j?.illustManga?.data) ? j.illustManga.data : [])
            if (!arr.length) empty += 1
            probes.push({ ok: true, ms: Date.now() - t0, items: arr.length })
          } catch (e) {
            probes.push({ ok: false, ms: Date.now() - t0, error: String(e?.message ?? e).slice(0, 80) })
          }
          await new Promise((r) => setTimeout(r, 350))
        }
        const okProbes = probes.filter((x) => x.ok)
        const pixivMs = okProbes.length ? Math.round(okProbes.reduce((a, b) => a + b.ms, 0) / okProbes.length) : null
        const throttled = okProbes.length === 0 || empty >= 2
        const routeNow = (() => { try { return currentRoute() } catch { return '' } })()
        const tries = (() => { try { return routeReport() } catch { return [] } })()
        const advice = throttled
          ? (routeNow
            ? 'pixiv 很可能在限流这个出口 IP：换一个节点（当前 ' + routeNow + '），或等 10–20 分钟再跑'
            : '当前是直连，pixiv 对直连更容易限流：建议挂上代理再跑，或等 10–20 分钟')
          : (pixivMs != null && pixivMs > 1500
            ? (routeNow
              ? 'pixiv 接口平均 ' + pixivMs + ' ms 偏慢：换个节点（当前 ' + routeNow + '），或换一个负载低一点的时间段'
              : 'pixiv 接口平均 ' + pixivMs + ' ms 偏慢（直连）：检查本地网络 / 路由器，或改用代理')
            : '')
        return ok({
          at: Date.now(),
          speedMbps,
          speedErr,
          net: { route: routeNow, direct: !routeNow, tries, vpnPorts: probe?.vpnPorts || [] },
          vpn: { ok: Boolean(probe?.ok), ms: probe?.ms ?? null, proxy: probe?.proxy || '', direct: Boolean(probe?.direct), ports: probe?.vpnPorts || [], error: probe?.error || '' },
          pixiv: { ms: pixivMs, empty, probes, throttled },
          advice,
        })
      },
    },

    /** 作品库自定义顺序（拖动排序后持久化） */
    '/library/order': {
      methods: ['POST'],
      handler: (q, body) => {
        const st = load()
        const names = Array.isArray(body?.names) ? body.names.map((x) => String(x || '').trim()).filter(Boolean) : []
        st.libOrder = names.slice(0, 5000)
        save()
        return ok({ order: st.libOrder })
      },
    },

    /** 批量加/取消喜爱标签（作品卡拖到「喜爱的标签」区用） */
    '/tags/fav/bulk': {
      methods: ['POST'],
      handler: (q, body) => {
        try { resetLibAll() } catch { /* ignore */ }
        const st = load()
        const tags = (Array.isArray(body?.tags) ? body.tags : []).map((t) => String(t || '').trim()).filter(Boolean)
        const on = body?.on !== false
        const fav = new Set((st.config.favoriteTags || []).map((x) => String(x || '').trim()).filter(Boolean))
        let added = 0
        for (const tag of tags.slice(0, 60)) {
          if (isSpecialTagName(tag)) continue
          if (on && !fav.has(tag)) added += 1
          if (on) fav.add(tag)
          else fav.delete(tag)
        }
        st.config.favoriteTags = [...fav].slice(0, 200)
        // 拖进喜爱标签区 = 手动加入；取消也清掉自动来源
        for (const tag of tags.slice(0, 60)) if (!isSpecialTagName(tag)) { markAutoFav(st, tag, false); markManualFav(st, tag, on) }
        pruneAutoFav(st, st.config.favoriteTags)
        pruneManualFav(st, st.config.favoriteTags)
        save(); feedback()
        return ok({ added, favorites: st.config.favoriteTags, autoFavorites: autoFavList(st), manualFavorites: manualFavList(st) })
      },
    },

    '/library': {
      // 作品库读取缓存：同一进程内 8 秒内复用，避免每次进页面都全量扫盘

      methods: ['GET'],
      handler: () => {
        libBuilding = false
        if (!LIB_RES) {
          /* 进程刚起来：先用上次落盘的那一份顶住首屏，随后同一条后台重算补上新数据 */
          const hit = libDiskRead()
          if (hit) {
            LIB_RES = { seq: LIB_RES_SEQ, key: 'disk', at: 0, payload: hit }
            if (libBgIdle) {
              libBgIdle = false
              try {
                setImmediate(() => { try { routes['/library'].handler() } catch { /* ignore */ } finally { libBgIdle = true } })
              } catch { libBgIdle = true }
            }
            /* 磁盘缓存那一份可能没有同义表：补上，免得首屏看不到转译备注 */
            return ok({ ...hit, tagAlias: TAG_ALIAS })
          }
        }
        const seqOk = Boolean(LIB_RES) && LIB_RES.seq === LIB_RES_SEQ
        const age = seqOk ? Date.now() - LIB_RES.at : Infinity
        if (seqOk && age < 20000) return ok(LIB_RES.payload)
        if (seqOk && libBgIdle) {
          /* 过期只代表「该刷新了」，不代表「不能用了」：上一份立刻交出去，
             后台再走一趟这个 handler 重算（enrich 近 800 件约 500ms，不该让首屏等）。
             后台那一趟进到这里时 libBgIdle 已是 false，会落到下面真正重算。 */
          libBgIdle = false
          try {
            setImmediate(() => { try { routes['/library'].handler() } catch { /* ignore */ } finally { libBgIdle = true } })
          } catch { libBgIdle = true }
          return ok(LIB_RES.payload)
        }
        const libKey = LIB_RES_SEQ + '@' + Math.floor(Date.now() / 20000)
        libBuilding = true
        const st = load()
        const list = markUgoira(listLibraryCached(pixiv, st, { extraRoot: dlRoot() }))
        const miss = []
        for (const w of list.works || []) {
          applyWorkMeta(st, w)
          shareTagEdits(st, w)
          applyTagEdits(w)
          applyGradeEdits(w)
          if (w.id && (missingTitle(w) || st.workMeta?.[String(w.id)]?.aiType === undefined)) miss.push(String(w.id))
          w.dlState = dlStateOf(w, st)
        }
        if (miss.length) void backfillWorkMeta(st, miss.slice(0, 18))
        void backfillAnims(pixiv, 2)
        try {
          const ai = (list.works || []).filter((w) => w.aiGenerated)
          if (ai.length) {
            st.collections = st.collections || {}
            const c = st.collections['已收录的 AI 作品'] || { at: new Date().toISOString(), works: [] }
            const set = new Set(c.works || [])
            let added = 0
            for (const w of ai) if (!set.has(w.name)) { set.add(w.name); added += 1 }
            if (added) { c.works = [...set]; st.collections['已收录的 AI 作品'] = c; save() }
          }
        } catch { /* ignore */ }
        const queued = queueAutoDownload(st, list)
        const followed = [...followedIdSet()]
        const targetTags = (Array.isArray(st?.config?.targetTags) ? st.config.targetTags : []).filter((t) => !isSpecialTagName(t))
        const followedPrivate = [...followedPrivateSet()]
        // 作者实时均分：按 state.works 里所有打过分的作品算（含已移出作品库的），用作品库 + 各轮 items 补 artist
        const artistOf = new Map()
        for (const w of list.works || []) {
          const id = String(w.id || '').trim()
          const key = String(w.artistId || w.artist || '').trim()
          if (id && key) artistOf.set(id, key)
        }
        try {
          for (const r of listRounds(pixiv, st)) {
            const rd = loadRound(pixiv, r.round)
            for (const it of rd.items || []) {
              const id = String(it.id || '').trim()
              const key = String(it.artistId || it.artist || '').trim()
              if (id && key && !artistOf.has(id)) artistOf.set(id, key)
            }
          }
        } catch { /* ignore */ }
        const acc = {}
        for (const entry of Object.values(st.works || {})) {
          for (const [id, rec] of Object.entries(entry || {})) {
            const sc = Number(rec?.score)
            /* 0 分是「明确不喜欢」，不是「没评过」：原来 `sc > 0` 把它整条丢掉，
               作者均分因此系统性偏高（和 libScore 的 0–10 口径也对不上）。 */
            if (!Number.isFinite(sc) || !(sc >= 0)) continue
            const rm = st.removedWorks?.[String(id)]
            const key = artistOf.get(String(id)) || String(rm?.artistId || rm?.artist || '').trim()
            if (!key) continue
            const a = acc[key] || (acc[key] = { n: 0, sum: 0 })
            a.n += 1
            a.sum += sc
          }
        }
        const favoriteTags = (Array.isArray(st.config.favoriteTags) ? st.config.favoriteTags : [])
          .filter((t) => !isSpecialTagName(t))
        const libOrder = Array.isArray(st.libOrder) ? st.libOrder : []
        const authorStats = {}
        for (const key of Object.keys(acc)) {
          const a = acc[key]
          authorStats[key] = { n: a.n, avg: Math.round((a.sum / a.n) * 10) / 10 }
        }
        const extra = { followed, followedPrivate, targetTags, tagAlias: TAG_ALIAS, authorStats, tagBumpNew: st.config.tagBumpNew !== false, favoriteTags, autoFavoriteTags: autoFavList(st), manualFavoriteTags: manualFavList(st), order: libOrder }
        const netFail = dlNetFail.at ? { at: dlNetFail.at, msg: dlNetFail.msg, skipped: dlNetFail.skipped } : null
        const payload = queued ? { ...list, ...extra, autoQueued: queued, netFail } : { ...list, ...extra, netFail }
        libBuilding = false
        LIB_RES = { seq: LIB_RES_SEQ, key: libKey, at: Date.now(), payload }
        try { setTimeout(() => libDiskWrite(payload), 15000) } catch { /* ignore */ }
        return ok(payload)
      },
    },

    '/library/repair': {
      methods: ['POST'],
      handler: async () => {
        const st = load()
        const list = markUgoira(listLibraryCached(pixiv, st, { extraRoot: dlRoot() }))
        const works = list.works || []
        const tdir = join(home, 'thumbs-lib')
        try { mkdirSync(tdir, { recursive: true }) } catch { /* ignore */ }
        const report = { total: works.length, missingOriginal: 0, fixedThumb: 0, missingThumb: 0, fixedCover: 0, missingPages: 0, duplicates: 0 }
        const needThumb = []
        const seen = new Set()
        for (const w of works) {
          const id = String(w.id || '').trim()
          if (!w.downloaded) report.missingOriginal += 1
          if (w.downloaded && w.dir && existsSync(w.dir)) {
            const files = imageFilesOfWork(w.dir).length
            const pages = Number(w.pageCount || w.pages || 0)
            if (pages > 0 && files < pages) report.missingPages += pages - files
          }
          const key = id || String(w.name || '')
          if (key) { if (seen.has(key)) report.duplicates += 1; else seen.add(key) }
          if (id) {
            const tp = join(tdir, id + '.jpg')
            if (!existsSync(tp)) needThumb.push(w)
          }
        }
        await mapPool(needThumb, 6, async (w) => {
          const id = String(w.id || '').trim()
          try {
            const buf = await thumbImage(home, id)
            if (buf && buf.length) { writeFileSync(join(tdir, id + '.jpg'), Buffer.from(buf)); report.fixedThumb += 1 }
            else report.missingThumb += 1
          } catch { report.missingThumb += 1 }
        })
        const needCover = works.filter((w) => w.ugoira && w.id && !existsSync(join(home, 'ugoira', String(w.id), 'cover.webp')))
        await mapPool(needCover.slice(0, 80), 3, async (w) => {
          try { await ensureUgoiraAnim(home, String(w.id), { cover: true, width: 300, quality: 33, fps: 8 }); report.fixedCover += 1 } catch { /* ignore */ }
        })
        return ok(report)
      },
    },

    /**
     * 同步作品在 pixiv 上的「分级 + 我收藏了没」。
     * 元数据文件里没有收藏状态，只能问 pixiv；结果缓存在 gallery.json 的 workMarks。
     */
    '/marks/sync': {
      methods: ['POST'],
      handler: async (q, body) => {
        const st = load()
        const limit = Math.max(1, Math.min(80, Number(body?.limit) || 24))
        let targets = Array.isArray(body?.ids) ? body.ids.map((x) => String(x || '')).filter(Boolean) : null
        if (!targets) {
          const lib = listLibraryCached(pixiv, st, { extraRoot: dlRoot() })
          targets = (lib.works || [])
            .filter((w) => w.id && !st.workMarks?.[String(w.id)])
            .map((w) => String(w.id))
            .slice(0, limit)
        }
        let synced = 0
        let failed = 0
        for (let i = 0; i < targets.length; i += 4) {
          const chunk = targets.slice(i, i + 4)
          await Promise.all(chunk.map(async (id) => {
            try {
              const j = await fetchPixivAjax(`/ajax/illust/${encodeURIComponent(id)}?lang=zh`)
              const b = j?.body || {}
              const bd = b.bookmarkData || null
              st.workMarks[id] = {
                xRestrict: Number(b.xRestrict) || 0,
                bookmark: bd ? (bd.private ? 'private' : 'public') : 'none',
                at: new Date().toISOString(),
              }
              synced++
            } catch (e) {
              failed++
              /* 抓不到就记一笔失败时间，别让 marksMissing 一直卡着首屏反复重试 */
              if (!st.markFailed) st.markFailed = {}
              st.markFailed[id] = Date.now()
              if (failed <= 2) log(`收藏状态读取失败（${id}）：${e?.message ?? e}`)
            }
          }))
        }
        if (synced || failed) save()
        return ok({ synced, failed, remaining: Math.max(0, targets.length - synced - failed) })
      },
    },

    /** 目录选择器用的极简目录浏览：没有 shell 对话框时也能挑文件夹 */
    '/dirs': {
      methods: ['GET'],
      handler: (q) => {
        const base = String(q.get('path') || '').trim()
        if (!base) {
          const drives = []
          try {
            for (const d of readdirSync('/')) { /* 非 Windows 兜底 */ }
          } catch { /* ignore */ }
          if (process.platform === 'win32') {
            for (const letter of 'CDEFGHIJ'.split('')) {
              const p = `${letter}:\\`
              if (existsSync(p)) drives.push({ name: p, path: p })
            }
          }
          const home2 = process.env.USERPROFILE || ''
          const out = drives.map((d) => ({ ...d, dir: true }))
          for (const p of [join(home2, 'Downloads'), join(home2, '.dsh'), saveRootOf(pixiv)]) {
            if (p && existsSync(p)) out.push({ name: p, path: p, dir: true })
          }
          return ok({ path: '', parent: null, entries: out })
        }
        const abs = resolve(base)
        if (!existsSync(abs)) return bad(404, '目录不存在')
        if (!statSafe(abs)?.isDirectory()) return bad(400, '不是文件夹')
        let entries = []
        try {
          entries = readdirSync(abs, { withFileTypes: true })
            .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
            .map((e) => ({ name: e.name, path: join(abs, e.name), dir: true }))
            .sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'))
            .slice(0, 400)
        } catch (e) {
          return bad(500, `读不了这个目录：${String(e?.message ?? e)}`)
        }
        const up = dirname(abs)
        return ok({ path: abs, parent: up && up !== abs ? up : null, entries })
      },
    },

    '/lib-cover': {
      methods: ['GET'],
      handler: async (q) => {
        const name = safeName(q.get('name') || '', 110)
        if (!name) return bad(400, '缺少 name')
        const w = bodyInt(q.get('w'), 360)
        const cached = (id) => {
          const f = join(home, 'thumbs-lib', String(id) + '.jpg')
          return existsSync(f) ? serveThumb(f, w) : null
        }
        const dir = resolveWorkDir(name)
        if (dir) {
          const f = extOfImage(dir, '')
          if (f) return serveThumb(f, w)
        }
        /* 没下原图的作品：优先用预先批量缓存的缩略图，避免现场等 Pixiv */
        const id = (String(name).match(/(\d{4,12})$/) || [])[1]
        if (id) {
          const hit = cached(id)
          if (hit) return hit
          try {
            const d2 = findDirById(id)
            if (d2) {
              const f2 = extOfImage(d2, '')
              if (f2) return serveThumb(f2, w)
            }
          } catch { /* ignore */ }
        }
        return { status: 404, body: Buffer.alloc(0), type: 'text/plain' }
      },
    },

    '/lib-file': {
      methods: ['GET'],
      handler: async (q) => {
        const name = safeName(q.get('name') || '', 110)
        const file = safeFile(q.get('file') || '')
        if (!name || !file) return bad(400, '缺少 name/file')
        const dir = resolveWorkDir(name)
        if (!dir) return bad(404, '作品不存在')
        const f = join(dir, file)
        if (!existsSync(f) || !isInside(dir, f)) {
          const id = (String(name).match(/(\d{4,12})$/) || [])[1]
          if (id) {
            const tp = join(home, 'thumbs-lib', id + '.jpg')
            if (existsSync(tp)) { const w0 = bodyInt(q.get('w'), 0); return w0 > 0 ? serveThumb(tp, w0) : sendFile(tp) }
          }
          return bad(404, '文件不存在')
        }
        const w = bodyInt(q.get('w'), 0)
        return w > 0 ? serveThumb(f, w) : sendFile(f)
      },
    },

    '/rate-round': {
      methods: ['POST'],
      handler: (q, body) => {
        const round = String(body?.round || '').trim()
        if (!round) return bad(400, '缺少 round')
        const score = scoreBody(body?.score)
        const state = load()
        state.rounds[round] = { ...(state.rounds[round] || {}), score, updatedAt: new Date().toISOString() }
        let applied = 0
        // 整组打分：把这一轮所有未移出的作品一起打上同一个分（设置里的「整组直接评分」）
        if (body?.applyAll && score !== null) {
          const rd = loadRound(pixiv, round)
          state.works[round] = state.works[round] || {}
          for (const it of rd.items || []) {
            if (!it?.id || it.status === 'dropped') continue
            state.works[round][String(it.id)] = { ...(state.works[round][String(it.id)] || {}), score, note: '整组评分', updatedAt: new Date().toISOString() }
            if (state.config.autoAddRated !== false) {
              const key = `id:${it.id}`
              state.libraryAdded[key] = state.libraryAdded[key] || { at: new Date().toISOString(), round, id: String(it.id), title: it.title || '', virtual: true }
            }
            applied += 1
          }
        }
        save()
        feedback()
        return ok({ round, score, applied })
      },
    },

    /** 卡片完成账本：查（前端回来时拿名单、倒数起点、触发件数） */
    '/card-dl/state': {
      methods: ['GET', 'POST'],
      handler: () => {
        const st = load()
        return ok({ delayMs: CARD_DL_DELAY_MS, cards: cardDlSummary(st), rounds: Object.keys(cardDlOf(st)) })
      },
    },

    /** 回到主界面时调用：给这张卡的账本打上倒数起点（已 armed 的不覆盖） */
    '/card-dl/arm': {
      methods: ['POST'],
      handler: (q, body) => {
        const round = String(body?.round || '').trim()
        if (!round) return bad(400, '缺少 round')
        const st = load()
        const ent = cardDlOf(st)[round]
        if (!ent) return ok({ round, armed: false, fireAt: 0, count: 0 })
        const now = Date.now()
        if (!ent.armed) {
          /* 还没评完：只回名单，不起倒数 */
          return ok({ round, armed: false, fireAt: 0, count: cardDlEligible(st, round).length })
        }
        if (!Number(ent.fireAt || 0)) {
          ent.fireAt = now + CARD_DL_DELAY_MS
          ent.armedAt = ent.armedAt || now
          cardDlSet(st, round, ent)
          save()
        }
        return ok({ round, armed: true, fireAt: Number(ent.fireAt), count: cardDlEligible(st, round).length, ids: cardDlEligible(st, round) })
      },
    },

    /** 倒数到点（或用户点「立刻下载」）：把名单里仍达标的作品交给下载队列 */
    '/card-dl/flush': {
      methods: ['POST'],
      handler: async (q, body) => {
        const round = String(body?.round || '').trim()
        const st = load()
        const rounds = round ? [round] : Object.keys(cardDlOf(st))
        let queued = 0
        const detail = {}
        for (const r of rounds) {
          const ids = cardDlEligible(st, r)
          detail[r] = ids.length
          if (!ids.length) { cardDlSet(st, r, null); continue }
          try {
            const rd = loadRound(pixiv, r)
            const items = Array.isArray(rd.items) ? rd.items : []
            const batch = ids.map((id) => {
              const it = items.find((x) => String(x.id) === id)
              return { id: String(id), kind: 'original', round: r, roundAt: it?.addedAt || String(r) }
            })
            queued += dqEnqueue(batch)
            void dqRun()
          } catch (e) { log('卡片完成下载入队失败：' + (e?.message ?? e)) }
          cardDlSet(st, r, null)
        }
        save()
        return ok({ queued, detail, dq: dqSnapshot() })
      },
    },

    /** 标记/取消 AI 作品；标记不自动入库，评分后才进「已收录的 AI 作品」 */
    '/ai/mark': {
      methods: ['POST'],
      handler: (q, body) => {
        const id = String(body?.id || '').trim()
        if (!id) return bad(400, '缺少 id')
        const on = body?.on !== false
        const state = load()
        state.aiWorks = state.aiWorks && typeof state.aiWorks === 'object' ? state.aiWorks : {}
        if (on) state.aiWorks[id] = { at: new Date().toISOString(), round: String(body?.round || '') }
        else delete state.aiWorks[id]
        save()
        try { resetLibAll() } catch { /* ignore */ }
        const lib = listLibraryCached(pixiv, state, { extraRoot: dlRoot() })
        return ok({ id, ai: on, aiCount: lib.collections.find((c) => c.name === AI_COLLECTION)?.count || 0 })
      },
    },

    '/rate-work': {
      methods: ['POST'],
      handler: async (q, body) => {
        const round = String(body?.round || '').trim()
        const id = String(body?.id || '').trim()
        if (!round || !id) return bad(400, '缺少 round/id')
        const score = scoreBody(body?.score)
        const state = load()
        /* 评分前还剩几件没评：用来判断「是不是这一次才把卡片评完」 */
        let leftBefore = 0
        try { leftBefore = cardUnratedLeft(state, round) } catch { leftBefore = 0 }
        state.works[round] = state.works[round] || {}
        state.works[round][id] = { ...(state.works[round][id] || {}), score, note: String(body?.note || ''), updatedAt: new Date().toISOString() }
        let added = false
        const lowRules = state.config.lowScoreTrash || { on: true, threshold: 5, delayMin: 30, instant: false }
        const lowStrike = score !== null && lowRules.on !== false && score <= Number(lowRules.threshold ?? 5)
        if (lowStrike) {
          state.pendingTrash = state.pendingTrash || {}
          const due = lowRules.instant ? Date.now() : Date.now() + Number(lowRules.delayMin ?? 30) * 60000
          state.pendingTrash[id] = { round, score, due, at: new Date().toISOString() }
        }
        if (score !== null && !lowStrike && state.config.autoAddRated !== false) {
          const item = loadRound(pixiv, round).items.find((x) => String(x.id) === id)
          const key = `id:${id}`
          state.libraryAdded[key] = state.libraryAdded[key] || {
            at: new Date().toISOString(),
            round,
            id,
            title: item?.title || '',
            virtual: true,
          }
          added = true
        }
        try {
          const item2 = loadRound(pixiv, round).items.find((x) => String(x.id) === id)
          // 权重只认作品自带标签；单件作品手动加/移除的标签只做记录，不参与推送计算
          const edits = tagEditsOf(state, id)
          const rmKeys = new Set((edits.rm || []).map(normGradeTag))
          const tg = [...new Set((Array.isArray(item2?.tags) ? item2.tags : [])
            .map((x) => String(x || '').trim())
            .filter((x) => x && !rmKeys.has(normGradeTag(x))))]
          state.rateLog = Array.isArray(state.rateLog) ? state.rateLog : []
          state.rateLog.push({ id, score: score === null ? null : Number(score), tags: tg, at: Date.now() })
          if (state.rateLog.length > 800) state.rateLog = state.rateLog.slice(-800)
          sweepDynamicTags(state)
        } catch (e) { log('动态标签结算失败：' + (e?.message ?? e)) }
        save()
        feedback()
        /* 「评分达标自动下载」改为卡片评完后才触发：这里只记账，不排队。
           全部评完（或删除）后 armed，前端回到主界面时再倒数 15 秒。 */
        const minScore = Number(state.config.autoDownloadMinScore ?? 9)
        const ent = cardDlOf(state)[round] || { ids: [], armed: false, fireAt: 0, armedAt: 0 }
        const idSet = new Set((ent.ids || []).map(String))
        if (score !== null && score >= minScore && !isDownloaded(id)) idSet.add(String(id))
        else idSet.delete(String(id))
        const left = cardUnratedLeft(state, round)
        const armed = left === 0
        cardDlSet(state, round, {
          ids: [...idSet],
          armed,
          armedAt: armed ? (ent.armed ? Number(ent.armedAt || 0) : Date.now()) : 0,
          fireAt: armed ? Number(ent.fireAt || 0) : 0,
          at: Date.now(),
        })
        const autoQueued = false
        /* 这张卡第一次评完时，把当时的季节定格下来：以后换季、改分都不再变。
           主人要的是「冬季打分的 10.0 卡片一直显示冬季样式」。 */
        if (armed && leftBefore > 0) {
          state.rounds = state.rounds || {}
          const rc = state.rounds[round] || {}
          if (!rc.doneSeason) {
            rc.doneSeason = seasonOfDate(new Date().toISOString())
            rc.doneAt = new Date().toISOString()
            state.rounds[round] = rc
            save()
          }
        }
        return ok({ round, id, score, added, autoDownload: autoQueued, autoSocial: autoSocialIfNeeded(id, score, round), cardLeft: left, cardArmed: armed, doneSeason: (state.rounds?.[round]?.doneSeason) || '' })
      },
    },

    '/rate-lib': {
      methods: ['POST'],
      handler: (q, body) => {
        /* safeName('') 会给「未命名」，先判空再归一化，否则「只给 id」那条永远走不到 */
        const rawName = String(body?.name || '').trim()
        let name = rawName ? safeName(rawName, 110) : ''
        const score = scoreBody(body?.score)
        const state = load()
        /* 只给 id 也行：作品库的目录名末尾就是 _<id>，替前端省掉「先查名字」这一步 */
        if (!name && body?.id) {
          const wid = String(body.id).replace(/\D/g, '')
          if (wid) name = Object.keys(state.library || {}).find((k) => String(k).endsWith('_' + wid)) || ''
        }
        if (!name) return bad(400, '缺少 name（这件还没进作品库？先「收进来」再打分）')
        state.library[name] = { ...(state.library[name] || {}), score, note: String(body?.note || ''), updatedAt: new Date().toISOString() }
        /* 作品库里「先收录缩略图」的 quick 作品，userScore 只认 quickWorks / quickScores（gallery.mjs 的 listLibrary）。
           这里不同步回写，从检索收进来再打分就永远显示未评分 */
        {
          const widR = String((/_([0-9]{4,})$/.exec(name) || [])[1] || (body?.id ? String(body.id).replace(/\D/g, '') : ''))
          if (widR) {
            state.quickScores = state.quickScores || {}
            const qw = state.quickWorks ? state.quickWorks[widR] : null
            if (score === null) {
              if (qw) { const cp = { ...qw }; delete cp.score; state.quickWorks[widR] = cp }
              delete state.quickScores[widR]
            } else if (qw) {
              state.quickWorks[widR] = { ...qw, score }
              state.quickScores[widR] = { score, at: new Date().toISOString() }
            }
          }
        }
        save()
        // 作品库的目录名末尾带 `_<id>`，有的话也能触发「评分达标自动点赞/收藏」
        const m = /_(\d{4,})$/.exec(name)
        const autoSocial = m ? autoSocialIfNeeded(m[1], score) : false
        /* 作品库里直接打分：不再立刻下原图（改成走「卡片评完才触发」那条规则，
           库里单独打分的作品由 /card-dl/flush 统一处理）。 */
        let autoDownload = false
        try {
          const cf = state.config || {}
          const min = Number(cf.autoDownloadMinScore ?? 9)
          if (false && m && cf.autoDownload !== false && Number.isFinite(score) && score >= min && !isDownloaded(m[1])) {
            autoDownload = true
            const wid = m[1]
            setTimeout(async () => {
              const job = dlJob(wid)
              job.state = 'run'; job.done = 0; job.total = 1; job.at = Date.now()
              try {
                const st2 = load()
                const r = await downloadWork(home, { id: wid, round: '' }, {
                  root: guessRoot(home, st2.config.downloadRoot),
                  dirTemplate: String(st2.config.dirTemplate),
                  fileTemplate: String(st2.config.fileNameTemplate),
                  maxPages: st2.config.maxPages,
                  onProgress: ({ done, total }) => { job.done = done; job.total = Math.max(1, total); job.at = Date.now() },
                })
                job.state = 'done'; job.done = job.total; job.at = Date.now()
                dlFail.delete(wid)
                const st3 = load()
                st3.libraryAdded[r.dir.split(/[\\/]/).pop()] = { at: new Date().toISOString(), round: '', id: wid }
                markCollected(st3, [wid], {})
                save()
                log(`作品库评分自动下载完成：${name}（${r.pages} 页 / ${(r.bytes / 1048576).toFixed(1)}MB）`)
              } catch (e) {
                const msg = String(e?.message ?? e).slice(0, 140)
                job.state = 'fail'; job.error = msg; job.at = Date.now()
                dlFail.set(wid, { at: Date.now(), msg })
                if (isNetErr(msg)) { dlNetFail.at = Date.now(); dlNetFail.msg = msg }
                log(`作品库评分自动下载失败（${wid}）：${msg}`)
              }
            }, 10)
          }
        } catch (e) { log(`作品库自动下载排队异常：${e?.message ?? e}`) }
        return ok({ name, score, autoSocial, autoDownload })
      },
    },

    '/header': {
      methods: ['POST'],
      handler: (q, body) => {
        const round = String(body?.round || '').trim()
        const id = String(body?.id || '').trim()
        if (!round || !id) return bad(400, '缺少 round/id')
        const { r, item } = findItem(round, id)
        if (!item) return bad(404, '这件作品不在这轮里')
        const state = load()
        state.rounds[round] = { ...(state.rounds[round] || {}), headerId: String(item.id), updatedAt: new Date().toISOString() }
        save()
        feedback()
        return ok({ round, id: String(item.id), title: item.title })
      },
    },

    '/round/remove': {
      methods: ['POST'],
      handler: async (q, body) => {
        const round = String(body?.round || '').trim()
        const ids = Array.isArray(body?.ids) ? body.ids.map(String) : [String(body?.id || '')].filter(Boolean)
        if (!round || !ids.length) return bad(400, '缺少 round/id')
        const state = load()
        const r = removeRoundItems(pixiv, state, round, ids, body?.purge !== false)
        if (!r.ok) return bad(400, r.error)
        const rendered = await reRenderRound(round)
        save()
        feedback()
        return ok({ ...r, pageRendered: rendered, stats: roundStats(state, round, loadRound(pixiv, round).items) })
      },
    },

    '/download': {
      methods: ['POST'],
      handler: async (q, body) => {
        const round = String(body?.round || '').trim()
        const ids = Array.isArray(body?.ids) ? body.ids.map(String) : []
        if (!round || !ids.length) return bad(400, '缺少 round/ids')
        const state0 = load()
        const diskWorks = workCountOf(pixiv)
        const maxWorks = Math.max(1, Number(state0.config.maxCacheWorks) || 300)
        const free = diskFree(worksRootOf(pixiv))
        if (!body?.confirm && diskWorks + ids.length > maxWorks) {
          return bad(409, 'MAX_WORKS', { workCount: diskWorks, max: maxWorks, need: 0, free })
        }
        if (!body?.confirm && Number.isFinite(free) && free < 100 * 1024 * 1024) {
          return bad(409, 'LOW_DISK', { free, need: 0, workCount: diskWorks })
        }
        if (Number.isFinite(free) && free < 20 * 1024 * 1024) {
          return bad(409, 'DISK_FULL', { free, need: 0 })
        }
        // 走画廊自己的下载器：按作品真实总页数下载，不走刷Pixiv approve（那里会卡在 40 页）
        const detail = roundDetail(pixiv, load(), round)
        const byId = new Map((detail.items || []).map((x) => [String(x.id), x]))
        const root = guessRoot(home, state0.config.downloadRoot)
        const dirTmpl = String(state0.config.dirTemplate)
        const fileTmpl = String(state0.config.fileNameTemplate)
        let saved = 0
        let bytes = 0
        const failed = []
        const results = await mapPool(ids, WORK_CONCURRENCY, async (id) => {
          let it = byId.get(String(id))
          /* 检索里收录的 quick 作品不在候选清单里，用 quickWorks 的元数据兜住 */
          if (!it) {
            const qm = (state0.quickWorks || {})[String(id)]
            if (!qm) return { ok: false, id: String(id), error: '这一轮里没有这个作品' }
            it = {
              id: String(id),
              title: qm.title || '',
              artist: qm.artist || '',
              artistId: qm.artistId || '',
              pages: Number(qm.pages) || 1,
              rating: qm.rating || '',
              xRestrict: qm.xRestrict || 0,
              tags: Array.isArray(qm.tags) ? qm.tags : [],
            }
          }
          const job = dlJob(it.id)
          job.state = 'run'; job.done = 0; job.total = Math.max(1, Number(it.pages) || 1); job.at = Date.now()
          try {
            const out = await downloadWork(home, { ...it, round }, {
              root, dirTemplate: dirTmpl, fileTemplate: fileTmpl, maxPages: state0.config.maxPages,
              onProgress: ({ done, total }) => { job.done = done; job.total = Math.max(1, total); job.at = Date.now() },
            })
            job.state = 'done'; job.done = job.total; job.at = Date.now()
            const st = load()
            const realName = out.dir.split(/[\\/]/).pop()
            st.libraryAdded[realName] = { at: new Date().toISOString(), round, id: String(id) }
            markCollected(st, [String(id)], { round })
            try { absorbQuickWork(st, String(id), realName) } catch { /* ignore */ }
            save()
            markCandidateSaved(round, String(id))
            return { ok: true, id: String(id), bytes: out.bytes, pages: out.pages }
          } catch (e) {
            const emsg = netHint(e)
            job.state = 'fail'; job.error = emsg.slice(0, 140); job.at = Date.now()
            if (isNetErr(e?.message)) { dlNetFail.at = Date.now(); dlNetFail.msg = String(e?.message ?? e).slice(0, 160) }
            log(`批量下载失败（${id}）：${e?.message ?? e}`)
            return { ok: false, id: String(id), error: emsg.slice(0, 200) }
          }
        })
        for (const x of results) {
          if (x?.ok) { saved += 1; bytes += Number(x.bytes) || 0 } else if (x) failed.push({ id: x.id, error: x.error })
        }
        feedback()
        try { pruneDownloadedThumbs() } catch { /* ignore */ }
        return ok({ round, ids, saved, bytes, failed })
      },
    },

    '/round/add-to-folder': {
      methods: ['POST'],
      handler: async (q, body) => {
        const round = String(body?.round || '').trim()
        const ids = Array.isArray(body?.ids) ? body.ids.map(String) : []
        const kind = body?.kind === 'tag' ? 'tag' : 'collection'
        const target = String(body?.name || body?.folder || '').trim()
        if (!round || !ids.length || !target) return bad(400, '缺少 round/ids/name')
        if (kind === 'collection') {
          const state0 = load()
          collectionCreate(state0, target)
          save()
        }
        const detail = roundDetail(pixiv, load(), round)
        const byId = new Map(detail.items.map((x) => [String(x.id), x]))
        const missing = ids.filter((id) => !byId.has(id))
        if (missing.length === ids.length) return bad(404, '选中的作品都不在这轮里')

        const needDownload = ids.filter((id) => {
          const it = byId.get(id)
          return it && it.status !== 'saved' && !(it.savedDir && existsSync(it.savedDir))
        })
        let downloadResult = null
        if (needDownload.length) {
          const r = await approveItems(round, needDownload, kind === 'tag' ? '从 DSH 画廊收藏到标签' : '从 DSH 画廊收藏到收藏')
          if (!r.ok) return bad(502, r.error, { detail: r.detail })
          downloadResult = r.data
        }

        const fresh = roundDetail(pixiv, load(), round)
        const freshById = new Map(fresh.items.map((x) => [String(x.id), x]))
        const workNames = []
        const results = []
        for (const id of ids) {
          const it = freshById.get(id) || byId.get(id)
          if (!it) { results.push({ id, ok: false, error: '作品已不在轮次里' }); continue }
          const dir = it.savedDir || it.dir || ''
          if (!dir || !existsSync(dir)) {
            results.push({ id, title: it.title, ok: false, error: '作品还没落盘' })
            continue
          }
          const name = basename(dir)
          workNames.push(name)
          results.push({ id, title: it.title, work: name, ok: true })
        }
        const state2 = load()
        const applied = kind === 'collection'
          ? collectionAdd(state2, target, workNames)
          : workNames.reduce((acc, n) => { const r = addWorkToVirtualTag(state2, n, target); return { ...acc, added: (acc.added || 0) + (r.ok ? 1 : 0) } }, { ok: true, added: 0 })
        for (const n of workNames) if (state2.config.autoAddRated !== false) libraryAdd(state2, n, { source: 'round-batch' })
        save()
        feedback()
        try { pruneDownloadedThumbs() } catch { /* ignore */ }
        return ok({ round, kind, name: target, download: downloadResult, results, applied })
      },
    },

    /**
     * 批量删除「已下载但没打分」的作品 —— 用户手动点、且前端已经二次确认才调。
     * 只删这一批；打过分的、回收站里的、被 LoRA 引用但打了分的都不碰。
     */
    '/work/delete-unscored': {
      methods: ['POST'],
      handler: () => {
        const st = load()
        const rows = unscoredDownloadedUsage(pixiv, st).unscoredItems || []
        let deleted = 0
        const failed = []
        for (const it of rows) {
          const name = String(it.name || '')
          if (!name) continue
          try {
            const dir = join(worksRootOf(pixiv), name)
            const r = existsSync(dir) ? deleteWork(pixiv, name) : { ok: true, virtual: true }
            if (r.ok) {
              delete st.library[name]
              delete st.libraryAdded?.[name]
              delete st.workTags?.[name]
              for (const c of Object.values(st.collections || {})) {
                if (Array.isArray(c.works)) c.works = c.works.filter((n) => n !== name)
              }
              deleted++
            } else failed.push({ name, error: r.error || '删除失败' })
          } catch (e) { failed.push({ name, error: String(e?.message ?? e) }) }
        }
        if (deleted) { save(); resetLibAll() }
        log(`批量删除未打分作品 ${deleted} 件`)
        return ok({ deleted, failed, total: rows.length })
      },
    },

    '/work/delete': {
      methods: ['POST'],
      handler: async (q, body) => {
        const name = safeName(body?.name || '', 110)
        if (!name) return bad(400, '缺少 name')
        const reqRound = String(body?.round || '').trim()
        const reqId = String(body?.id || '').trim()
        // 同步轮次：把库里删掉的这张作品从候选里移除，卡片统计/回收站立刻一致
        try {
          if (reqRound && reqId) {
            const st = load()
            removeRoundItems(pixiv, st, reqRound, [reqId], false)
            save()
            await reRenderRound(reqRound)
          } else {
            const workDir = join(worksRootOf(pixiv), name)
            const w = existsSync(workDir) ? scanWorkDir(workDir, name) : null
            const wid = w?.meta?.id ? String(w.meta.id) : ''
            if (wid) {
              for (const rr of listRounds(pixiv, load())) {
                const rd = loadRound(pixiv, rr.round)
                if (!rd.items.some((x) => String(x.id) === wid)) continue
                const st = load()
                removeRoundItems(pixiv, st, rr.round, [wid], false)
                save()
                await reRenderRound(rr.round)
                break
              }
            }
          }
        } catch (e) { log(`删除时同步轮次失败：${e?.message ?? e}`) }
        const workDir = join(worksRootOf(pixiv), name)
        const r = existsSync(workDir) ? deleteWork(pixiv, name) : { ok: true, virtual: true }
        if (r.ok) {
          const state = load()
          delete state.library[name]
          delete state.libraryAdded?.[name]
          delete state.workTags?.[name]
          for (const c of Object.values(state.collections || {})) {
            if (Array.isArray(c.works)) c.works = c.works.filter((n) => n !== name)
          }
          save()
        }
        /* 不再自动弹资源管理器（用户嫌窗口太多） */
        return r.ok ? ok(r) : bad(400, r.error)
      },
    },

    '/work/rename': {
      methods: ['POST'],
      handler: (q, body) => {
        const name = safeName(body?.name || '', 110)
        if (!name) return bad(400, '缺少 name')
        const r = renameWork(pixiv, name, body?.newName || '')
        if (r.ok && r.name !== name) {
          const state = load()
          if (state.library[name]) {
            state.library[r.name] = state.library[name]
            delete state.library[name]
          }
          if (state.libraryAdded?.[name]) {
            state.libraryAdded[r.name] = state.libraryAdded[name]
            delete state.libraryAdded[name]
          }
          if (state.workTags?.[name]) {
            state.workTags[r.name] = state.workTags[name]
            delete state.workTags[name]
          }
          for (const c of Object.values(state.collections || {})) {
            if (Array.isArray(c.works)) c.works = c.works.map((n) => n === name ? r.name : n)
          }
          save()
        }
        /* 不再自动弹资源管理器（用户嫌窗口太多） */
        return r.ok ? ok(r) : bad(400, r.error)
      },
    },

    '/work/tags': {
      methods: ['POST'],
      handler: (q, body) => {
        const name = safeName(body?.name || '', 110)
        if (!name) return bad(400, '缺少 name')
        const state = load()
        const r = Array.isArray(body?.tags)
          ? setWorkCustomTags(state, name, body.tags)
          : addWorkToVirtualTag(state, name, body?.tag || '')
        if (r.ok) {
          /* 被自定义标签改过的作品，也算“新加入”：把加入时间刷新成现在，作品库按加入时间排序时就排到最前。
             设置里可以关掉（默认开）。只刷新已经在库里的那件，不凭空造卡片。 */
          if (state?.config?.tagBumpNew !== false) {
            const box = state.libraryAdded && state.libraryAdded[name]
            if (box && typeof box === 'object') state.libraryAdded[name] = { ...box, at: new Date().toISOString(), tagBumped: true }
          }
          try { resetLibAll() } catch { /* ignore */ }
          save()
          const add = (Array.isArray(body?.tags) ? body.tags : [body?.tag]).map(normalizeTagName)
          try {
            const pcfg = readJson(join(pixiv, 'config.json'), {})
            const kws = [...new Set([...(Array.isArray(pcfg.keywords) ? pcfg.keywords : []), ...add.map((x) => String(x || '').trim()).filter(Boolean)])].slice(0, 60)
            pcfg.keywords = kws
            if (pcfg.tagWeights && typeof pcfg.tagWeights === 'object') for (const t of kws) if (pcfg.tagWeights[t] === undefined) pcfg.tagWeights[t] = 3
            writeJson(join(pixiv, 'config.json'), pcfg)
          } catch { /* ignore */ }
        }
        return r.ok ? ok(r) : bad(400, r.error)
      },
    },

    '/meta/backfill': {
      methods: ['POST'],
      handler: async (q, body) => {
        const st = load()
        const list = listLibraryCached(pixiv, st, { extraRoot: dlRoot() })
        const ids = Array.isArray(body?.ids) && body.ids.length
          ? body.ids
          : (list.works || []).filter((w) => w.id && (missingTitle(w) || !Array.isArray(st.workMeta?.[String(w.id)]?.tags))).map((w) => String(w.id))
        const limit = Math.max(1, Math.min(200, Number(body?.limit) || 80))
        const n = await backfillWorkMeta(st, ids.slice(0, limit))
        const left = (list.works || []).filter((w) => w.id && (missingTitle(w) || !Array.isArray(st.workMeta?.[String(w.id)]?.tags))).length
        return ok({ filled: n, missingLeft: Math.max(0, left - n) })
      },
    },

    '/lib/batch': {
      methods: ['POST'],
      handler: async (q, body) => {
        const action = String(body?.action || '').trim()
        const raw = Array.isArray(body?.items) ? body.items : []
        const items = raw
          .map((it) => ({ name: safeName(it?.name || '', 110), id: String(it?.id || '').trim(), dir: String(it?.dir || '').trim() }))
          .filter((it) => it.name)
        if (!items.length) return bad(400, '没有选中作品')
        const allRoot = allworkOf(pixiv)
        const galRoot = join(home, 'Download')
        const inside = (dir, root) => {
          const d = resolve(dir).toLowerCase()
          const r = resolve(root).toLowerCase()
          return d !== r && d.startsWith(r.endsWith('\\') ? r : `${r}\\`)
        }
        // 只有真的动文件的操作才要求目录存在（「下载未下载的作品」本来就没有目录）
        if (action === 'delete' || action === 'unlink' || action === 'pack') {
          for (const it of items) {
            if (!it.dir) {
              // 「只入库还没下载」的虚拟作品没有目录：删除只清状态、保留评分
              if (action === 'delete') continue
              return bad(400, `缺少作品目录：${it.name}`)
            }
            if (!inside(it.dir, allRoot) && !inside(it.dir, galRoot)) return bad(400, `目录不在作品库里：${it.dir}`)
            if (!existsSync(it.dir)) {
              if (action === 'delete') continue
              return bad(404, `作品目录不存在：${it.name}`)
            }
          }
        }
        if (action === 'tag') {
          const tag = String(body?.tag || '').trim().slice(0, 40)
          if (!tag) return bad(400, '缺少标签名')
          const state = load()
          let n = 0
          for (const it of items) {
            const r = addWorkToVirtualTag(state, it.name, tag)
            if (r?.ok) n += 1
          }
          save()
          try {
            const pcfg = readJson(join(pixiv, 'config.json'), {})
            const kws = [...new Set([...(Array.isArray(pcfg.keywords) ? pcfg.keywords : []), tag])].slice(0, 60)
            pcfg.keywords = kws
            if (pcfg.tagWeights && typeof pcfg.tagWeights === 'object' && pcfg.tagWeights[tag] === undefined) pcfg.tagWeights[tag] = 3
            writeJson(join(pixiv, 'config.json'), pcfg)
          } catch { /* ignore */ }
          return ok({ tagged: n, tag })
        }
        if (action === 'collection') {
          const target = String(body?.target || '').trim()
          const state = load()
          if (!target || !state.collections?.[target]) return bad(404, '没有这个收藏夹')
          const set = new Set(Array.isArray(state.collections[target].works) ? state.collections[target].works : [])
          for (const it of items) set.add(it.name)
          state.collections[target].works = [...set]
          save()
          return ok({ collection: target, works: items.length, total: set.size })
        }
        if (action === 'delete') {
          const state = load()
          let n = 0
          const failed = []
          for (const it of items) {
            try {
              if (it.dir) {
                if (inside(it.dir, allRoot)) {
                  const r = deleteWork(pixiv, it.name)
                  if (!r?.ok) { failed.push({ name: it.name, error: r?.error || '删除失败' }); continue }
                } else if (existsSync(it.dir)) {
                  rmSync(it.dir, { recursive: true, force: true })
                }
              }
              delete state.library?.[it.name]
              if (state.libraryAdded) delete state.libraryAdded[it.name]
              if (state.workTags) delete state.workTags[it.name]
              for (const c of Object.values(state.collections || {})) {
                if (Array.isArray(c.works)) c.works = c.works.filter((x) => x !== it.name)
              }
              n += 1
            } catch (e) {
              failed.push({ name: it.name, error: String(e?.message || e).slice(0, 120) })
            }
          }
          save()
          return ok({ deleted: n, failed })
        }
        if (action === 'download') {
          const state = load()
          const root = guessRoot(home, state.config.downloadRoot)
          const dirTmpl = String(state.config.dirTemplate)
          const fileTmpl = String(state.config.fileNameTemplate)
          const todo = items.filter((it) => body?.items?.find((x) => safeName(x?.name || '', 110) === it.name)?.downloaded !== true)
          if (!todo.length) return ok({ saved: 0, skipped: items.length, bytes: 0, failed: [] })
          let saved = 0
          let bytes = 0
          const failed = []
          const roundOf = new Map((Array.isArray(body?.items) ? body.items : []).map((x) => [safeName(x?.name || '', 110), String(x?.round || '')]))
          // 用轮次里已有的元数据补全作品名/画师：这样下载目录能按模板命名，作品库才认得出这件作品
          const roundItems = new Map()
          for (const rr of new Set(todo.map((x) => roundOf.get(x.name) || ''))) {
            if (!rr) continue
            try {
              const rd = loadRound(pixiv, rr)
              for (const mi of (rd?.items || [])) if (mi && mi.id) roundItems.set(String(mi.id), mi)
            } catch { /* 轮次读不到就退回只用 id */ }
          }
          const results = await mapPool(todo, WORK_CONCURRENCY, async (it) => {
            const round = roundOf.get(it.name) || ''
            const src = roundItems.get(String(it.id)) || {}
            const job = dlJob(it.id)
            job.state = 'run'; job.done = 0; job.total = 1; job.at = Date.now()
            try {
              const r = await downloadWork(home, { ...src, id: String(it.id), round: round || src.round || '' }, {
                root, dirTemplate: dirTmpl, fileTemplate: fileTmpl, maxPages: state.config.maxPages,
                onProgress: ({ done, total }) => { job.done = done; job.total = Math.max(1, total); job.at = Date.now() },
              })
              job.state = 'done'; job.done = job.total; job.at = Date.now()
              state.libraryAdded[r.dir.split(/[\\/]/).pop()] = { at: new Date().toISOString(), round, id: String(it.id) }
              return { ok: true, id: String(it.id), bytes: r.bytes }
            } catch (e) {
              job.state = 'fail'; job.error = String(e?.message ?? e).slice(0, 120); job.at = Date.now()
              log(`批量下载失败（${it.id}）：${e?.message ?? e}`)
              return { ok: false, id: String(it.id), error: String(e?.message ?? e).slice(0, 160) }
            }
          })
          for (const r of results) {
            if (r?.ok) { saved += 1; bytes += r.bytes } else if (r) failed.push({ id: r.id, error: r.error })
          }
          if (saved) {
            markCollected(state, results.filter((r) => r?.ok).map((r) => String(r.id)), {})
            save()
          }
          return ok({ saved, skipped: items.length - todo.length, bytes, failed })
        }
        if (action === 'unlink') {
          const state = load()
          let n = 0
          const failed = []
          for (const it of items) {
            try {
              if (inside(it.dir, allRoot)) {
                const r = deleteWork(pixiv, it.name)
                if (!r?.ok) { failed.push({ name: it.name, error: r?.error || '删除失败' }); continue }
              } else {
                rmSync(it.dir, { recursive: true, force: true })
              }
              delete state.library?.[it.name]
              if (state.libraryAdded) delete state.libraryAdded[it.name]
              if (state.workTags) delete state.workTags[it.name]
              for (const c of Object.values(state.collections || {})) {
                if (Array.isArray(c.works)) c.works = c.works.filter((x) => x !== it.name)
              }
              n += 1
            } catch (e) {
              failed.push({ name: it.name, error: String(e?.message || e).slice(0, 120) })
            }
          }
          save()
          return ok({ unlinked: n, failed })
        }
        if (action === 'pack') {
          return packItems(items, String(body?.format || 'zip').toLowerCase(), body?.dest)
        }
        return bad(400, `不认识的批量操作：${action || '(空)'}`)
      },
    },

    '/work/rename-file': {
      methods: ['POST'],
      handler: (q, body) => {
        const name = safeName(body?.name || '', 110)
        if (!name) return bad(400, '缺少 name')
        const r = renameWorkFile(pixiv, name, body?.newBase || '')
        /* 不再自动弹资源管理器（用户嫌窗口太多） */
        return r.ok ? ok(r) : bad(400, r.error)
      },
    },

    '/work/copy-files': {
      methods: ['POST'],
      handler: (q, body) => {
        const name = safeName(body?.name || '', 110)
        if (!name) return bad(400, '缺少 name')
        const dest = String(body?.dest || '').trim()
        if (!dest) return bad(400, '缺少目标目录')
        const need = dirBytes(resolveWorkDir(name, body?.id))
        const free = diskFree(dest)
        if (Number.isFinite(free) && free < need * 1.02) return bad(409, `磁盘空间不足：还需要约 ${(need / 1e9).toFixed(2)} GB，剩余 ${(free / 1e9).toFixed(2)} GB`)
        const r = copyWorkFiles(pixiv, name, dest)
        if (r.ok) openPath(dirname(dest))
        return r.ok ? ok(r) : bad(400, r.error)
      },
    },

    '/work/save-as': {
      methods: ['POST'],
      handler: async (q, body) => {
        const name = safeName(body?.name || '', 110)
        const destRaw = String(body?.dest || '').trim()
        if (!name) return bad(400, '缺少 name')
        if (!destRaw || !isAbsolute(destRaw)) return bad(400, '保存地址必须是绝对路径')
        // 作品可能在刷Pixiv 的 all_works，也可能在画廊自己的 Download（两套目录结构）
        const dir = resolveWorkDir(name, body?.id)
        if (!dir || !existsSync(dir)) return bad(409, '这件作品还没下载到本地，请先下载')
        const allFiles = imageFilesOfWork(dir)
        const wanted = Array.isArray(body?.files) && body.files.length ? body.files.map(String).filter((f) => allFiles.includes(f)) : allFiles
        if (!wanted.length) return bad(400, '没有选中可保存的图片')
        const state = load()
        const maxBytes = Math.max(1, Number(state.config.maxImageMB) || 50) * 1024 * 1024
        const chosen = []
        const skipped = []
        for (const f of wanted) {
          const p = join(dir, f)
          const st = statSafe(p)
          const ext = extname(f).toLowerCase()
          if (!st || st.size > maxBytes || ext === '.gif') { skipped.push({ file: f, reason: st && st.size > maxBytes ? 'too-large' : 'gif' }); continue }
          chosen.push({ file: f, path: p, size: st.size, ext })
        }
        if (!chosen.length) return bad(409, '选中的图片都超过了单张上限 / GIF 不缓存')
        const dest = resolve(destRaw)
        mkdirSync(dest, { recursive: true })
        const need = chosen.reduce((a, x) => a + x.size, 0)
        const free = diskFree(dest)
        const archive = Boolean(body?.archive) && chosen.length > 1
        if (!body?.confirm) {
          if (Number.isFinite(free) && free < 100 * 1024 * 1024) {
            return bad(409, 'LOW_DISK', { free, need, files: chosen.length, skipped })
          }
        }
        if (Number.isFinite(free) && need > free) return bad(409, 'DISK_FULL', { free, need })
        const w = scanWorkDir(dir, name)
        const tmpl = String(state.config.fileNameTemplate || '{artistId}_{title}_{id}')
        const token = (page) => safeName(tmpl
          .replaceAll('{artistId}', w.artistId || '')
          .replaceAll('{artist}', w.artist || '')
          .replaceAll('{title}', w.title || name)
          .replaceAll('{id}', w.id || '')
          .replaceAll('{page}', String(page)), 110) || `${w.id || name}_p${String(page).padStart(2, '0')}`
        let out = ''
        if (archive) {
          const fmt = ['7z', 'zip', 'rar'].includes(String(body?.format || state.config.archiveFormat)) ? String(body?.format || state.config.archiveFormat) : '7z'
          const base = token('all')
          out = join(dest, `${base}.${fmt}`)
          if (fmt === 'rar') {
            const exe = rarExe()
            if (!exe) return bad(400, '没找到 RAR 命令行（WinRAR\\Rar.exe）')
            const r = await runCmd(exe, ['a', '-ep1', out, ...chosen.map((x) => x.file)], { cwd: dir })
            if (!r.ok) return bad(500, r.err || 'RAR 打包失败')
          } else if (fmt === 'zip') {
            const r = await runCmd('powershell.exe', ['-NoProfile', '-Command', `Compress-Archive -Force -Path ${chosen.map((x) => `'${x.path.replaceAll("'", "''")}'`).join(',')} -DestinationPath '${out.replaceAll("'", "''")}'`])
            if (!r.ok) return bad(500, r.err || 'ZIP 打包失败')
          } else {
            const exe = sevenZip()
            if (!exe) return bad(400, '没找到 7-Zip（7z.exe）')
            const r = await runCmd(exe, ['a', '-t7z', out, ...chosen.map((x) => x.file)], { cwd: dir })
            if (!r.ok) return bad(500, r.err || '7z 打包失败')
          }
        } else {
          const hasPageToken = /\{page\}/.test(tmpl)
          const multi = chosen.length > 1
          for (let i = 0; i < chosen.length; i++) {
            const x = chosen[i]
            const page = Math.max(1, allFiles.indexOf(x.file) + 1)
            const suffix = !hasPageToken && multi ? `_p${String(page).padStart(2, '0')}` : ''
            const target = join(dest, `${token(page)}${suffix}${x.ext}`)
            cpSync(x.path, target)
            out = dest
          }
        }
        /* 不再自动弹资源管理器（用户嫌窗口太多） */
        return ok({ ok: true, count: chosen.length, skipped, dest, file: out || dest, archive })
      },
    },

    '/work/copy-to': {
      methods: ['POST'],
      handler: (q, body) => {
        const name = safeName(body?.name || '', 110)
        const kind = body?.kind === 'tag' ? 'tag' : 'collection'
        /* targets 数组 = 一次加入多个收藏夹（选择收藏夹子页面用），旧单目标调用保持原样返回 */
        const multi = Array.isArray(body?.targets)
        const raw = multi ? body.targets : [body?.name2 || body?.target]
        const targets = [...new Set(raw.map((x) => String(x ?? '').trim()).filter(Boolean))]
        if (!name || !targets.length) return bad(400, '缺少 name/target')
        const state = load()
        const added = []
        const already = []
        const failed = []
        for (const target of targets) {
          const r = kind === 'collection' ? collectionAdd(state, target, [name]) : addWorkToVirtualTag(state, name, target)
          if (r && r.ok) (Number(r.added) > 0 ? added : already).push({ target, result: r })
          else failed.push({ target, error: String(r?.error || '加入失败') })
        }
        if (added.length) save()
        if (!added.length && !already.length) return bad(400, failed[0]?.error || '加入失败')
        if (!multi) return ok((added[0] || already[0]).result)
        return ok({ ok: true, kind, name, added: added.map((x) => x.target), already: already.map((x) => x.target), count: added.length, failed })
      },
    },

    '/collection/pin': {
      methods: ['POST'],
      handler: async (q, body) => {
        try {
          const st = load()
          const r = collectionPin(st, String(body?.name || ''), body?.pin !== false, !!body?.gold)
          if (!r.ok) return bad(400, r.error)
          save()
          log('收藏夹置顶：' + r.name + ' → ' + (r.pin ? '置顶' : '取消置顶'))
          return ok(r)
        } catch (e) {
          return bad(500, String(e?.message ?? e).slice(0, 200))
        }
      },
    },
    '/collection/swap': {
      methods: ['POST'],
      handler: async (q, body) => {
        try {
          const st = load()
          const r = collectionSwap(st, String(body?.a || ''), String(body?.b || ''))
          if (!r.ok) return bad(400, r.error)
          save()
          log('收藏夹换位：' + r.a + ' ⇄ ' + r.b)
          return ok(r)
        } catch (e) {
          return bad(500, String(e?.message ?? e).slice(0, 200))
        }
      },
    },
    '/collection/order': {
      methods: ['POST'],
      handler: async (q, body) => {
        try {
          const st = load()
          const r = collectionOrder(st, body?.names)
          save()
          return ok(r)
        } catch (e) {
          return bad(500, String(e?.message ?? e).slice(0, 200))
        }
      },
    },
    '/collection/pin-order': {
      methods: ['POST'],
      handler: async (q, body) => {
        try {
          const st = load()
          const r = collectionPinOrder(st, body?.names)
          save()
          return ok(r)
        } catch (e) {
          return bad(500, String(e?.message ?? e).slice(0, 200))
        }
      },
    },
    '/collection/create': {
      methods: ['POST'],
      handler: (q, body) => {
        const state = load()
        const r = collectionCreate(state, body?.name || '')
        if (r.ok) save()
        return r.ok ? ok(r) : bad(400, r.error)
      },
    },

    '/collection/rename': {
      methods: ['POST'],
      handler: (q, body) => {
        const state = load()
        const r = collectionRename(state, body?.name || '', body?.newName || '')
        if (r.ok) save()
        return r.ok ? ok(r) : bad(400, r.error)
      },
    },

    '/collection/delete': {
      methods: ['POST'],
      handler: (q, body) => {
        const state = load()
        const r = collectionDelete(state, body?.name || '')
        if (r.ok) save()
        return r.ok ? ok(r) : bad(400, r.error)
      },
    },

    '/collection/rule': {
      methods: ['POST'],
      handler: (q, body) => {
        const state = load()
        const r = collectionRule(state, body?.name || '', {
          rule: body?.rule,
          note: body?.note,
          color: body?.color,
          rainbow: body?.rainbow,
          star: body?.star,
        })
        if (r.ok) save()
        return r.ok ? ok(r) : bad(400, r.error)
      },
    },

    '/train/status': {
      methods: ['GET'],
      handler: () => {
        const state = load()
        try { ensureBridge(pixiv, state) } catch (e) { return bad(500, '桥接目录创建失败：' + e.message) }
        return ok(trainStatus(pixiv, state))
      },
    },

    '/train/export': {
      methods: ['POST'],
      handler: (q, body) => {
        const state = load()
        const r = exportDataset(pixiv, state, {
          minScore: body?.minScore,
          includeR18: body?.includeR18,
          tags: body?.tags,
          mode: body?.mode,
          perArtist: body?.perArtist,
          limit: body?.limit,
          model: body?.model,
          includeUnscored: body?.includeUnscored === true,
        })
        save()
        resetLibraryCache()
        return ok(r)
      },
    },

    '/train/drop': {
      methods: ['POST'],
      handler: (q, body) => {
        const state = load()
        const r = dropToInbox(pixiv, state, body?.works || body?.names || [], {
          minScore: body?.minScore,
          model: body?.model,
          modelFile: body?.modelFile,
          limit: body?.limit,
        })
        return ok(r)
      },
    },

    '/train/ingest': {
      methods: ['POST'],
      handler: (q, body) => {
        const state = load()
        const r = ingestOutputs(pixiv, state, { genDropDir: body?.genDropDir })
        if (r.ingested) { save(); resetLibraryCache() }
        return ok(r)
      },
    },

    '/collection/add': {
      methods: ['POST'],
      handler: (q, body) => {
        const state = load()
        const r = collectionAdd(state, body?.name || '', body?.works || body?.work || [])
        if (r.ok) save()
        return r.ok ? ok(r) : bad(400, r.error)
      },
    },

    '/collection/remove': {
      methods: ['POST'],
      handler: (q, body) => {
        const state = load()
        const r = collectionRemove(state, body?.name || '', body?.works || body?.work || [])
        if (r.ok) save()
        return r.ok ? ok(r) : bad(400, r.error)
      },
    },

    '/list/pack': {
      methods: ['POST'],
      handler: async (q, body) => {
        const kind = body?.kind === 'tag' ? 'tag' : 'collection'
        const name = String(body?.name || '').trim()
        if (!name) return bad(400, '缺少 name')
        return packWorks(kind, name, String(body?.format || 'zip').toLowerCase(), body?.dest)
      },
    },

    '/list/materialize': {
      methods: ['POST'],
      handler: (q, body) => {
        const kind = body?.kind === 'tag' ? 'tag' : 'collection'
        const name = String(body?.name || '').trim()
        if (!name) return bad(400, '缺少 name')
        const state = load()
        const names = workNamesForList(pixiv, state, kind, name)
        if (!names.length) return bad(400, '这个列表下没有作品')
        const dest = join(saveRootOf(pixiv), safeName(name, 60) || 'list')
        if (existsSync(dest)) return bad(409, '同名文件夹已存在')
        const pairs = names.map((n) => ({ n, src: resolveWorkDir(n) })).filter((x) => x.src && existsSync(x.src))
        if (!pairs.length) return bad(404, '这些作品都还没下载到本地')
        const need = pairs.reduce((a, x) => a + dirBytes(x.src), 0)
        const free = diskFree(saveRootOf(pixiv))
        if (Number.isFinite(free) && free < need * 1.05) return bad(409, `磁盘空间不足：还需要约 ${(need / 1e9).toFixed(2)} GB，剩余 ${(free / 1e9).toFixed(2)} GB`)
        mkdirSync(dest, { recursive: true })
        for (const x of pairs) cpSync(x.src, join(dest, x.n), { recursive: true })
        /* 不再自动弹资源管理器（用户嫌窗口太多） */
        return ok({ dest, works: pairs.length, bytes: need })
      },
    },


    '/list/link': {
      methods: ['POST'],
      handler: (q, body) => {
        const kind = body?.kind === 'tag' ? 'tag' : 'collection'
        const name = String(body?.name || '').trim()
        const dest = String(body?.dest || '').trim()
        if (!name || !dest) return bad(400, '缺少 name/dest')
        if (!isAbsolute(dest)) return bad(400, '目标目录必须是绝对路径')
        const names = workNamesForList(pixiv, load(), kind, name)
        if (!names.length) return bad(400, '这个列表下没有作品')
        mkdirSync(dest, { recursive: true })
        let made = 0
        for (const n of names) {
          const target = resolveWorkDir(n)
          if (!target) continue
          const link = join(dest, n)
          if (existsSync(link) || lstatSync(link, { throwIfNoEntry: false })) continue
          symlinkSync(target, link, 'junction')
          made++
        }
        /* 不再自动弹资源管理器（用户嫌窗口太多） */
        return ok({ dest, works: names.length, made })
      },
    },

    '/list/copy-files': {
      methods: ['POST'],
      handler: (q, body) => {
        const kind = body?.kind === 'tag' ? 'tag' : 'collection'
        const name = String(body?.name || '').trim()
        const dest = String(body?.dest || '').trim()
        if (!name || !dest) return bad(400, '缺少 name/dest')
        if (!isAbsolute(dest)) return bad(400, '目标目录必须是绝对路径')
        const names = workNamesForList(pixiv, load(), kind, name)
        if (!names.length) return bad(400, '这个列表下没有作品')
        const srcDirs = names.map((n) => resolveWorkDir(n)).filter(Boolean)
        const files = srcDirs.flatMap((d) => imageFilesOfWork(d).map((f) => ({ dir: d, file: f })))
        const need = files.reduce((a, f) => a + (statSafe(join(f.dir, f.file))?.size || 0), 0)
        const free = diskFree(dest)
        if (Number.isFinite(free) && free < need * 1.05) return bad(409, `磁盘空间不足：还需要约 ${(need / 1e9).toFixed(2)} GB，剩余 ${(free / 1e9).toFixed(2)} GB`)
        mkdirSync(dest, { recursive: true })
        let copied = 0
        let skipped = 0
        for (const f of files) {
          const to = join(dest, f.file)
          if (existsSync(to)) { skipped++; continue }
          cpSync(join(f.dir, f.file), to)
          copied++
        }
        /* 不再自动弹资源管理器（用户嫌窗口太多） */
        return ok({ dest, works: names.length, copied, skipped, bytes: need })
      },
    },


    '/tag/create': {
      methods: ['POST'],
      handler: (q, body) => {
        const tag = normalizeTagName(String(body?.name || '').trim()).slice(0, 50)
        if (!tag) return bad(400, '缺少 name')
        const state = load()
        state.config.favoriteTags = [...new Set([...(state.config.favoriteTags || []), tag])].filter((t) => !isSpecialTagName(t)).slice(0, 80)
        markAutoFav(state, tag, false)
        try {
          const pcfg = readJson(join(pixiv, 'config.json'), {})
          pcfg.keywords = [...new Set([...(Array.isArray(pcfg.keywords) ? pcfg.keywords : []), tag])].slice(0, 60)
          if (pcfg.tagWeights && typeof pcfg.tagWeights === 'object' && pcfg.tagWeights[tag] === undefined) pcfg.tagWeights[tag] = 3
          writeJson(join(pixiv, 'config.json'), pcfg)
        } catch { /* ignore */ }
        save()
        return ok({ name: tag })
      },
    },

    '/tags/sync': {
      methods: ['POST'],
      handler: () => {
        const state = load()
        const r = syncRatedLibrary(pixiv, state)
        save()
        return ok({ ...r, followedTags: followedTags(pixiv) })
      },
    },

    '/tag/delete': {
      methods: ['POST'],
      handler: (q, body) => {
        const state = load()
        const r = deleteVirtualTag(state, body?.name || '')
        if (r.ok) save()
        return r.ok ? ok(r) : bad(400, r.error)
      },
    },

    '/tag/rename': {
      methods: ['POST'],
      handler: (q, body) => {
        const state = load()
        const r = renameVirtualTag(state, body?.name || '', body?.newName || '')
        if (r.ok) save()
        return r.ok ? ok(r) : bad(400, r.error)
      },
    },

    '/tag/copy-links': {
      methods: ['POST'],
      handler: () => bad(400, '标签已改为虚拟分类，不再创建快捷方式；请用 /list/materialize'),
    },

    '/tag/copy-files': {
      methods: ['POST'],
      handler: () => bad(400, '标签已改为虚拟分类；请用 /list/materialize 或 /list/pack'),
    },

    '/acc': {
      methods: ['GET'],
      handler: () => {
        const st = load()
        const cfg = st.config?.workRules?.accSync || {}
        return ok({
          mode: cfg.mode === 'batched' ? 'batched' : 'instant',
          intervalMin: Math.max(1, Number(cfg.intervalMin) || 30),
          pending: accPending(),
          syncedAt: Number(st.accSyncedAt || 0),
          queue: (Array.isArray(st.accQueue) ? st.accQueue : []).slice(0, 50).map((x) => ({ kind: x.kind, id: x.id || x.userId, at: x.at, tries: x.tries || 0 })),
          audit: netStats.snapshot(),
        })
      },
    },
    '/acc/flush': {
      methods: ['POST'],
      handler: async () => ok(await flushAccQueue({ force: true, limit: 30 })),
    },
    '/audit': {
      methods: ['GET', 'POST'],
      handler: (q, body) => {
        if (body?.reset === true) netStats.reset()
        return ok({ ...netStats.snapshot(), pending: accPending() })
      },
    },
    '/social': {
      methods: ['POST'],
      handler: async (q, body) => {
        const round = String(body?.round || '').trim()
        const ids = Array.isArray(body?.ids) ? body.ids.map(String) : []
        if (!round || !ids.length) return bad(400, '缺少 round/ids')
        const current = roundDetail(pixiv, load(), round)
        const known = new Set(current.items.map((x) => String(x.id)))
        const targets = ids.filter((id) => known.has(id))
        if (!targets.length) return bad(404, '选中的作品都不在这轮里')
        if (accMode() === 'batched') {
          let queued = 0
          for (const id of targets) if (pushAcc({ kind: 'social', id: String(id), restrict: Number(body?.restrict) === 1 ? 1 : 0 })) queued += 1
          maybeFlushAcc(3000)
          return ok({ round, queued, pending: accPending() })
        }
        const r = await runSocialWorker(targets, {
          like: body?.like !== false,
          bookmark: body?.bookmark !== false,
          restrict: Number(body?.restrict) === 1 ? 1 : 0,
        })
        if (!r.ok) return bad(502, r.error)
        return ok({ round, results: r.items })
      },
    },

    /* 插件自重载：走 connection.fetch 通道（和界面其它请求同一条路），
       不在 webServer 上另开 exact 路由 —— 那条路由会在 reconcile 拆插件的瞬间被一起拆掉。 */
    '/reload-self': {
      methods: ['POST'],
      handler: (q, body) => {
        const ctl = reloadCtl || {}
        if (ctl.reloading) return ok({ ok: true, already: true, hmr: true })
        const grab = (name) => { try { return ctx?.get?.(name) || null } catch { return null } }
        /* 只换 lib（fastrun / vision）时不必 reconcile，扔缓存 + 下一个请求懒加载就够了。 */
        if (body?.libOnly === true) {
          forgetLibMods()
          log('已清掉 lib 缓存，下次跑一轮会用最新的 fastrun / vision')
          return ok({ ok: true, lib: true })
        }
        if (body?.dry === true) return ok({ ok: true, hmr: true, dry: true })
        const hmr = grab('hmr')
        const ready = !!(hmr && typeof hmr.runExclusive === 'function' && typeof hmr.reconcileProfile === 'function')
        if (!ready) {
          forgetLibMods()
          return bad(503, '宿主没给 hmr 服务：已清掉 lib 缓存（下次跑一轮用新代码），但整条插件要重启 DSH 才能换')
        }
        ctl.reloading = true
        try { ctl.quiesce?.() } catch { /* ignore */ }
        forgetLibMods()
        log('自重载：已停后台定时器、清掉 lib 缓存，2 秒后 reconcile')
        try { ctl.schedule?.(hmr) } catch (e) { ctl.reloading = false; return bad(500, String(e?.message ?? e)) }
        return ok({ ok: true, hmr: true })
      },
    },

    /* 重启整个 DSH：插件就跑在 DSH 的 Host 子进程里，net.mjs / index.js 这类
       静态 import 的改动只有整进程重启才生效（自重载换不掉它们）。
       进程结构（致谢：dsh-reloader 插件 lib/proc.mjs 的实测结论，感谢原作者趟平了这条路）：
       Electron 主进程（app，管窗口）spawn 出 Host（跑插件）；主进程带 job object，
       杀 app 会把 Host 和渲染子进程一起带走——只杀 Host 的话窗口还活着、还会弹报错
       （2026-11-07 实测）。重启器必须用 WMI 创建（父进程 WmiPrvSE.exe）才能活过主进程。 */
    '/restart-dsh': {
      methods: ['POST'],
      handler: () => {
        const exe = String(process.execPath || '')
        const pid = Number(process.pid) || 0
        const exeName = exe.slice(exe.lastIndexOf('\\') + 1)
        const isHost = process.env.ELECTRON_RUN_AS_NODE === '1'
        const appPid = isHost ? (Number(process.ppid) || 0) : pid
        if (!process.versions?.electron || !exe || !pid || !appPid || !/harness|deepseek/i.test(exeName)) {
          return bad(503, '当前进程不是 DSH 本体（electron=' + String(process.versions?.electron || '') + ' exe=' + exeName + '），没法替你重启：请手动重启 DSH')
        }
        /* 派发细节（2026-11-07 一路实测踩坑记录）：
           ① WMI 下复杂内联 PowerShell 和 powershell -File 都会静默失败，cmd /c 批处理才可靠；
           ② DSH 进程里异步 spawn powershell 也静默失败过一次（pid 10600）——改 spawnSync + 系统全路径 + 记报错；
           ③ WMI 直接建 cmd 进程会弹黑窗（要挂 ~13 秒，太丑），wscript 跑 VBS 虽然无窗但在 WMI 下
              又是静默失败（和 powershell -File 一个毛病：WMI 下「读脚本文件」的宿主都不干活）——
              最终方案：WMI 建 powershell -WindowStyle Hidden，由它同步跑 cmd /c 批处理，
              cmd 继承隐藏控制台，全程零窗口（2026-11-07 实测通过）；
           ④ WMI 失败再退 schtasks 计划任务（挂在任务计划程序服务下，同样树外；这条路会短暂见窗，是兜底）。 */
        const sys32 = join(String(process.env.SystemRoot || 'C:\\Windows'), 'System32')
        const taskName = `DSH-Restart-${pid}`
        /* cookie 自愈（2026-11-07 实测踩坑）：DSH 每次启动都往 127.0.0.1 塞一个
           dsh-auth-<sha256(127.0.0.1:端口)> 鉴权 cookie——名字带端口，所以每次都是新名字、
           永不覆盖旧的，Max-Age 又是好几天，于是一次次攒下来。攒到 ~70 个时，Electron 的
           net.fetch 会把整罐 cookie 拼进请求头（≈16KB），顶破 Node 默认 16KB 请求头上限，
           Host 直接拒 → 启动崩「desktop welcome: Web authentication failed」。迷惑点在于握手
           第一步用的是 Node 自带 fetch（不带 cookie 罐，头很小）能过，第二步 Electron net.fetch
           带满陈旧 cookie 才崩。这里趁「杀掉 DSH、cookie 库没被占用」的窗口、重启之前，用 DSH
           自己的 exe 当 node（ELECTRON_RUN_AS_NODE=1，和它启动 Host 一个路子）跑一小段
           node:sqlite，精准删掉这些陈旧的本地 cookie——只删 dsh-auth-*，不碰网站 cookie，也不碰
           存在 dsh-credentials 里的账号凭据（不会掉登录）。尽力而为：删不动/库还锁着就跳过，绝不挡重启。 */
        const cookieDb = join(String(process.env.APPDATA || ''), '@deepseek-ai', 'dsh-desktop', 'Network', 'Cookies')
        const purger = join(tmpdir(), `dsh-cookie-purge-${pid}.cjs`)
        writeFileSync(purger, `function main() {
  var p = process.argv[2]; if (!p) return;
  var fs = require('node:fs'); if (!fs.existsSync(p)) return;
  var db = new (require('node:sqlite').DatabaseSync)(p);
  db.prepare("DELETE FROM cookies WHERE host_key LIKE '%127.0.0.1%' AND name LIKE 'dsh-auth-%'").run();
  db.close();
}
try { main(); } catch (e) {}
process.exit(0);
`, 'utf8')
        const script = join(tmpdir(), `dsh-restart-${pid}.cmd`)
        writeFileSync(script, [
          '@echo off',
          'ping -n 3 127.0.0.1 >nul',
          // 先杀 Electron 主进程（不带 /T：job object 会带走 Host 和窗口子进程）
          `taskkill /PID ${appPid} /F >nul 2>&1`,
          'ping -n 4 127.0.0.1 >nul',
          // Host 万一残留再补一刀
          `taskkill /PID ${pid} /T /F >nul 2>&1`,
          'ping -n 3 127.0.0.1 >nul',
          // 趁 DSH 已死、cookie 库解锁，清掉攒下来的本地鉴权 cookie（详见上面 cookie 自愈注释）
          'set "ELECTRON_RUN_AS_NODE=1"',
          `"${exe}" "${purger}" "${cookieDb}" >nul 2>&1`,
          'set "ELECTRON_RUN_AS_NODE="',
          `del "${purger}" >nul 2>&1`,
          `start "" "${exe}"`,
          'ping -n 4 127.0.0.1 >nul',
          `tasklist /FI "IMAGENAME eq ${exeName}" | find /I "${exeName}" >nul || explorer.exe "${exe}"`,
          `schtasks /Delete /F /TN "${taskName}" >nul 2>&1`,
          'del "%~f0"',
        ].join('\r\n'), 'utf8')

        let via = ''
        let lastErr = ''
        try {
          const inner = `powershell.exe -NoProfile -WindowStyle Hidden -Command "cmd /c ${script}"`
          const ps = `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${inner.replace(/'/g, "''")}' }; if ($r.ReturnValue -ne 0) { throw ("WMI ReturnValue=" + $r.ReturnValue) }`
          const r = spawnSync(join(sys32, 'WindowsPowerShell\\v1.0\\powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, timeout: 20000, encoding: 'utf8' })
          if (r.error) lastErr = 'powershell 起不来：' + r.error.message
          else if (r.status !== 0) lastErr = `powershell 退出码 ${r.status}：${String(r.stderr || r.stdout || '').slice(0, 300)}`
          else via = 'WMI'
        } catch (e) {
          lastErr = 'WMI 派发异常：' + (e?.message ?? e)
        }
        if (!via) {
          try {
            log(`重启 DSH：WMI 派发失败（${lastErr}），改用 schtasks 兜底`)
            const schtasks = join(sys32, 'schtasks.exe')
            const c = spawnSync(schtasks, ['/Create', '/F', '/TN', taskName, '/TR', `cmd /c ${script}`, '/SC', 'ONCE', '/ST', '00:00'], { windowsHide: true, timeout: 20000, encoding: 'utf8' })
            if (c.error || c.status !== 0) {
              lastErr = `schtasks /Create 失败：${c.error ? c.error.message : String(c.stderr || c.stdout || '').slice(0, 300)}`
            } else {
              const run = spawnSync(schtasks, ['/Run', '/TN', taskName], { windowsHide: true, timeout: 20000, encoding: 'utf8' })
              if (run.error || run.status !== 0) lastErr = `schtasks /Run 失败：${run.error ? run.error.message : String(run.stderr || run.stdout || '').slice(0, 300)}`
              else via = 'schtasks'
            }
          } catch (e) {
            lastErr = 'schtasks 派发异常：' + (e?.message ?? e)
          }
        }
        if (!via) {
          log(`重启 DSH：两条派发路都失败——${lastErr}`)
          return bad(500, `没法派发重启辅助进程：${lastErr}。请手动重启 DSH`)
        }
        log(`重启 DSH：已通过 ${via} 派发树外辅助进程（${script}），约 2 秒后 taskkill 主进程（app pid ${appPid}，Host pid ${pid} 随 job object 一起退），清掉攒下来的本地鉴权 cookie，再用 ${exe} 拉起`)
        return ok({ ok: true, pid, appPid, exe, via })
      },
    },

    '/feedback': {
      methods: ['GET', 'POST'],
      handler: () => {
        if (existsSync(join(pixiv, 'gallery-feedback.md'))) {
          return ok({
            text: readText(join(pixiv, 'gallery-feedback.md')),
            json: readJson(join(pixiv, 'gallery-feedback.json'), null),
          })
        }
        const r = feedback()
        return ok({ text: r.text || '', json: readJson(join(pixiv, 'gallery-feedback.json'), null) })
      },
    },

    /* 下载目录搬家：状态 / 开始 / 续搬 / 中止 */
    /** 下载地址有效性：绝对路径 + 父目录已存在（插件不会自建文件夹） */
    /** 临时诊断：/lib-file 404 卡在哪一步（查完就删） */
    '/lib-file/debug': {
      methods: ['POST'],
      handler: (q, body) => {
        const name = safeName(body?.name || '', 110)
        const file = safeFile(body?.file || '')
        const dir = resolveWorkDir(name)
        const f = dir ? join(dir, file) : ''
        return ok({
          name, file, dir, f,
          dirExists: dir ? existsSync(dir) : false,
          fileExists: f ? existsSync(f) : false,
          inside: dir && f ? isInside(dir, f) : false,
          allwork: allworkOf(pixiv),
          dlRoot: galleryDownloadRoot(),
          home,
          pixiv,
        })
      },
    },

    '/dlroot/check': {
      methods: ['POST'],
      handler: (q, body) => {
        const raw = String(body?.path || '').trim()
        if (!raw) return ok({ ok: true, empty: true })
        if (!/^[a-z]:[\\/]/i.test(raw) && !/^\\\\/.test(raw)) {
          return ok({ ok: false, reason: '要写完整路径（例：D:\\作品）' })
        }
        const v = resolve(raw)
        try {
          if (existsSync(v)) return ok({ ok: true, path: v, exists: true })
          const parent = dirname(v)
          if (existsSync(parent)) return ok({ ok: true, path: v, exists: false, parent })
          return ok({ ok: false, path: v, reason: '这个目录不存在，上级目录也不存在' })
        } catch (e) {
          return ok({ ok: false, reason: '路径检查出错：' + String(e?.message ?? e) })
        }
      },
    },

    '/migrate/status': {
      methods: ['GET'],
      handler: () => {
        const cfg = load()
        const cur = String(cfg.config.downloadRoot || '')
        return ok({
          ok: true,
          busy: MIG_BUSY,
          migrate: MIG ? {
            ...MIG,
            pct: (() => {
              const m = MIG
              if (m.phase === 'done') return 100
              const byBytes = Number(m.totalBytes) > 0 ? (Number(m.doneBytes) || 0) / Number(m.totalBytes) * 100 : 0
              const byFiles = Number(m.total) > 0 ? (Number(m.doneFiles) || 0) / Number(m.total) * 100 : 0
              /* 有字节信息就走字节口径（大文件不会骗人），没有就退回文件数 */
              const v = Number(m.totalBytes) > 0 ? byBytes : byFiles
              return Math.max(0, Math.min(100, Math.round(v)))
            })(),
          } : null,
          pending: (() => {
            const p = MIG_PENDING
            if (!p || !p.from || !p.to) return null
            if (!existsSync(p.from)) return null
            return p
          })(),
          defaultRoot: guessRoot(home, ''),
          downloadRoot: cur,
          resolvedRoot: guessRoot(home, cur),
        })
      },
    },

    '/migrate/start': {
      methods: ['POST'],
      handler: (q, body) => {
        const from = String(body?.from || '').trim()
        const to = String(body?.to || '').trim()
        if (!from || !to) return bad(400, '缺少源目录或目标目录')
        const r = startMigrate(from, to)
        if (r.ok) {
          MIG_PENDING = null
          try { writeFileSync(join(home, 'migrate-pending.json'), 'null', 'utf8') } catch { /* ignore */ }
        }
        return r.ok ? ok(r) : bad(400, r.reason || '起不来')
      },
    },

    '/migrate/resume': {
      methods: ['POST'],
      handler: () => {
        if (!MIG) return bad(404, '没有可续搬的记录')
        if (MIG.phase === 'run' && MIG_BUSY) return ok({ ok: true, busy: true, migrate: MIG })
        MIG.phase = 'run'
        MIG.error = ''
        migSave()
        void migRun((tx) => log('搬家续搬：' + tx)).catch((e) => log('搬家续搬失败：' + String(e?.message ?? e)))
        return ok({ ok: true, migrate: MIG })
      },
    },

    '/migrate/cancel': {
      methods: ['POST'],
      handler: () => {
        if (!MIG) return ok({ ok: true })
        MIG.phase = 'paused'
        MIG.updatedAt = new Date().toISOString()
        migSave()
        return ok({ ok: true, migrate: MIG })
      },
    },

    '/migrate/forget': {
      methods: ['POST'],
      handler: () => {
        if (MIG_BUSY) return bad(409, '正在搬，先中止')
        MIG = null
        migSave()
        return ok({ ok: true })
      },
    },

    '/open': {

      methods: ['POST'],
      handler: (q, body) => {
        const what = String(body?.what || '').trim()
        /** 打开目录/文件夹；返回 JSON，客户端才不会把空响应当成失败 */
        const done = (r) => (r?.ok ? ok({ opened: true }) : bad(500, r?.error || '打开失败'))
        if (what === 'round-thumbs') {
          const round = String(body?.round || '').trim()
          if (!round) return bad(400, '缺少 round')
          const dir = join(picksRootOf(pixiv), safeName(round, 90), 'thumbs')
          if (!existsSync(dir)) return bad(404, '这一轮还没有缩略图文件夹')
          return done(openPath(dir))
        }
        if (what === 'round') {
          const round = String(body?.round || '').trim()
          if (!round) return bad(400, '缺少 round')
          return done(openPath(join(picksRootOf(pixiv), `${safeName(round, 90)}.html`)))
        }
        if (what === 'work') {
          const name = safeName(body?.name || '', 110)
          const id = String(body?.id || '').trim()
          if (!name && !id) return bad(400, '缺少 name 或 id')
          // 两个下载根都找：先 all_works，再画廊 Download（dirTemplate 可能多级）；只给 id 时按目录名后缀匹配
          const dir = resolveWorkDir(name, id) || (name ? join(allworkOf(pixiv), name) : '')
          if (!dir || !existsSync(dir)) return bad(404, `找不到作品目录：${name || id}`)
          // 有文件就选中第一张；没有就打开目录本身
          const first = (() => { try { return imageFilesOfWork(dir, readMetadata(dir))[0] || '' } catch { return '' } })()
          return done(openPath(first ? join(dir, first) : dir))
        }
        if (what === 'tag') {
          const name = safeName(body?.name || '', 60)
          if (!name) return bad(400, '缺少 name')
          return done(openPath(join(saveRootOf(pixiv), name)))
        }
        if (what === 'root') return done(openPath(saveRootOf(pixiv)))
        if (what === 'download') {
          const root = guessRoot(home, load().config.downloadRoot)
          return done(openPath(root))
        }
        if (what === 'dir') {
          const p = String(body?.path || '').trim()
          if (!p) return bad(400, '缺少 path')
          const abs = resolve(p)
          if (!existsSync(abs)) return bad(404, '目录不存在')
          return done(openPath(abs))
        }
        if (what === 'train') {
          const p = bridgePaths(pixiv)
          try { ensureBridge(pixiv, load()) } catch { /* ignore */ }
          return done(openPath(existsSync(p.root) ? p.root : saveRootOf(pixiv)))
        }
        if (what === 'train-dataset') {
          const p = bridgePaths(pixiv)
          try { ensureBridge(pixiv, load()) } catch { /* ignore */ }
          return done(openPath(existsSync(p.dataset) ? p.dataset : p.root))
        }
        if (what === 'gen-drop') {
          const dir = String(load().config.genDropDir || '').trim()
          if (!dir) return bad(404, '还没有设置炼图反图文件夹')
          if (!existsSync(dir)) return bad(404, '炼图反图文件夹不存在')
          return done(openPath(dir))
        }
        if (what === 'allwork') return done(openPath(allworkOf(pixiv)))
        if (what === 'picks') return done(openPath(picksRootOf(pixiv)))
        /* 数据根：preferences.json / gallery.json / picks / thumbs / ugoira / 下载原图 全在这下面。
           「卸载插件前先备份」那颗按钮直接开这里，不用让用户自己去 ~/.dsh 里翻。 */
        if (what === 'data') return done(openPath(pixiv))
        return bad(400, '不认识的打开目标')
      },
    },
  }

  return {
    routes,
    // 暴露给 apply()：15 分钟的定时 tick 在 makeApi 闭包外面，拿不到这个局部函数
    queueAutoDownload,
    readPreferences,
    backfillWorkMeta,
    async handle(method, path, query, body) {
      const route = routes[path]
      if (!route) return bad(404, '没有这个接口')
      if (!route.methods.includes(method)) return bad(405, '方法不对')
      try {
        const r = await route.handler(query, body)
        return r
      } catch (e) {
        log(`API ${method} ${path} 失败：${e?.stack || e?.message || e}`)
        return bad(500, String(e?.message ?? e))
      }
    },
  }
}

function isForeignOrigin(req) {
  const origin = req.headers.origin
  if (!origin) return false
  try { return new URL(origin).host !== String(req.headers.host || '') } catch { return true }
}

function sendNode(res, r) {
  const headers = { 'content-type': r.type || 'application/json; charset=utf-8', 'cache-control': r.cache || 'no-store', ...(r.headers || {}) }
  res.writeHead(r.status || 200, headers)
  if (r.body === undefined || r.body === null) return res.end('')
  if (Buffer.isBuffer(r.body) || r.body instanceof Uint8Array) return res.end(Buffer.from(r.body))
  // 非 JSON 的纯文本/ markdown 直接原样写，别再套一层引号和 \n 转义
  if (typeof r.body === 'string' && !/json/i.test(headers['content-type'])) return res.end(r.body)
  return res.end(JSON.stringify(r.body))
}

export function apply(ctx) {

  const home = galleryHome(ctx)
  const pixiv = pixivHome(ctx)
  /* 这里原来是「读整个 200KB 文件 → 拼一行 → 整块写回」，每写一行日志就是 O(文件大小) 的同步 IO。
     下载/评分循环里一秒钟能写十几行，等于每一行都在重写 200KB。改成追加，只有超过上限时才轮转一次。 */
  let logBytes = -1
  const log = (m) => {
    try {
      const line = `[${new Date().toISOString()}] ${m}\n`
      const file = join(home, 'gallery.log')
      if (logBytes < 0) {
        try { logBytes = statSync(file).size } catch { logBytes = 0 }
      }
      appendFileSync(file, line)
      logBytes += line.length
      if (logBytes > 200_000) {
        writeText(file, readText(file).slice(-100_000))
        logBytes = 100_000
      }
    } catch { /* ignore */ }
    try { ctx.logger?.('pixiv-gallery')?.info?.(m) } catch { /* ignore */ }
  }

  /* 所有 pixiv / 更新请求统一读取刷Pixiv 的代理配置；直连与环境/系统代理仍作回退 */
  setProxyProvider(() => readJson(join(pixiv, 'config.json'), {})?.proxyUrl || '')
  /* 图片直连兜底真被用上时写一行日志（net.mjs 内部 5 分钟节流） */
  try { setDirectImageLogger((m) => log(String(m))) } catch { /* ignore */ }
  /* 激活时按配置同步开关（默认开） */
  try { setDirectImageEnabled(load().config?.imageDirect !== false) } catch { /* ignore */ }

  log(`激活：home=${home} pixiv=${pixiv}`)
  /* 安装即检查登录组件：缺 playwright-core 时后台补装，避免用户走到账密登录才报错 */
  setTimeout(() => {
    try {
      const st = loginPlaywrightStatus()
      if (st.ok) return
      log('登录组件检查：缺少 playwright-core，开始后台安装')
      installPlaywrightCore({ log }).then((r) => {
        log(r.ok ? '登录组件检查：已补齐 ' + r.dir : '登录组件检查：安装失败（可到设置页点「一键安装登录组件」）')
      })
    } catch (e) { log('登录组件检查异常：' + String(e?.message ?? e)) }
  }, 2500)
  // 作品库与下载统一住画廊家目录，不再依赖刷Pixiv 插件的 all_works；装上就把目录建好
  try {
    setGalleryHome(home)
    mkdirSync(join(home, 'Download'), { recursive: true })
    log(`作品根：${join(home, 'Download')}`)
  } catch (e) { log(`作品根初始化失败：${e?.message ?? e}`) }
  // 分页图缓存别无限长
  try { const pr = prunePageCache(home); if (pr.removed) log(`分页图缓存清理：删了 ${pr.removed} 个作品缓存，剩 ${Math.round(pr.bytes / 1048576)}MB`) } catch { /* ignore */ }
  // 独立工作区：知心画廊（配置/喜好缓存/缩略图都住这里；老安装沿用英文目录）
  try {
    const reg = ctx.get?.('workspaceRegistry')
    if (reg?.create) {
      Promise.resolve(reg.create(home, GALLERY_WORKSPACE_TITLE))
        .then(async (ws) => {
          // 旧版本建过的记录显示名可能是英文目录名：顺手改正（只动显示名，不动路径）
          try {
            if (ws && GALLERY_WORKSPACE_LEGACY.includes(ws.title) && typeof ws.setTitle === 'function') {
              await ws.setTitle(GALLERY_WORKSPACE_TITLE)
              log(`工作区显示名已更新：${ws.title} -> ${GALLERY_WORKSPACE_TITLE}`)
            }
          } catch (e) { log(`工作区显示名更新跳过：${e?.message ?? e}`) }
          log(`工作区就绪：${home}`)
        })
        .catch((e) => log(`工作区注册失败（可能已存在）：${e?.message ?? e}`))
    }
  } catch (e) { log(`工作区注册跳过：${e?.message ?? e}`) }
  let state = loadState(home)
  const stateRef = { state }
  /* 启动后延迟清理一次：已下载的作品不再保留 thumbs 缓存（十几秒的后台小活） */
  setTimeout(() => { try { pruneDownloadedThumbs() } catch { /* ignore */ } }, 9000)
  if (!existsSync(join(home, 'gallery.json'))) saveState(home, state)

  // 新用户：首次启动自动生成一份「个人偏好预设」，不用手动保存一次
  try {
    if (!Array.isArray(state.config?.presets)) state.config.presets = []
    if (!state.config.presets.length) {
      const p0 = {
        id: 'p-init', name: '我的初始预设', at: Date.now(),
        favoriteTags: (state.config.favoriteTags || []).slice(),
        runKeywords: state.config.runKeywords || '',
        runBlacklist: state.config.blacklistTags || '',
        scoreStops: state.config.scoreStops || {},
        tagStats: [], taste: null, tasteStyle: null, tasteTags: [],
      }
      state.config.presets = [p0]
      state.config.activePreset = 'p-init'
      state.config.lastPresetSwitch = Date.now()
      state = saveState(home, state)
      stateRef.state = state
      log('已为新用户生成初始个人偏好预设')
    }
  } catch (e) { log(`初始预设生成失败：${e?.message ?? e}`) }

  // 老轮次里标成 dropped 的作品补进回收站，并从作品库排除（之前只删了评分，没留墓碑）。
  try {
    const added = backfillTrash(pixiv, state)
    if (added) {
      state = saveState(home, state)
      stateRef.state = state
      log(`回收站补录 ${added} 件历史移出作品`)
    }
  } catch (e) { log(`回收站补录失败：${e?.message ?? e}`) }

  // 作品库不再创建物理标签文件夹；旧的同步逻辑保留成显式接口，不在启动时跑

  const disposers = []
  const stopTimers = []
  const reloadCtl = { reloading: false, quiesce: null, schedule: null }
  /* 下载根口径（activate 作用域版，给 makeApi 外的定时任务用）：跟设置走，空则回退画廊家目录 Download */
  const dlRootOuter = () => {
    const c = String((stateRef.state?.config || {}).downloadRoot || '').trim()
    return c ? resolve(c) : join(home, 'Download')
  }
  const api = makeApi({ ctx, log, stateRef, reloadCtl })

  // 自动读取账号偏好（按天/月间隔）；只读 Pixiv，结果写本工作区
  try {
    const autoTimer = setInterval(async () => {
      try {
        const c = stateRef.state?.config?.prefAuto
        if (!c?.enabled) return
        const interval = Math.max(1, Number(c.intervalDays) || 7) * 86400000
        if (Date.now() - Number(c.lastRead || 0) < interval) return
        await api.readPreferences?.()
        log('自动读取账号偏好完成')
      } catch (e) { log(`自动读取账号偏好失败：${e?.message ?? e}`) }
    }, 30 * 60 * 1000)
    disposers.push(() => clearInterval(autoTimer))
    stopTimers.push(() => clearInterval(autoTimer))
  } catch { /* ignore */ }

  // 作品元数据定时补全（标题 / 作者 / 标签），每次最多 40 件
  let metaIdleAt = 0
  try {
    const metaTimer = setInterval(async () => {
      try {
        const st = stateRef.state
        if (!st) return
        const list = listLibraryCached(pixiv, st, { extraRoot: dlRootOuter() })
        /* 2026-11-07 主人：这个 15 分钟的 tick 顺便把「已达自动下载门槛、还没落盘」的作品补下（每次最多 6 件，
           queueAutoDownload 自带 reloading 互斥、网络失败暂停 10 分钟）。界面备注写的就是这一次。
           放在「有没有元数据要补」的早退之前，否则库里信息一全就再也不跑了。 */
        try {
          const queued = api.queueAutoDownload(st, list)
          if (queued) log(`定时自动下载：补下 ${queued} 件`)
        } catch (e) { log('定时自动下载跳过：' + (e?.message ?? e)) }
        const ids = []
        const needMeta = (w) => !w?.title || /^\d+_\d+$/.test(String(w.title)) || !w.artist
        for (const w of list.works || []) {
          if (w.id && needMeta(w)) ids.push(String(w.id))
          if (ids.length >= 20) break
        }
        if (!ids.length) {
          // 一天最多留一条：证明定时器在跑，同时不至于把日志刷满
          if (Date.now() - metaIdleAt > 86400000) {
            metaIdleAt = Date.now()
            log('定时补全：没有需要补的作品（作品信息已完整）')
          }
          return
        }
        const filled = await api.backfillWorkMeta(st, ids)
        if (filled) { try { resetLibAll() } catch { /* ignore */ } log('定时补全作品信息 ' + filled + ' 件') }
      } catch (e) { log('定时补全作品信息失败：' + (e?.message ?? e)) }
    }, 15 * 60 * 1000)
    disposers.push(() => clearInterval(metaTimer))
    stopTimers.push(() => clearInterval(metaTimer))
  } catch { /* ignore */ }

  /* 自重载的两步：①quiesce 先停掉本插件的后台定时器，让在跑的补下载/画像先落地；
     ②2 秒后才 reconcile —— 这段时间里这次 HTTP 请求早就结束了，不会有旧请求栈被拆。
     任何失败只写日志，不往事件循环外面抛（宿主装了 fail-loud，未处理 rejection 会直接 exit(1)）。 */
  reloadCtl.quiesce = () => { for (const f of stopTimers) { try { f() } catch { /* ignore */ } } }
  reloadCtl.schedule = (hmr) => {
    // 兜底：15 秒后无论如何放开标记，免得状态卡在「重载中」让按钮变成一次性的
    const failsafe = setTimeout(() => { reloadCtl.reloading = false }, 15000)
    if (typeof failsafe?.unref === 'function') failsafe.unref()
    setTimeout(() => {
      Promise.resolve()
        .then(() => hmr.runExclusive(() => hmr.reconcileProfile()))
        .then((r) => {
          reloadCtl.reloading = false
          log(`插件自重载完成：warnings=${(r?.warnings || []).length} pending=${(r?.pending || []).length}`)
        })
        .catch((e) => { reloadCtl.reloading = false; log(`插件自重载失败：${e?.message ?? e}`) })
    }, 2000)
  }

  // ① 桌面 / Web 通用：connection.fetch 精确路由（必须在 /api 下）
  try {
    const conn = ctx.get?.('connection')
    const fetchHost = conn?.fetch
    if (fetchHost?.register) {
      for (const [path, route] of Object.entries(api.routes)) {
        try {
          const dispose = fetchHost.register({
            path: API_BASE + path,
            methods: route.methods,
            // 公开契约只有 buffered / streaming；GET/HEAD 不读取 body，buffered 同样适用。
            requestBody: 'buffered',
            fetch: async (request) => {
              try {
                const url = new URL(request.url)
                const isPost = request.method !== 'GET' && request.method !== 'HEAD'
                let body
                if (isPost) {
                  try { body = await request.json() } catch { body = {} }
                }
                const r = await api.handle(request.method, path, url.searchParams, isPost ? (body ?? {}) : undefined)
                const headers = { 'content-type': r.type || 'application/json; charset=utf-8', 'cache-control': r.cache || 'no-store', ...(r.headers || {}) }
                if (r.body === undefined || r.body === null) return new Response('', { status: r.status || 200, headers })
                if (Buffer.isBuffer(r.body) || r.body instanceof Uint8Array) {
                  return new Response(Buffer.from(r.body), { status: r.status || 200, headers })
                }
                // 纯文本 / markdown 路由（如 preference-report）原样返回，别再套 JSON 引号
                if (typeof r.body === 'string' && !/json/i.test(String(headers['content-type'] || ''))) {
                  return new Response(r.body, { status: r.status || 200, headers })
                }
                return new Response(JSON.stringify(r.body), { status: r.status || 200, headers })
              } catch (e) {
                log(`fetch 路由 ${path} 失败：${e?.stack || e?.message || e}`)
                return new Response(JSON.stringify({ ok: false, error: String(e?.message ?? e) }), {
                  status: 500, headers: { 'content-type': 'application/json; charset=utf-8' },
                })
              }
            },
          })
          disposers.push(dispose)
        } catch (e) {
          log(`注册 fetch 路由 ${path} 失败：${e?.message ?? e}`)
        }
      }
      log(`connection.fetch 路由已挂载 ${API_BASE}/*`)
    }
  } catch (e) {
    log(`connection 服务不可用：${e?.message ?? e}`)
  }

  // ② Web：传统前缀路由
  if (ctx.webServer?.register) {
    try {
      const dispose = ctx.webServer.register({
        kind: 'prefix',
        path: LEGACY_PREFIX,
        handler: async (req, res) => {
          if (isForeignOrigin(req)) { res.statusCode = 403; res.end('forbidden'); return }
          const url = new URL(req.url || '/', 'http://localhost')
          const path = url.pathname.startsWith(LEGACY_PREFIX)
            ? url.pathname.slice(LEGACY_PREFIX.length) || '/'
            : url.pathname
          const method = (req.method || 'GET').toUpperCase()
          let body
          if (method === 'POST') {
            /* 图片上传走 base64，体积比原图涨 1/3：这两条路由单独放宽，其余仍旧 1 MiB
               （以前一律 1 MiB，前端却承诺 16MB/12MB —— 图一到 750KB 就被 req.destroy()，
               前端只看到「没收到图片数据」，是「传头图老失败」的真因）。 */
            const bigPost = path === '/tipbar/upload' || path === '/bg/upload'
            const bodyCap = bigPost ? 24 * 1024 * 1024 : MAX_BODY
            body = await new Promise((resolveBody) => {
              let size = 0
              const chunks = []
              req.on('data', (c) => {
                size += c.length
                if (size > bodyCap) { resolveBody({}); req.destroy(); return }
                chunks.push(c)
              })
              req.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8')
                try { resolveBody(text ? JSON.parse(text) : {}) } catch { resolveBody({}) }
              })
              req.on('error', () => resolveBody({}))
            })
          }
          try {
            const r = await api.handle(method, path, url.searchParams, body)
            sendNode(res, r)
          } catch (e) {
            sendNode(res, { status: 500, body: { ok: false, error: String(e?.message ?? e) } })
          }
        },
      })
      disposers.push(dispose)
      log(`webServer 前缀路由已挂载 ${LEGACY_PREFIX}`)
      /* 首屏预热：进程刚起来时，/config 与 /library 的第一次调用要现场扫库（实测冷启 0.57s / 0.16s，
         热缓存 0.06s / 0.02s）。挂载后安静地把这几份缓存填好，用户点开界面时直接命中热缓存。
         必须等够 6 秒再开始：扫库是同步重活，和用户刚打开界面的请求撞上会排队，
         首屏反而比不预热更慢（实测撞车时 /config 1.3s、/library 1.0s）。 */
      const warmTimer = setTimeout(() => {
        void (async () => {
          for (const p of ['/config', '/library', '/rounds', '/status']) {
            try { await api.handle('GET', p, new URLSearchParams(), null) } catch { /* ignore */ }
          }
        })()
      }, 6000)
      try { warmTimer.unref?.() } catch { /* ignore */ }
      disposers.push(() => { try { clearTimeout(warmTimer) } catch { /* ignore */ } })
    } catch (e) {
      log(`注册 webServer 路由失败：${e?.message ?? e}`)
    }
  }

  ctx.effect?.(() => () => {
    for (const d of disposers) { try { d?.() } catch { /* ignore */ } }
  }, 'pixiv-gallery: http')

  /* ③ 插件自重载：实现在 makeApi 的 routes 里（'/reload-self'），挂到 connection.fetch 通道。
     这里不再另开 webServer exact 路由：reconcile 拆插件时会把这条路由连同它的 socket 一起拆掉，
     旧请求栈里逃出来的 rejection 会被宿主的 fail-loud 处理器直接判死（2026-11-06 那次整个 DSH 退出）。 */
}
