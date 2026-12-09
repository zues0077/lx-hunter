'use strict'
/**
 * 2026-12-09 三口径去重重构回归：
 *  ① 同仓严格去重、跨仓同名各留代表（dedupeGroupKey 含仓库键）
 *  ② 同名裁决分层：证据对等才比 → 平台数否决 → 版本优先 → tiebreak
 *  ③ 全灭复活：有活的同名跨-hash keeper 接手则不复活，keeper 死/断链仍复活守 8197
 */
const path = require('path')
const fs = require('fs')
const os = require('os')
const ROOT = path.resolve(__dirname, '..')
const { Hunter } = require(path.join(ROOT, 'src', 'core', 'hunter'))
const { Store } = require(path.join(ROOT, 'src', 'core', 'store'))
const { dedupeGroupKey } = require(path.join(ROOT, 'src', 'core', 'identity'))

let pass = 0, fail = 0
function ok (name, cond, extra) {
  if (cond) { pass++; console.log('  PASS  ' + name) }
  else { fail++; console.log('  FAIL  ' + name + (extra != null ? '  :: ' + extra : '')) }
}
function mkHunter (entries) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lxh-3k-'))
  const store = new Store(dir)
  store.db.sources = entries || {}
  const h = Object.create(Hunter.prototype)
  h.store = store; h.emit = () => {}; h.logs = []
  h.log = (msg, mod, level) => { h.logs.push({ msg: String(msg), mod, level }) }
  h.job = { running: false, cancel: false }
  return h
}
function fullDeep (ups, p50) {
  const pl = {}
  for (const p of ['wy', 'tx', 'kw', 'kg', 'mg']) pl[p] = ups.includes(p)
    ? { status: 'usable', verified: true, quality: '128k' } : { status: 'failed', message: 'fail' }
  return { checkedAt: Date.now(), depth: 'full', metrics: { depth: 'full', samples: 2, p50LatencyMs: p50 || 100 }, platforms: pl }
}
function quickDeep (ups) {
  const pl = {}
  for (const p of ['wy', 'tx', 'kw', 'kg', 'mg']) pl[p] = ups.includes(p)
    ? { status: 'usable', message: '' } : { status: 'untested', message: 'quick' }
  return { checkedAt: Date.now(), depth: 'quick', metrics: { depth: 'quick' }, platforms: pl }
}
function mkE (o) {
  return Object.assign({
    id: o.id, name: o.name || '星海音乐源', lxName: o.name || '星海音乐源', scriptName: o.name || '星海音乐源',
    scriptVersion: o.ver, repository: o.repo || '', repo: o.repo || '', contentHash: o.hash || ('H-' + o.id),
    status: 'ok', usable: o.usable === undefined ? true : o.usable,
    deprecated: !!o.deprecated, dupOf: o.dupOf != null ? o.dupOf : null, dupReason: o.dupReason || '',
    deep: o.deep || null
  }, o.extra || {})
}
const dep = e => !!(e && e.deprecated)

function main () {
  // ===== 口径① dedupeGroupKey =====
  ok('①跨仓同名不同组', dedupeGroupKey(mkE({ id: 'a', repo: 'guoyue2010/lxmusic', ver: 'v3.2.19' })) !== dedupeGroupKey(mkE({ id: 'b', repo: 'Macrohard0001/lx-ikun-music-sources', ver: 'v2.2.7' })))
  ok('①同仓同名同组', dedupeGroupKey(mkE({ id: 'a', repo: 'guoyue2010/lxmusic', ver: 'v3.2.19' })) === dedupeGroupKey(mkE({ id: 'b', repo: 'guoyue2010/lxmusic', ver: 'v3.2.22' })))
  ok('①无repo各自成组(不混大杂烩)', dedupeGroupKey(mkE({ id: 'a', repo: '', ver: 'v1' })) !== dedupeGroupKey(mkE({ id: 'b', repo: '', ver: 'v1' })))

  // 端到端：跨仓同名不互杀
  {
    const es = {}
    const a = mkE({ id: 'a', repo: 'guoyue2010/lxmusic', ver: 'v3.2.19', deep: fullDeep(['wy', 'kw'], 100) })
    const b = mkE({ id: 'b', repo: 'Macrohard0001/lx-ikun-music-sources', ver: 'v2.2.7', deep: fullDeep(['wy', 'tx', 'kw'], 100) })
    es[a.id] = a; es[b.id] = b
    const h = mkHunter(es)
    h.dedupe()
    ok('①端到端：跨仓同名都保留(低版平台多也不吞高版)', !dep(a) && !dep(b), 'a=' + dep(a) + ' b=' + dep(b))
  }

  // ===== 口径② 分层比较器 =====
  {
    const h = mkHunter()
    // 同仓、都 full、平台差≤1、版本高者胜
    const lo = mkE({ id: 'lo', repo: 'r/x', ver: 'v3.2.19', deep: fullDeep(['wy', 'kw'], 100) })
    const hi = mkE({ id: 'hi', repo: 'r/x', ver: 'v3.2.22', deep: fullDeep(['wy', 'kw'], 500) })
    ok('②证据对等+平台打平→版本高者胜(不被p50压)', h.compareDedupeSameName(hi, lo) === true && h.compareDedupeSameName(lo, hi) === false)
    // 平台明显少(差≥2)→否决，即使版本高
    const many = mkE({ id: 'many', repo: 'r/x', ver: 'v1.0', deep: fullDeep(['wy', 'tx', 'kw', 'kg'], 100) })
    const few = mkE({ id: 'few', repo: 'r/x', ver: 'v9.9', deep: fullDeep(['wy'], 100) })
    ok('②平台明显少(4 vs1)→版本高者也输(平台否决票)', h.compareDedupeSameName(few, many) === false)
    // 0 平台否决
    const dead = mkE({ id: 'dead', repo: 'r/x', ver: 'v9.9', deep: fullDeep([], 100) })
    const alive = mkE({ id: 'alive', repo: 'r/x', ver: 'v1.0', deep: fullDeep(['wy'], 100) })
    ok('②0平台→留可播方', h.compareDedupeSameName(dead, alive) === false)
    // quick/full 不可比 → null
    const q = mkE({ id: 'q', repo: 'r/x', ver: 'v9.9', deep: quickDeep(['wy']) })
    const f = mkE({ id: 'f', repo: 'r/x', ver: 'v1.0', deep: fullDeep(['wy', 'kw'], 100) })
    ok('②quick/full不可比→null(走pendingDuel,豆包红线)', h.compareDedupeSameName(q, f) === null)
    // 没深检 → null（先测后判，doujs 红线）
    const untested = mkE({ id: 'u', repo: 'r/x', ver: 'v9.9', deep: null })
    ok('②未深检→null(先测后判,doujs红线)', h.compareDedupeSameName(untested, f) === null)
  }

  // ===== 口径③ keeper 门禁 =====
  {
    const h = mkHunter()
    const keeper = mkE({ id: 'K', repo: 'r/x', ver: 'v9.9', hash: 'HK', deprecated: false, usable: true, deep: fullDeep(['wy', 'kw']) })
    // 同 hash 组 HA 全废，理由都是同名旧版本，dupOf 都指向 K（干净接手）
    const a1 = mkE({ id: 'a1', repo: 'r/x', ver: 'v3.2.19', hash: 'HA', deprecated: true, dupOf: 'K', dupReason: '同名旧版本', usable: false, deep: fullDeep(['wy', 'kw']) })
    const a2 = mkE({ id: 'a2', repo: 'r/x', ver: 'v3.2.19', hash: 'HA', deprecated: true, dupOf: 'K', dupReason: '同名旧版本（已有更新版本）', usable: false, deep: fullDeep(['wy', 'kw']) })
    const arr = [keeper, a1, a2]
    const byId = {}; for (const e of arr) byId[e.id] = e
    const res = h._dedupeInvariants(arr)
    ok('③有活同名keeper接手→不复活(revived=0)', res.revived === 0, 'revived=' + res.revived)
    ok('③被废条目保持废弃', dep(a1) && dep(a2))
  }
  {
    // keeper 死 → 仍复活（8197 安全网）
    const h = mkHunter()
    const deadK = mkE({ id: 'DK', repo: 'r/x', ver: 'v9.9', hash: 'HDK', deprecated: true, usable: false, dupOf: 'ghost', dupReason: '同内容重复' })
    const b1 = mkE({ id: 'b1', repo: 'r/x', ver: 'v3.2.19', hash: 'HB', deprecated: true, dupOf: 'DK', dupReason: '同名旧版本', usable: false, deep: fullDeep(['wy', 'kw']) })
    const b2 = mkE({ id: 'b2', repo: 'r/x', ver: 'v3.2.19', hash: 'HB', deprecated: true, dupOf: 'DK', dupReason: '同名旧版本', usable: false, deep: fullDeep(['wy']) })
    const res = h._dedupeInvariants([deadK, b1, b2])
    ok('③keeper死→仍复活(revived≥1)', res.revived >= 1, 'revived=' + res.revived)
    ok('③复活后组内恰好1条活跃', [b1, b2].filter(e => !dep(e)).length === 1)
  }
  {
    // 纯同内容全灭组（无同名旧版本理由）→ 必复活（8197 红线）
    const h = mkHunter()
    const c1 = mkE({ id: 'c1', repo: 'r/x', ver: 'v1', hash: 'HC', deprecated: true, dupOf: 'c2', dupReason: '同内容重复', usable: false, deep: fullDeep(['wy']) })
    const c2 = mkE({ id: 'c2', repo: 'r/x', ver: 'v1', hash: 'HC', deprecated: true, dupOf: 'c1', dupReason: '同内容重复', usable: false, deep: fullDeep(['wy']) })
    const res = h._dedupeInvariants([c1, c2])
    ok('③纯同内容全灭→必复活(8197红线)', res.revived === 1 && [c1, c2].filter(e => !dep(e)).length === 1, 'revived=' + res.revived)
  }

  console.log(`\nPASS ${pass} / FAIL ${fail}`)
  process.exit(fail ? 1 : 0)
}
main().catch(e => { console.error(e); process.exit(1) })
