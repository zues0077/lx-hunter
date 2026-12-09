'use strict'
/**
 * 音源猎手 Web / Docker 版服务端（v1.7.3 新增）
 *
 * 与 Electron 桌面版（src/main/index.js）共用同一套 core 业务模块，
 * 区别只在「外壳」：这里用纯 Node HTTP 服务替代 Electron 主进程，
 * 把桌面版的 24 个 IPC 通道一对一映射为 HTTP 接口，日志/事件用 SSE 推送。
 *
 * 设计约束：
 *  - 只用 Node 内置模块（http/fs/path），零 npm 依赖 → 镜像无需 npm install
 *  - 所有接口沿用桌面版的 guard 包装，返回 { ok, data | error }，桥接层零转换
 *  - 长任务（爬取/检测/灌入）为「长轮询」语义：请求挂起到任务结束，
 *    进度经 SSE 实时推送；连接断开不影响服务端任务继续
 */
const http = require('http')
const fs = require('fs')
const path = require('path')
const zlib = require('zlib')
const { Store } = require('../core/store')
const { Hunter, formatIntervalHours, patrolSchedule } = require('../core/hunter')
const { getActiveService, getService, resolveService, TYPE_LABELS, NO_ACCOUNT_ERR } = require('../core/services')
const { makeProbeQueue } = require('../core/probeQueue')
const { createUpdater } = require('../core/sourceUpdate')

const { DEFAULT_REPOS } = require('../core/crawler')
const { Auth, SESSION_TTL_MS } = require('../core/auth')
const { publicSourceList } = require('../core/sourceView')

const PORT = Number(process.env.PORT || 7970)
// Docker 部署时浏览器访问的是宿主机映射端口（如 8191:7970 里的 8191），
// 只把容器内监听端口写进启动日志会让人以为「端口不对」。compose 里显式给 PUBLIC_PORT。
const PUBLIC_PORT = Number(process.env.PUBLIC_PORT || 0)
const DATA_DIR = process.env.DATA_DIR || '/data'
const RENDERER_DIR = path.join(__dirname, '..', 'renderer')
const MAX_BODY = 192 * 1024 * 1024 // 导入音源库 JSON 可能几十 MB，放宽上限

// ---------------- 访问账号登录（v1.10.0） ----------------
// 需求：Web/Docker 版不再「局域网裸奔」——用户名+密码多账号登录，未登录一律 401。
// 除 /api/health 与 /api/auth/* 外的全部 API 都要求有效会话（HttpOnly Cookie 携带 token，
// SSE/静态页面同源自动带 Cookie，前端无需逐请求塞 header）。
// 桌面版（Electron）不经 HTTP，不受影响。
const auth = new Auth(DATA_DIR)

function readCookie(req, name) {
  const raw = req.headers.cookie || ''
  for (const part of raw.split(';')) {
    const i = part.indexOf('=')
    if (i < 0) continue
    if (part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim())
  }
  return null
}

function setSessionCookie(res, token) {
  res.setHeader('Set-Cookie',
    `lxh_token=${encodeURIComponent(token)}; Path=/; HttpOnly; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}; SameSite=Lax`)
}

function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', 'lxh_token=; Path=/; HttpOnly; Max-Age=0; SameSite=Lax')
}

function clientIp(req) {
  return (req.socket && req.socket.remoteAddress) || ''
}

function currentUser(req) {
  return auth.checkSession(readCookie(req, 'lxh_token'))
}

// 管理员门禁：配置/凭据/破坏性/耗资类端点的统一校验。非管理员或游客直接抛错，
// 由 guard 统一包成 {ok:false,error}。action 仅用于错误消息定位。
function assertAdmin(req, action) {
  const me = currentUser(req)
  if (!me || !me.admin) throw new Error('仅管理员可' + (action || '执行此操作'))
}

// ---------------- 基础状态（与桌面版主进程保持一致） ----------------
let store = null
let hunter = null
// 已添加源更新（dry-run 优先）：按当前平台账号缓存编排器，账号切换即重建
let updater = null
let updaterKey = ''
const logs = []
const MAX_LOGS = 3000
const sseClients = new Set()

/**
 * 本轮深检活跃源名（P-1434）：读已存在的"检测中"标记（hunter 在逐条深检前置 `entry.checking = true`、
 * 结束即删），不引入任何新状态。仅用于孤儿 Promise 异常日志的归因提示（并发下可能为其一）。
 * 原实现误 import 了 checker 从未导出的 `getActiveDeepNames`，属该功能自 P-1434 起从未生效的缺口。
 * @returns {string[]} 最多返回若干活跃源名（去重、按 id 稳定序）
 */
function activeDeepNames() {
  try {
    const sources = store && store.db && store.db.sources
    if (!sources || typeof sources !== 'object') return []
    const out = []
    for (const id of Object.keys(sources)) {
      const e = sources[id]
      if (!e || e.checking !== true) continue
      const nm = e.lxName || e.scriptName || e.name || e.path || id
      if (nm) out.push(String(nm))
      if (out.length >= 20) break
    }
    return out
  } catch (e) { return [] }
}

// 音源脚本是不可信代码：沙箱内异步回调的个别异常不应打断服务进程
process.on('uncaughtException', err => {
  const first = String((err && err.stack) || err).split('\n')[0]
  console.error('[web] uncaughtException:', err)
  try { pushLog({ msg: '已捕获服务进程异常（不影响使用）：' + first.slice(0, 160), module: '系统', level: 'error', at: Date.now() }) } catch (e) {}
})
// 音源脚本自身未捕获的 Promise 异常非常多，同消息 10 秒内只报一次 + 计数
const rejSeen = new Map()
process.on('unhandledRejection', err => {
  const first = String((err && err.stack) || err).split('\n')[0].slice(0, 160)
  console.error('[web] unhandledRejection:', err)
  try {
    const now = Date.now()
    const prev = rejSeen.get(first)
    if (prev && now - prev.at < 10000) { prev.n++; return }
    if (prev && prev.n > 1) pushLog({ msg: `（另有 ${prev.n} 条同类脚本异常已合并，未逐条展开）`, module: '系统', level: 'warn', at: now })
    rejSeen.set(first, { at: now, n: 1 })
    if (rejSeen.size > 200) rejSeen.clear()
    const isScript = /沙箱|fetch|Failed to parse URL|__host_|vm:/i.test(first)
      // P-1434：带上本轮深检活跃源（孤儿 reject 无法精确归因，标注并发歧义）
      const act = activeDeepNames()
      const tag = (isScript && act.length) ? `（本轮检测活跃源：${act.slice(0, 4).join('、')}${act.length > 4 ? ' 等' : ''}，并发下可能为其中之一）` : ''
    pushLog({
      msg: (isScript ? '音源脚本内部未捕获异常（已忽略，不影响检测）：' : '已捕获未处理的 Promise 异常：') + tag + first,
      module: '系统', level: 'warn', at: now
    })
  } catch (e) {}
})

// ---------------- 业务日志落盘（v1.13.8-beta.2 补丁） ----------------
// 内存日志（logs 数组）重启即丢：2026-11-16 实战教训——巡检日志被两次重启抹掉，
// 自动路径（巡检/爬取/追更/自动信任）无法事后取证。按天追加 JSONL 到 <DATA_DIR>/logs/，
// fire-and-forget + 全程静默：落盘失败绝不能影响内存日志与 SSE 主流程。
const APP_LOG_DIR = path.join(DATA_DIR, 'logs')
const APP_LOG_RETENTION_DAYS = 14
function appLogDay(d = new Date()) {
  const p = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}
try { fs.mkdirSync(APP_LOG_DIR, { recursive: true }) } catch (e) {}
function pruneAppLogs() {
  // 只清 app-YYYY-MM-DD.jsonl 命名格式的旧文件，目录里其他东西一概不碰
  try {
    const cutoff = Date.now() - APP_LOG_RETENTION_DAYS * 86400 * 1000
    for (const f of fs.readdirSync(APP_LOG_DIR)) {
      const m = /^app-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(f)
      if (m && new Date(`${m[1]}T23:59:59`).getTime() < cutoff) fs.unlinkSync(path.join(APP_LOG_DIR, f))
    }
  } catch (e) {}
}
pruneAppLogs()
function appendAppLog(e) {
  try {
    fs.appendFile(path.join(APP_LOG_DIR, `app-${appLogDay()}.jsonl`), JSON.stringify(e) + '\n', () => {})
  } catch (e) {}
}

function pushLog(e) {
  logs.push(e)
  if (logs.length > MAX_LOGS) logs.splice(0, logs.length - MAX_LOGS)
  appendAppLog(e)
  broadcast('log', e)
}

// R1 聚类日志人话文案（手动/定时共用）：末尾带本周 AI 新归纳的类别 + AI 研究报告。
function clusterLogMsg(out, trigger) {
  const r = (out && out.result) || out || {}
  let msg = 'AI 失败聚类（' + (trigger === 'auto' ? '定期' : '手动') + '）：' + (r.summary || '')
  const added = Array.isArray(r.newRules) ? r.newRules : []
  if (added.length) msg += '；本周新增类别 ' + added.join('、') + '（来自 ' + (r.learnedCount || added.length) + ' 条规则归纳）'
  if (r.report) msg += '\nAI 研究报告：' + r.report
  return msg
}

function emitAll(type, payload) {
  if (type === 'log') { pushLog(payload); return }
  broadcast('event', { type, payload })
}

// ---------------- SSE 推送 ----------------
function broadcast(channel, payload) {
  const frame = 'data: ' + JSON.stringify({ channel, payload }) + '\n\n'
  for (const res of sseClients) {
    try { res.write(frame) } catch (e) { sseClients.delete(res) }
  }
}

function sseHandler(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no' // 反代（含飞牛自带）不缓冲，事件即时到达
  })
  res.write(': connected\n\n')
  sseClients.add(res)
  // 25s 心跳，防中间设备掐断 idle 连接
  const ka = setInterval(() => { try { res.write(': ping\n\n') } catch (e) {} }, 25000)
  req.on('close', () => { clearInterval(ka); sseClients.delete(res) })
}

// ---------------- 静态文件（renderer） ----------------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2'
}

const STATIC_CACHE = new Map() // file -> { etag, data }（<=512KB 的文本资源；bind-mount 补丁更新文件后靠 mtime 自动失效）

function staticHandler(req, res, pathname) {
  let rel = pathname === '/' ? '/index.html' : pathname
  const file = path.normalize(path.join(RENDERER_DIR, rel))
  // 防目录穿越：解析后必须仍在 renderer 目录内
  if (!file.startsWith(RENDERER_DIR + path.sep)) return sendJson(res, 403, { ok: false, error: 'forbidden' })
  let st = null
  try { st = fs.statSync(file) } catch (e) {}
  if (!st || !st.isFile()) return sendJson(res, 404, { ok: false, error: 'not found: ' + rel })
  // P-1429：no-cache 语义保留（刷新即最新，避免升级后旧 UI），但补上 ETag——
  // 之前没有指纹可协商，no-cache 退化成"每次全量重传 186KB app.js"；命中即 304 空包。
  const etag = '"' + st.mtimeMs.toString(36) + '-' + st.size.toString(36) + '"'
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, { ETag: etag })
    return res.end()
  }
  let cached = STATIC_CACHE.get(file)
  if (!cached || cached.etag !== etag) {
    try {
      cached = { etag, data: fs.readFileSync(file) }
    } catch (e) {
      return sendJson(res, 404, { ok: false, error: 'not found: ' + rel })
    }
    if (cached.data.length <= 512 * 1024) STATIC_CACHE.set(file, cached)
    else STATIC_CACHE.delete(file)
  }
  const ext = path.extname(file).toLowerCase()
  const mime = MIME[ext] || 'application/octet-stream'
  const headers = { 'Content-Type': mime, 'Cache-Control': 'no-cache', ETag: etag }
  // 文本类资源才压（png/woff2 自身已压缩，压了更费 CPU）
  const acc = req.headers['accept-encoding'] || ''
  if (cached.data.length > 1024 && /\bgzip\b/i.test(acc) && /javascript|css|html|svg|json/.test(mime)) {
    const gz = zlib.gzipSync(cached.data)
    headers['Content-Encoding'] = 'gzip'
    headers['Content-Length'] = gz.length
    res.writeHead(200, headers)
    return res.end(gz)
  }
  headers['Content-Length'] = cached.data.length
  res.writeHead(200, headers)
  return res.end(cached.data)
}

// ---------------- 工具 ----------------
function sendJson(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8')
  const headers = { 'Content-Type': 'application/json; charset=utf-8' }
  // P-1429：大响应按协商压缩。sources（3.59MB）实测 gzip 后约省 85%+，外网/手机端收益最大。
  // res.req 由 http 模块自动回指请求对象，调用点几十处不用改签名。
  const acc = (res.req && res.req.headers['accept-encoding']) || ''
  if (body.length > 1024 && /\bgzip\b/i.test(acc)) {
    const gz = zlib.gzipSync(body)
    headers['Content-Encoding'] = 'gzip'
    headers['Content-Length'] = gz.length
    res.writeHead(code, headers)
    return res.end(gz)
  }
  headers['Content-Length'] = body.length
  res.writeHead(code, headers)
  return res.end(body)
}

// P-1429：非管理员不回传凭据类字段。实测 116/116 次从 /api/config 拿到明文
// adminPassword / ghToken / 各平台 password —— 任何登录账号都能搬走全部凭据。
// 只影响非管理员的读取；管理员（唯一应该配凭据的角色）拿到的仍是完整配置。
function sanitizeConfig(cfg) {
  const c = JSON.parse(JSON.stringify(cfg))
  c.adminPassword = ''
  c.ghToken = ''
  if (Array.isArray(c.platforms)) {
    c.platforms = c.platforms.map(p => Object.assign({}, p, { password: '' }))
  }
  // AI 中转站密钥同样是凭据：非管理员 GET 必须脱敏（apiKey + 自定义 headers 里可能的密钥头）
  if (c.aiReview && c.aiReview.provider) {
    c.aiReview.provider.apiKey = ''
    if (c.aiReview.provider.headers && typeof c.aiReview.provider.headers === 'object') {
      const h = {}
      for (const k of Object.keys(c.aiReview.provider.headers)) h[k] = ''
      c.aiReview.provider.headers = h
    }
  }
  return c
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', c => {
      size += c.length
      if (size > MAX_BODY) { reject(new Error('请求体超过上限（' + Math.round(MAX_BODY / 1048576) + 'MB）')); req.destroy(); return }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

function parseJsonBody(raw) {
  if (!raw || !raw.length) return {}
  const text = raw.toString('utf8')
  try { return JSON.parse(text) } catch (e) { throw new Error('请求体不是有效 JSON：' + String(e.message || e).slice(0, 80)) }
}

function guard(fn) {
  return async (req, res, ctx) => {
    try {
      const data = await fn(req, res, ctx)
      // 导出类接口（db/export、data/export）自行写完附件响应，这里不能二次写
      if (!res.writableEnded) sendJson(res, 200, { ok: true, data })
    } catch (e) {
      if (!res.writableEnded) {
        // P-1429：业务失败打上 X-Lxh-Error 头。状态码保持 200 是桥接层的既有契约
        // （前端只读 json.ok），但监控/告警从此可以按这个头识别失败，不用解析 body。
        res.setHeader('X-Lxh-Error', '1')
        sendJson(res, 200, { ok: false, error: String((e && e.message) || e) })
      }
    }
  }
}

// ---------------- 业务路由（与桌面版 IPC 一一对应） ----------------
const routes = []
function route(method, pattern, handler) { routes.push({ method, pattern, handler }) }

route('GET', '/api/health', guard(() => ({ app: 'lx-hunter-pc', mode: 'web', version: require('../../package.json').version, dataDir: DATA_DIR })))

// mirrors：内置镜像清单（v1.9.13 起设置页下拉由它动态生成，新增镜像不用再改 HTML）
route('GET', '/api/config', guard((req) => {
  const me = currentUser(req)
  const isAdmin = !!(me && me.admin)
  return {
    // P-1429：凭据只回传给管理员；非管理员拿掩码版（设置页保存会被下面的 POST 拦下）
    config: isAdmin ? store.config : sanitizeConfig(store.config),
    dataDir: DATA_DIR,
    defaultRepos: DEFAULT_REPOS,
    mirrors: require('../core/net').MIRROR_PRESETS.map(m => ({ id: m.id, label: m.label }))
  }
}))

route('POST', '/api/config', guard(async (req, res, ctx) => {
  // P-1429：配置里是全部凭据（ghToken / 各平台密码），改配置 = 改凭据，必须管理员。
  // 之前任何登录账号都能 POST——比 GET 泄露更严重，等于人人可改。
  const me = currentUser(req)
  if (!me || !me.admin) throw new Error('仅管理员可修改配置')
  // 与桌面版一致：附加仓库做规范化（支持完整 URL）
  if (Array.isArray(ctx.body.customRepos)) {
    const { normalizeRepo } = require('../core/crawler')
    const out = []
    for (const r of ctx.body.customRepos) {
      const n = normalizeRepo(r)
      if (n && out.indexOf(n) === -1) out.push(n)
    }
    ctx.body.customRepos = out
    ctx.body._reposNormalized = out.length
  }
  // 统一仓库清单：每个条目规范化 + 去重（与桌面版 config:set 一致）
  if (Array.isArray(ctx.body.repos)) {
    const { normalizeRepo } = require('../core/crawler')
    const seen = new Set(); const out = []
    for (const it of ctx.body.repos) {
      if (!it || !it.repo) continue
      const n = normalizeRepo(it.repo)
      const k = n ? n.toLowerCase() : ''
      if (!k || seen.has(k)) continue // GitHub 仓库名大小写不敏感，按小写去重避免同一仓库存两份
      seen.add(k)
      out.push({ repo: n, enabled: it.enabled !== false, builtin: !!it.builtin, origin: it.origin || 'custom' })
    }
    ctx.body.repos = out
  }
  const prevProxy = store.config.crawlProxy
  const prevPolicy = store.config.proxyPolicy
  // S3（2026-11-19）：写盘失败必须让调用方知道。
  // store._write 返回 true/false（磁盘满 / 目录权限不足 → false），
  // 原来这里**忽略返回值**，等于用户点了「保存」而配置根本没落盘，
  // 界面上还显示成功——典型的静默失败（同一问题 main/index.js:292 已修）。
  // 这里按本文件既有约定处理：记 error 级日志 + 抛错，
  // 由 guard() 统一包成 {ok:false,error:...}（并打上 X-Lxh-Error 头）。
  if (store.saveConfig(ctx.body) === false) {
    pushLog({ msg: '配置写盘失败（磁盘空间或目录权限不足），本次设置没有保存成功', module: '系统', level: 'error', at: Date.now() })
    throw new Error('配置写盘失败（磁盘空间或目录权限），这次修改没有保存成功')
  }
  const netmod = require('../core/net')
  // 换了代理地址或策略，旧的失败计数/冷却不该继承
  if (store.config.crawlProxy !== prevProxy || store.config.proxyPolicy !== prevPolicy) netmod.resetProxyHealth()
  netmod.applyConfig(store.config) // 网络设置改动即时生效
  // S7：账号地址/凭据/启用态可能刚被改过，旧 updater 实例会继续打到旧服务端 —— 必须清缓存
  updater = null
  updaterKey = ''
  return store.config
}))

// ---------------- AI 复检层（v1.14.0，旁路） ----------------
// 懒加载单例：web.js 的 store 在启动时才实例化（见文件末尾），handler 执行时必然已就绪。
let aiReviewInstance = null
function ai() {
  if (!aiReviewInstance || aiReviewInstance.store !== store) {
    const { AIReview, RISK } = require('../core/aiReview')
    aiReviewInstance = new AIReview(store)
  }
  return aiReviewInstance
}

route('GET', '/api/ai-review/config', guard((req) => {
  assertAdmin(req, '查看 AI 复检配置')
  // 与 /api/config 同口径：admin 拿完整脱敏副本（apiKey 掩码），非管理员已被上面的门禁拦下。
  // publicConfig() 只掩码 apiKey，headers 可能含密钥头，必须再经 sanitizeConfig 清空。
  return { config: sanitizeConfig({ aiReview: ai().publicConfig() }).aiReview }
}))

route('POST', '/api/ai-review/config', guard((req, res, ctx) => {
  const me = currentUser(req)
  if (!me || !me.admin) throw new Error('仅管理员可修改 AI 复检配置')
  const p = ctx.body || {}
  const cur = store.config.aiReview || {}
  // 白名单与脱敏由 core/aiReview.normalizeConfig 统一负责；此处只保留管理员校验与脱敏回写。
  // 超限数值会被收敛到上限，这里显式记一条日志（不静默改，用户要知道配置没按原值生效）。
  const next = ai().normalizeConfig(cur, p, (clamps) => {
    const desc = clamps.map(x => `${x.key} ${x.from}→${x.to}`).join('；')
    pushLog({ msg: 'AI 复检配置有数值超出上限，已收敛：' + desc, module: 'AI复检', level: 'warn', at: Date.now() })
  })
  // apiKey / headers：只有传入非空字符串才覆盖；传空串表示清空（支持脱敏回显后不误覆盖）
  const incoming = p.provider && typeof p.provider === 'object' ? p.provider : {}
  if (typeof incoming.apiKey === 'string' && incoming.apiKey && incoming.apiKey !== '******') next.provider.apiKey = incoming.apiKey
  if (incoming.headers && typeof incoming.headers === 'object') next.provider.headers = incoming.headers
  // 写盘失败必须报出来：saveConfig 返回 false 表示磁盘满/权限不足，原来一律当成功，
  // 用户以为配置存下了，重启后又回到旧值（v1.13.9 修静默失效）。
  if (store.saveConfig({ aiReview: next }) === false) throw new Error('配置写盘失败（磁盘空间或目录权限），这次修改没有保存成功')
  return ai().publicConfig()
}))

// 测试中转站连通性（设置页「测试连接」按钮）：用当前配置发一条最小请求，不落任何建议
route('POST', '/api/ai-review/test', guard(async (req) => {
  assertAdmin(req, '测试 AI 中转站')
  const r = await ai().review('你是一个连通性探测助手。', '只回复 OK 两个字母。')
  return { ok: !!r.ok, message: r.ok ? '连接成功' : (r.error || '连接失败'), model: (ai().cfg.provider || {}).model || '' }
}))

route('POST', '/api/ai-review/run', guard(async (req, res, ctx) => {
  assertAdmin(req, '执行 AI 复检')
  const a = ai()
  const body = ctx.body || {}
  // 不在此处 try/catch：run 按旁路铁律从不抛，失败以 {ok:false,error} 返回。
  // 这里必须 throw 让外层 guard 统一包装成顶层 {ok:false,error}，
  // 否则 {ok:false,error} 会被当成正常 data 包成 {ok:true,data:{ok:false,...}}，renderer 误判成功。
  const out = await a.run(String(body.kind || 'R1'), body)
  if (out && out.ok === false) throw new Error(out.error || 'AI 复检失败')
  // R1 落日志（自动/手动都要记）
  if (out && out.logged) pushLog({ msg: clusterLogMsg(out, body.trigger === 'auto' ? 'auto' : 'manual'), module: 'AI复检', level: 'info', at: Date.now() })
  return out
}))

route('GET', '/api/ai-review/suggestions', guard((req, res) => {
  assertAdmin(req, '查看 AI 建议')
  const q = new URL(req.url, 'http://x').searchParams
  return {
    suggestions: ai().listSuggestions({
      status: q.get('status') || '', kind: q.get('kind') || '', source: q.get('source') || '',
      // v1.10.9：worthOnly=1 → 只要「值得占用用户注意力」的（界面用）；
      // 不传则全量返回（日志/评测/回放用），行为与旧版一致。
      worthOnly: /^(1|true|yes)$/i.test(q.get('worthOnly') || '') || /^(1|true|yes)$/i.test(q.get('worth') || '')
    })
  }
}))

route('POST', '/api/ai-review/apply', guard((req, res, ctx) => {
  assertAdmin(req, '确认执行 AI 建议')
  const a = ai()
  const body = ctx.body || {}
  // 只有可执行类建议能走 apply；R1/R2/R3 等只读结论一律拒绝，防误执行。
  const APPLYABLE = new Set(['R4', 'R5', 'R6', 'R7'])
  // P0 阶段只读类建议无副作用落库：标记 status 即视为应用
  const s = a.store.db.aiSuggestions[body.id]
  if (!s) throw new Error('建议不存在：' + body.id)
  if (!APPLYABLE.has(s.kind)) return { applied: false, reason: '只读结论无需执行' }
  if (s.kind !== String(body.kind || '')) return { applied: false, reason: 'kind 不匹配' }
  const g = a.gate(s.kind)
  // v1.13.9 收窄 byUser 语义：原来 `!g.auto && !body.byUser` 让前端传 byUser:true
  // 一票绕过**全部三把锁**（enabled / mode=auto / allowIrreversible），门控形同虚设。
  // 现在 byUser 只能替代「档位」这一把（用户手动确认确实该允许），不能替代：
  //   - enabled（总开关关着就不该执行任何 AI 动作，哪怕用户手动点）
  //   - allowIrreversible（高危不可逆操作必须先去设置里显式打开）
  // 高危类判定复用 core 的 RISK 表（与 aiReview 同一份，避免在前端层手抄 kind 白名单）。
  const needIrrev = !!(RISK[s.kind] && RISK[s.kind].needsIrreversible)
  if (!g.auto) {
    if (needIrrev && !a.cfg.allowIrreversible) {
      return { applied: false, needSetting: 'allowIrreversible', reason: '这是不可逆操作，需要先在设置里打开「允许不可逆操作」' }
    }
    if (!a.cfg.enabled) return { applied: false, needSetting: 'enabled', reason: 'AI 复检总开关未开启，不能执行任何 AI 动作' }
    if (!body.byUser) return { applied: false, needUserConfirm: true, reason: g.reason }
  }
  s.status = 'applied'
  s.appliedAt = Date.now()
  s.appliedBy = body.byUser ? 'user' : 'ai'
  s.feedback = { action: 'adopt', at: Date.now(), by: body.byUser ? 'user' : 'ai' }
  a.store.saveDb()
  // v1.15.0：诚实告知——apply 只标记采纳，不执行任何业务动作（真实执行仅在评测沙箱）。
  return { applied: true, executed: false, message: '已标记采纳，未执行任何业务动作；实际处理需你手动操作', suggestion: s }
}))

// 反馈闭环（只读 signal，不碰 APPLYABLE/gate/三锁）：用户"忽略"建议时持久化采纳意愿。
// 忽略≠误判：只标 feedback，不写 gold、不改任何判定/门控/业务状态。
route('POST', '/api/ai-review/dismiss', guard((req, res, ctx) => {
  assertAdmin(req, '忽略 AI 建议')
  const a = ai()
  const body = ctx.body || {}
  const s = a.store.db.aiSuggestions[body.id]
  if (!s) throw new Error('建议不存在：' + body.id)
  s.status = 'dismissed'
  s.feedback = { action: 'dismiss', at: Date.now(), by: body.byUser ? 'user' : 'ai' }
  a.store.saveDb()
  return { dismissed: true, id: s.id }
}))

route('POST', '/api/ai-review/undo', guard((req, res, ctx) => {
  assertAdmin(req, '回滚 AI 建议')
  const a = ai()
  const out = a.undo(String((ctx.body || {}).auditId || ''))
  a.store.saveDb()
  return out
}))

// 只读评测报告：回放日志 + 样本 → 分层指标 / 数据不足口径。纯聚合、不写库、不调 AI、不执行任何动作。
// 样本读取失败必须显式暴露：原来 catch 吞成 cases=[] 后与「确实没有样本」同症状，
// 评测静默失效（部署环境未带 tests/eval-cases 时永远「无样本」而无人察觉）。
// 该端点是 GET 且被页面每次加载都调，同一错误只记一条日志（内存去重，不落盘）。
let _evalCasesErrLogged = ''
route('GET', '/api/ai-review/eval-report', guard(() => {
  const ec = require('../core/evalCases')
  const path = require('path')
  const casesDir = path.join(__dirname, '..', '..', 'tests', 'eval-cases')
  const load = ec.tryLoadCases(casesDir)
  const cases = load.cases
  if (load.error && load.error !== _evalCasesErrLogged) {
    _evalCasesErrLogged = load.error
    pushLog({ msg: '评测样本读取失败，评测结果不可信：' + load.error, module: 'AI评测', level: 'warn', at: Date.now() })
  }
  const logs = Object.keys(store.db.aiEvalLog || {}).map(k => store.db.aiEvalLog[k])
  const metrics = ec.computeMetrics(logs, cases)
  const a = ai()
  // 反馈闭环（只读、零 AI）：采纳率统计 + 影子日志自检，纯本地聚合，不调 provider。
  return {
    ok: true, cases: cases.length, logs: logs.length, metrics,
    casesError: load.error || '',      // 空串=样本读取正常；非空=读坏了/没打进产物
    feedbackStats: a.feedbackStats(), selfCheck: a.selfCheck()
  }
}))

// P1-3 服务端画像只读端点（与 main/index.js 镜像）：仅回读落盘画像，零请求、零副作用。
route('GET', '/api/server/fleet-profile', guard(() => ({ profile: store.db.serverFleetProfile || null })))

// 网络连通性测试（设置页「测试」按钮）：对探针 URL 跑一遍候选链
route('POST', '/api/net/test', guard(async (req, res, ctx) => {
  const { testNetwork } = require('../core/net')
  return await testNetwork(ctx.body || {})
}))

// 逐镜像测速（设置页「测速」按钮）：每个镜像单独计时，供挑最快的固定下来
route('POST', '/api/net/mirror-test', guard(async (req, res, ctx) => {
  const { testMirrorSpeeds } = require('../core/net')
  return await testMirrorSpeeds(ctx.body || {})
}))

// 加速镜像自动发现（v1.9.19）：实测一批公开反代域名，通的进池、池内连续失败自动剔除（直连不参与）
route('POST', '/api/net/mirror-discover', guard(async (req, res, ctx) => {
  const b = ctx.body || {}
  // force：走与定时爬取同一条路径（无视 24h 时间窗），并写入 mirrorDiscoverAt
  if (b.force) {
    const r = await hunter.refreshMirrorPool(true)
    return r || { ok: false, error: '自动发现未执行（已在设置里关闭）' }
  }
  const { discoverMirrors } = require('../core/net')
  const r = await discoverMirrors(b)
  store.saveConfig({ mirrorPool: r.pool, mirrorDiscoverAt: Date.now() })
  pushLog({
    msg: `镜像自动发现：候选 ${r.total} 个，新增 ${r.added} 个、剔除失效 ${r.removed} 个、保留 ${r.kept} 个`,
    module: '网络', level: 'info', at: Date.now()
  })
  return r
}))

// 镜像池手动维护：{remove:[id]} 或 {enable:{id:true/false}}
route('POST', '/api/net/mirror-pool', guard(async (req, res, ctx) => {
  const b = ctx.body || {}
  let pool = Array.isArray(store.config.mirrorPool) ? store.config.mirrorPool.slice() : []
  if (Array.isArray(b.remove) && b.remove.length) pool = pool.filter(m => !b.remove.includes(m.id))
  if (b.enable && typeof b.enable === 'object') {
    for (const m of pool) if (b.enable[m.id] != null) m.enabled = !!b.enable[m.id]
  }
  store.saveConfig({ mirrorPool: pool })
  require('../core/net').applyConfig({ mirrorPool: pool })
  return { ok: true, pool }
}))

// 爬取代理有效性检测（v1.9.20 设置页「测试代理」按钮）：只验证代理本身通不通、耗时多少
route('POST', '/api/net/proxy-test', guard(async (req, res, ctx) => {
  const { testProxy } = require('../core/net')
  return await testProxy(ctx.body || {})
}))

// 代理健康状态（v1.11.0）：设置页显示熔断/退避；测试代理成功会自动恢复，
// 这里也给一个手动重置入口（用户修好代理后想立刻恢复，不必等冷却）
route('GET', '/api/net/proxy-health', guard(() => require('../core/net').getProxyHealth()))
route('POST', '/api/net/proxy-health/reset', guard(() => {
  const netmod = require('../core/net')
  netmod.resetProxyHealth()
  return netmod.getProxyHealth()
}))

// ---------------- 数据导入/导出（v1.9.20，仓库/采集站/镜像三类配置搬家）----------------
const dataio = require('../core/dataio')

// 导出：浏览器直接触发文件下载（桌面版走保存对话框，同一个 buildExport）
route('POST', '/api/data/export', guard(async (req, res, ctx) => {
  assertAdmin(req, '导出配置数据')
  const scope = String((ctx.body && ctx.body.scope) || '')
  const json = JSON.stringify(dataio.buildExport(store, scope), null, 2)
  const day = new Date().toISOString().slice(0, 10)
  const names = { repos: 'lx-hunter-repos', hubs: 'lx-hunter-hubs', mirrors: 'lx-hunter-mirrors' }
  res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Disposition': `attachment; filename="${names[scope] || 'lx-hunter-data'}-${day}.json"`
  })
  res.end(json)
  return undefined // 已自行写完响应
}))

// 导入：{scope, raw}（raw 为导出文件原文），合并逻辑见 core/dataio
route('POST', '/api/data/import', guard(async (req, res, ctx) => {
  assertAdmin(req, '导入配置数据')
  const b = ctx.body || {}
  const data = typeof b.raw === 'string' ? parseJsonBody(Buffer.from(b.raw)) : b.raw
  const summary = dataio.importData(store, String(b.scope || ''), data)
  // 与桌面端 data:import 对齐：导入后让网络配置（镜像/代理）即时生效，不用重启进程。
  // dataio.mergeMirrors 内部已对镜像池 applyConfig，这里对整份 config 再应用一次覆盖其它网络项。
  require('../core/net').applyConfig(store.config)
  pushLog({
    msg: `导入${summary.label}：新增 ${summary.added}、更新 ${summary.updated}（现有 ${summary.total} 条）`,
    module: '数据', level: 'info', at: Date.now()
  })
  // 与桌面版 data:import 返回同构：{imported, summary}
  return { imported: true, summary }
}))

route('POST', '/api/service/test', guard(async (req, res, ctx) => {
  const svc = resolveService(store.config, ctx.body)
  if (!svc) throw new Error(NO_ACCOUNT_ERR)
  return await svc.adapter.verify(svc.acct)
}))

route('GET', '/api/service/list', guard(async () => {
  const svc = getActiveService(store.config)
  if (!svc) throw new Error(NO_ACCOUNT_ERR)
  return await svc.adapter.list(svc.acct)
}))

// 账本对账：liveIds 由渲染层传（就是它刚展示的那份列表），核心层不再多打一次服务端
route('POST', '/api/service/reconcile', guard(async (req, res, ctx) =>
  hunter.reconcileImported(ctx.body.platformId, ctx.body.liveIds)))

route('GET', '/api/sources', guard(() => {
  // 旧库数据没有 failKind（v1.6.5 前的深检结果）：就地补算一次
  const { deepFailKind } = require('../core/checker')
  for (const s of store.getSources()) {
    if (s.deep && s.deep.failKind == null) s.deep.failKind = deepFailKind(s.deep)
  }
  // v1.13.0：把服务端处置冻结标到条目上，列表直接能显示「为什么不会再灌入」
  const veto = store.db.veto || {}
  // v1.10.8：publicSourceList 需要 cfg 才能算隔离区信任分级（qzLevel/qzReasons）
  const list = publicSourceList(store.getSources(), store.config)
  for (const s of list) {
    if (s && veto[s.id]) s.veto = veto[s.id]
  }
  return {
    // 列表只传元信息：剥掉 code（实测占载荷 81%，前端列表不用正文，见 core/sourceView.js）
    sources: list,
    imported: store.imported,
    lastCrawl: store.db.lastCrawl,
    patrol: store.db.patrol || { lastRun: 0 },
    // v1.13.0：服务端处置冻结表（禁用/隔离/删除过的音源，内容更新前不再灌入）
    veto,
    // v1.15.1：需手动更新清单「已处理」地址（清单渲染时过滤掉）
    manualUpdateDone: store.manualUpdateDoneUrls()
  }
}))

// v1.13.0：服务端处置冻结表 —— 查看 / 人工解除
// 冻结是「服务端动作 → 本地不再重灌」的桥；人工解除后下一轮会按服务端现状重新判定，
// 所以解除只在「用户确认服务端已恢复/想强制重灌」时才用。
route('GET', '/api/veto', guard(() => ({ veto: store.db.veto || {} })))
// v1.14.1：「重新核对服务端状态」—— 手动触发一次 unloaded 复查，立刻把已恢复的冻结解开。
// 为什么不复用 /api/veto/clear：clear 是**无条件**删记录（用户强制要求重灌时才用），
// 而这里是**按服务端实况判定**——服务端还没恢复就保持冻结，不会因为点了按钮就放出已死的源。
route('POST', '/api/veto/refresh', guard(async () => {
  const r = await hunter.refreshUnloadedVeto()
  if (!r.healthy) {
    return { ok: false, checked: 0, cleared: 0, message: '暂时无法核对（任务进行中或服务端列表读不到），请稍后再试' }
  }
  if (!r.checked) return { ok: true, checked: 0, cleared: 0, message: '当前没有「未知源」冻结记录，无需核对' }
  return {
    ok: true, checked: r.checked, cleared: r.cleared,
    names: r.names,
    message: r.cleared
      ? `核对完成：${r.cleared} 条服务端已恢复加载，已解除冻结`
      : `核对完成：${r.kept} 条仍处于未知源状态，冻结保持不变`
  }
}))
route('POST', '/api/veto/clear', guard((req, res, ctx) => {
  assertAdmin(req, '解除服务端处置冻结')
  if (!store.db.veto || typeof store.db.veto !== 'object') store.db.veto = {}
  const ids = Array.isArray(ctx.body && ctx.body.ids) ? ctx.body.ids.map(String) : []
  if (!ids.length) {
    const n = Object.keys(store.db.veto).length
    store.db.veto = {}
    store.saveDb()
    pushLog({ msg: `已解除全部服务端处置冻结（${n} 条）`, module: '灌入', level: 'info', at: Date.now() })
    return { cleared: n }
  }
  let cleared = 0
  for (const id of ids) if (store.db.veto[id]) { delete store.db.veto[id]; cleared++ }
  store.saveDb()
  pushLog({ msg: `已解除 ${cleared} 条服务端处置冻结（下一轮灌入会按服务端现状重新判定）`, module: '灌入', level: 'info', at: Date.now() })
  return { cleared }
}))

route('GET', '/api/logs', guard((req, res, ctx) => {
  // P-1434：支持 ?contains= 与 ?batch= 过滤（前端按源名/轮次查日志）
  const q = new URL(req.url, 'http://x').searchParams
  const contains = String(q.get('contains') || '')
  const batch = String(q.get('batch') || '')
  let out = logs.slice(-800)
  if (contains) out = out.filter(e => String(e.msg || '').includes(contains))
  if (batch) out = out.filter(e => String(e.batch || '') === batch)
  return out
}))
route('POST', '/api/logs/clear', guard(() => { logs.length = 0; return true }))

// ---------------- 音源采集站（v1.9.19）----------------
// 第三方音源筛选站（lxhub 类）挂进来后，lx-hunter 自己上去采「站点实测可用」的音源。
// 判重零下载：站点返回的 sha256 与 lx-hunter contentHash 同算法（实测一致），直接采信。
const hubfeed = require('../core/hubfeed')

function normHub(h) {
  if (!h || !h.url) return null
  const url = String(h.url).trim().replace(/\/+$/, '')
  return {
    id: String(h.id || hubfeed.makeHubId(url)),
    name: String(h.name || url).slice(0, 80),
    url,
    kind: String(h.kind || ''),
    enabled: h.enabled !== false,
    entriesUrl: String(h.entriesUrl || ''),
    detailUrl: String(h.detailUrl || ''),
    lastSync: h.lastSync || null,
    addedAt: h.addedAt || Date.now()
  }
}

function hubList() { return Array.isArray(store.config.hubs) ? store.config.hubs : [] }

route('GET', '/api/hubs', guard(() => ({ hubs: hubList() })))

// 添加前试探：识别站点类型、返回可用条目数（不入库）
route('POST', '/api/hubs/test', guard(async (req, res, ctx) => {
  const url = String((ctx.body && ctx.body.url) || '').trim()
  if (!url) throw new Error('缺少站点地址')
  return await hubfeed.detectHub(url, store.config.timeoutMs)
}))

route('POST', '/api/hubs', guard(async (req, res, ctx) => {
  const b = ctx.body || {}
  const url = String(b.url || '').trim()
  if (!url) throw new Error('缺少站点地址')
  // 前端若已探测过（/api/hubs/test）就把结果带过来，避免同一个站重复探测一轮
  // ——慢站点（如 Cloudflare 后的 lxhub.lllh.de）挨个试候选地址可能要几十秒
  const det = (b.detect && b.detect.ok) ? b.detect : await hubfeed.detectHub(url, store.config.timeoutMs)
  if (!det.ok) return { ok: false, error: '无法识别为音源采集站：' + det.error }
  const list = hubList().slice()
  const key = url.replace(/\/+$/, '')
  if (list.some(h => String(h.url).replace(/\/+$/, '') === key)) return { ok: false, error: '该站点已在列表中' }
  const h = normHub({
    id: hubfeed.makeHubId(url), name: b.name || url, url,
    kind: det.kind, entriesUrl: det.entriesUrl, detailUrl: det.detailUrl
  })
  list.push(h)
  store.saveConfig({ hubs: list })
  pushLog({ msg: `已添加音源采集站「${h.name}」（${det.kindLabel}，实测可用 ${det.usable}/${det.total} 条）`, module: '采集', level: 'info', at: Date.now() })
  return { ok: true, hub: h, detect: det, hubs: list }
}))

// 改名 / 启停（enabled）
route('POST', '/api/hubs/update', guard(async (req, res, ctx) => {
  const b = ctx.body || {}
  const list = hubList()
  const i = list.findIndex(h => h.id === b.id)
  if (i < 0) throw new Error('站点不存在')
  if (b.name != null) list[i].name = String(b.name).slice(0, 80)
  if (b.enabled != null) list[i].enabled = !!b.enabled
  if (b.url != null) list[i].url = String(b.url).trim().replace(/\/+$/, '')
  store.saveConfig({ hubs: list })
  return { ok: true, hubs: list }
}))

route('POST', '/api/hubs/remove', guard(async (req, res, ctx) => {
  const b = ctx.body || {}
  const list = hubList().filter(h => h.id !== b.id)
  store.saveConfig({ hubs: list })
  pushLog({ msg: '已移除音源采集站：' + String(b.id || ''), module: '采集', level: 'info', at: Date.now() })
  return { ok: true, hubs: list }
}))

// 站外分发源（v1.11.0）：Pages / 自建域名 / 对象存储直链。
// 添加前先探测（直链脚本 / 压缩包 / 索引页三形态 + 与 GitHub 通道同口径的验真），
// 验真不过不让加；采集仍走 /api/crawl（only:[url] 行级，或全量/定时自动带上）。
route('GET', '/api/externals', guard(() => ({ sources: hunter.listExternalSources() })))
route('POST', '/api/externals/probe', guard(async (req, res, ctx) => await hunter.probeExternal(String((ctx.body || {}).url || ''))))
route('POST', '/api/externals', guard(async (req, res, ctx) => {
  const b = ctx.body || {}
  // 前端探测过就带上结果，避免同一个站重复下载一轮
  const det = b.detect || await hunter.probeExternal(String(b.url || ''))
  return { ok: true, sources: hunter.addExternalSource(String(b.url || ''), det) }
}))
route('POST', '/api/externals/update', guard(async (req, res, ctx) => {
  const b = ctx.body || {}
  return { ok: true, sources: hunter.updateExternalSource(String(b.url || ''), b.patch || {}) }
}))
route('POST', '/api/externals/remove', guard(async (req, res, ctx) => {
  return { ok: true, sources: hunter.removeExternalSource(String((ctx.body || {}).url || '')) }
}))

// 立即采集一轮（不跑 GitHub 爬取）
route('POST', '/api/hubs/sync', guard(async (req, res, ctx) => await hunter.runHubSync(ctx.body || {})))

route('POST', '/api/crawl', guard(async (req, res, ctx) => await hunter.runCrawl(ctx.body || {})))
// v1.10.3 非音源仓库清理：验真非内置仓库 → 移除确定性失败的（播放器/管理器/网关）→
// 连带删除它贡献的脚本并拉黑，避免下次发现又混进来。limit 控制本轮最多验真几个（省配额）。
route('POST', '/api/repos/prune', guard(async (req, res, ctx) => await hunter.pruneNonSourceRepos({
  limit: Number((ctx.body || {}).limit) || 40
})))
// v1.16：AI 判非音源仓库的门控自动拉黑（默认关，三重旁证 AND 全过才动手）
route('POST', '/api/repos/prune-ai', guard(async (req, res, ctx) => await hunter.pruneAiRepos({
  dryRun: !!(ctx.body || {}).dryRun
})))
// v1.10.7 仓库行快捷拉黑：移出清单 + 加入黑名单（搜索发现/社区精选不再回填）+ 清残留脚本
route('POST', '/api/repos/block', guard(async (req, res, ctx) => {
  const b = ctx.body || {}
  const repo = typeof b === 'string' ? b : String(b.repo || '')
  return await hunter.blockRepo(repo, { by: b.by, reason: b.reason })
}))
route('POST', '/api/repos/unblock', guard(async (req, res, ctx) => await hunter.unblockRepo(String((ctx.body || {}).repo || ''), (ctx.body || {}).reAdd)))
route('POST', '/api/check', guard(async (req, res, ctx) => await hunter.runCheck(ctx.body.ids, ctx.body.opts)))
// v1.12.0 第三方探针对照（报告层只读）：按 sha256 对齐库内 contentHash，产出「我们 vs 对方」差异报告
// 混淆隔离：信任/取消信任（v1.10.7）——body {id, trust}
route('POST', '/api/sources/trust-obf', guard(async (req, res, ctx) => await hunter.trustObfSource(String((ctx.body || {}).id || ''), !!(ctx.body || {}).trust)))
// v1.15 P2：用户自定义标签
route('POST', '/api/sources/set-user-tag', guard(async (req, res, ctx) => {
  const b = ctx.body || {}
  return hunter.store.setUserTag(String(b.id || ''), b.tag)
}))
// v1.15.1：单条「保留」开关（私人音源，只守自动删除）
route('POST', '/api/sources/set-keep', guard(async (req, res, ctx) => {
  const b = ctx.body || {}
  return hunter.store.setKeep(String(b.id || ''), !!b.keep)
}))
// v1.15.1：需手动更新清单「标记已处理」（按 url，可撤销）
route('POST', '/api/manual-update/set-done', guard(async (req, res, ctx) => {
  const b = ctx.body || {}
  return hunter.store.setManualUpdateDone(String(b.url || ''), !!b.done)
}))
// 隔离区「试跑一次」（v1.13.13）：只实测、不信任，跑完条目仍在隔离区。
// A1 修复：桌面端有这条通道，Web 端原先**没有**——但界面上的「试跑一次」按钮照样渲染，
// 点了必然失败（web-bridge 没这个方法 → 前端报「试跑失败」）。补上路由让两端行为一致。
// block 档需要 confirmBlock=true 二次确认，缺了 hunter 会抛 NEED_CONFIRM_BLOCK（前端据此弹确认）。
// 配额/串行走 core/probeQueue（与桌面 IPC 同一份实现，避免两端漂移）。
const probeQueue = makeProbeQueue()
route('POST', '/api/sources/probe-quarantined', guard(async (req, res, ctx) => {
  const b = ctx.body || {}
  return await probeQueue.run(() => hunter.probeQuarantined(String(b.id || ''), { confirmBlock: !!b.confirmBlock }))
}))
// v1.15 配额可见：UI 进隔离区时查一次，常驻显示"还可试跑 N/5，M 分钟后重置"
route('GET', '/api/sources/probe-quota', guard(() => probeQueue.status()))
route('POST', '/api/hash', guard(async (req, res, ctx) => await hunter.runHash(ctx.body.ids)))
// v1.8.0：body.platformIds 可显式指定灌入目标（不给则用设置里标记「参与批量灌入」的账号）
route('POST', '/api/import', guard(async (req, res, ctx) => await hunter.runImport(ctx.body.ids, { platformIds: ctx.body.platformIds })))
route('POST', '/api/server/sync', guard(async () => await hunter.runSyncServer()))
route('POST', '/api/job/cancel', guard(() => ({ cancelled: hunter.requestCancel() })))
route('GET', '/api/job/state', guard(() => ({ running: hunter.job.running, type: hunter.job.type, progress: hunter.job.progress, step: hunter.job.step })))
route('POST', '/api/patrol', guard(async () => await hunter.runPatrol()))
route('POST', '/api/revoke', guard(async (req, res, ctx) => await hunter.runRevoke(ctx.body.ids)))
route('POST', '/api/db/undedupe', guard((req, res, ctx) => {
  if (hunter.job.running) return { restored: 0, busy: true }
  const ids = (ctx.body || {}).ids
  return Object.assign({ busy: false }, hunter.restoreDedupe(Array.isArray(ids) ? ids : null))
}))
route('POST', '/api/db/clear', guard((req) => {
  assertAdmin(req, '清空音源库')
  store.clearSources(); return { ok: true }
}))

// 手动删除选中音源（v1.10.2）：只动本地音源库，不动服务端已灌入的脚本。
// 被删的 id 记入 store.deletedIds（不再自动采集名单），设置页可一键清除记录。
route('POST', '/api/db/delete', guard((req, res, ctx) => {
  assertAdmin(req, '删除音源')
  const ids = (ctx.body || {}).ids
  if (!Array.isArray(ids) || !ids.length) throw new Error('没有选中要删除的音源')
  const r = store.removeSources(ids)
  pushLog({
    msg: `手动删除音源 ${r.deleted} 条${r.missing.length ? `（${r.missing.length} 条库里已不存在）` : ''}；累计 ${r.blocked} 条不再自动采集` +
      (r.ledgerDropped ? `；同步清理 ${r.ledgerDropped} 条占位灌入账本` : ''),
    module: '音源库', level: 'info', at: Date.now()
  })
  return r
}))
route('POST', '/api/db/deleted/list', guard(() => ({ ids: store.deletedIds() })))
route('POST', '/api/db/deleted/clear', guard(() => {
  const r = store.clearDeletedIds()
  pushLog({ msg: `已清除 ${r.cleared} 条音源删除记录，后续自动采集可重新收录这些音源`, module: '音源库', level: 'info', at: Date.now() })
  return r
}))

// 导出：浏览器直接触发文件下载（替代桌面版的保存对话框）
route('POST', '/api/db/export', guard(async (req, res, ctx) => {
  const sources = store.getSources().map(x => { const c = Object.assign({}, x); delete c.checking; return c })
  let list = sources
  let imported = store.imported
  if (Array.isArray(ctx.body.ids) && ctx.body.ids.length) {
    const set = new Set(ctx.body.ids)
    list = sources.filter(s => set.has(s.id))
    const imp = {}
    for (const [k, v] of Object.entries(store.imported)) if (set.has(k)) imp[k] = v
    imported = imp
  }
  const json = JSON.stringify({
    version: 2, app: 'lx-hunter-pc', exportedAt: Date.now(),
    sources: list, imported, lastCrawl: store.db.lastCrawl
  }, null, 2)
  const day = new Date().toISOString().slice(0, 10)
  res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Disposition': `attachment; filename="lx-hunter-sources-${day}.json"`,
    'X-Count': String(list.length)
  })
  res.end(json)
  return undefined // 已自行写完响应
}))

// 导入：接收网页上传的 JSON 原文（替代桌面版的打开对话框），合并检测结果
route('POST', '/api/db/import', guard(async (req, res, ctx) => {
  const data = parseJsonBody(ctx.raw)
  const summary = store.mergeFrom(data)
  return { imported: true, summary }
}))

route('POST', '/api/source/validate', guard(async (req, res, ctx) => {
  const entry = store.db.sources[ctx.body.id]
  if (!entry) throw new Error('音源不存在')
  const svc = getActiveService(store.config)
  if (!svc) throw new Error(NO_ACCOUNT_ERR)
  const { crawlFetch, readText } = require('../core/net')
  const { res: r } = await crawlFetch(entry.url, null, store.config.timeoutMs, store.config.mirror)
  if (!r || !r.ok) throw new Error('脚本下载失败')
  const code = await readText(r, store.config.timeoutMs)
  const out = await svc.adapter.validate(svc.acct, code)
  return { status: out.status, data: out.data, text: out.text }
}))

route('POST', '/api/import/url', guard(async (req, res, ctx) => {
  const svc = getActiveService(store.config)
  if (!svc) throw new Error(NO_ACCOUNT_ERR)
  const { crawlFetch, readText } = require('../core/net')
  const { url, name } = ctx.body
  let r = null
  const { res: fr } = await crawlFetch(url, null, store.config.timeoutMs, store.config.mirror)
  if (fr && fr.ok) {
    const code = await readText(fr, store.config.timeoutMs)
    r = await svc.adapter.upload(svc.acct, code, name)
  } else {
    r = await svc.adapter.importUrl(svc.acct, url, name)
  }
  if (r.success) {
    store.imported['manual:' + r.id] = {
      lxId: r.id, name: r.name || name || url, contentHash: '',
      serverUrl: svc.adapter.baseUrl(svc.acct), importedAt: Date.now(), platforms: r.platforms || [],
      platformId: svc.acct.id, platformType: svc.type, accountName: svc.acct.name
    }
    store.saveImported()
  }
  return r
}))

route('POST', '/api/service/toggle', guard(async (req, res, ctx) => {
  const svc = getActiveService(store.config)
  if (!svc) throw new Error(NO_ACCOUNT_ERR)
  // reason 透传（2026-11-13）：停用原因标签随开关写进服务端 sources.json 的 disableReason；
  // 不传时服务端按 manual 兜底（网页手动停用本来就是 manual 语义，不传也正确）。
  const r = await svc.adapter.toggle(svc.acct, ctx.body.id, ctx.body.enabled, { owner: ctx.body.owner, reason: ctx.body.reason })
  // v1.14.2（2026-11-24）：用户点启用时若被服务端以「需要原生 VM」回滚，把原因记进账本，
  // 下次刷新冻结表才能判 vm-blocked（短复查自愈）而不是 disabled（冻 24h）。
  try { hunter.noteToggleNeedUnsafeVM(ctx.body.id, r) } catch (e) { /* 记账失败不影响开关结论 */ }
  return r
}))
route('POST', '/api/service/remove', guard(async (req, res, ctx) => {
  assertAdmin(req, '删除服务音源')
  const svc = getActiveService(store.config)
  if (!svc) throw new Error(NO_ACCOUNT_ERR)
  return await svc.adapter.remove(svc.acct, ctx.body.id, { owner: ctx.body.owner })
}))
route('POST', '/api/service/platforms', guard(async (req, res, ctx) => {
  const svc = getActiveService(store.config)
  if (!svc) throw new Error(NO_ACCOUNT_ERR)
  return await svc.adapter.setPlatforms(svc.acct, ctx.body.id, ctx.body.disabledSources, { owner: ctx.body.owner })
}))

// 公共音源清理（v1.7.4，与桌面版 service:listPublic / service:removePublicBatch 对应）：
// 只删服务端公开源（_open），绝不碰各账号私有源；批删串行，逐条返回结果。
// 仅 LX Server / Geelonn LX Server 平台具备该能力，其他平台返回友好提示。
// 命名说明（P-1429）："public" 指"公开音源"，不是"免鉴权"——本路由仍要登录
//（鉴权中间件覆盖所有 /api/*），只是返回的是公开可见的那部分音源列表。
route('GET', '/api/service/list/public', guard(async () => {
  const svc = getActiveService(store.config)
  if (!svc) throw new Error(NO_ACCOUNT_ERR)
  if (svc.type !== 'lxserver' && svc.type !== 'geelonn') return { ok: false, error: '当前平台（' + TYPE_LABELS[svc.type] + '）不支持公共音源清理，仅 LX Server / Geelonn LX Server 支持' }
  return await svc.adapter.listPublic(svc.acct)
}))
// 批删串行且每个都要等服务端全量重载：逐个 pushLog（经 SSE 实时到达），
// 同时发 pub-delete 事件，渲染进程与桌面版一样能显示「第 n/N 个」进度
route('POST', '/api/service/remove/public', guard(async (req, res, ctx) => {
  assertAdmin(req, '删除公共音源')
  const svc = getActiveService(store.config)
  if (!svc) throw new Error(NO_ACCOUNT_ERR)
  if (svc.type !== 'lxserver' && svc.type !== 'geelonn') return { ok: false, error: '当前平台（' + TYPE_LABELS[svc.type] + '）不支持公共音源清理，仅 LX Server / Geelonn LX Server 支持' }
  return await svc.adapter.removePublicBatch(svc.acct, ctx.body.ids, (done, total, item) => {
    pushLog({
      msg: `删除公共音源 ${done}/${total}：${item.id}${item.success ? '' : ' — 失败：' + item.message}`,
      module: '服务', level: item.success ? 'info' : 'warn', at: Date.now()
    })
    emitAll('pub-delete', { done, total, id: item.id, success: item.success })
  })
}))

// ---------------- 登录（v1.10.0） ----------------
// 当前会话状态：{ loggedIn, user, hasUsers } —— 前端据此显示登录页/注册首个管理员/正常界面
route('GET', '/api/auth/state', guard((req) => {
  const me = currentUser(req)
  return { loggedIn: !!me, user: me || null, hasUsers: auth.hasUsers() }
}))

// 首次使用：注册管理员（仅当用户表为空）
route('POST', '/api/auth/register', guard(async (req, res, ctx) => {
  const b = ctx.body || {}
  const user = auth.registerFirst(b.name, b.password)
  setSessionCookie(res, auth.createSession(user.name))
  pushLog({ msg: `已创建管理员账号「${user.name}」（首次使用注册）`, module: '登录', level: 'info', at: Date.now() })
  return { ok: true, user: { name: user.name, admin: true } }
}))

route('POST', '/api/auth/login', guard(async (req, res, ctx) => {
  const b = ctx.body || {}
  if (!auth.hasUsers()) throw new Error('还没有任何账号，请先注册管理员')
  const user = auth.verify(b.name, b.password, clientIp(req))
  setSessionCookie(res, auth.createSession(user.name))
  pushLog({ msg: `账号「${user.name}」已登录`, module: '登录', level: 'info', at: Date.now() })
  return { ok: true, user }
}))

route('POST', '/api/auth/logout', guard((req, res) => {
  auth.destroySession(readCookie(req, 'lxh_token'))
  clearSessionCookie(res)
  return { ok: true }
}))

// 账号管理（仅管理员）
route('GET', '/api/auth/users', guard((req) => {
  const me = currentUser(req)
  if (!me || !me.admin) throw new Error('仅管理员可查看账号列表')
  return { users: auth.listUsers() }
}))

route('POST', '/api/auth/users', guard(async (req, res, ctx) => {
  const me = currentUser(req)
  if (!me || !me.admin) throw new Error('仅管理员可添加账号')
  const b = ctx.body || {}
  const u = auth.addUser(b.name, b.password, b.admin === true)
  pushLog({ msg: `管理员「${me.name}」已添加账号「${u.name}」${u.admin ? '（管理员）' : ''}`, module: '登录', level: 'info', at: Date.now() })
  return { ok: true, users: auth.listUsers() }
}))

route('POST', '/api/auth/users/delete', guard(async (req, res, ctx) => {
  const me = currentUser(req)
  if (!me || !me.admin) throw new Error('仅管理员可删除账号')
  auth.deleteUser((ctx.body || {}).name, me.name)
  pushLog({ msg: `管理员「${me.name}」已删除账号「${String((ctx.body || {}).name || '')}」`, module: '登录', level: 'info', at: Date.now() })
  return { ok: true, users: auth.listUsers() }
}))

// 管理员重置他人密码
route('POST', '/api/auth/users/reset', guard(async (req, res, ctx) => {
  const me = currentUser(req)
  if (!me || !me.admin) throw new Error('仅管理员可重置密码')
  const b = ctx.body || {}
  auth.adminReset(b.name, b.password)
  pushLog({ msg: `管理员「${me.name}」已重置账号「${String(b.name || '')}」的密码`, module: '登录', level: 'info', at: Date.now() })
  return { ok: true }
}))

// 自己改密码（需验原密码）
route('POST', '/api/auth/password', guard(async (req, res, ctx) => {
  const me = currentUser(req)
  if (!me) throw new Error('未登录')
  const b = ctx.body || {}
  auth.changePassword(me.name, b.oldPassword, b.newPassword)
  pushLog({ msg: `账号「${me.name}」已修改自己的密码`, module: '登录', level: 'info', at: Date.now() })
  return { ok: true }
}))

// ---------------- 单个音源导入（v1.10.0，标记私人） ----------------
// 需求：音源库支持导入单个 .js 音源文件，导入即标「私人音源」——
// 不参与去重废弃、也不参与健康巡检（保护规则见 hunter.js buildPatrolItems / store.addPrivateSource）。
route('POST', '/api/source/import-single', guard(async (req, res, ctx) => {
  const b = ctx.body || {}
  const r = store.addPrivateSource(b.name, b.code)
  pushLog({
    msg: `${r.added ? '已导入私人音源' : '已更新私人音源（重新导入）'}「${r.entry.name}」（不参与去重与巡检，可手动检测 / 灌入）`,
    module: '音源库', level: 'info', at: Date.now()
  })
  return { imported: true, added: r.added, updated: r.updated, entry: Object.assign({}, r.entry, { code: undefined }) }
}))

// ---------------- 已添加源更新（T1 转 lx-hunter，dry-run 优先） ----------------
// 起点是「服务端已装着的音源」，不是本地库。scan 只读；apply 必须显式 apply+confirm，
// 且只处理最近一次 dry-run 判为 updatable 的条目（准入在 core/sourceUpdate.js）。
// platformId 可显式指定账号：默认账号未必是本次要扫的服务端
// （实测 246 当前选中账号是用户明确「不动」的 120/8027，必须能选到 17950）。
function getUpdater(platformId) {
  let svc
  if (platformId) {
    const acct = (store.config.platforms || []).find(p => String(p.id) === String(platformId))
    if (!acct) throw new Error('服务平台账号不存在：' + platformId)
    if (acct.enabled === false) throw new Error('服务平台账号已停用：' + platformId + '（设置里启用后再扫描）')
    svc = { adapter: getService(acct.type), acct, type: acct.type, preview: false }
  } else {
    svc = getActiveService(store.config)
  }
  if (!svc) throw new Error(NO_ACCOUNT_ERR)
  // S7：缓存键必须含 url / 凭据 / 目标身份，否则同 id 改了地址仍复用旧 adapter
  const a = svc.acct || {}
  const key = [a.id, a.url, a.username, a.password, svc.type]
    .map(x => String(x == null ? '' : x)).join('|')
  if (updater && updaterKey === key) return updater
  updater = createUpdater({
    adapter: svc.adapter,
    acct: svc.acct,
    getCandidates: async (opts) => {
      const out = store.getSources().map(s => Object.assign({}, s))
      // A 的在线反查：只读拉采集站清单（fetchHubCandidates 不写库），
      // 与 runHubSync / collectFromHubs 不同，绝不污染 sources.json。
      if (opts && opts.includeHubs) {
        try {
          const { fetchHubCandidates } = require('../core/hubfeed')
          const hubs = (store.config.hubs || []).filter(h => h && h.enabled !== false && h.url)
          for (const h of hubs) {
            const r = await fetchHubCandidates(h, Number(opts.hubTimeoutMs || 12000), () => {})
            const entries = (r && r.ok && Array.isArray(r.entries)) ? r.entries : []
            for (const c of entries) {
              out.push({
                id: 'hub:' + String(c.sha256 || c.url || Math.random()),
                lxName: c.name || c.title || '', scriptName: c.name || c.title || '',
                scriptVersion: c.version || '',
                contentHash: (c.sha256 && String(c.sha256).length === 64) ? String(c.sha256) : null,
                url: c.url || '', repository: c.repo || c.homepage || h.url || '',
                deep: null
              })
            }
          }
        } catch (e) {
          pushLog({ msg: '采集站只读清单拉取失败（不影响本地候选池）：' + String((e && e.message) || e), module: '源更新', level: 'warn', at: Date.now() })
        }
      }
      return out
    },
    log: (msg) => pushLog({ msg, module: '源更新', level: 'info', at: Date.now() })
  })
  updaterKey = key
  return updater
}

route('POST', '/api/source-update/scan', guard(async (req, res, ctx) => {
  const b = ctx.body || {}
  return await getUpdater(b.platformId).scan({
    owner: b.owner || null,
    allowVersionOnly: b.allowVersionOnly === true,
    includeHubs: b.includeHubs === true,
    hubTimeoutMs: b.hubTimeoutMs,
    candidateSource: b.includeHubs === true ? 'local-library+hubs' : 'local-library'
    // 2026-11-10 23:28：同名裁决已改为字典序（quality.compareVerdict），
    // 无权重/门槛类设置项，故不再向 scan 注入 config。
  })
}))

route('GET', '/api/source-update/last', guard((req) => {
  let pid = null
  try { pid = new URL(req.url, 'http://x').searchParams.get('platformId') } catch (e) {}
  return getUpdater(pid).getLastReport()
}))

route('POST', '/api/source-update/apply', guard(async (req, res, ctx) => {
  assertAdmin(req, '执行删旧灌新')
  const b = ctx.body || {}
  // 2026-11-10 21:01 定调：检测与灌入归 lx-hunter 主链路（runImport）；
  // 本模块从服务端列表反查，服务端不回传脚本正文/hash，天然证据不足 → 只读巡检/报告层。
  // 真要删旧灌新请走「灌入」；确需在此实验执行，必须显式三重确认。
  if (b.experimental !== true) {
    throw new Error('只读巡检模式：本接口默认只出报告，未执行任何写操作。真实删旧灌新请走「灌入」；确需在此实验执行请显式传 experimental:true + apply:true + confirm:true')
  }
  // S6：maxAgeMs 不接受外部传值（core 层固定钳到 10 分钟），防止旧报告被复活
  return await getUpdater(b.platformId).apply(b.ids, {
    apply: b.apply === true, confirm: b.confirm === true,
    owner: b.owner || null,
    allowNoStateMigration: b.allowNoStateMigration === true
  })
}))

// 打开数据目录：Web 版无「资源管理器」概念，返回路径供展示/复制
route('POST', '/api/datadir', guard(() => ({ path: DATA_DIR })))

// ---------------- HTTP 服务 ----------------
// 登录门禁（v1.10.0）：/api/health 与 /api/auth/* 公开，其余 /api/*（含 SSE）一律要求会话；
// 静态页面公开（登录界面就在 index.html 里，登录后才有数据可见）。
function isPublicApi(pathname) {
  if (pathname === '/api/health') return true
  if (pathname.startsWith('/api/auth/')) return true
  return false
}

const server = http.createServer(async (req, res) => {
  // P-1429 安全基线头：在入口统一 setHeader（writeHead 之前设置都生效，导出附件路径也覆盖）
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('X-Frame-Options', 'SAMEORIGIN')
  res.setHeader('Referrer-Policy', 'no-referrer')
  let pathname = '/'
  try { pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname) } catch (e) {}
  try {
    if (req.method === 'GET' && pathname === '/api/events') {
      if (!currentUser(req)) return sendJson(res, 401, { ok: false, error: '未登录或登录已过期', authRequired: true })
      return sseHandler(req, res)
    }
    if (pathname.startsWith('/api/')) {
      if (!isPublicApi(pathname) && !currentUser(req)) {
        return sendJson(res, 401, { ok: false, error: '未登录或登录已过期', authRequired: true })
      }
    }
    for (const r of routes) {
      if (r.method !== req.method || r.pattern !== pathname) continue
      let raw = null
      let body = {}
      if (req.method === 'POST' || req.method === 'PUT') {
        raw = await readBody(req)
        if (r.pattern !== '/api/db/import') body = parseJsonBody(raw) // 导入接口原文交给 mergeFrom 解析
      }
      return await r.handler(req, res, { body, raw })
    }
    if (req.method === 'GET' || req.method === 'HEAD') return staticHandler(req, res, pathname)
    return sendJson(res, 404, { ok: false, error: 'not found: ' + pathname })
  } catch (e) {
    // 分发层异常（如 parseJsonBody 的非法 JSON）落在这里，同样打上失败标记
    res.setHeader('X-Lxh-Error', '1')
    return sendJson(res, 200, { ok: false, error: String((e && e.message) || e) })
  }
})

// P-1429 纠正旧注释：requestTimeout 只约束"接收整个请求"的阶段（Node 文档语义），
// 处理与响应时长不受它管——爬取是"先收完请求、再跑几分钟、最后响应"，不会被切断。
// 之前设 0 等于放弃 Slowloris 防线（慢连接永不超时），恢复默认值即可两全。
server.requestTimeout = 300000
server.headersTimeout = 60000
server.keepAliveTimeout = 75000

// ---------------- 启动 ----------------
store = new Store(DATA_DIR)
hunter = new Hunter(store, emitAll)
// 网络加速配置（爬取代理/强制代理/jsDelivr 开关/自定义镜像）在启动时同步到网络层
require('../core/net').applyConfig(store.config)

server.listen(PORT, '0.0.0.0', () => {
  const portNote = (PUBLIC_PORT && PUBLIC_PORT !== PORT)
    ? `外部访问端口 ${PUBLIC_PORT}（容器内监听 ${PORT}）`
    : `端口 ${PORT}（容器部署时请按宿主机映射端口访问）`
  pushLog({
    msg: `音源猎手 Web/Docker 版已启动：${portNote}，数据目录 ${DATA_DIR}（挂载卷迁移数据；界面功能与 PC 桌面版一致）`,
    module: '系统', level: 'info', at: Date.now()
  })
  console.log(`[web] lx-hunter-pc listening on :${PORT}${PUBLIC_PORT && PUBLIC_PORT !== PORT ? ` (public :${PUBLIC_PORT})` : ''}, dataDir=${DATA_DIR}`)

  // 定时巡检 / 定时爬取（与桌面版同一套逻辑，v1.9.0 起爬取可接自动灌入）
  // 「每分钟检查一次」是**轮询节奏**，不是**执行频率**：到期判据 = 距上次执行 ≥ 设置里的间隔，
  // 所以设 2 天就是每 2 天跑一次（最多晚 1 分钟），容器需保持运行。
  setInterval(() => {
    try {
      if (!store || !hunter) return
      const cfg = store.config
      if (!cfg.patrolEnabled || hunter.job.running) return
      const sched = patrolSchedule(cfg, store.db.patrol, Date.now())
      const last = sched.last
      const hours = sched.hours
      // 主判据仍是「距上次执行 ≥ 设定间隔」；上一轮失败时另按 patrolRetryMinutes 退避。
      // 关键：触发前就写 lastAttempt。旧代码只在 runPatrol 成功收尾写 lastRun，推送服务端一关，
      // 每分钟轮询都会判「到期」并真跑一轮，日志被 fetch failed 刷屏（2026-11-06 实测）。
      if (Date.now() - last >= hours * 3600 * 1000 || sched.dueByRetry) {
        store.db.patrol = Object.assign({}, store.db.patrol, { lastAttempt: Date.now(), lastError: null })
        store.saveDb()
        pushLog({
          msg: sched.failed
            ? `上次巡检未成功，按失败重试间隔 ${sched.retryMinutes} 分钟后重试…`
            : `定时巡检到期（间隔 ${formatIntervalHours(hours)}），开始重测已灌入音源…`,
          module: '巡检', level: 'info', at: Date.now()
        })
        hunter.runPatrol()
          .then(() => {
            store.db.patrol = Object.assign({}, store.db.patrol, { lastError: null })
            store.saveDb()
          })
          .catch(e => {
            const msg = String((e && e.message) || e)
            store.db.patrol = Object.assign({}, store.db.patrol, { lastError: msg })
            store.saveDb()
            pushLog({
              msg: `定时巡检失败：${msg}；已按 ${sched.retryMinutes} 分钟延后重试，不会每分钟重复尝试（可在设置里调整失败重试间隔，或关闭「启用定时巡检」）`,
              module: '巡检', level: 'error', at: Date.now()
            })
          })
      }
    } catch (e) {}
  }, 60 * 1000)

  // v1.14.1：「未知源」冻结的短周期复查（与巡检无关，独立定时器）
  // 背景（2026-11-24 实测）：豆包 v9.1.0 判 unloaded 冻在 12:27:31，17950 在 12:44:36
  // 就自愈加载成功，但冻结表只在「灌入 / 巡检收尾」重算，巡检间隔 24h → 界面顶着红色
  // 「未知源·冻结」十几个小时，用户点灌入也是 skip。unloaded 是唯一会**服务端自愈**的
  // 冻结类型（removed/disabled/isolated 是用户主动处置，必须继续等 24h 不被误改）。
  // 代价控制：refreshUnloadedVeto 内部第一件事就是查有没有 unloaded/vm-blocked，没有就零请求直接返回，
  // 所以这个 15 分钟轮询在正常情况下不发任何 HTTP。
  const VETO_UNLOADED_RECHECK_MS = 15 * 60 * 1000
  setInterval(() => {
    try {
      if (!store || !hunter) return
      if (hunter.job && hunter.job.running) return          // 有任务在跑就跳过，那几条链路自己会刷
      const veto = (store.db && store.db.veto) || {}
      let hasUnloaded = false
      for (const k of Object.keys(veto)) {
        const v = veto[k]
        if (v && (v.type === 'unloaded' || v.type === 'vm-blocked') && !v.partial) { hasUnloaded = true; break }
      }
      if (!hasUnloaded) return                              // ⑤ 零请求快路径
      const last = Number(store.db.vetoUnloadedCheckAt) || 0
      if (Date.now() - last < VETO_UNLOADED_RECHECK_MS) return
      // 节流水位：**只记内存，不在这里落盘**（v1.14.2 性能修复，2026-11-24）。
      // 为什么删：紧跟的 refreshUnloadedVeto() 真解冻时会自己 saveDb()，那次会把水位一起
      // 落盘；这里再单独写一次，等于把整份 data/sources.json（生产 36MB 级、每天 96 轮）
      // 白白重写一遍，纯冗余 IO。
      // 代价：只有「本轮没解冻 / 提前 return」时水位不持久化，进程重启后立刻多跑一次核对；
      // 核对幂等（只读一次服务端 list，无变化不改任何东西），可以接受。
      // ★ 内存赋值必须保留：去掉它 last 恒为 0，15 分钟节流会失效、退化成每分钟一次。
      store.db.vetoUnloadedCheckAt = Date.now()
      hunter.refreshUnloadedVeto()
        .then(r => {
          if (r && r.checked) store.db.vetoUnloadedCheckAt = Date.now()
        })
        .catch(e => {
          pushLog({
            msg: `「未知源」自动复查失败：${String((e && e.message) || e).slice(0, 120)}；15 分钟后重试`,
            module: '灌入', level: 'warn', at: Date.now()
          })
        })
    } catch (e) {}
  }, 60 * 1000)   // 每分钟探一次「到点没到点」，实际执行间隔由 VETO_UNLOADED_RECHECK_MS 决定

  setInterval(() => {
    try {
      if (!store || !hunter) return
      const cfg = store.config
      if (!cfg.crawlScheduleEnabled || hunter.job.running) return
      const hours = Math.max(1, Number(cfg.crawlIntervalHours) || 24)
      // v1.13.0：到期判据统一走 db.crawlNextAt —— 配额重置时间、代理/镜像健康度、失败退避
      // 都由 runCrawl 收尾的 _finishCrawlSchedule 算好写进去，定时器只做「到没到点」。
      // 老数据没有该字段时回落「上次成功 + 间隔」，行为与升级前一致。
      const due = Number(store.db.crawlNextAt) || ((store.db.lastCrawl || 0) + hours * 3600 * 1000)
      if (Date.now() < due) return
      // v1.17（配额优化 #5）：上一轮「开跑后即被杀」（无正常收尾）→ 推迟，避免重启后立刻重跑整轮
      try {
        const chk = hunter.crawlAttemptInterrupted()
        if (chk.interrupted) {
          const waitMin = Math.ceil((10 * 60 * 1000 - chk.ageMs) / 60000)
          pushLog({ msg: `定时爬取：上一轮 ${Math.max(0, Math.round(chk.ageMs / 60000))} 分钟前刚启动即中断（进程重启），推迟 ${Math.max(1, waitMin)} 分钟再判，避免重复整轮烧配额`, module: '爬取', level: 'info', at: Date.now() })
          return
        }
      } catch (e) {}
      const span = formatIntervalHours(hours)
      if (cfg.crawlAutoImport) {
        pushLog({ msg: `定时爬取到期（间隔 ${span}），开始「增量爬取 → 检测 → 自动灌入」…`, module: '爬取', level: 'info', at: Date.now() })
        hunter.runAutoPipeline().catch(e => pushLog({ msg: '定时任务失败：' + String((e && e.message) || e), module: '爬取', level: 'error', at: Date.now() }))
      } else {
        pushLog({ msg: `定时爬取到期（间隔 ${span}），开始增量爬取（文件树 + Releases 资产）…`, module: '爬取', level: 'info', at: Date.now() })
        hunter.runCrawl({ incremental: true }).catch(e => pushLog({ msg: '定时爬取失败：' + String((e && e.message) || e), module: '爬取', level: 'error', at: Date.now() }))
      }
    } catch (e) {}
  }, 60 * 1000)

  // 通用自动复检定时器：每小时轮询。R1 失败聚类日志只受总开关 enabled 管（与自动挡解耦），
  // 保持 clusterIntervalHours 每周语义；R3 自动只读复检受 aiSchedulePlan（自动挡）管。
  // 水位：R1 用 db.aiLastClusterAt，R3 用 aiSchedulePlan 内部水位；无论成败都推进，避免刷屏；全程静默。
  setInterval(async () => {
    try {
      if (!store) return
      const cfg = store.config.aiReview || {}
      const { aiSchedulePlan, selectScope } = require('../core/aiSchedule')
      const plan = aiSchedulePlan(cfg, store.db.aiAutoReview || {}, Date.now())
      // ① R1 失败聚类日志：受 enabled + autoActions.clusterLog 授权位管（默认开，保留既有零误伤自动化）
      if (cfg.enabled && (!cfg.autoActions || cfg.autoActions.clusterLog !== false)) {
        const rawHours = cfg.clusterIntervalHours || 168
        const intervalMs = Math.max(1, Number(rawHours) || 168) * 3600 * 1000
        const last = Number(store.db.aiLastClusterAt) || 0
        if (Date.now() - last >= intervalMs) {
          try {
            const fail = store.getSources().filter(e => e && (e.error || e.status === 'dead' || e.status === 'quarantined'))
            const out = await ai().run('R1', { entries: fail, trigger: 'auto', logOnly: true })
            pushLog({ msg: clusterLogMsg(out, 'auto'), module: 'AI复检', level: 'info', at: Date.now() })
          } catch (e) {}
          try { store.db.aiLastClusterAt = Date.now(); store.saveDb() } catch (e) {}
        }
      }
      // ② v1.16：AI 判非音源仓库的门控自动拉黑（R10）。与 main/index.js 镜像。
      // 独立水位 db.aiR10LastAt（不用 plan.due：plan.due 的水位只由下面 ③ 段推进，而 ③ 段被
      // autoLlmReviewEnabled 默认关挡着 return，会导致开了 R10 却没开③时每小时重跑验真烧配额）。
      const r10Hours = Math.min(720, Math.max(1, Number(cfg.autoIntervalHours) || 24))
      const r10GapMs = r10Hours * 3600 * 1000
      const r10Last = Number(store.db.aiR10LastAt) || 0
      const r10Due = !r10Last || Date.now() - r10Last >= r10GapMs
      if (cfg.enabled && cfg.autoEnabled && cfg.autoActions && cfg.autoActions.R10 === true && r10Due && plan.activeNow) {
        let ranAt = Date.now()
        try {
          const out = await hunter.pruneAiRepos({})
          if (out && out.blocked && out.blocked.length) {
            pushLog({ msg: `AI 自动拉黑非音源仓库：${out.blocked.length} 个（三重旁证+门控全过）`, module: 'AI复检', level: 'warn', at: Date.now() })
          }
        } catch (e) {
          const busy = /已有任务在运行/.test(String((e && e.message) || e))
          if (busy) ranAt = 0
          pushLog({ msg: 'AI 自动拉黑未执行：' + String((e && e.message) || e).slice(0, 120), module: 'AI复检', level: 'info', at: Date.now() })
        } finally {
          if (ranAt) { try { store.db.aiR10LastAt = ranAt; store.saveDb() } catch (_) {} }
        }
      }
      // ③ 自动只读复检：受自动挡开关/到期/时段控制；选范围 → 逐条 R3 只读分析，只产建议、不执行。
      // 独立开关 autoLlmReviewEnabled 默认关：该路径每轮 20-60 次 LLM 仅产无人消费的 applied 标记，
      // 零进化价值；R1 本地聚类/自生长（①，已在上面）不受影响。评测达标后再开此开关。
      if (!cfg.autoLlmReviewEnabled) return
      if (!plan.due || !plan.activeNow) return
      let batchError = null   // 失败退避信号：本轮同步失败写进 lastError（静默但可查，退避据此生效）
      // 异步（fire-and-forget）失败可能在本轮 finally 之后才 reject，回调里直接落库 lastError，
      // 否则等不到下一轮 while 就丢了信号。lastRun 只在同步轮成功时更新。
      const markAsyncError = (e) => {
        try {
          const prev = store.db.aiAutoReview || {}
          store.db.aiAutoReview = Object.assign({}, prev, { lastError: String((e && e.message) || e).slice(0, 300) })
          store.saveDb()
        } catch (_) {}
      }
      try {
        const ids = selectScope(store.getSources(), plan.scope, plan.limit, Date.now()) || []
        let done = 0, marked = 0
        for (const id of ids) {
          try {
            const src = store.getSources().find(e => e && String(e.id) === String(id)) || {}
            const text = [src.error, src.status].filter(Boolean).join(' / ')
            const name = src.name || src.lxName || src.scriptName || ''
            const r = ai().run('R3', { entryId: id, trigger: 'auto', text, name })
            if (r && typeof r.then === 'function') awaitIgnore(r, markAsyncError)
            // 自动铺轨：R4/R5 授权位开启且 gate 放行时产建议（v1.15 不再写 applied）。
            // R6/R7 高危不自动产；真实执行只在评测沙箱 executor 里。
            if (cfg.autoActions && (cfg.autoActions.R4 === true || cfg.autoActions.R5 === true)) {
              const runExec = async () => {
                const kinds = []
                if (src.updateUrl) kinds.push('R4')
                if (src.error || src.status === 'dead') kinds.push('R5')
                for (const k of kinds) {
                  const rr = await ai().run(k, {
                    entryId: id, trigger: 'auto',
                    text: '名称：' + name + '\n状态/错误：' + text + (k === 'R4' ? '\n更新地址：' + src.updateUrl : ''),
                    evidence: [{ key: 'autoScope', ok: true }]
                  })
                  if (rr && rr.autoMarked) marked++
                }
              }
              const p = runExec(); if (p && typeof p.then === 'function') awaitIgnore(p, markAsyncError)
            }
            done++
          } catch (e) { batchError = batchError || e }
        }
        pushLog({ msg: 'AI 自动只读复检：本轮处理 ' + done + ' 条' + (marked ? '；授权通过 ' + marked + ' 条（仅建议，未执行业务）' : ''), module: 'AI复检', level: 'info', at: Date.now() })
      } catch (e) { batchError = batchError || e } finally {
        // 水位喂全：lastAttempt 恒推进；成功写 lastRun 并清 lastError；失败保留/写 lastError 触发退避。
        try {
          const prev = store.db.aiAutoReview || {}
          const patch = { lastAttempt: Date.now() }
          if (!batchError) patch.lastRun = Date.now()
          patch.lastError = batchError ? String((batchError && batchError.message) || batchError).slice(0, 300) : null
          store.db.aiAutoReview = Object.assign({}, prev, patch)
          store.saveDb()
        } catch (e) {}
      }
    } catch (e) {}
  }, 60 * 60 * 1000).unref?.()
  function awaitIgnore(p, onError) { try { p.catch(onError || (() => {})) } catch (e) { if (onError) onError(e) } }
})
