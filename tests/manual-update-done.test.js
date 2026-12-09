'use strict'
/**
 * v1.15.1：需手动更新清单「标记已处理」。
 *  - store.setManualUpdateDone(url, done)：按 url 记/撤销，幂等，落盘后新 Store 能读回；
 *  - 缺省库初始化出空数组；
 *  - 三端桥接（preload / web-bridge / 路由 / IPC）方法就位。
 */
const path = require('path')
const fs = require('fs')
const os = require('os')

const ROOT = path.resolve(__dirname, '..')
const CORE = (n) => path.join(ROOT, 'src', 'core', n)
const { Store } = require(CORE('store'))

let pass = 0
let fail = 0
function ok (name, cond, extra) {
  if (cond) { pass++; console.log('  PASS  ' + name) }
  else { fail++; console.log('  FAIL  ' + name + (extra ? '  :: ' + extra : '')) }
}
function mkDir () { return fs.mkdtempSync(path.join(os.tmpdir(), 'lxh-mdone-')) }

const URL_A = 'https://www.kdocs.cn/l/cl3RrRsbtB8t'
const URL_B = 'https://www.yuque.com/kejichangqing/qi42gn/gmnk4ayambra3x5m?singleDoc#'

async function main () {
  const dir = mkDir()
  const store = new Store(dir)

  // 1) 缺省初始化为空数组
  ok('缺省库 manualUpdateDone 为空数组', Array.isArray(store.db.manualUpdateDone) && store.db.manualUpdateDone.length === 0)
  ok('manualUpdateDoneUrls 缺省返回空数组', Array.isArray(store.manualUpdateDoneUrls()) && store.manualUpdateDoneUrls().length === 0)

  // 2) 标记
  const r1 = store.setManualUpdateDone(URL_A, true)
  ok('标记返回 ok/done=true', r1 && r1.ok === true && r1.done === true && r1.url === URL_A)
  ok('标记后列表含该 url', store.manualUpdateDoneUrls().indexOf(URL_A) >= 0)

  // 3) 幂等：重复标记不重复加
  store.setManualUpdateDone(URL_A, true)
  store.setManualUpdateDone(URL_A, true)
  ok('重复标记幂等（不重复入列）', store.manualUpdateDoneUrls().filter(u => u === URL_A).length === 1)

  // 4) 多地址
  store.setManualUpdateDone(URL_B, true)
  ok('多地址都记下', store.manualUpdateDoneUrls().length === 2 &&
    store.manualUpdateDoneUrls().indexOf(URL_B) >= 0)

  // 5) 撤销
  const r2 = store.setManualUpdateDone(URL_A, false)
  ok('撤销返回 ok/done=false', r2 && r2.ok === true && r2.done === false)
  ok('撤销后列表不含该 url', store.manualUpdateDoneUrls().indexOf(URL_A) < 0)
  ok('撤销不影响另一地址', store.manualUpdateDoneUrls().indexOf(URL_B) >= 0)
  // 撤销幂等
  store.setManualUpdateDone(URL_A, false)
  ok('重复撤销幂等', store.manualUpdateDoneUrls().indexOf(URL_A) < 0)

  // 6) 空 url 抛错
  let threw = false
  try { store.setManualUpdateDone('', true) } catch (e) { threw = true }
  ok('空 url 抛错', threw)

  // 7) 持久化：新 Store 读回
  const store2 = new Store(dir)
  ok('落盘后新 Store 读回已处理列表', JSON.stringify(store2.manualUpdateDoneUrls()) === JSON.stringify([URL_B]))

  // 8) 三端桥接就位（读源码文本，确保方法名/路由对齐）
  const preload = fs.readFileSync(path.join(ROOT, 'src', 'main', 'preload.js'), 'utf8')
  const bridge = fs.readFileSync(path.join(ROOT, 'src', 'renderer', 'web-bridge.js'), 'utf8')
  const main = fs.readFileSync(path.join(ROOT, 'src', 'main', 'index.js'), 'utf8')
  const web = fs.readFileSync(path.join(ROOT, 'src', 'server', 'web.js'), 'utf8')
  ok('preload 暴露 manualUpdateSetDone', /manualUpdateSetDone\s*:/.test(preload) && /manualUpdate:setDone/.test(preload))
  ok('web-bridge 暴露 manualUpdateSetDone', /manualUpdateSetDone\s*:/.test(bridge) && /api\/manual-update\/set-done/.test(bridge))
  ok('主进程注册 manualUpdate:setDone IPC', /ipcMain\.handle\('manualUpdate:setDone'/.test(main))
  ok('Web 注册 /api/manual-update/set-done 路由', /route\('POST',\s*'\/api\/manual-update\/set-done'/.test(web))
  ok('sources:get 返回 manualUpdateDone', /manualUpdateDone:\s*store\.manualUpdateDoneUrls\(\)/.test(main))
  ok('/api/sources 返回 manualUpdateDone', /manualUpdateDone:\s*store\.manualUpdateDoneUrls\(\)/.test(web))

  console.log(`\nPASS ${pass} / FAIL ${fail}`)
  process.exit(fail ? 1 : 0)
}
main().catch(e => { console.error(e); process.exit(1) })
