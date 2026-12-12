/* 标签别名：P 站的标签绝大多数是日文，用户填的目标标签/必中标签常写中文。
   以前 fastrun 直接 `allNames.includes('萝莉')` → 永远不中（只能靠兜底回捞）。
   这里给一张小而准的对照表：同一组里的任意一个名字命中，就算这个标签命中。

   踩过的坑（2026-12-12）：一开始用双向子串匹配，`hololive` 里正好含 `loli`，
   于是两件 HololiveEN 的作品被判成「命中萝莉」。现在英文别名只认整词，绝不裸子串。 */

const GROUPS = [
  ['loli', ['ロリ', 'ろり', 'loli', '萝莉', '幼女', 'ロリータ', 'らぶりー', '小柄']],
  ['whitetights', ['白タイツ', 'white tights', '白丝', '白絲', '白色タイツ', '白ストッキング', '白ニーソ']],
  ['blacktights', ['黒タイツ', 'black tights', '黑丝', '黑絲', '黒ストッキング', '黒ニーソ']],
  ['tights', ['タイツ', 'ストッキング', 'ニーソ', 'パンスト', 'thighhighs', 'pantyhose', 'stockings', 'tights', '裤袜', '丝袜']],
  ['panty', ['ぱんつ', 'パンツ', 'panties', 'panty', '内裤', '胖次', '縞パン', 'ショーツ']],
  ['footsole', ['足裏', '足底', 'foot soles', 'foot sole', 'soles', 'sole', '足指']],
  ['tightssole', ['タイツ足裏', 'soles in black pantyhose', 'black pantyhose', 'tights soles']],
  ['barefoot', ['裸足', 'barefoot', '裸脚']],
  ['creampie', ['中出し', 'creampie', '内射', '膣内射精']],
  ['tentacle', ['触手', 'tentacle', 'tentacles']],
  ['bondage', ['拘束', 'bondage', '捆绑', '緊縛']],
  ['hypnosis', ['催眠', 'hypnosis', '催眠術']],
  ['flat', ['ちっぱい', '貧乳', 'ぺったん', '贫乳', '微乳']],
  ['big', ['巨乳', '爆乳', 'おっぱい', 'big breasts']],
  ['twintail', ['ツインテール', 'twintails', '双马尾', '双馬尾']],
  ['swimsuit', ['水着', 'swimsuit', '泳装', '泳衣']],
  ['uniform', ['制服', 'uniform', 'セーラー服', 'sailor uniform']],
  ['glasses', ['眼鏡', 'megane', 'glasses', '眼镜']],
  ['bluearchive', ['ブルーアーカイブ', 'ブルアカ', 'blue archive', 'bluearchive', '碧蓝档案']],
  ['azurlane', ['アズールレーン', 'アズレン', 'azur lane', '碧蓝航线']],
  ['touhou', ['東方', '東方project', 'touhou']],
  ['zzz', ['ゼンレスゾーンゼロ', 'ゼンゼロ', '绝区零', 'zenless zone zero']],
  ['genshin', ['原神', 'genshin impact', 'genshinimpact']],
  ['hololive', ['ホロライブ', 'hololive']],
  ['gochiusa', ['ご注文はうさぎですか', 'ごちうさ', 'gochiusa', '点兔']],
  ['princessconnect', ['プリンセスコネクト', 'プリコネ', 'princess connect', '公主连结', '公主链接']],
]

export function tagNorm(s) {
  return String(s == null ? '' : s).toLowerCase()
    .replace(/[\s_\-・·,，.。()（）[\]【】"'’“”！!?？~～]/g, '')
}

/* 纯 ASCII 的别名只认整词：`loli` 绝不能从 `hololive` 里被翻出来 */
const isAscii = (s) => /^[\x20-\x7e]+$/.test(s)
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const ALL = new Set()
const INDEX = new Map()
for (const [, list] of GROUPS) {
  const norms = list.map(tagNorm).filter(Boolean)
  const set = new Set(norms)
  for (const n of norms) { INDEX.set(n, set); ALL.add(n) }
}

/** 把一个标签展开成「同义集合」；没有别名时返回只含它自己的集合 */
export function tagAliasSet(tag) {
  const n = tagNorm(tag)
  if (!n) return new Set()
  const hit = INDEX.get(n)
  if (hit) return hit
  /* 用户可能写复合词：只在「日文/中文」上做模糊，英文一律不做（`loli` ⊂ `hololive` 的坑） */
  if (!isAscii(n)) {
    for (const [k, set] of INDEX) {
      if (isAscii(k)) continue
      if (n.includes(k) || k.includes(n)) return set
    }
  }
  return new Set([n])
}

/** 这件作品的标签里，有没有命中用户写的这个标签（含别名） */
export function tagMatch(workNames, tag) {
  const set = tagAliasSet(tag)
  if (!set.size) return false
  for (const raw of workNames || []) {
    const t = tagNorm(raw)
    if (!t || t === '[objectobject]') continue
    /* 收藏量标签是复合词：white tights 100users入り → whitetights100users入り，剥掉后缀再比 */
    const base = t.replace(/\d+users入り$/, '')
    if (set.has(t) || (base && set.has(base))) return true
    for (const a of set) {
      if (!a || a === t) continue
      /* 英文一律不做裸子串：hololive 里含 loli，会误命中（2026-12-12 的现场） */
      if (isAscii(a)) continue
      /* 日文/中文：包含即算（「白タイツ大量発生」要能认出「白タイツ」） */
      if (a.length >= 2 && t.includes(a)) return true
    }
  }
  return false
}

/** 给界面用的「同义表」快照：{ 主词: [别名...] }，含每一组里的每个词 */
export const TAG_ALIAS = (() => {
  const out = {}
  for (const [k, set] of INDEX) out[k] = [...set].filter((x) => x && x !== k)
  return out
})()
