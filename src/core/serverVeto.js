'use strict'
/**
 * 服务端动作 → 本地「冻结」标记（v1.13.0）
 *
 * 要解决的问题
 * ------------
 * lx-music 侧对灌进去的音源做处置（整源禁用 / 单平台禁用 / 自检护栏隔离 / 删除）之后，
 * hunter 这一侧完全不知情：账本对账只会「把记录摘掉」，于是下一轮定时灌入又把它灌回去，
 * 用户在网页上删三次，它回来三次。
 *
 * 这里把「服务端的动作」翻译成本地冻结标记，冻结期间**任何灌入目标都不再上传该音源**，
 * 直到音源内容（contentHash）发生变化 —— 上游发了新版本才值得再试一次。
 *
 * 「部分平台被禁」为什么不冻结（2026-11-12 用户纠正）
 * ------------------------------------------------
 * 只禁了 mg 的源，kw/wy 照样能出歌 —— 它是**还能用的源**。整源冻结会连它的更新都不许推，
 * 那是把「用户嫌 mg 不通」误当成「这个源废了」。
 * 所以只做**展示标记**（partial=true，界面上告诉用户「它在 mg 上被你关掉了」），
 * 不参与灌入拦截；只有「整源禁用 / 全部平台都禁 / 删除 / 护栏隔离」才是真的判死。
 *
 * 冻结只针对「同一份字节」：上游改了内容（sha 变了）就自动解冻。
 *
 * 纯函数设计：不读写文件、不碰 store，方便单测（tests/server-veto.test.js）。
 */

/** 冻结类型（写进 db.veto[eid].type，供界面与服务端动作对应展示） */
const VETO_TYPES = {
  DISABLED: 'disabled',                    // 整源被禁用（服务端 enabled=false）
  PLATFORM_DISABLED: 'platform-disabled',  // 单平台 / 部分平台被禁用
  REMOVED: 'removed',                      // 服务端已删除（手动删除或巡检移除）
  ISOLATED: 'isolated',                    // 自检护栏隔离（CPU 热点等）
  UNLOADED: 'unloaded',                    // 服务端试运行加载失败、未注册任何平台（未知源）
  // v1.14.2（2026-11-24）：服务端因「需要原生 VM 而没加白」把启用回滚了。
  // 为什么必须独立成一种 type、绝不能复用 UNLOADED：
  //   回滚后 lxserver 的 apiStatus 被 delete，list 回来的这条**根本没有 status 字段**，
  //   而 refreshUnloadedVeto 里 unloaded 的解冻判据是
  //     srv.status === 'failed' && Array.isArray(srv.supportedSources) && length === 0
  //   对 status===undefined 恒为 false → 首个 tick 就会判成「已恢复」而把整类误解冻。
  // 本类型的解冻判据单独写：**只认 srv.enabled === true**（见 refreshUnloadedVeto）。
  VM_BLOCKED: 'vm-blocked'
}

const TYPE_LABEL = {
  disabled: '服务端已禁用该音源',
  'platform-disabled': '服务端已禁用它的部分平台',
  removed: '服务端已删除该音源',
  isolated: '被服务端自检护栏隔离',
  unloaded: '服务端加载不出任何平台（未知源）',
  'vm-blocked': '服务端因它需要原生 VM 而拒绝了启用'
}

/** 多平台取并集时的优先级：删除 > 隔离 > 零平台 > 整源禁用 > 单平台禁用（越"重"越优先） */
// vm-blocked 排在 unloaded 之后、disabled 之前：它比「用户主动停用」更轻（原因明确、可自愈），
// 但比「未知源」更需要人动手（得去服务端加白），所以也不该被 disabled 盖掉。
const VETO_PRIORITY = { removed: 4, isolated: 3, unloaded: 2.5, 'vm-blocked': 2.2, disabled: 2, 'platform-disabled': 1 }

/**
 * 从「服务端列表 + 本地账本 + 上一层冻结表」算出新的冻结表。
 *
 * @param {object} p
 * @param {object} p.imported            本地账本 store.imported（eid → rec）
 * @param {object} p.sources             本地音源库 store.db.sources（eid → entry），只用来取 contentHash
 * @param {Array}  p.serverList          服务端音源列表（含 id/enabled/disabledSources）
 * @param {string} p.activePlatformId    当前账号 id（老记录归当前选中账号）
 * @param {object} [p.prev]              上一层冻结表 db.veto
 * @param {string[]} [p.isolatedIds]     被服务端护栏隔离的服务端条目 id
 * @param {Map<string,Set<string>>|object} [p.pendingLxIds] eid → 该音源「替换灌入自己删掉、
 *        尚未装回」的服务端 id 集合。对这些 (eid, lxId) 暂不判 REMOVED —— 这是我们自己的
 *        中间态（轻量 B 案，db.pendingReplace），不是用户手动删；否则「已删未装」会被
 *        冻成 removed，旧版再也回不来。按 eid+lxId 精确豁免，不误放用户删掉的其它条目。
 * @param {number} [p.now]
 * @returns {{veto:object, added:number, updated:number, cleared:number, kept:number}}
 */
function computeVeto(p) {
  const imported = p.imported || {}
  const sources = p.sources || {}
  const serverList = Array.isArray(p.serverList) ? p.serverList : []
  const activeId = p.activePlatformId || null
  const prev = p.prev && typeof p.prev === 'object' ? p.prev : {}
  const isolated = new Set((p.isolatedIds || []).filter(x => x != null).map(String))
  const now = p.now || Date.now()
  // 替换灌入中间态：eid → 自己删掉、还没装回的 lxId 集合（轻量 B 案）
  const pending = p.pendingLxIds instanceof Map ? p.pendingLxIds : (p.pendingLxIds && typeof p.pendingLxIds === 'object' ? p.pendingLxIds : {})
  const pendingFor = (eid) => {
    const v = pending instanceof Map ? pending.get(eid) : pending[eid]
    if (v == null) return null
    return v instanceof Set ? v : new Set((Array.isArray(v) ? v : [v]).filter(x => x != null).map(String))
  }

  const byServerId = new Map()
  for (const s of serverList) {
    if (s && s.id != null) byServerId.set(String(s.id), s)
  }

  const veto = {}
  let added = 0
  let updated = 0
  let kept = 0
  let cleared = 0

  for (const [eid, rec] of Object.entries(imported)) {
    if (!rec) continue
    const pid = p.platformId || activeId
    const lxId = recLxIdOn(rec, pid, activeId)
    if (lxId == null) continue                    // 该账号上没灌入过 → 谈不上「服务端动作」
    const e = sources[eid]
    if (!e) continue                              // 本地条目已删 → 不用冻结
    const sha = e.contentHash || ''

    const old = prev[eid] || null
    // 内容变了 = 上游发了新版：旧的处置结论作废（用户口径「直到该音源有更新为止」）
    if (old && old.sha && sha && old.sha !== sha) { cleared++; continue }

    const srv = byServerId.get(String(lxId))
    let type = ''
    let detail = ''
    let partial = false
    let offList = []

    if (!srv) {
      // 轻量 B：这条 lxId 是替换灌入自己刚删、还没装回的中间态 → 暂不判删除冻结，
      // 让下一轮还能重试把旧版装回（恢复/超时后 pendingReplace 会被清掉，那时才是真删）。
      const pend = pendingFor(eid)
      if (pend && pend.has(String(lxId))) continue
      type = VETO_TYPES.REMOVED
      detail = '服务端列表里已找不到这条音源（手动删除或巡检移除）'
    } else if (isolated.has(String(lxId))) {
      type = VETO_TYPES.ISOLATED
      detail = '服务端自检护栏隔离了它（多为 CPU 占用异常）'
    } else if (srv.status === 'failed' && Array.isArray(srv.supportedSources) && srv.supportedSources.length === 0) {
      // 零平台「未知源」：服务端试运行加载失败、一个平台都没注册出来（17950 实测：
      // status=failed 来自 loadUserApi 失败，supportedSources=[] 来自 info.sources 为空）。
      // 只有「明确报了空数组」才冻结：老服务端不报该字段(undefined)时不猜，避免整库误伤；
      // status 非 failed（如刚灌入未自检）也不冻，避免锁死「灌入→验证→启用」闭环。
      // 脚本更新后 contentHash 变化会自动解冻（见上方 sha 比对）。
      type = VETO_TYPES.UNLOADED
      detail = '服务端试运行加载失败、未注册任何平台（未知源）；脚本更新后自动解冻'
    } else if (rec.needUnsafeVM === true && srv.enabled === false && srv.disableReason !== 'after-import' && srv.disableReason !== 'load-failed') {
      // v1.14.2（2026-11-24）：服务端因「脚本需要原生 VM 而没加白」把启用回滚了。
      // 为什么单列：这类源在服务端是 enabled=false 且**没有 status 字段**（回滚时 apiStatus
      // 被 delete），不先拦住就会落进下面的 disabled 分支，被当成「用户主动停用」冻 24h ——
      // 而它其实只差一个 VM 白名单，用户加白那一刻就好了，和 unloaded 一样属于会自愈的一类。
      // rec.needUnsafeVM 来自 hunter 自己 toggle 时服务端响应里的 requireUnsafe/VM_DISABLED。
      // 覆盖范围：**只覆盖 hunter 发起的启用**；用户在 lxserver 网页手动启用/加白拿不到该响应，
      // 那种情况仍按 disabled 处理（如实标注，不当成完备信号）。
      //
      // ★ 必须排除 disableReason === 'after-import'（2026-11-24 联调发现）：
      //   lxserver P2 修好回滚后，after-import 标签会被保住。灌入时的 afterImport toggle
      //   同样会失败并回 requireUnsafe，于是 hunter 也记了 needUnsafeVM=true —— 两个条件
      //   同时成立。而 after-import 的豁免写在下面 `srv.enabled === false` 分支**内部**，
      //   本分支排在它前面，不排除就会抢先命中，把 P2 的核心收益完全抵消：
      //   源照样被冻，且冻成 vm-blocked（严判只认 enabled===true，而 after-import 源
      //   一直 enabled=false）→ 永不自动解冻，比原来的 disabled 更糟。
      //   排除之后它落回 disabled 分支，被既有豁免 continue 掉，符合 lxserver 的语义
      //   （after-import = 灌入时默认停用，等复检验证自动启用，不是用户处置意图）。
      type = VETO_TYPES.VM_BLOCKED
      detail = '服务端需要该脚本以原生 VM 模式运行，未加白所以启用被回滚；' +
        '去服务端给它开 VM 白名单并启用后会自动解冻'
    } else if (srv.enabled === false) {
      // 「灌入后停用」（disableReason=after-import，2026-11-13 与 lxserver 联动）不冻结：
      // 这是灌入落盘时的默认停用，等 lxserver 停用源复检验证后自动启用 ——
      // 不是用户的处置意图。把它当处置打标会锁死「验证→启用」的闭环。
      // 复检判死升级的 probe-dead、用户手动停用的 manual/无标签 照旧冻结。
      // load-failed（启用加载失败被服务端自动回滚）同 after-import 一样会被 sourceDisabledProbe 自动复测启用，不冻结。
      if (srv.disableReason === 'after-import' || srv.disableReason === 'load-failed') { continue }
      type = VETO_TYPES.DISABLED
      detail = srv.disableReason === 'probe-dead'
        ? '服务端复检判定无效，已自动停用（非你手动）'
        : '服务端关闭了该源（enabled=false，非你手动）'
    } else {
      const rawOff = Array.isArray(srv.disabledSources) ? srv.disabledSources.filter(Boolean) : []
      // 剔除「巡检自动关闭的平台」与「hunter 自己巡检关掉（rec.disabledByPatrol）的平台」：
      // 这些不是用户手动关平台，不该据此触发全平台冻结或记部分关闭；老服务端不返回 autoDisabledSources 时为空数组，行为不变。
      const autoSet = new Set((Array.isArray(srv.autoDisabledSources) ? srv.autoDisabledSources : []).map(x => String(x).toLowerCase()))
      const patrolOff = rec.disabledByPatrol === true ? ['kg', 'tx', 'wy', 'kw', 'mg'] : []
      const isNonManual = x => autoSet.has(String(x).toLowerCase()) || patrolOff.indexOf(String(x).toLowerCase()) !== -1
      const off = rawOff.filter(x => !isNonManual(x))
      // 全平台判定仍按「生效的 disabledSources 覆盖 supportedSources」看，但只有手动关闭（或未知归属）的部分算冻结依据：
      // 若生效全关而手动关为空（全被巡检关掉），不触发全平台冻结，也不写 partial 标记。
      const all = Array.isArray(srv.supportedSources) ? srv.supportedSources.filter(Boolean) : []
      if (off.length && all.length && all.every(x => off.indexOf(x) !== -1)) {
        // 全部平台都被关 = 实际等于整源不可用 → 冻结
        type = VETO_TYPES.PLATFORM_DISABLED
        detail = `服务端把它的全部平台都关掉了（${off.join('/')}）`
      } else if (off.length) {
        // 只关了部分平台：源还能用，**不冻结**，只做展示标记
        type = VETO_TYPES.PLATFORM_DISABLED
        partial = true
        offList = off
        detail = `服务端关掉了它的 ${off.join('/')} 平台（其余平台仍可用，不冻结）`
      }
    }

    if (!type) continue
    veto[eid] = {
      type,
      detail,
      // partial=true：只关了部分平台，源仍可用 → isFrozen 会返回 false（只展示不拦截）
      partial: !!partial,
      platforms: offList,
      lxId: String(lxId),
      sha,
      since: old && old.type === type && old.since ? old.since : now,
      at: now
    }
    if (!old) added++
    else if (old.type !== type || old.sha !== sha) updated++
    else kept++
  }

  return { veto, added, updated, cleared, kept }
}

/** 该记录在**指定账号**上的服务端 id（importedTo 优先，退回顶层；老记录归当前选中账号） */
function recLxIdOn(rec, pid, activeId) {
  if (!rec) return null
  // 必须按账号取：同一条音源可能只灌进了 A、还没进 B。拿 A 的 lxId 去 B 的列表里找，
  // 会把「B 还没灌过」误判成「B 上被删了」→ 反向把整条源冻死（multi-import 单测抓过）。
  if (Array.isArray(rec.importedTo)) {
    const hit = rec.importedTo.find(x => x && x.platformId === pid && x.lxId != null)
    if (hit) return hit.lxId
  }
  const top = rec.platformId == null ? activeId : rec.platformId
  if (top === pid && rec.lxId != null) return rec.lxId
  return null
}

/**
 * 该条目此刻是否处于冻结（决定「要不要灌」的唯一判据）。
 * 内容变了（sha 不一致）→ 自动视为解冻，不需要人工操作。
 */
function isFrozen(vetoMap, entry) {
  if (!vetoMap || !entry) return false
  const v = vetoMap[entry.id]
  if (!v) return false
  // 只关了部分平台 → 源还能用，不拦截灌入（2026-11-12 用户纠正）
  if (v.partial) return false
  const sha = entry.contentHash || ''
  if (v.sha && sha && v.sha !== sha) return false
  return true
}

/** 人话原因（日志 / 界面提示共用） */
function vetoReason(v) {
  if (!v) return ''
  const head = TYPE_LABEL[v.type] || v.type
  return v.detail ? head + '：' + v.detail : head
}

/**
 * P1-3 服务端画像（只读纯函数，零请求）：把服务端列表聚合成「可观测缺口画像」。
 *
 * 严禁反哺：本函数只产出统计供落盘/展示，返回值不被任何采集排序、灌入优先级或降权读取。
 * customSourceCount 不纳入（/api/health 当前无此字段，纳入即非 0 请求）。
 *
 * @param {Array} serverList 服务端源列表（含 id/enabled/status/supportedSources/disabledSources/owner）
 * @param {object} imported 本地账本（id -> 记录），用于判断已灌入覆盖，仅计数不驱动行为
 * @param {object} veto 冻结表（id -> {type}），isolated 类型计入 isolated
 * @returns {object|null} 画像；serverList 非数组时返回 null（调用方据此跳过、保留旧值）
 */
function profileServerFleet(serverList, imported, veto) {
  if (!Array.isArray(serverList)) return null
  const v = veto && typeof veto === 'object' ? veto : {}
  const imp = imported && typeof imported === 'object' ? imported : {}
  const platforms = {
    wy: { supported: 0, disabled: 0 }, tx: { supported: 0, disabled: 0 },
    kw: { supported: 0, disabled: 0 }, kg: { supported: 0, disabled: 0 },
    mg: { supported: 0, disabled: 0 }
  }
  const owners = {}
  let enabled = 0, disabled = 0, failed = 0, isolated = 0, importedCount = 0
  for (const s of serverList) {
    if (!s) continue
    if (s.enabled === false || s.status === 'disabled') disabled++
    else enabled++
    if (s.status === 'failed') failed++
    if (v[s.id] && v[s.id].type === VETO_TYPES.ISOLATED) isolated++
    // 支持平台计数：supportedSources 为数组
    const sup = Array.isArray(s.supportedSources) ? s.supportedSources : []
    const off = Array.isArray(s.disabledSources) ? s.disabledSources : []
    for (const p of sup) if (platforms[p]) platforms[p].supported++
    for (const p of off) if (platforms[p]) platforms[p].disabled++
    const owner = s.owner || 'open'
    owners[owner] = (owners[owner] || 0) + 1
  }
  for (const k of Object.keys(imp)) if (imp[k]) importedCount++
  // 缺口平台：服务端可用支撑（supported-disabled）数量最少的平台
  const gapPlatforms = Object.keys(platforms)
    .map(p => ({ platform: p, available: platforms[p].supported - platforms[p].disabled }))
    .sort((a, b) => a.available - b.available)
    .map(x => x.platform)
  return {
    total: serverList.length, enabled, disabled, failed, isolated,
    platforms, gapPlatforms, owners, importedCount,
    at: Date.now(), sampleCount: serverList.length
  }
}

/** 批量：把一批条目按冻结状态分成 {keep, frozen}，供灌入队列过滤与日志统计 */
function splitFrozen(vetoMap, entries) {
  const keep = []
  const frozen = []
  for (const e of entries || []) {
    if (!e) continue
    if (isFrozen(vetoMap, e)) frozen.push({ entry: e, veto: vetoMap[e.id] })
    else keep.push(e)
  }
  return { keep, frozen }
}

module.exports = { VETO_TYPES, VETO_PRIORITY, TYPE_LABEL, computeVeto, isFrozen, vetoReason, splitFrozen, recLxIdOn, profileServerFleet }
