'use strict'
/**
 * v1.15：quick vs full 证据强度不对等 → 不按平台数硬判
 *
 * ============================================================================
 * 生产实测的 bug（豆包 v9.3.3 被 v8.14.0 挤掉）
 * ============================================================================
 *   v9.3.3  depth=quick  可用 2/5（wy/tx 可用，其余按设计未测）
 *   v8.14.0 depth=full   可用 5/5
 *   compareVerdict 按「可用平台数」字典序 → 2 < 5 → 判 v9.3.3 是「同名旧版本」
 *
 * 问题不是版本号解析错（cmpVersion(9.3.3, 8.14.0)=1 是对的），
 * 而是**拿还没测完的 quick 证据去跟测全的 full 证据比平台数**，新版必输。
 * 全库实测有 62 对同名条目处于这种状态。
 *
 * 口径（与用户「含糊不删、按质量留最好者」一致）：
 *   2/5 vs 5/5 不是「质量差」，是「还没测完」→ 证据不足，转 pendingDuel，
 *   由 _autoDeepPendingDuels 把 quick 方补测成 full 再裁决。
 */
const path = require('path')
const fs = require('fs')
const os = require('os')

const ROOT = path.resolve(__dirname, '..')
const CORE = (n) => path.join(ROOT, 'src', 'core', n)
const { Hunter } = require(CORE('hunter'))
const { Store } = require(CORE('store'))
const { compareVerdict } = require(CORE('quality'))

let pass = 0
let fail = 0
const fails = []
function ok (name, cond, extra) {
  if (cond) { pass++; console.log('  PASS  ' + name) }
  else { fail++; fails.push(name + (extra ? '  :: ' + extra : '')); console.log('  FAIL  ' + name + (extra ? '  :: ' + extra : '')) }
}

function mkHunter (entries) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lxh-ev-'))
  const store = new Store(dir)
  store.db.sources = entries || {}
  const h = Object.create(Hunter.prototype)
  h.store = store
  h.emit = () => {}
  h.logs = []
  h.log = (msg, mod, level) => { h.logs.push({ msg: String(msg), mod, level }) }
  h.job = { running: false, cancel: false, progress: {}, step: '' }
  h._dir = dir
  return h
}

/** quick 检测产物：只测到 n 个可用平台，其余 untested */
function quickDeep (usablePlats) {
  const platforms = {}
  for (const p of ['wy', 'tx', 'kw', 'kg', 'mg']) {
    platforms[p] = usablePlats.includes(p)
      ? { status: 'usable', message: '', quality: '128k' }
      : { status: 'untested', message: '快速模式：已确认可用即停止' }
  }
  return { checkedAt: Date.now(), depth: 'quick', metrics: { depth: 'quick' }, platforms }
}
/** full 深检产物：全部平台都测了 */
function fullDeep (usablePlats) {
  const platforms = {}
  for (const p of ['wy', 'tx', 'kw', 'kg', 'mg']) {
    platforms[p] = usablePlats.includes(p)
      ? { status: 'usable', message: '', quality: '128k' }
      : { status: 'failed', message: '取链失败' }
  }
  return { checkedAt: Date.now(), depth: 'full', metrics: { depth: 'full' }, platforms }
}

function mkE (id, ver, deep) {
  return {
    id, name: '豆包定制[聚合音源]', lxName: '豆包定制[聚合音源]', scriptName: '豆包定制[聚合音源]',
    scriptVersion: ver, repo: 'luanmuc/backend-api', contentHash: 'hash-' + id,
    status: 'ok', usable: true, deprecated: false, deep
  }
}

async function main () {
  // ==========================================================================
  console.log('\n=== ① 复现：quick 2/5 vs full 5/5 → compareVerdict 判 quick 输 ===')
  // ==========================================================================
  {
    const vNew = mkE('new', '9.3.3', quickDeep(['wy', 'tx']))
    const vOld = mkE('old', '8.14.0', fullDeep(['wy', 'tx', 'kw', 'kg', 'mg']))
    const v = compareVerdict(vNew, vOld)
    ok('compareVerdict 确实判新版输（这是 bug 的表象）', v.cmp < 0, JSON.stringify(v.by) + ' ' + v.reason)

    const h = mkHunter({ new: vNew, old: vOld })
    ok('_evidenceComparable(quick, full) = false', h._evidenceComparable(vNew, vOld) === false)
    ok('_evidenceComparable(full, full) = true', h._evidenceComparable(vOld, mkE('x', '1.0', fullDeep([]))) === true)
    // 用户 2026-12-08 拍板：quick 的平台数是抽样噪声，quick 之间也不按平台数判
    ok('_evidenceComparable(quick, quick) = false（quick 平台数是噪声）',
      h._evidenceComparable(vNew, mkE('y', '1.0', quickDeep(['wy']))) === false)
    ok('历史数据没记 depth → 放行（不一刀切误伤）',
      h._evidenceComparable({ deep: { checkedAt: 1, platforms: {} } }, { deep: { checkedAt: 2, platforms: {} } }) === true)
    cleanup(h)
  }

  // ==========================================================================
  console.log('\n=== ①b 真凶复现：v1.9(quick,3平台) 挤掉 v9.3.3(quick,2平台) ===')
  // ==========================================================================
  {
    const v19 = mkE('v19', '1.9 健壮性大版本(断路器防误伤)', quickDeep(['wy', 'tx', 'kw']))
    const v933 = mkE('v933', '9.3.3 R83 治理', quickDeep(['wy', 'tx']))
    const h = mkHunter({ v19, v933 })
    // 修复前：两边都 quick → 按平台数 3>2 → v9.3.3 输
    ok('修复前 compareVerdict 会判 v9.3.3 输', compareVerdict(v19, v933).cmp > 0)
    // 修复后：quick 之间不按平台数判
    ok('修复后判为证据不可比', h._evidenceComparable(v19, v933) === false)
    const res = h.dedupe()
    ok('v9.3.3 没被 v1.9 挤掉', h.store.db.sources.v933.deprecated === false,
      'dep=' + h.store.db.sources.v933.deprecated)
    ok('转 pendingDuel 留待深检', res.pendingDuel >= 1, JSON.stringify(res))
    cleanup(h)
  }

  // ==========================================================================
  console.log('\n=== ② dedupe：quick vs full 不硬判，转 pendingDuel ===')
  // ==========================================================================
  {
    const h = mkHunter({
      new: mkE('new', '9.3.3', quickDeep(['wy', 'tx'])),
      old: mkE('old', '8.14.0', fullDeep(['wy', 'tx', 'kw', 'kg', 'mg']))
    })
    const res = h.dedupe()
    const a = h.store.db.sources.new
    const b = h.store.db.sources.old
    ok('quick 新版没被废弃', a.deprecated === false, 'dep=' + a.deprecated)
    ok('full 老版也没被废弃（双方都留）', b.deprecated === false, 'dep=' + b.deprecated)
    ok('记成 pendingDuel 留待补测', res.pendingDuel >= 1, JSON.stringify(res))
    cleanup(h)
  }

  // ==========================================================================
  console.log('\n=== ③ 对照：full vs full 仍按质量正常裁决（没有放宽） ===')
  // ==========================================================================
  {
    const h = mkHunter({
      worse: mkE('worse', '9.3.3', fullDeep(['wy'])),
      better: mkE('better', '8.14.0', fullDeep(['wy', 'tx', 'kw', 'kg', 'mg']))
    })
    const res = h.dedupe()
    const worse = h.store.db.sources.worse
    ok('证据对等时，平台数少的仍被废（质量口径不变）', worse.deprecated === true, 'dep=' + worse.deprecated)
    ok('废弃理由写明', !!worse.dupReason, String(worse.dupReason))
    cleanup(h)
  }

  // ==========================================================================
  console.log('\n=== ④ _autoDeepPendingDuels：组内有 quick 条目就要补测 ===')
  // ==========================================================================
  {
    const h = mkHunter({
      new: mkE('new', '9.3.3', quickDeep(['wy', 'tx'])),
      old: mkE('old', '8.14.0', fullDeep(['wy', 'tx', 'kw', 'kg', 'mg']))
    })
    // 给 quick 条目正文，补测才拿得到 code
    h.store.db.sources.new.code = '/*! @name 豆包定制[聚合音源] */\nglobalThis.lx={on(){}};'
    const probed = []
    const origLog = h.log
    h.log = (msg) => { origLog(msg); if (/同名并存自动深检/.test(String(msg))) probed.push(String(msg)) }
    try { await h._autoDeepPendingDuels({}) } catch (e) { /* deepCheck 在测试环境可能失败，不影响选中断言 */ }
    ok('quick 条目进入了补测名单', probed.some(m => /豆包定制/.test(m)), JSON.stringify(probed.slice(0, 3)))
    cleanup(h)
  }

  // ==========================================================================
  console.log('\n=== ④b 全组都是 quick（没有 full 对照）→ 也要补测，不能永远卡住 ===')
  // ==========================================================================
  {
    const h = mkHunter({
      a: mkE('a', '9.3.3', quickDeep(['wy', 'tx'])),
      b: mkE('b', '1.9', quickDeep(['wy', 'tx', 'kw']))
    })
    h.store.db.sources.a.code = '/*! @name 豆包定制[聚合音源] */\nglobalThis.lx={on(){}};'
    h.store.db.sources.b.code = '/*! @name 豆包定制[聚合音源] */\nglobalThis.lx={on(){}};'
    const probed = []
    const origLog = h.log
    h.log = (msg) => { origLog(msg); if (/同名并存自动深检/.test(String(msg))) probed.push(String(msg)) }
    try { await h._autoDeepPendingDuels({}) } catch (e) { /* 同上 */ }
    ok('全 quick 组也会被补测（不会无限 pendingDuel）', probed.length >= 1, JSON.stringify(probed.slice(0, 3)))
    cleanup(h)
  }

  // ==========================================================================
  console.log('\n=== ⑤ 接线：两处去重路径都用上了证据强度判定（源码断言） ===')
  // ==========================================================================
  {
    const src = fs.readFileSync(CORE('hunter.js'), 'utf8')
    ok('dedupe ② 用了 _evidenceComparable',
      /_deepIncomplete\(e\) \|\| !this\._evidenceComparable\(cur, e\)/.test(src))
    ok('runCheck 即时去重用了 _evidenceComparable',
      /_deepIncomplete\(e\) \|\| !this\._evidenceComparable\(prev\.entry, e\)/.test(src))
    ok('_autoDeepPendingDuels 会把 quick 条目纳入补测',
      /hasQuick && depthOf\(e\) === 'quick'/.test(src))
  }

  console.log('\n' + (fail ? '✗' : '✓') + ' quick-vs-full-evidence: PASS ' + pass + ' / FAIL ' + fail)
  if (fail) {
    console.log('\n失败项：')
    for (const f of fails) console.log('  - ' + f)
    process.exit(1)
  }
  process.exit(0)
}

function cleanup (h) {
  try { fs.rmSync(h._dir, { recursive: true, force: true }) } catch (e) {}
}

main().catch(e => { console.error('测试异常:', e); process.exit(1) })
