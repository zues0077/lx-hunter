'use strict'
const { versionKey, cmpVersion } = require('./version')
/**
 * 音源身份键（2026-11-10）：把散落在 hunter.js / sourceUpdate.js 的同名归一化、
 * 同源仓库键、脚本声明名解析集中到一处，保证「灌入裁决」与「源更新配对」口径一致。
 *
 * 用户 21:01 拍板的三条口径依赖这些键：
 *  1) 不同名 → 直接灌入（normName 不等）
 *  2) 同名 + 同仓库 + 版本有别 → 留新删旧（repoKey 相等 + cmpVersion）
 *  3) 同名 + 不同仓库 → 按质量裁决（repoKey 不等，见 quality.js）
 */

/** 与 hunter.js 历史 normName 完全同款：小写 + 去掉标点/空白/连字符 */
function normName(s) {
  return String(s || '').toLowerCase().replace(/[\[\]【】（）()|｜:：、,，.。\s_\-·•]+/g, '')
}

/**
 * 同源键：把 repository / homepage / url 归一到 gh:owner/repo 或 host/owner/repo。
 * 拿不到返回 ''。占位/模板仓库地址不算同源证据（实测 StellarWave 的
 * `https://github.com/your-repo/StellarWave` 曾被当成真同源，差点把 v4.0.0 降级成 v3.1.1.1）。
 */
const PLACEHOLDER_REPO = /^(your[-_]?repo|your[-_]?name|yourname|your[-_]?org|example|placeholder|dummy|xxx+|todo|tbd|none|null|undefined)$/i

function repoKey(meta) {
  const raw = String((meta && (meta.repository || meta.homepage || meta.url || meta.repo)) || '').trim()
  if (!raw) return ''
  let host = '', owner = '', repo = ''

  const rawHost = raw.match(/^https?:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)/i)
  if (rawHost) {
    host = 'github.com'; owner = rawHost[1]; repo = rawHost[2]
  } else {
    try {
      const u = new URL(raw.replace(/^github:/, 'https://github.com/'))
      const seg = u.pathname.split('/').filter(Boolean)
      host = u.hostname.toLowerCase().replace(/^www\./, '')
      if (seg.length >= 2) { owner = seg[0]; repo = seg[1] }
      else return host + (seg.length ? '/' + seg.join('/').toLowerCase() : '')
    } catch (e) {
      const m = raw.match(/^([\w.-]+)\/([\w.-]+)/)
      if (!m) return ''
      host = 'github.com'; owner = m[1]; repo = m[2]
    }
  }
  owner = String(owner || '').toLowerCase()
  repo = String(repo || '').toLowerCase().replace(/\.git$/, '')
  if (!owner || !repo) return ''
  // 黑名单只留明确模板词：user / owner / repo / username 都是合法 GitHub 用户名，不能误拒
  if (PLACEHOLDER_REPO.test(owner) || PLACEHOLDER_REPO.test(repo)) return ''
  const gh = /^(github\.com|.*\.github\.com|raw\.githubusercontent\.com)$/i.test(host)
  return (gh ? 'gh:' : host + '/') + owner + '/' + repo
}

/** 名字主体：去掉版本号尾巴再归一化。作者把版本写进 @name 时仍能配上对。 */
function nameBody(s) {
  return normName(String(s || '').replace(/[vV]?\d+(?:\.\d+)+\S*/g, ' '))
}

/** 从脚本正文里读 @name（兼容多个标签写在同一行） */
function scriptName(code) {
  const m = String(code || '').match(/@name\s+([^\r\n]+)/)
  if (!m) return ''
  return m[1].trim().replace(/\s*\*\/.*$/, '').replace(/\s+@[a-zA-Z]+\s+.*$/, '').trim()
}

/** 本地候选条目 → 仓库同源键（字段口径与 sourceUpdate.candidateMeta 一致） */
function candidateRepo(e) {
  e = e || {}
  return repoKey({ repository: e.repository || e.homepage || e.repo || '', url: e.url || '' })
}

/** 服务端条目 → 仓库同源键 */
function serverRepo(s) {
  s = s || {}
  return repoKey({ repository: s.repository || s.homepage || (s.meta && (s.meta.homepage || s.meta.repository)) || '' })
}

/** 能否证明两者同源：两边都得有键且相等。缺证据一律 false（不猜）。 */
function isSameRepo(a, b) {
  const ka = repoKey(a), kb = repoKey(b)
  return !!(ka && kb && ka === kb)
}

/**
 * 剥掉名字结尾的版本号（"xxx v1.0.0" → "xxx"）。
 *
 * 正则与 crawler.js 的 `latestBaseName` **同款**，那边用于「只收最新版」过滤；
 * 这里用于灌入配对。两处必须一致，`tests/name-base-2026-11-11.test.js` 对拍锁死。
 * 之所以复制一份而不 require crawler：crawler → checker，checker 又依赖身份键，
 * 反向引用会成环。
 */
function stripVersionSuffix(name) {
  let t = String(name || '').replace(/\.js$/i, '').toLowerCase()
  // 循环剥结尾版本号：xxx-v2.3.17 / xxx_v1.8 / xxxv2.3.17 / xxx 2.3.17
  while (true) {
    const t2 = t.replace(/[\s._\-]*(?:v|ver)?\d+(?:\.\d+)+$/i, '')
    if (t2 === t) break
    t = t2
  }
  return t.replace(/[\s._\-]+$/, '')
}

/**
 * 服务端条目的「基准名」配对键：剥版本号 + 归一化符号，太短的名字不参与配对。
 *
 * 背景（2026-11-11 实测 P-1404）：作者常把版本写进 `@name`（"xxx v1.0.0"），
 * `normName()` 不剥版本号，`xxxv100 ≠ xxxv110` ⇒ 精确同名永远配不上，
 * 每次升级都在服务端新起一条、旧条还 enabled。加这一层让它们能配上。
 *
 * 顺序：先去掉结尾「（v1.0.0）」这种**括号包裹**的版本号（否则归一化会把
 * `(v1.0.0)` 拍成 `v100`，裸版本正则再也剥不掉），再剥裸版本号，最后归一符号。
 * 已知不覆盖：版本号夹在名字中间的（"xxx v1.0 便携版"）—— 这种不配对，
 * 退回「按新条目录入」，不会删错东西。
 * @returns {string} 基准名；≤2 字符（含空）返回 ''，表示「弱名不猜」
 */
function baseNameKey(name) {
  const raw = String(name || '')
  const noParen = raw.replace(/[（(]\s*(?:v|ver)?\d+(?:\.\d+)+\s*[)）]\s*$/, '')
  const k = normName(stripVersionSuffix(noParen))
  return k.length > 2 ? k : ''
}

/**
 * 从「同一个基准名的多条服务端条目」里挑出用于配对的那一条：版本号最高的。
 *
 * 场景（2026-11-11）：服务端已经并存 "xxx v1.0"、"xxx v2.0" 两条（用户手工加过、
 * 或旧版灌入留下的），本地来了 "xxx v3.0"。只能跟其中一条配对 —— 挑版本最高的那条，
 * 其余原样留着交给用户处理。全都取不到版本号时返回 null（调用方据此不配对，宁可新增）。
 */
function pickHighestVersion(list) {
  let pick = null
  for (const s of (list || [])) {
    if (!s) continue
    const key = s.version || s.name
    if (!versionKey(key)) continue
    if (!pick || cmpVersion(key, pick.version || pick.name) > 0) pick = s
  }
  return pick
}

/**
 * 弱名键（P-1432 W-A，2026-11-16）：normName 基础上再剥 emoji/Unicode 符号——
 * 识别「1010音源 vs 1010🎵音源」这类名字仅差 emoji 的疑似重复。
 * ⚠️ 只用于只读提示（similarNameHint），不参与任何自动裁决/删除——emoji 是作者
 * 区分变体的常用手段，自动合并有误删风险（normName 是全站公共口径，不改）。
 */
function weakNameKey(s) {
  return normName(s).replace(/[^\w\u4e00-\u9fff]/g, '')
}

/**
 * 本地去重的同名分组键（2026-12-09 用户拍板口径①）：同仓严格去重、跨仓各留代表。
 *  - 有同源键：repoKey + normName 组合——只有同一仓库的同名条目才聚到一组互比；
 *    不同仓库的同名脚本（可能是两个作者独立实现）各成一组，不互相淘汰。
 *  - 无同源键（repo 缺失/占位/格式无法解析）：用条目 id 单独成组，
 *    绝不把「无 repo」的条目混成一组去跨仓比较（那会退化成事实上的全局跨仓去重）。
 * 与灌入侧 sameNameVerdict 的 provenDifferent「证据不足 rename 并存」口径一致。
 */
function dedupeGroupKey(e) {
  const nm = normName(e && (e.lxName || e.scriptName || e.name))
  const rk = candidateRepo(e)
  if (rk && nm) return rk + '::' + nm
  return 'norepo:' + String((e && e.id) || '')   // 缺证据各自成组，不混成跨仓大杂烩
}

module.exports = {
  normName, repoKey, nameBody, scriptName, candidateRepo, serverRepo, isSameRepo,
  stripVersionSuffix, baseNameKey, pickHighestVersion, weakNameKey, dedupeGroupKey, PLACEHOLDER_REPO
}
