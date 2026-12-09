'use strict'
/** v1.10.0 私人音源：入库（store.addPrivateSource）；v1.15 起与普通源齐平，不再有去重/巡检豁免 */
const assert = require('assert')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { Store } = require('../src/core/store')
const { Hunter } = require('../src/core/hunter')

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lxh-private-'))
const store = new Store(dir)
const hunter = new Hunter(store, () => {})

// ① 入库：private 标记 + id 约定 + scoreEntry 过滤
const code1 = fs.readFileSync(path.join(__dirname, 'fixtures', '_real_小熊猫音源1.1.2.js'), 'utf8')
const r1 = store.addPrivateSource('我的私人音源.js', code1)
assert.strictEqual(r1.added, true)
assert.strictEqual(r1.entry.private, true)
assert.strictEqual(r1.entry.id, 'private::我的私人音源')
assert.strictEqual(r1.entry.repo, '私人音源')
assert.ok(r1.entry.contentHash)
assert.strictEqual(r1.entry.status, 'unknown')
assert.ok(r1.entry.suspected, '标准音源脚本应被判为疑似/像音源（score>=4）')

// ② 重复导入 = 更新：内容变了才重置检测结果、addedAt 保留
r1.entry.deep = { checkedAt: 123, hash: r1.entry.contentHash }
r1.entry.usable = true
store.saveDb()
const r2 = store.addPrivateSource('我的私人音源.js', code1 + '\n// v2.0.0 内容已变更\n')
assert.strictEqual(r2.updated, true)
assert.strictEqual(r2.entry.usable, false)
assert.strictEqual(r2.entry.deep, null)
assert.ok(Math.abs(r2.entry.addedAt - r1.entry.addedAt) < 50, 'addedAt 应保留首次导入时间')

// ②b v1.15：内容没变（hash 相同）→ 保留原检测证据，不白丢一轮深检
r2.entry.deep = { checkedAt: 456, hash: r2.entry.contentHash }
r2.entry.usable = true
r2.entry.lastCheck = 456
r2.entry.status = 'ok'
r2.entry.updateTips = [{ url: 'https://example.com/u', msg: 'v2.1' }]
store.saveDb()
const r2b = store.addPrivateSource('我的私人音源.js', code1 + '\n// v2.0.0 内容已变更\n')
assert.strictEqual(r2b.updated, true)
assert.strictEqual(r2b.entry.usable, true, '内容没变应保留 usable')
assert.ok(r2b.entry.deep && r2b.entry.deep.checkedAt === 456, '内容没变应保留 deep 证据')
assert.strictEqual(r2b.entry.lastCheck, 456, '内容没变应保留 lastCheck')
assert.ok(Array.isArray(r2b.entry.updateTips) && r2b.entry.updateTips.length === 1, '内容没变应保留 updateTips')

// ③ v1.15：私人源不再受保护，与普通源同口径参与去重
const crawled = {
  id: 'foo/bar::我的私人音源.js', repo: 'foo/bar', path: '我的私人音源.js',
  url: 'https://raw.githubusercontent.com/foo/bar/HEAD/xxx.js', name: '我的私人音源',
  code: code1, contentHash: r2.entry.contentHash,
  status: 'ok', suspected: true, usable: false, size: code1.length,
  addedAt: Date.now(), lastCheck: 0, deep: null
}
store.db.sources[crawled.id] = crawled
hunter.dedupe()
// 同内容必有一条被判废弃（谁是 keeper 由 betterKeeper 定，但不能再「双双保留」）
assert.ok(store.db.sources[crawled.id].deprecated || store.db.sources[r2.entry.id].deprecated,
  '私人源与普通源同内容时，按同口径去重（不再双双豁免）')

// ③b 对照组：两个「非私人」同内容条目仍会被正常去重（保护不放大化）
const c1 = Object.assign({}, crawled, { id: 'x/y::a.js', name: '同内容源', private: false })
const c2 = Object.assign({}, crawled, { id: 'x/y::b.js', name: '同内容源' })
store.db.sources[c1.id] = c1
store.db.sources[c2.id] = c2
const dup = hunter.dedupe()
assert.ok(dup.dupContent >= 1, '非私人同内容项照常废弃')

// ④ 巡检「自动删除」阈值函数不变（v1.15 起私人源不再豁免，走同一阈值）
const { patrolAutoDeleteWanted } = require('../src/core/hunter')
assert.strictEqual(patrolAutoDeleteWanted({ patrolAutoDelete: true, patrolDeleteAfter: 1 }, 3), true)
assert.strictEqual(patrolAutoDeleteWanted({ patrolAutoDelete: false }, 3), false)

// ⑤ 空文本/超限拒绝
assert.throws(() => store.addPrivateSource('x.js', '   '), /脚本文本为空/)

fs.rmSync(dir, { recursive: true, force: true })
console.log('private-source.test.js：全部通过')
