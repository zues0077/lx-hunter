'use strict'
/**
 * v1.15：私人音源（自定义导入）与普通源**彻底齐平**。
 *
 * 用户 2026-12-08 拍板「彻底齐平（含自动删除）」。
 *
 * 历史（v1.10.0 起）私人源有 5 项豁免：
 *   ① 不参与巡检（不重测/不累计失效/不自动禁用）
 *   ② 绝不自动删除
 *   ③ 不参与去重废弃（同内容/同名/同文件）
 *   ④ 不参与质量淘汰（平台数少的让位）
 *   ⑤ 不参与 AI 复检调度
 * v1.15 起全部移除。private 标记只用于界面显示「私人」徽章，不再带来任何裁决豁免。
 *
 * 本文件逐项断言「齐平后的行为」，并用反向对照防止断言恒真。
 */
const path = require('path')
const fs = require('fs')
const os = require('os')

const ROOT = path.resolve(__dirname, '..')
const CORE = (n) => path.join(ROOT, 'src', 'core', n)
const { Hunter, buildPatrolItems } = require(CORE('hunter'))
const { Store } = require(CORE('store'))
const { selectScope } = require(CORE('aiSchedule'))

let pass = 0
let fail = 0
const fails = []
function ok (name, cond, extra) {
  if (cond) { pass++; console.log('  PASS  ' + name) }
  else { fail++; fails.push(name + (extra ? '  :: ' + extra : '')); console.log('  FAIL  ' + name + (extra ? '  :: ' + extra : '')) }
}

function mkHunter (entries) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lxh-equal-'))
  const store = new Store(dir)
  store.db.sources = entries || {}
  const h = Object.create(Hunter.prototype)
  h.store = store
  h.emit = () => {}
  h.logs = []
  h.log = (msg) => { h.logs.push(String(msg)) }
  h.job = { running: false, cancel: false, progress: {}, step: '' }
  h._dir = dir
  return h
}

function deep (usablePlats, depth) {
  const platforms = {}
  for (const p of ['wy', 'tx', 'kw', 'kg', 'mg']) {
    platforms[p] = usablePlats.includes(p)
      ? { status: 'usable', message: '', quality: '128k' }
      : { status: 'failed', message: '取链失败' }
  }
  return { checkedAt: Date.now(), metrics: { depth: depth || 'full' }, platforms }
}

function mkE (id, ver, opts) {
  return Object.assign({
    id, name: '同名源', lxName: '同名源', scriptName: '同名源',
    scriptVersion: ver, repo: 'foo/bar', contentHash: 'hash-' + id,
    status: 'ok', usable: true, deprecated: false, deep: null
  }, opts || {})
}

async function main () {
  // ==========================================================================
  console.log('\n=== ① 巡检队列：私人源不再被排除 ===')
  // ==========================================================================
  {
    const sources = {
      priv: { id: 'priv', name: '私人源', url: '', code: 'CODE', private: true },
      pub: { id: 'pub', name: '普通源', url: 'https://x/a.js' },
      nodata: { id: 'nodata', name: '无地址无正文', url: '' }
    }
    const imported = {
      priv: { lxId: 'lx1' }, pub: { lxId: 'lx2' }, nodata: { lxId: 'lx3' }
    }
    const ids = buildPatrolItems(imported, sources, new Set(['lx1', 'lx2', 'lx3'])).map(x => x.srcId)
    ok('私人源进了巡检队列', ids.includes('priv'), ids.join(','))
    ok('普通源照常进队列', ids.includes('pub'))
    ok('无地址无正文的仍跳过（与 private 无关）', !ids.includes('nodata'))
    ok('队列数 = 2', ids.length === 2, ids.join(','))
    // 反向对照：旧实现（跳过 private）会得到 1 条
    const legacy = Object.entries(imported).filter(([k, r]) => {
      const e = sources[k]
      return e && !e.private && (e.url || (typeof e.code === 'string' && e.code))
    }).length
    ok('反向对照：旧实现只得到 1 条', legacy === 1, String(legacy))
  }

  // ==========================================================================
  console.log('\n=== ② 去重①同内容：私人源不再豁免 ===')
  // ==========================================================================
  {
    const a = mkE('priv', '1.0', { private: true, contentHash: 'SAME', deep: deep(['wy', 'tx']) })
    const b = mkE('pub', '1.0', { contentHash: 'SAME', deep: deep(['wy', 'tx']) })
    const h = mkHunter({ priv: a, pub: b })
    const res = h.dedupe()
    const priv = h.store.db.sources.priv
    const pub = h.store.db.sources.pub
    ok('同内容时必有一条被废弃（不再双双保留）', priv.deprecated || pub.deprecated,
      JSON.stringify({ priv: priv.deprecated, pub: pub.deprecated }))
    ok('dupContent 计数 ≥1', res.dupContent >= 1, JSON.stringify(res))
    cleanup(h)
  }

  // ==========================================================================
  console.log('\n=== ③ 去重②同名：私人源参与同名裁决 ===')
  // ==========================================================================
  {
    // 同名不同内容，私人源质量差（1 平台）vs 普通源（5 平台）
    const a = mkE('priv', '1.0', { private: true, deep: deep(['wy']) })
    const b = mkE('pub', '1.0', { deep: deep(['wy', 'tx', 'kw', 'kg', 'mg']) })
    const h = mkHunter({ priv: a, pub: b })
    h.dedupe()
    ok('私人源在质量对决中会被废弃（不再豁免）', h.store.db.sources.priv.deprecated === true,
      'dep=' + h.store.db.sources.priv.deprecated)
    cleanup(h)
  }

  // ==========================================================================
  console.log('\n=== ④ 质量淘汰（betterKeeper）：私人源不再豁免 ===')
  // ==========================================================================
  {
    const weak = mkE('weak', '1.0', { private: true, deep: deep(['wy']) })
    const strong = mkE('strong', '1.0', { deep: deep(['wy', 'tx', 'kw', 'kg', 'mg']) })
    const h = mkHunter({ weak, strong })
    ok('betterKeeper 选平台多的那方（不再因 private 退回可用性口径）',
      h.betterKeeper(strong, weak) === true, 'strong 应胜')
    ok('反向：平台少的私人源不会被选中', h.betterKeeper(weak, strong) === false)
    cleanup(h)
  }

  // ==========================================================================
  console.log('\n=== ⑤ AI 复检调度：私人源不再排除 ===')
  // ==========================================================================
  {
    const sources = [
      { id: 'priv', private: true, error: 'x' },
      { id: 'pub', error: 'x' },
      { id: 'dep', error: 'x', deprecated: true }
    ]
    const got = selectScope(sources, 'failed', 20, Date.now())
    ok('failed 范围含私人源', got.includes('priv'), got.join(','))
    ok('failed 范围含普通源', got.includes('pub'))
    ok('deprecated 仍被排除', !got.includes('dep'))
    const all = selectScope(sources, 'all', 20, Date.now())
    ok('all 范围含私人源', all.includes('priv'), all.join(','))
    // 反向对照：旧实现会排除 private
    const legacy = sources.filter(e => !e.deprecated && !e.private).map(e => e.id)
    ok('反向对照：旧实现只得到 1 条', legacy.length === 1, legacy.join(','))
  }

  // ==========================================================================
  console.log('\n=== ⑥ 巡检自动删除：私人源不再有豁免守卫 ===')
  // ==========================================================================
  {
    const src = fs.readFileSync(CORE('hunter.js'), 'utf8')
    ok('buildPatrolItems 不再有 e.private 跳过',
      !/if \(e\.private\) continue/.test(src))
    ok('wantDelete 不再带 !e.private 守卫',
      !/patrolAutoDeleteWanted\(cfg, streak, effNeed\) && !e\.private/.test(src))
    ok('dedupe①同内容不再排除 private',
      /const checked = all\.filter\(e => !e\.deprecated && !e\.fromServer && e\.status === 'ok' && e\.contentHash\)/.test(src))
    ok('dedupe③同文件不再排除 private',
      /if \(e\.deprecated \|\| e\.fromServer \|\| e\.contentHash \|\| e\.status === 'dead'\) continue/.test(src))
    ok('betterKeeper 不再有 !a.private 条件',
      !/if \(!a\.private && !b\.private\)/.test(src))
    ok('不再有「已跳过 N 个私人音源」日志',
      !/已跳过 \$\{privateSkipped\} 个私人音源/.test(src))
    const sched = fs.readFileSync(CORE('aiSchedule.js'), 'utf8')
    ok('aiSchedule 不再排除 private', !/e\.deprecated \|\| e\.private/.test(sched))
    const st = fs.readFileSync(CORE('store.js'), 'utf8')
    ok('store 迁移不再跳过 private',
      !/typeof e !== 'object' \|\| e\.fromServer \|\| e\.private/.test(st))
  }

  // ==========================================================================
  console.log('\n=== ⑦ 重复导入：内容没变要保留检测证据（顺手修的 bug） ===')
  // ==========================================================================
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lxh-reimport-'))
    const store = new Store(dir)
    const code = '/*! @name 测试源 */\nglobalThis.lx = { on(){}, getMusicUrl(){} };'
    const r1 = store.addPrivateSource('测试源.js', code)
    // 模拟跑完一次深检
    store.db.sources[r1.entry.id].deep = { checkedAt: 999, platforms: { wy: { status: 'usable' } } }
    store.db.sources[r1.entry.id].usable = true
    store.db.sources[r1.entry.id].lastCheck = 999
    store.db.sources[r1.entry.id].status = 'ok'
    store.saveDb()
    const r2 = store.addPrivateSource('测试源.js', code)   // 同内容重导入
    ok('内容没变：deep 证据保留', !!(r2.entry.deep && r2.entry.deep.checkedAt === 999),
      JSON.stringify(r2.entry.deep))
    ok('内容没变：usable 保留', r2.entry.usable === true)
    ok('内容没变：lastCheck 保留', r2.entry.lastCheck === 999)
    ok('内容没变：status 保留', r2.entry.status === 'ok')
    // 内容变了 → 必须重置
    const r3 = store.addPrivateSource('测试源.js', code + '\n// 改了内容')
    ok('内容变了：deep 重置', r3.entry.deep === null)
    ok('内容变了：usable 重置', r3.entry.usable === false)
    ok('内容变了：lastCheck 重置', r3.entry.lastCheck === 0)
    ok('内容变了：仍是私人标记', r3.entry.private === true)
    fs.rmSync(dir, { recursive: true, force: true })
  }

  // ==========================================================================
  console.log('\n=== ⑧ 前端文案不再声称豁免（源码断言） ===')
  // ==========================================================================
  {
    const app = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'app.js'), 'utf8')
    const html = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'index.html'), 'utf8')
    ok('徽章 tooltip 不再说「不参与去重废弃」', !/不参与去重废弃/.test(app))
    ok('徽章 tooltip 不再说「不参与健康巡检」', !/不参与健康巡检/.test(app))
    ok('导入 toast 不再说「不参与去重与巡检」', !/不参与去重与巡检/.test(app))
    ok('设置页说明已改为「同等待遇」', /私人音源与普通源同等待遇/.test(html))
    ok('导入按钮 tooltip 已改为「同等待遇」', /与普通源同等待遇（参与巡检、去重与 AI 复检）/.test(html))
  }

  console.log('\n' + (fail ? '✗' : '✓') + ' private-equal-treatment: PASS ' + pass + ' / FAIL ' + fail)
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
