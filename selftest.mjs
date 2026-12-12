/**
 * 预设自检：node selftest.mjs
 * 每次改预设相关的逻辑（新建 / 另存 / 改名 / 导入 / 删除 / 迁移）都跑一遍。
 * 任何一条 ✗ 都说明界面上会出现"按钮变灰""预设被当成内置""默认值被写回"之类的问题。
 */
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { loadState } from './lib/gallery.mjs'
import { allPresets, savePreset, deletePreset, activePreset, PRESET_BUILTIN } from './lib/presets.mjs'
import { candidatePoolTarget, interleaveCandidateGroups, isBatchContinuation, runFastRound } from './lib/fastrun.mjs'

let bad = 0
const ok = (cond, msg) => {
  if (cond) console.log('  ✓ ' + msg)
  else { bad += 1; console.log('  ✗ ' + msg) }
}

console.log('[1] 另存内置预设：副本不能继承 builtin')
{
  const st = { config: { runPresets: [], runPresetActive: '溺爱模式' } }
  const draft = allPresets(st).find((p) => p.name === '溺爱模式')
  ok(Boolean(draft && draft.builtin === true), '内置「溺爱模式」本身 builtin=true')
  const r = savePreset(st, { ...draft, name: '溺爱模式 (1)' })
  const copy = r.presets.find((p) => p.name === '溺爱模式 (1)')
  ok(Boolean(copy), '副本进了 runPresets')
  ok(copy && copy.builtin === false, '副本 builtin=false（改名/备注/个性化/导出/删除才不会变灰）')
}

console.log('[2] 导入外部 JSON（里面写着 builtin:true）：也要落成普通预设')
{
  const r = savePreset({ config: { runPresets: [] } }, { name: '别人的预设', builtin: true, source: 'all' })
  ok(r.presets.find((p) => p.name === '别人的预设')?.builtin === false, '外部预设 builtin=false')
}

console.log('[3] 内置预设永远是内置')
{
  const list = allPresets({ config: {} })
  const b = list.filter((p) => p.builtin)
  /* 内置数量会随版本增长（1.9.0 加了两个壁纸精挑），写死 5 只会变成噪音。
     这里只断言「内置一个都没丢」+「名字不重复」。 */
  ok(b.length >= 5, '内置预设都在（实际 ' + b.length + ' 个）')
  ok(new Set(b.map((p) => p.name)).size === b.length, '内置预设名字不重复')
  ok(b.every((p) => !/\(\d+\)$/.test(p.name)), '内置名字都不带 (n) 副本后缀')
}

console.log('[4] 磁盘老数据（带 builtin:true）经 loadState 必须洗成 false')
{
  const dir = mkdtempSync(join(tmpdir(), 'pg-selftest-'))
  try {
    writeFileSync(join(dir, 'gallery.json'), JSON.stringify({
      config: { defaultsRev: 2, runPresets: [{ name: '老副本', builtin: true, source: 'all' }] },
      works: [], rounds: [],
    }))
    const st = loadState(dir)
    ok(st.config.runPresets.every((p) => p.builtin === false), 'loadState 洗掉继承来的 builtin')
    ok(Number(st.config.trashDays) === 2, 'trashDays 默认 2（实际 ' + st.config.trashDays + '）')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

console.log('[5] 删除副本不影响内置')
{
  const before = allPresets({ config: {} }).filter((p) => p.builtin).length
  const st = { config: { runPresets: [{ name: '某个副本', source: 'all' }], runPresetActive: '某个副本' } }
  const r = deletePreset(st, '某个副本')
  const after = allPresets({ config: { runPresets: r.presets } }).filter((p) => p.builtin).length
  ok(after === before, '删完内置数量不变（' + before + ' → ' + after + '）')
  ok(r.presets.length === 0, '副本已删干净')
}

console.log('[6] 删掉当前选中的预设：必须回落到内置，不能留下幽灵')
{
  const r = deletePreset({ config: { runPresets: [{ name: '某副本', source: 'all' }], runPresetActive: '某副本' } }, '某副本')
  ok(r.activePreset === PRESET_BUILTIN[0].name, 'deletePreset 回落到第一个内置（实际 ' + r.activePreset + '）')
  const ghost = activePreset({ config: { runPresets: [], runPresetActive: '已删除的', runPresetDraft: { name: '已删除的', source: 'all' } } })
  ok(ghost.builtin === true, '幽灵 draft 不再被当成当前选中（实际 ' + ghost.name + '）')
}

console.log('[7] 多轮候选池：首轮按剩余轮数一次备齐')
{
  ok(candidatePoolTarget(4, 3) === 84, '4 张 × 7 候选 × 3 轮 = 84')
  ok(candidatePoolTarget(4, 0) === 28, '缺失/无效剩余轮数按 1 轮处理')
  ok(candidatePoolTarget(99, 99) === 2240, '目标 16、轮数 20 的上限生效')
}

console.log('[8] 视觉遍历：所有组第 1 件，再遍历各组第 2 件')
{
  const input = Array.from({ length: 16 }, (_, i) => i + 1)
  const expected = [1, 8, 15, 2, 9, 16, 3, 10, 4, 11, 5, 12, 6, 13, 7, 14]
  ok(JSON.stringify(interleaveCandidateGroups(input)) === JSON.stringify(expected), '7 件一组且末组不足时也保持交错顺序')
  ok(JSON.stringify(input) === JSON.stringify(Array.from({ length: 16 }, (_, i) => i + 1)), '交错排序不修改原候选数组')
  ok(JSON.stringify(interleaveCandidateGroups([1, 2, 3, 4, 5, 6, 7], 3)) === JSON.stringify([1, 4, 7, 2, 5, 3, 6]), '自定义组大小仍按层遍历')
}

console.log('[9] 多轮续跑：首轮之后禁止重新搜索和补详情')
{
  ok(isBatchContinuation(null) === false, '单轮不受整批续跑规则影响')
  ok(isBatchContinuation({ rounds: 3, roundsLeft: 3 }) === false, '首轮允许集中收齐整批候选')
  ok(isBatchContinuation({ rounds: 3, roundsLeft: 2 }) === true, '第二轮即使池子不足也只复用，不再补抓')
  ok(isBatchContinuation({ rounds: 3 }) === false, '老调用没传 roundsLeft 时仍按首轮兼容')
}

console.log('[10] 离线续跑：复用不足候选池时也不发搜索或详情请求')
{
  const dir = mkdtempSync(join(tmpdir(), 'pg-fast-selftest-'))
  const home = join(dir, 'gallery')
  const pixiv = join(dir, 'pixiv')
  mkdirSync(home, { recursive: true })
  mkdirSync(pixiv, { recursive: true })
  writeFileSync(join(home, 'gallery.json'), JSON.stringify({ config: {}, works: [], rounds: [] }))
  const pool = Array.from({ length: 4 }, (_, i) => ({
    id: String(900000 + i), kind: 'illust', ugoira: false, title: '续跑测试 ' + i,
    artist: '测试作者', artistId: '7', url: '', tags: [{ name: 'original', translated: '' }],
    rating: 'all', xRestrict: 0, pages: 1, bookmarks: 100 + i, views: 1000, likes: 100, comments: 0,
    createDate: new Date().toISOString(), hitTags: [], prefHits: [], ai: false,
    fromFollowed: false, bookmarked: false, liked: false, fromList: false,
  }))
  const logs = []
  try {
    const r = await runFastRound({
      home, pixiv, dryRun: true, log: (s) => logs.push(String(s)),
      preset: { name: '续跑测试', cards: 2, source: 'none', strictness: 'quantity', ratingMode: 'all', freshDays: 0 },
      batch: { remaining: 50, usedIds: new Set(), pool, rounds: 3, roundsLeft: 2 },
    })
    ok(r.dryRun === true && r.staged === 2 && r.fetched === 0, '第二轮从 4 件旧池选出 2 件，新详情为 0')
    ok(logs.some((s) => s.includes('后续轮零新抓')) && !logs.some((s) => s.startsWith('搜索「')), '日志确认后续轮零新抓，且没有搜索记录')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

console.log('[11] 进度条：中间轮不谎报 100%，视觉阶段按已看数量推进')
{
  const source = readFileSync(new URL('./client.js', import.meta.url), 'utf8')
  const begin = source.indexOf('const runProgressPct =')
  const end = source.indexOf('\nfunction GalleryPinRow', begin)
  ok(begin >= 0 && end > begin, '能定位前端实际进度函数')
  if (begin >= 0 && end > begin) {
    const { runProgressPct, runDisplayPct } = new Function(source.slice(begin, end) + '\nreturn { runProgressPct, runDisplayPct }')()
    const done = (i, n) => ({ phase: 'done', batch: { i, n } })
    ok(Math.round(runDisplayPct(done(1, 3))) === 33 && Math.round(runDisplayPct(done(2, 3))) === 67, '三轮批次前两轮分别约 33% / 67%')
    ok(runDisplayPct(done(3, 3)) === 100, '只有最后一轮完成才到 100%')
    ok(runDisplayPct({ phase: 'run', stage: 'picked', target: 16, batch: { i: 4, n: 4 } }) < 100, '最后一轮收尾中仍不足 100%')
    const half = { phase: 'run', stage: 'vision', target: 16, visionPool: 40, visionChecked: 20, batch: { i: 2, n: 4 } }
    ok(runProgressPct(half) === 75 && runDisplayPct(half) === 43.75, '视觉已看 20/40 时，本轮 75%、整批 43.75%')
    ok(runProgressPct({ phase: 'run', stage: 'preflight', target: 16, batch: { i: 2, n: 4 } }) === 3, '轮间预检 / 退避等待：本轮只给 3%，不冒用上一轮进度')
  }
}

console.log('[12] 网络路由：刷Pixiv 配置代理进入统一请求链')
{
  const { proxyCandidates, setProxyProvider } = await import('./lib/net.mjs')
  try {
    setProxyProvider(() => '127.0.0.1:7892/')
    const routes = await proxyCandidates({ force: true })
    ok(routes[0] === '' && routes.includes('http://127.0.0.1:7892'), '保留直连回退，并规范化后加入配置代理')
    ok(new Set(routes).size === routes.length, '直连、配置代理和系统代理不重复入队')
  } finally {
    setProxyProvider(null)
    await proxyCandidates({ force: true })
  }
}

console.log('[13] 跑多轮分轮补差：未检候选（rest）跨轮结转，续跑轮零新抓时也原样交回')
{
  const dir = mkdtempSync(join(tmpdir(), 'pg-fast-rest-'))
  const home = join(dir, 'gallery')
  const pixiv = join(dir, 'pixiv')
  mkdirSync(home, { recursive: true })
  mkdirSync(pixiv, { recursive: true })
  writeFileSync(join(home, 'gallery.json'), JSON.stringify({ config: {}, works: [], rounds: [] }))
  const mk = (i, fromList) => ({
    id: String(910000 + i), kind: 'illust', ugoira: false, title: '结转测试 ' + i,
    artist: '测试作者', artistId: '7', url: '', tags: [{ name: 'original', translated: '' }],
    rating: 'all', xRestrict: 0, pages: 1, bookmarks: 100 + i, views: 1000, likes: 100, comments: 0,
    createDate: new Date().toISOString(), hitTags: [], prefHits: [], ai: false,
    fromFollowed: false, bookmarked: false, liked: false, fromList,
  })
  const pool = Array.from({ length: 4 }, (_, i) => mk(i, false))
  const rest = Array.from({ length: 3 }, (_, i) => mk(10 + i, true))
  const logs = []
  try {
    const r = await runFastRound({
      home, pixiv, dryRun: true, log: (s) => logs.push(String(s)),
      preset: { name: '结转测试', cards: 2, source: 'none', strictness: 'quantity', ratingMode: 'all', freshDays: 0 },
      batch: { remaining: 0, usedIds: new Set(), pool, rest, rounds: 3, roundsLeft: 2 },
    })
    ok(r.dryRun === true && r.staged === 2 && r.fetched === 0, '额度用完的续跑轮：从 4 件旧池选 2 件，零详情请求')
    ok(Array.isArray(r.rest) && r.rest.length === 3 && r.rest.every((x) => x && x.id), '3 件未检候选原样交回 rest（下一轮接着补）')
    ok(logs.some((s) => s.includes('后续轮不重新搜索')) && logs.some((s) => s.includes('后续轮零新抓')) && !logs.some((s) => s.startsWith('搜索「')), '日志：不重新搜索、零新抓，且没有搜索记录')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

console.log(bad ? '\n失败 ' + bad + ' 项' : '\n全部通过')
process.exit(bad ? 1 : 0)
