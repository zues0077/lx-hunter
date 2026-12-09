/**
 * Web/Docker 版渲染进程桥接（v1.9.0）
 *
 * 桌面版（Electron）里 window.api 由 preload.js 通过 contextBridge 注入；
 * Web 版没有 preload，这里提供同名同签名的 window.api，把调用转发到
 * HTTP 接口（src/server/web.js），日志/事件用 SSE（EventSource）接收。
 *
 * 本文件在 Electron 下会自动让位（检测到 window.api 已存在即退出），
 * 因此 index.html 可以无条件引用，桌面版行为不受影响。
 */
(function () {
  // Electron 桌面版：preload 已注入，保持原样并立即让位。
  // 注意 LXH_WEB 标记必须放在 return 之后，否则桌面版也会被误标成 Web 版。
  if (window.api) return
  // Web/Docker 版标记：app.js 据此决定要不要跑登录流程（桌面版本地使用，无需登录）。
  window.LXH_WEB = true

  async function call(url, body) {
    const opt = body === undefined
      ? { method: 'GET' }
      : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
    const r = await fetch(url, opt)
    const ct = r.headers.get('content-type') || ''
    if (!ct.includes('application/json')) return { ok: false, error: '服务端返回了非 JSON 响应（HTTP ' + r.status + '）' }
    const j = await r.json()
    // 会话过期广播（v1.10.0）：任意接口 401 时通知 app.js 重新弹出登录层，
    // 并断开 SSE（重连后的 EventSource 才会带上重新登录的 Cookie）
    if (r.status === 401 && j && j.authRequired) handleAuthExpired()
    return j
  }

  // 会话过期统一处理：裸 fetch 的接口（文件导入/导出）拿不到 call() 里的这段逻辑，
  // 会话过期时必须同样弹登录层 + 断 SSE，否则用户只看到 "失败(401)" 却不知要重登。
  function handleAuthExpired() {
    window.dispatchEvent(new CustomEvent('lxh-auth-expired'))
    if (es) { es.close(); es = null }
  }
  function checkAuthExpired(r, j) {
    if (r.status === 401 && j && j.authRequired) handleAuthExpired()
    return j
  }

  // SSE 单例：log 与 event 两个通道复用同一条连接
  let es = null
  const listeners = { log: new Set(), event: new Set() }
  function ensureES() {
    if (es) return
    es = new EventSource('/api/events')
    es.onmessage = ev => {
      let m
      try { m = JSON.parse(ev.data) } catch (e) { return }
      const set = listeners[m.channel]
      if (set) for (const cb of set) { try { cb(m.payload) } catch (e) {} }
    }
    es.onerror = () => { /* EventSource 自动重连，无需处理 */ }
  }
  function subscribe(channel, cb) {
    ensureES()
    listeners[channel].add(cb)
    return () => listeners[channel].delete(cb)
  }

  // 导出：服务端返回附件 JSON，浏览器触发下载（替代桌面版保存对话框）
  async function dbExport(ids) {
    const r = await fetch('/api/db/export', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: ids || [] })
    })
    if (!r.ok) {
      try { const j = await r.json(); if (j && j.authRequired) handleAuthExpired() } catch (e) {}
      return { ok: false, error: '导出失败（HTTP ' + r.status + '）' }
    }
    const blob = await r.blob()
    const disposition = r.headers.get('Content-Disposition') || ''
    const m = /filename="?([^"]+)"?/.exec(disposition)
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = (m && m[1]) || 'lx-hunter-sources.json'
    document.body.appendChild(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(a.href), 5000)
    return { ok: true, data: { exported: true, count: Number(r.headers.get('X-Count') || 0), path: '浏览器下载' } }
  }

  // 导入：弹出文件选择，读原文 POST 给服务端合并（替代桌面版打开对话框）
  function dbImport() {
    return new Promise(resolve => {
      const inp = document.createElement('input')
      inp.type = 'file'
      inp.accept = '.json,application/json'
      inp.onchange = async () => {
        const f = inp.files && inp.files[0]
        if (!f) return resolve({ ok: true, data: { imported: false } })
        try {
          const text = await f.text()
          const r = await fetch('/api/db/import', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: text })
          resolve(checkAuthExpired(r, await r.json()))
        } catch (e) { resolve({ ok: false, error: String((e && e.message) || e) }) }
      }
      inp.click()
    })
  }

  // 数据导入/导出（v1.9.20，仓库/采集站/镜像三类配置搬家）：
  // 导出 = 服务端附件下载；导入 = 选文件读原文 POST（桌面版走保存/打开对话框，签名一致）
  async function dataExport(scope) {
    const r = await fetch('/api/data/export', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope })
    })
    if (!r.ok) return { ok: false, error: '导出失败（HTTP ' + r.status + '）' }
    const blob = await r.blob()
    // guard 的业务失败是 HTTP 200 + {ok:false,error}（桥接层既有契约），只看 r.ok 会
    // 把错误 JSON 当附件下载还报「导出成功」。先解析内容：错误信封就不落盘、如实报错。
    let envelope = null
    try { envelope = JSON.parse(await blob.text()) } catch (e) { /* 正常导出也是 JSON，解析失败按原样下载 */ }
    if (envelope && envelope.ok === false) {
      if (r.status === 401 && envelope.authRequired) handleAuthExpired()
      return { ok: false, error: envelope.error || '导出失败' }
    }
    const disposition = r.headers.get('Content-Disposition') || ''
    const m = /filename="?([^"]+)"?/.exec(disposition)
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = (m && m[1]) || ('lx-hunter-' + scope + '.json')
    document.body.appendChild(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(a.href), 5000)
    return { ok: true, data: { exported: true, path: '浏览器下载' } }
  }

  function dataImport(scope) {
    return new Promise(resolve => {
      const inp = document.createElement('input')
      inp.type = 'file'
      inp.accept = '.json,application/json'
      inp.onchange = async () => {
        const f = inp.files && inp.files[0]
        if (!f) return resolve({ ok: true, data: { imported: false } })
        try {
          const text = await f.text()
          const r = await fetch('/api/data/import', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ scope, raw: text })
          })
          resolve(checkAuthExpired(r, await r.json()))
        } catch (e) { resolve({ ok: false, error: String((e && e.message) || e) }) }
      }
      inp.click()
    })
  }

  // 单个音源导入（v1.10.0）：浏览器选 .js 文件读原文 POST，服务端入库并标「私人音源」
  function sourceImportSingle() {
    return new Promise(resolve => {
      const inp = document.createElement('input')
      inp.type = 'file'
      inp.accept = '.js,application/javascript,text/javascript'
      inp.onchange = async () => {
        const f = inp.files && inp.files[0]
        if (!f) return resolve({ ok: true, data: { imported: false } })
        try {
          const code = await f.text()
          const r = await fetch('/api/source/import-single', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: f.name, code })
          })
          resolve(checkAuthExpired(r, await r.json()))
        } catch (e) { resolve({ ok: false, error: String((e && e.message) || e) }) }
      }
      inp.click()
    })
  }

  window.api = {
    // 登录（v1.10.0）：会话经 HttpOnly Cookie 携带，前端不需要存 token
    authState: () => call('/api/auth/state'),
    authRegister: (name, password) => call('/api/auth/register', { name, password }),
    authLogin: (name, password) => call('/api/auth/login', { name, password }),
    authLogout: () => call('/api/auth/logout', {}),
    authUsers: () => call('/api/auth/users'),
    authUserAdd: (name, password, admin) => call('/api/auth/users', { name, password, admin }),
    authUserDelete: name => call('/api/auth/users/delete', { name }),
    authUserReset: (name, password) => call('/api/auth/users/reset', { name, password }),
    authPasswordChange: (oldPassword, newPassword) => call('/api/auth/password', { oldPassword, newPassword }),
    configGet: () => call('/api/config'),
    configSet: patch => call('/api/config', patch),
    netTest: opts => call('/api/net/test', opts || {}),
    mirrorTest: opts => call('/api/net/mirror-test', opts || {}),
    mirrorDiscover: opts => call('/api/net/mirror-discover', opts || {}),
    mirrorPoolSet: patch => call('/api/net/mirror-pool', patch),
    proxyTest: opts => call('/api/net/proxy-test', opts || {}),
    proxyHealth: () => call('/api/net/proxy-health'),
    proxyHealthReset: () => call('/api/net/proxy-health/reset', {}),
    dataExport,
    dataImport,
    serviceTest: cfg => call('/api/service/test', cfg || {}),
    serviceList: () => call('/api/service/list'),
    serviceReconcile: (platformId, liveIds) => call('/api/service/reconcile', { platformId, liveIds }),
    sourcesGet: () => call('/api/sources'),
    logsGet: () => call('/api/logs'),
    logsClear: () => call('/api/logs/clear', {}),
    crawlStart: (opts) => call('/api/crawl', opts || {}),
    hubsGet: () => call('/api/hubs'),
    hubsTest: url => call('/api/hubs/test', { url }),
    hubsAdd: (url, name, detect) => call('/api/hubs', { url, name, detect }),
    hubsUpdate: patch => call('/api/hubs/update', patch),
    hubsRemove: id => call('/api/hubs/remove', { id }),
    hubsSync: (opts) => call('/api/hubs/sync', opts || {}),
    // 站外分发源（v1.11.0）
    externalsGet: () => call('/api/externals'),
    externalsProbe: url => call('/api/externals/probe', { url }),
    externalsAdd: (url, name, detect) => call('/api/externals', { url, name, detect }),
    externalsUpdate: (url, patch) => call('/api/externals/update', { url, patch }),
    externalsRemove: url => call('/api/externals/remove', { url }),
    // 第三方探针对照（v1.12.0，报告层只读）
    checkStart: (ids, opts) => call('/api/check', { ids, opts }),
    hashStart: ids => call('/api/hash', { ids }),
    importStart: ids => call('/api/import', { ids }),
    jobCancel: () => call('/api/job/cancel', {}),
    jobState: () => call('/api/job/state'),
    patrolStart: () => call('/api/patrol', {}),
    // v1.14.1：「未知源」冻结按服务端实况重新核对（不是无条件清除）
    vetoRefresh: () => call('/api/veto/refresh', {}),
    revoke: ids => call('/api/revoke', { ids }),
    serverSync: () => call('/api/server/sync', {}),
    dbClear: () => call('/api/db/clear', {}),
    reposPrune: opts => call('/api/repos/prune', opts || {}),
    reposBlock: (repo, o) => call('/api/repos/block', Object.assign({ repo }, (o && typeof o === 'object') ? { by: o.by, reason: o.reason } : {})),
    reposPruneAi: opts => call('/api/repos/prune-ai', opts || {}),
    reposUnblock: (repo, reAdd) => call('/api/repos/unblock', { repo, reAdd }),
    sourcesTrustObf: (id, trust) => call('/api/sources/trust-obf', { id, trust }),
    // v1.15 P2：用户自定义标签
    sourcesSetUserTag: (id, tag) => call('/api/sources/set-user-tag', { id, tag }),
    // v1.15.1：单条「保留」开关（只守自动删除）
    sourcesSetKeep: (id, keep) => call('/api/sources/set-keep', { id, keep }),
    // v1.15.1：需手动更新清单「标记已处理」（按 url，可撤销）
    manualUpdateSetDone: (url, done) => call('/api/manual-update/set-done', { url, done }),
    // 隔离区「试跑一次」（v1.13.13）—— 与 preload.js 同名同签名。
    // A1 修复：这条原先在 Web 端缺失，但 app.js 是两端共用的，按钮会渲染出来、点了必失败。
    sourcesProbeQuarantined: (id, confirmBlock) => call('/api/sources/probe-quarantined', { id, confirmBlock: !!confirmBlock }),
    // v1.15 配额可见
    sourcesProbeQuota: () => call('/api/sources/probe-quota'),
  // AI 复检层（v1.14.0）—— 与 preload.js 同名同签名
  aiConfigGet: () => call('/api/ai-review/config'),
  aiConfigSet: (patch) => call('/api/ai-review/config', patch),
  aiTest: () => call('/api/ai-review/test', {}),
  aiRun: (body) => call('/api/ai-review/run', body),
  aiSuggestions: (filter) => call('/api/ai-review/suggestions?' + new URLSearchParams(filter || {}).toString()),
  aiApply: (body) => call('/api/ai-review/apply', body),
  aiSuggestionIgnore: (body) => call('/api/ai-review/dismiss', body),
  aiUndo: (auditId) => call('/api/ai-review/undo', { auditId }),
  aiEvalReport: () => call('/api/ai-review/eval-report', {}),
serverFleetProfile: () => call('/api/server/fleet-profile'),
    dbDelete: ids => call('/api/db/delete', { ids }),
    dbDeletedList: () => call('/api/db/deleted/list', {}),
    dbDeletedClear: () => call('/api/db/deleted/clear', {}),
    dbUndedupe: (ids) => call('/api/db/undedupe', { ids: Array.isArray(ids) ? ids : null }),
    dbExport,
    dbImport,
    sourceImportSingle,
    sourceValidate: id => call('/api/source/validate', { id }),
    importUrl: (url, name) => call('/api/import/url', { url, name }),
    serviceToggle: (id, enabled, owner, reason) => call('/api/service/toggle', { id, enabled, owner, reason }),
    serviceRemove: (id, owner) => call('/api/service/remove', { id, owner }),
    servicePlatforms: (id, disabledSources, owner) => call('/api/service/platforms', { id, disabledSources, owner }),
    serviceListPublic: () => call('/api/service/list/public'),
    serviceRemovePublicBatch: ids => call('/api/service/remove/public', { ids }),
    openDataDir: () => call('/api/datadir', {}),
    onLog: cb => subscribe('log', cb),
    onEvent: cb => subscribe('event', cb)
  }

  // 角标标注运行形态，避免和桌面版截图混淆。
  // 版本号必须动态取服务端实际版本（/api/health 读的是镜像内 package.json）：
  // v1.9.0 时这里写死过 'Web/Docker 版 v1.9.0'，之后每次升级界面都还显示 v1.9.0，
  // 用户根本分不出自己跑的是哪版（2026-10-15 实测踩中）。写死字符串每版都要记得改，
  // 动态取版一劳永逸，且 dist-selfcheck 有回归断言禁止再写死。
  const brand = document.querySelector('.brand-sub')
  const authVer = document.getElementById('authVer')
  if (brand || authVer) {
    if (brand) brand.textContent = 'Web/Docker 版'
    call('/api/health').then(d => {
      const v = d && d.data && d.data.version
      if (v && brand) brand.textContent = 'Web/Docker 版 v' + v
      if (v && authVer) authVer.textContent = 'Ver. ' + v   // 登录框版本行（/api/health 公开，未登录也可取）
    }).catch(() => { /* 取不到就保留「Web/Docker 版」，不编造版本号 */ })
  }
})()
