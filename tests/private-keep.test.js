'use strict'
/**
 * v1.15.1：私人音源「保留」开关。
 *
 * 用户口径：「不设置保留的就和普通源一样，设置保留的就不会删除」。
 *  - 没设（缺省/false）= 与普通源完全一样，连续失效达阈值会被巡检自动删除；
 *  - 设了 true = 巡检失效只禁用、绝不自动删除；
 *  - 其它待遇（重测 / 失效累计 / 去重 / AI 复检）不受影响；
 *  - 重导入（哪怕内容变了）也不丢保留设置。
 */
const path = require('path')
const fs = require('fs')
const os = require('os')

const ROOT = path.resolve(__dirname, '..')
const CORE = (n) => path.join(ROOT, 'src', 'core', n)
const { Store } = require(CORE('store'))
const { Hunter } = require(CORE('hunter'))
const checker = require(CORE('checker'))

let pass = 0
let fail = 0
const fails = []
function ok (name, cond, extra) {
  if (cond) { pass++; console.log('  PASS  ' + name) }
  else { fail++; fails.push(name + (extra ? '  :: ' + extra : '')); console.log('  FAIL  ' + name + (extra ? '  :: ' + extra : '')) }
}

function mkDir () { return fs.mkdtempSync(path.join(os.tmpdir(), 'lxh-keep-')) }

function makeHunter (store) {
  // 桩掉检测链：全部判失效（deadDomain），这样巡检必走判死分支
  checker.checkBasic = async (e) => { e.status = 'ok'; e.suspected = true; return { code: e.code || 'CODE' } }
  checker.deepCheck = async () => ({
    loadable: true, cancelled: false, loadError: null, deadDomain: true,
    platforms: { wy: { status: 'failed', message: '接口域名已失效（公共 DNS 确认不存在）' } },
    usable: 0, hash: 'h', checkedAt: Date.now()
  })
  delete require.cache[require.resolve(CORE('hunter'))]
  const H = require(CORE('hunter')).Hunter
  const h = new H(store, () => {})
  h._lastThrottledSave = 0
  return h
}

async function runPatrolCase (keep) {
  const dir = mkDir()
  const store = new Store(dir)
  store.config = Object.assign({}, store.config, {
    patrolAutoDelete: true, patrolDeleteAfter: 1, patrolAutoDisable: true, serverDeleteIntervalMs: 5
  })
  const id = 'private::测试源'
  store.imported[id] = { lxId: 'lx1', name: '测试源', patrolFailStreak: 5 }
  const e = {
    id, name: '测试源', url: '', code: 'CODE', private: true,
    status: 'ok', suspected: true, usable: false
  }
  if (keep) e.keep = true
  store.db.sources[id] = e
  store.saveImported(); store.saveDb()

  const removed = [], disabled = []
  const adapter = {
    list: async () => [{ id: 'lx1', owner: 'open' }],
    remove: async (a, id) => { removed.push(id); return { success: true } },
    setPlatforms: async (a, id) => { disabled.push(id); return { success: true } },
    toggle: async () => ({ success: true })
  }
  const h = makeHunter(store)
  h._active = () => ({ adapter, acct: { id: 'p1', name: 't' } })
  const res = await h.runPatrol()
  const out = {
    removed: removed.includes('lx1'),
    disabled: disabled.includes('lx1'),
    stillInDb: !!store.db.sources[id],
    res
  }
  fs.rmSync(dir, { recursive: true, force: true })
  return out
}

async function main () {
  // ==========================================================================
  console.log('\n=== ① setKeep：设置 / 取消 / 边界 ===')
  // ==========================================================================
  {
    const dir = mkDir()
    const store = new Store(dir)
    const code = '/*! @name 测试源 */\nglobalThis.lx={on(){}};'
    const r = store.addPrivateSource('测试源.js', code)
    const id = r.entry.id
    ok('默认没有 keep（与普通源一样）', !store.db.sources[id].keep)
    const a = store.setKeep(id, true)
    ok('setKeep(true) 返回 ok', a.ok === true && a.keep === true)
    ok('db 里写入 keep=true', store.db.sources[id].keep === true)
    ok('持久化后仍在', (() => {
      const s2 = new Store(dir)
      return s2.db.sources[id].keep === true
    })())
    const b = store.setKeep(id, false)
    ok('setKeep(false) 清除 keep', b.ok === true && !store.db.sources[id].keep)
    ok('持久化后 keep 已清除', (() => {
      const s2 = new Store(dir)
      return !s2.db.sources[id].keep
    })())
    let threw = false
    try { store.setKeep('not-exist', true) } catch (e) { threw = true }
    ok('不存在的 id 抛错', threw)
    threw = false
    try { store.setKeep('', true) } catch (e) { threw = true }
    ok('空 id 抛错', threw)
    fs.rmSync(dir, { recursive: true, force: true })
  }

  // ==========================================================================
  console.log('\n=== ② 巡检删除：没设 keep → 照常删；设了 keep → 只禁用不删 ===')
  // ==========================================================================
  {
    const plain = await runPatrolCase(false)
    ok('没设保留：被自动删除', plain.removed === true, JSON.stringify(plain))
    ok('没设保留：本地记录也清掉', plain.stillInDb === false, JSON.stringify(plain))

    const kept = await runPatrolCase(true)
    ok('设了保留：绝不被自动删除', kept.removed === false, JSON.stringify(kept))
    ok('设了保留：本地记录仍在', kept.stillInDb === true, JSON.stringify(kept))
    ok('设了保留：仍然被自动禁用（其它待遇不变）', kept.disabled === true, JSON.stringify(kept))
  }

  // ==========================================================================
  console.log('\n=== ③ 其它待遇不受影响（源码断言） ===')
  // ==========================================================================
  {
    const src = fs.readFileSync(CORE('hunter.js'), 'utf8')
    ok('巡检删除只在 wantDelete 加 !e.keep', /const wantDelete = !e\.keep && patrolAutoDeleteWanted/.test(src))
    ok('keep 不影响巡检队列（buildPatrolItems 无 keep 判断）',
      !/function buildPatrolItems[\s\S]{0,1600}\bkeep\b/.test(src))
    ok('keep 不影响去重（dedupe 段无 keep）',
      !/function dedupe[\s\S]{0,6000}\bkeep\b/.test(src))
    ok('keep 有明确的日志提示', /音源已设「保留」，跳过自动删除/.test(src))
  }

  // ==========================================================================
  console.log('\n=== ④ 重导入不丢保留设置（含内容变更） ===')
  // ==========================================================================
  {
    const dir = mkDir()
    const store = new Store(dir)
    const code = '/*! @name 测试源 */\nglobalThis.lx={on(){}};'
    const r1 = store.addPrivateSource('测试源.js', code)
    store.setKeep(r1.entry.id, true)
    // 内容变了重导入
    const r2 = store.addPrivateSource('测试源.js', code + '\n// 改了')
    ok('内容变了重导入仍保留 keep', store.db.sources[r2.entry.id].keep === true)
    ok('内容变了重导入检测证据照常重置', r2.entry.deep === null)
    // 内容没变重导入
    const r3 = store.addPrivateSource('测试源.js', code + '\n// 改了')
    ok('内容没变重导入仍保留 keep', store.db.sources[r3.entry.id].keep === true)
    fs.rmSync(dir, { recursive: true, force: true })
  }

  // ==========================================================================
  console.log('\n=== ⑤ 三端 API 接线（源码断言） ===')
  // ==========================================================================
  {
    const preload = fs.readFileSync(path.join(ROOT, 'src', 'main', 'preload.js'), 'utf8')
    const webBridge = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'web-bridge.js'), 'utf8')
    const main = fs.readFileSync(path.join(ROOT, 'src', 'main', 'index.js'), 'utf8')
    const web = fs.readFileSync(path.join(ROOT, 'src', 'server', 'web.js'), 'utf8')
    const app = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'app.js'), 'utf8')
    const html = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'index.html'), 'utf8')
    const css = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'styles.css'), 'utf8')
    ok('preload 暴露 sourcesSetKeep', /sourcesSetKeep: \(id, keep\)/.test(preload))
    ok('web-bridge 暴露 sourcesSetKeep', /sourcesSetKeep: \(id, keep\)/.test(webBridge))
    ok('桌面 IPC 路由存在', /ipcMain\.handle\('sources:setKeep'/.test(main))
    ok('Web HTTP 路由存在', /route\('POST', '\/api\/sources\/set-keep'/.test(web))
    ok('UI 有保留按钮', /data-keep-id/.test(app))
    ok('UI 有点击处理', /closest\('\[data-keep-id\]'\)/.test(app))
    ok('首页说明写清保留用法', /点它名字旁的「＋保留」按钮/.test(html))
    ok('有保留按钮样式', /\.badge\.keep-toggle/.test(css))
  }

  console.log('\n' + (fail ? '✗' : '✓') + ' private-keep: PASS ' + pass + ' / FAIL ' + fail)
  if (fail) {
    console.log('\n失败项：')
    for (const f of fails) console.log('  - ' + f)
    process.exit(1)
  }
  process.exit(0)
}

main().catch(e => { console.error('测试异常:', e); process.exit(1) })
