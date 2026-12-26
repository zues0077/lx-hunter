/**
 * 2026-11-25 交叉互审后灌入链路修复回归测试（纯 node assert，不联网、不起沙箱子进程）
 */
'use strict'
const assert = require('assert')
const crypto = require('crypto')
const { Hunter } = require('../src/core/hunter')
const { computeVeto, VETO_TYPES } = require('../src/core/serverVeto')
const U = require('../src/core/sourceUpdate')
const lxservice = require('../src/core/lxservice')

let pass = 0, fail = 0
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('PASS ' + name) }
  else { fail++; console.log('FAIL ' + name + (extra ? ' | ' + extra : '')) }
}
const sha = s => crypto.createHash('sha256').update(s).digest('hex')
const mkScript = (name, ver, extraLine) => `/*!\n * @name ${name}\n * @version ${ver}\n */\n` +
  `lx.send('inited', { status: true, sources: { kw: { name: '酷我', type: 'music', actions: ['musicUrl'], qualitys: ['128k'] } } });\n` +
  (extraLine || '') + '\n'
const mkE = (id, name, ver, code, extra) => Object.assign({
  id, name, lxName: name, scriptName: name, scriptVersion: ver, code, url: 'https://example.com/' + id + '.js',
  contentHash: sha(code), usable: true, fromServer: false, stale: false,
  deep: { checkedAt: Date.now(), platforms: { kw: { status: 'usable' } } }
}, extra || {})

function mkHunter(storeExtra) {
  const store = Object.assign({
    config: {}, db: { sources: {} }, imported: {},
    saveDb() {}, saveImported() {}, archiveScript() { return true }, scriptDir() { return '' }, scriptSize() { return 0 }
  }, storeExtra || {})
  const h = new Hunter(store, () => {})
  h._importedRecsFor = h._importedRecsFor.bind(h)
  return h
}

;(async () => {
  console.log('=== 1. P0-1 同批多版本 / 同精确名不被去重互斥全跳过 ===')
  {
    const h = mkHunter()
    // 场景：v1.0.0（lastModified 最新，但同 base 里不是最高版本）+ v2.0.0（同 base 最高版，且与某条同 nm 的 v1.5 冲突）
    const a1 = mkE('a1', '源A v1.0.0', '1.0.0', mkScript('源A', '1.0.0'), { lastModified: 300 })
    const a2 = mkE('a2', '源A v2.0.0', '2.0.0', mkScript('源A', '2.0.0'), { lastModified: 100 })
    const a1dup = mkE('a1dup', '源A v1.0.0', '1.0.0', mkScript('源A', '1.0.0') + '// repoB', { lastModified: 50 })
    const q = h._planImportQueue([a1, a2, a1dup], {
      cfg: { skipUnusable: true, replaceSameNameOnImport: true },
      serverByName: { '源a': { id: 'srv1', name: '源A v0.9.0', version: '0.9.0', supportedSources: ['kw'] } },
      serverByBase: {}, serverIds: new Set(['srv1']),
      serverList: [{ id: 'srv1', name: '源A v0.9.0', version: '0.9.0', supportedSources: ['kw'] }],
      codeCache: { a1: a1.code, a2: a2.code, a1dup: a1dup.code }, importedRecs: {}, ledger: {}
    })
    const alive = q.filter(x => !x.skip)
    ok('至少有一条进入可灌流程（不全跳过）', alive.length >= 1, JSON.stringify(q.map(x => x.skip || x.replaceServer || x.renameServer)))
    ok('保留并进入 replace 的是 v2.0.0 或同版本有效项', alive.some(x => x.e.id === 'a2' || x.e.id === 'a1dup'))
  }

  console.log('=== 2. P0-2 改名防 undefined ===')
  {
    const h = mkHunter()
    const uploads = []
    const svc = {
      acct: { id: 'acc1' }, type: 'lxserver',
      adapter: {
        upload: async (acct, code, filename) => {
          uploads.push({ code, filename })
          const m = code.match(/@name\s+([^\n\r]+)/)
          const nm = m ? m[1].trim() : filename.replace(/\.js$/i, '')
          return { success: true, id: nm + '.js', name: nm }
        }
      }
    }
    // 复刻线上 undefined（副本2）.js：@name 本身已经是脏名 undefined
    const dirty = mkScript('undefined（副本2）', '1.0.0')
    const r1 = await h._uploadRenamed(svc, dirty, undefined, {}, new Set())
    ok('baseName 为空且 @name 为 undefined 时拒绝上传（renameUnsafe）', r1.success === false && r1.renameUnsafe === true, JSON.stringify(r1))
    ok('没有产生任何 undefined（副本N）上传', uploads.every(u => !/undefined/.test(u.filename)), JSON.stringify(uploads))

    // 正常脚本 + baseName 丢失 → 回退脚本 @name 改名，且改后 @name 真实变更
    const normal = mkScript('长青SVIP音源', '1.3.0')
    const r2 = await h._uploadRenamed(svc, normal, undefined, { '长青svip音源': { name: '长青SVIP音源' } }, new Set())
    ok('baseName 缺失时回退 @name 正常改名上传', r2.success === true && /@name 长青SVIP音源（副本\d+）/.test(uploads[uploads.length - 1].code), JSON.stringify(r2))

    // 无 @name 的正常脚本 + 合法 baseName → 允许按 filename 兜底上传（不一刀切拒绝无 @name）
    const noTag = 'lx.send("inited", { status: true, sources: { kw: { name: "酷我" } } });\n'
    const r3 = await h._uploadRenamed(svc, noTag, '文件名兜底源.js', {}, new Set())
    ok('无 @name 脚本带合法 baseName 可改名上传（靠 filename 兜底）', r3.success === true, JSON.stringify(r3))
  }

  console.log('=== 3. P0-B 执行期 serverIds 同步（同批第二条不再误删已删 id） ===')
  {
    const h = mkHunter()
    const removed = [], uploaded = []
    const svc = {
      acct: { id: 'acc1', enableAfterImport: true }, type: 'lxserver',
      adapter: {
        baseUrl: () => 'http://srv',
        remove: async (acct, id) => {
          removed.push(id)
          if (id === 'srv-dup' && removed.length > 1) return { success: false, message: '源不存在' }
          return { success: true }
        },
        upload: async (acct, code, name) => {
          uploaded.push(name)
          return { success: true, id: String(name).replace(/\.js$/i, ''), name }
        },
        toggle: async () => ({ success: true })
      }
    }
    const p = { svc, label: 't', serverIds: new Set(['srv-dup']), serverByName: {}, usedRename: new Set(), codeCache: {} }
    const e1 = mkE('x1', '同批源 v2.0.0', '2.0.0', mkScript('同批源', '2.0.0'))
    const e2 = mkE('x2', '同批源B v2.0.0', '2.0.0', mkScript('同批源B', '2.0.0'))
    p.codeCache = { x1: e1.code, x2: e2.code }
    const r1 = await h._runImportItem(p, { e: e1, replaceServer: { id: 'srv-dup', name: '同批源 v1' }, baseName: '同批源' }, p.codeCache, false)
    ok('第一条替换成功且从 serverIds 移除 srv-dup', r1.status === 'replaced' && !p.serverIds.has('srv-dup'))
    const r2 = await h._runImportItem(p, { e: e2, replaceServer: { id: 'srv-dup', name: '同批源B v1' }, baseName: '同批源B' }, p.codeCache, false)
    ok('第二条发现旧版已不在，不再发 remove（removed 只调用 1 次）', removed.length === 1 && r2.status === 'success', `removed=${JSON.stringify(removed)} status=${r2.status} msg=${r2.message}`)
  }

  console.log('=== 4. S3-B 状态迁移：剔除 autoDisabled 平台、同 id 清理残留 states.json、停用原因过滤 ===')
  {
    const h = mkHunter()
    const calls = { setPlatforms: [], toggle: [], removeOpts: [] }
    const svc = {
      acct: { id: 'acc1', enableAfterImport: true }, type: 'lxserver',
      adapter: {
        baseUrl: () => 'http://srv',
        remove: async (acct, id, opts) => { calls.removeOpts.push(opts); return { success: true } },
        upload: async (acct, code, name) => {
          // 同 id 替换测试模拟服务端 generateId 按 @name 产出同一个 id
          const nm = (code.match(/@name\s+([^\n\r]+)/) || [])[1] || name
          return { success: true, id: nm + '.js', name: nm, platforms: ['kw'] }
        },
        setPlatforms: async (acct, id, off) => { calls.setPlatforms.push({ id, off }); return { success: true } },
        toggle: async (acct, id, en) => { calls.toggle.push({ id, en }); return { success: true } }
      }
    }
    // 4a. 同 id 替换（r.id === srv.id），旧 disabledSources 含 autoDisabled 全平台 → 必须写回清理后的 migOff
    const code = mkScript('长青SVIP音源', '1.3.0', '// new build')
    const e = mkE('s1', '长青SVIP音源', '1.3.0', code)
    const srv = {
      id: '长青SVIP音源.js', name: '长青SVIP音源', version: '1.3.0', enabled: true, status: 'success',
      supportedSources: ['kw', 'tx', 'kg', 'wy', 'mg'],
      disabledSources: ['kw', 'tx', 'kg', 'wy', 'mg'],
      autoDisabledSources: ['kw', 'tx', 'kg', 'wy', 'mg']
    }
    const r = await h._runImportItem({ svc, label: 't', serverIds: new Set([srv.id]), serverByName: {}, usedRename: new Set() },
      { e, replaceServer: srv, baseName: e.name }, { s1: code }, false)
    ok('同 id 替换成功', r.status === 'replaced', JSON.stringify(r))
    ok('同 id 替换也调用了 setPlatforms 清掉自动关闭残留', calls.setPlatforms.some(c => c.id === '长青SVIP音源.js' && c.off.length === 0), JSON.stringify(calls.setPlatforms))
    ok('替换 remove 传了 trashedBy:replace', calls.removeOpts[0] && calls.removeOpts[0].trashedBy === 'replace')

    // 4b. 换 id 替换：部分手动关闭平台保留、自动关闭剔除；after-import 停用不迁移 toggle(false)
    calls.setPlatforms.length = 0; calls.toggle.length = 0
    const srv2 = {
      id: '旧名 v1.js', name: '源B v1.0', version: '1.0', enabled: false, disableReason: 'after-import',
      supportedSources: ['kw', 'kg', 'tx'], disabledSources: ['kg', 'kw'], autoDisabledSources: ['kg']
    }
    const e2 = mkE('s2', '源B v2.0', '2.0', mkScript('源B', '2.0', '// v2'))
    await h._runImportItem({ svc, label: 't', serverIds: new Set([srv2.id]), serverByName: {}, usedRename: new Set() },
      { e: e2, replaceServer: srv2, baseName: e2.name }, { s2: e2.code }, false)
    ok('迁移 disabledSources 只保留手动关闭的 kw（剔除自动关闭 kg）',
      calls.setPlatforms.length === 1 && calls.setPlatforms[0].off.join(',') === 'kw', JSON.stringify(calls.setPlatforms))
    ok('after-import 停用不迁移到新源 toggle(false)', !calls.toggle.some(t => t.en === false), JSON.stringify(calls.toggle))

    // 4c. manual 停用 + 无 disableReason 的老数据 → 照旧迁移停用
    calls.toggle.length = 0
    const srv3 = { id: 'srv-old.js', name: '源C', enabled: false, disableReason: 'manual', supportedSources: ['kw'], disabledSources: [] }
    const e3 = mkE('s3', '源C v2', '2.0', mkScript('源C', '2.0'))
    await h._runImportItem({ svc, label: 't', serverIds: new Set(['srv-old.js']), serverByName: {}, usedRename: new Set() },
      { e: e3, replaceServer: srv3, baseName: e3.name }, { s3: e3.code }, false)
    ok('manual 停用仍迁移 toggle(false) 到新 id', calls.toggle.some(t => t.id !== 'srv-old.js' && t.en === false), JSON.stringify(calls.toggle))
  }

  console.log('=== 5. after-import 同内容走 sameContentServer 补启用（不再永久卡 skip） ===')
  {
    const h = mkHunter()
    const toggles = []
    const svc = {
      acct: { id: 'acc1', enableAfterImport: true }, type: 'lxserver',
      adapter: {
        baseUrl: () => 'http://srv',
        upload: async () => { throw new Error('不该上传同内容') },
        toggle: async (acct, id, en) => { toggles.push({ id, en }); return { success: true } }
      }
    }
    const code = mkScript('同内容源', '1.0.0')
    const e = mkE('lc1', '同内容源', '1.0.0', code)
    const srv = { id: '同内容源.js', name: '同内容源', enabled: false, disableReason: 'after-import', supportedSources: ['kw'] }
    const q = h._planImportQueue([e], {
      cfg: {}, serverByName: { '同内容源': srv }, serverByBase: {}, serverIds: new Set([srv.id]),
      serverList: [srv], codeCache: { lc1: code },
      importedRecs: { [e.contentHash]: { name: srv.name, lxId: srv.id } }, ledger: {}
    })
    ok('账本同 hash 且服务端还在时规划为 sameContentServer（非 skip）', !!q[0].sameContentServer && !q[0].skip, JSON.stringify(q[0]))
    const r = await h._runImportItem({ svc, label: 't', serverIds: new Set([srv.id]), serverByName: {}, usedRename: new Set() }, q[0], { lc1: code }, false)
    ok('执行后补调了 toggle(true) 且返回 synced', r.status === 'synced' && toggles.length === 1 && toggles[0].en === true, JSON.stringify({ r, toggles }))
  }

  console.log('=== 6. sameNameVerdict：failed 假成功源 / autoDisabled 全关源可替换，手动关平台仍保护 ===')
  {
    const h = mkHunter()
    const code = mkScript('聚合音源', '1.1.0')
    // 6a. enabled:true + status:failed（SVIP音源 1.0.0 / 我的聚合音源）→ 本地实测可用直接 replace
    const vBroken = h.sameNameVerdict(mkE('b1', '聚合音源', '1.1.0', code),
      { id: '聚合音源.js', name: '聚合音源', version: '1.0.0', enabled: true, status: 'failed', supportedSources: ['kw', 'tx'] }, code, {})
    ok('服务端 enabled=true + status=failed 时同名候选直接 replace', vBroken.act === 'replace', JSON.stringify(vBroken))

    // 6b. 全部平台被 autoDisabled → srvAutoAllOff，同版本不同内容且无跨仓 provenDifferent 时 replace
    const vAuto = h.sameNameVerdict(mkE('b2', '长青SVIP音源', '1.3.0', code, { deep: { checkedAt: Date.now(), platforms: { kw: { status: 'usable' }, tx: { status: 'usable' } } } }),
      { id: 's', name: '长青SVIP音源', version: '1.3.0', enabled: true, status: 'success', supportedSources: ['kw', 'tx'], disabledSources: ['kw', 'tx'], autoDisabledSources: ['kw', 'tx'] }, code, {})
    ok('平台全被巡检自动关闭时同版本不同内容可 replace', vAuto.act === 'replace', JSON.stringify(vAuto))

    // 6c. 全部平台被用户手动关闭 → srvAllDisabled 仍 skip，尊重用户治理
    const vManual = h.sameNameVerdict(mkE('b3', '长青SVIP音源', '1.3.0', code, { deep: { checkedAt: Date.now(), platforms: { kw: { status: 'usable' }, tx: { status: 'usable' } } } }),
      { id: 's', name: '长青SVIP音源', version: '1.3.0', enabled: true, status: 'success', supportedSources: ['kw', 'tx'], disabledSources: ['kw', 'tx'], autoDisabledSources: [] }, code, {})
    ok('平台全被用户手动关闭时仍 skip 保护（不覆盖手动治理）', vManual.act === 'skip', JSON.stringify(vManual))
  }

  console.log('=== 7. serverVeto：autoDisabled 全关 / patrol 全关不冻结，load-failed 停用豁免 ===')
  {
    const e = { contentHash: 'H1' }
    const imported = { e1: { lxId: 's1', contentHash: 'H1', importedTo: [{ platformId: 'p1' }] } }
    const sources = { e1: e }
    const baseOpts = { platformId: 'p1', activePlatformId: 'p1', activeId: 'p1', imported, sources, prev: {}, now: Date.now() }
    const v1 = computeVeto(Object.assign({}, baseOpts, {
      serverList: [{ id: 's1', name: 'S', enabled: true, supportedSources: ['kw', 'tx'], disabledSources: ['kw', 'tx'], autoDisabledSources: ['kw', 'tx'] }]
    }))
    ok('全平台 autoDisabled 不冻结', !v1.veto.e1, JSON.stringify(v1))

    const v2 = computeVeto(Object.assign({}, baseOpts, {
      serverList: [{ id: 's1', name: 'S', enabled: true, supportedSources: ['kw', 'tx'], disabledSources: ['kw', 'tx'], autoDisabledSources: [] }],
      imported: { e1: { lxId: 's1', contentHash: 'H1', importedTo: [{ platformId: 'p1' }], disabledByPatrol: true } }
    }))
    ok('hunter 自己巡检全关（disabledByPatrol）不冻结', !v2.veto.e1, JSON.stringify(v2))

    const v3 = computeVeto(Object.assign({}, baseOpts, {
      serverList: [{ id: 's1', name: 'S', enabled: false, disableReason: 'load-failed', supportedSources: ['kw'], disabledSources: [] }]
    }))
    ok('disableReason=load-failed 停用不冻结', !v3.veto.e1, JSON.stringify(v3))

    const v4 = computeVeto(Object.assign({}, baseOpts, {
      serverList: [{ id: 's1', name: 'S', enabled: false, disableReason: 'manual', supportedSources: ['kw'], disabledSources: [] }]
    }))
    ok('disableReason=manual 手动停用仍冻结（对照）', !!(v4.veto.e1 && v4.veto.e1.type === VETO_TYPES.DISABLED), JSON.stringify(v4))
  }

  console.log('=== 8. sourceUpdate validate valid:false 拦截 + remove trashedBy 透传 ===')
  {
    // 参考 decision-2026-11-10.test.js 的 fixture 构造可 apply 的报告，但把 validate 改成服务端真实返回 { valid:false }（无 success 字段）
    let removed = 0
    const code = mkScript('测试源', '1.1')
    const cand = {
      id: 'c1', lxName: '测试源 v1.1', scriptName: '测试源 v1.1', scriptVersion: '1.1',
      repository: 'https://github.com/foo/bar', url: 'https://raw.githubusercontent.com/foo/bar/main/x.js',
      contentHash: sha(code), code,
      deep: { checkedAt: Date.now(), platforms: { kw: { status: 'usable' } } }, stale: false
    }
    const mkUpd = (validateRet) => U.createUpdater({
      adapter: {
        list: async () => [{
          id: 'srv1', name: '测试源 v1.0', version: '1.0', owner: 'open',
          repository: 'https://github.com/foo/bar', supportedSources: ['kw'], hash: sha('old'), size: 8, enabled: true
        }],
        validate: async () => validateRet,
        remove: async () => { removed++; return { success: true } },
        upload: async () => ({ success: true, id: 'srv1', name: '测试源 v1.1' })
      },
      acct: {}, getCandidates: () => [cand], fetchCode: async () => code
    })
    const uBad = mkUpd({ ok: true, status: 200, data: { valid: false, error: 'script boom' } })
    await uBad.scan({})
    const outBad = await uBad.apply(['srv1'], { apply: true, confirm: true, allowUnsafe: true }).catch(e => ({ rejected: [{ reason: String(e.message) }] }))
    ok('validate 返回 { valid:false }（无 success 字段）被拦截，未删旧源', removed === 0 && outBad.applied === 0, JSON.stringify(outBad))

    // 对照：valid:true 时放行且 remove 带 trashedBy:'replace'
    let lastRemoveOpts = null
    const uOk = U.createUpdater({
      adapter: {
        list: async () => [{
          id: 'srv1', name: '测试源 v1.0', version: '1.0', owner: 'open',
          repository: 'https://github.com/foo/bar', supportedSources: ['kw'], hash: sha('old'), size: 8, enabled: true
        }],
        validate: async () => ({ ok: true, status: 200, data: { valid: true, metadata: { name: '测试源 v1.1' } } }),
        setPlatforms: async () => ({ success: true }),
        toggle: async () => ({ success: true }),
        remove: async (a, id, opts) => { lastRemoveOpts = opts; return { success: true } },
        upload: async () => ({ success: true, id: 'srv1', name: '测试源 v1.1' })
      },
      acct: {}, getCandidates: () => [cand], fetchCode: async () => code
    })
    await uOk.scan({})
    const outOk = await uOk.apply(['srv1'], { apply: true, confirm: true }).catch(e => ({ err: String(e.message) }))
    ok('valid:true 时放行且 remove 传了 trashedBy:replace', outOk.applied === 1 && lastRemoveOpts && lastRemoveOpts.trashedBy === 'replace', JSON.stringify({ outOk, lastRemoveOpts }))
  }

  console.log(`\nRESULT ${pass} PASS / ${fail} FAIL`)
  process.exit(fail ? 1 : 0)
})().catch(e => { console.error('UNCAUGHT', e); process.exit(1) })
