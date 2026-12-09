'use strict'
/**
 * v1.14：追更链「内容身份校验」测试
 *
 * ============================================================================
 * 为什么改（实测依据）
 * ============================================================================
 * 旧口径：updateTip.url 的域名必须属于「这个音源自己的已知域名集合」，否则跳过。
 * 生产日志 18 天 443 条「追更跳过」，**全部**是这个原因，去重后 20 个独立 case。
 * 逐个实测后发现其中 3 个是真误伤：
 *   · raw.githubusercontent.com/luanmuc/lx-music-source/... → 真脚本 v9.3.3 R83（豆包）
 *   · zrcdy.dpdns.org/lx/xinghai-music-source.js          → 真脚本 v2.3.0（星海）
 *   · animemusic.bzxhkj.com/v2/index.php                  → 真脚本 v3.0.1
 * 还有两个是作者的正版分发页（vers.php），页面里几十个 .js 直链，含最新 v3.2.23。
 *
 * 结论：域名只是弱信号（脚本托管在 GitHub、运行时连 API 域、同伙换备用域都正常），
 * 真正该问的是「下载下来的内容是不是它自己」。
 *
 * ============================================================================
 * 新口径
 * ============================================================================
 *   · 域名 → 软信号（只记日志，不再一票否决）
 *   · 内容身份校验 → 硬闸门：真音源脚本 + @name 与本源同源 + 版本严格更高
 *   · 直链脚本 / 分发页里的 .js / 直链 zip → 自动采
 *   · 网盘分享页 / APK → 不采，写 manualReason 进「需手动更新」清单
 *   · 通过身份校验的追更条目 updateTipVerified=true，不再被 R9 硬规则无条件废掉
 */
const path = require('path')
const fs = require('fs')
const os = require('os')

const ROOT = path.resolve(__dirname, '..')
const CORE = (n) => path.join(ROOT, 'src', 'core', n)

const { Hunter, checkUpdateTipContentIdentity, isVerifiedUpdateEntry, isUpdateUrlEntry, preferRealSource } =
  require(CORE('hunter'))
const { Store } = require(CORE('store'))

/**
 * 造一个最小可用的 zip（STORE 方式，不压缩）——只为测试解压路径，不追求通用性。
 * 结构：每个文件 local header + data，最后 central directory + EOCD。
 */
function makeZip (files) {
  const zlib = require('zlib')
  const locals = []
  const centrals = []
  let offset = 0
  for (const f of files) {
    const nameBuf = Buffer.from(f.path, 'utf8')
    const dataBuf = Buffer.isBuffer(f.data) ? f.data : Buffer.from(String(f.data), 'utf8')
    const comp = zlib.deflateRawSync(dataBuf)
    const crc = crc32(dataBuf)
    const lh = Buffer.alloc(30)
    lh.writeUInt32LE(0x04034b50, 0)
    lh.writeUInt16LE(20, 4)
    lh.writeUInt16LE(0x0800, 6)      // bit 11 = UTF-8 文件名
    lh.writeUInt16LE(8, 8)           // deflate
    lh.writeUInt32LE(crc, 14)
    lh.writeUInt32LE(comp.length, 18)
    lh.writeUInt32LE(dataBuf.length, 22)
    lh.writeUInt16LE(nameBuf.length, 26)
    lh.writeUInt16LE(0, 28)
    const local = Buffer.concat([lh, nameBuf, comp])
    locals.push(local)
    const ch = Buffer.alloc(46)
    ch.writeUInt32LE(0x02014b50, 0)
    ch.writeUInt16LE(20, 4)
    ch.writeUInt16LE(20, 6)
    ch.writeUInt16LE(0x0800, 8)
    ch.writeUInt16LE(8, 10)
    ch.writeUInt32LE(crc, 16)
    ch.writeUInt32LE(comp.length, 20)
    ch.writeUInt32LE(dataBuf.length, 24)
    ch.writeUInt16LE(nameBuf.length, 28)
    ch.writeUInt32LE(offset, 42)
    centrals.push(Buffer.concat([ch, nameBuf]))
    offset += local.length
  }
  const centralBuf = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(files.length, 8)
  eocd.writeUInt16LE(files.length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([Buffer.concat(locals), centralBuf, eocd])
}

let crcTable = null
function crc32 (buf) {
  if (!crcTable) {
    crcTable = new Int32Array(256)
    for (let n = 0; n < 256; n++) {
      let c = n
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1
      crcTable[n] = c
    }
  }
  let c = 0 ^ -1
  for (let i = 0; i < buf.length; i++) c = (c >>> 8) ^ crcTable[(c ^ buf[i]) & 0xFF]
  return (c ^ -1) >>> 0
}

let pass = 0
let fail = 0
const fails = []
function ok (name, cond, extra) {
  if (cond) { pass++; console.log('  PASS  ' + name) }
  else { fail++; fails.push(name + (extra ? '  :: ' + extra : '')); console.log('  FAIL  ' + name + (extra ? '  :: ' + extra : '')) }
}

/** 造一个像模像样的音源脚本 */
function src (name, version, body) {
  return '/**\n * @name ' + name + '\n * @version ' + version + '\n */\n' +
    (body || 'globalThis.lx={EVENT_NAMES:{request:"request"},on(){},request(){}};\n')
}

// ---------------- 假网络（同 r9 测试的做法：模块加载前换掉 net） ----------------
function loadHunterWithFakeNet (fetchImpl) {
  const netPath = require.resolve(CORE('net'))
  const netReal = require(netPath)
  const fetched = []
  const fakeNet = Object.assign({}, netReal, {
    crawlFetch: async function (url, opts) {
      fetched.push(String(url))
      return fetchImpl(String(url), opts)
    }
  })
  const saved = require.cache[netPath]
  require.cache[netPath] = { id: netPath, filename: netPath, loaded: true, exports: fakeNet }
  const hunterPath = require.resolve(CORE('hunter'))
  const savedHunter = require.cache[hunterPath]
  delete require.cache[hunterPath]
  const hunterMod = require(CORE('hunter'))
  if (saved) require.cache[netPath] = saved
  else delete require.cache[netPath]
  if (savedHunter) require.cache[hunterPath] = savedHunter
  else delete require.cache[hunterPath]
  return { Hunter: hunterMod.Hunter, fetched }
}

/** 统一的响应构造：body 可以是字符串或 Buffer，ct 控制 Content-Type */
function res (body, ct) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8')
  return {
    res: {
      ok: true,
      status: 200,
      headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? (ct || 'application/javascript') : null) },
      arrayBuffer: async () => buf,
      text: async () => buf.toString('utf8')
    },
    url: '',
    mirror: 'stub',
    attempts: []
  }
}
function resp (url, body, ct) {
  const r = res(body, ct)
  r.url = url
  return r
}

function mkHunter (HunterCls, entries) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lxh-ident-'))
  const store = new Store(dir)
  store.db.sources = entries || {}
  const h = Object.create(HunterCls.prototype)
  h.store = store
  h.emit = () => {}
  h.logs = []
  h.log = (msg, mod, level) => { h.logs.push({ msg: String(msg), mod, level }) }
  h.job = { running: false, cancel: false, progress: {}, step: '' }
  h.batchId = 'ident-test'
  h._dir = dir
  return h
}

function mkEntry (id, tips, extra) {
  return Object.assign({
    id,
    name: '星海音乐源',
    lxName: '星海音乐源',
    scriptName: '星海音乐源',
    scriptVersion: '2.3.0',
    apiHosts: ['api.example.com'],
    updateTips: tips,
    status: 'ok',
    usable: false,
    deprecated: false
  }, extra || {})
}

function cleanup (h) {
  try { fs.rmSync(h._dir, { recursive: true, force: true }) } catch (e) {}
}

const addedIds = (h) => Object.keys(h.store.db.sources || {}).filter(id => String(id).indexOf('updateurl::') === 0)

async function main () {
  // ==========================================================================
  console.log('\n=== ① 内容身份校验：纯函数口径 ===')
  // ==========================================================================
  {
    const e = { lxName: '星海音乐源', scriptName: '星海音乐源', scriptVersion: '2.3.0' }

    // 同名 + 更高版本 → 通过并标 verified
    const r1 = checkUpdateTipContentIdentity(e, src('星海音乐源', '3.2.23'), { url: 'https://a/x.js', hostKnown: true })
    ok('同名 + 更高版本 → ok', r1.ok === true, r1.why)
    ok('同名 + 更高版本 → verified', r1.verified === true, String(r1.versionCmp))
    ok('解析出 @version', r1.meta.version === '3.2.23', JSON.stringify(r1.meta.version))

    // 名字里带版本号也能配对（nameBody 剥版本尾巴）
    const r2 = checkUpdateTipContentIdentity(e, src('星海音乐源 v3.2.23', '3.2.23'), { url: 'https://a/x.js', hostKnown: true })
    ok('@name 里带版本号也能配对', r2.ok === true, r2.why)

    // 陌生域名 + 同名但版本没更高 → 不放行
    const r3 = checkUpdateTipContentIdentity(e, src('星海音乐源', '2.3.0'), { url: 'https://a/x.js', hostKnown: false })
    ok('陌生域名 + 版本没更高 → 拒绝', r3.ok === false, r3.why)
    ok('陌生域名 + 版本没更高 → 不是 verified', r3.verified === false)

    // 陌生域名 + 同名 + 版本更高 → 放行（这正是豆包 GitHub 的误伤场景）
    const r4 = checkUpdateTipContentIdentity(e, src('星海音乐源', '3.2.23'), { url: 'https://raw.githubusercontent.com/x/y/z.js', hostKnown: false })
    ok('陌生域名 + 同名 + 更高版本 → 放行（修误伤）', r4.ok === true, r4.why)
    ok('该情形标为 verified', r4.verified === true)

    // 不同名字 → 拒绝（这是真正的注入攻击面）
    const r5 = checkUpdateTipContentIdentity(e, src('别的音源', '9.9.9'), { url: 'https://a/x.js', hostKnown: true })
    ok('名字不符 → 拒绝（即使域名是它自己的）', r5.ok === false, r5.why)

    // 不是音源脚本（HTML / 宿主插件 / 空）→ 拒绝
    ok('空内容 → 拒绝', checkUpdateTipContentIdentity(e, '', { url: 'https://a/x.js' }).ok === false)
    ok('HTML → 拒绝', checkUpdateTipContentIdentity(e, '<html><body>hi</body></html>', { url: 'https://a/x.js', hostKnown: true }).ok === false)
    ok('宿主插件脚本 → 拒绝',
      checkUpdateTipContentIdentity(e, '/* @name 星海音乐源 */\nconst plugin = { musicUrl(){}, sources:{} }\n', { url: 'https://a/x.js', hostKnown: true }).ok === false)

    // 版本更低 → 不算 verified（已知域名下 ok 可为真，但不会覆盖新版本）
    const r6 = checkUpdateTipContentIdentity(e, src('星海音乐源', '1.0.0'), { url: 'https://a/x.js', hostKnown: true })
    ok('已知域名 + 同名但版本更低 → 不算 verified', r6.verified === false, 'cmp=' + r6.versionCmp)

    // 本地条目名是别名、真实身份在脚本正文 @name 里（实测：我的聚合音源 / 小熊猫）
    const alias1 = {
      lxName: '我的聚合音源', scriptName: '我的聚合音源', scriptVersion: '2026-11-25',
      code: '/*! @name lx-animemusic\n * @version 2.0.0 */\nglobalThis.lx={EVENT_NAMES:{},on(){},request(){}};\n'
    }
    const r7 = checkUpdateTipContentIdentity(alias1, src('lx-animemusic', '3.0.1'), { url: 'https://a/x.js', hostKnown: false })
    ok('本地是别名 + 正文 @name 相符 → 认作同一音源', r7.ok === true, r7.why)
    ok('该情形标为 verified', r7.verified === true)

    const alias2 = {
      lxName: '小熊猫', scriptName: '小熊猫', scriptVersion: 'v1.1.1',
      code: '/*! @name Free listen\n * @version v1.1.1 */\nglobalThis.lx={EVENT_NAMES:{},on(){},request(){}};\n'
    }
    const r8 = checkUpdateTipContentIdentity(alias2, src('Free listen', 'v1.1.2'), { url: 'https://a/x.js', hostKnown: false })
    ok('别名 + 正文 @name 相符（Free listen）→ 通过', r8.ok === true, r8.why)

    // 但别名不能变成"什么名字都认"——正文 @name 与下载内容不符仍要拒
    const r9 = checkUpdateTipContentIdentity(alias1, src('完全无关音源', '9.0.0'), { url: 'https://a/x.js', hostKnown: false })
    ok('正文 @name 也不符 → 仍然拒绝', r9.ok === false, r9.why)
  }

  // ==========================================================================
  console.log('\n=== ② 直链脚本：陌生域名但内容相符 → 自动采集入库 ===')
  // ==========================================================================
  {
    const body = src('星海音乐源', '3.2.23')
    const { Hunter: H, fetched } = loadHunterWithFakeNet((u) => resp(u, body))
    const h = mkHunter(H, {
      star: mkEntry('star', [{ url: 'https://raw.githubusercontent.com/luanmuc/lx-music-source/master/lx-source.js', msg: '新版' }])
    })
    await h._followUpdateTips({})
    const added = addedIds(h)
    ok('陌生域名 + 同名更高版 → 入库（修豆包类误伤）', added.length === 1, JSON.stringify(Object.keys(h.store.db.sources)))
    ok('入库条目 updateTipVerified=true', added.length === 1 && h.store.db.sources[added[0]].updateTipVerified === true)
    ok('记录采集路径 direct', added.length === 1 && h.store.db.sources[added[0]].updateTipVia === 'direct')
    ok('入库条目带脚本版本', added.length === 1 && h.store.db.sources[added[0]].scriptVersion === '3.2.23')
    ok('只下载了一次', fetched.length === 1, JSON.stringify(fetched))
    cleanup(h)
  }

  // ==========================================================================
  console.log('\n=== ③ 分发页（vers.php 这类）：提取页内 .js 直链并采到最新版 ===')
  // ==========================================================================
  {
    const page = `<html><body><table>
      <tr><td>xinghai-music-sourcev3.2.17.js</td><td>3.2.17</td><td>2026-11-01</td></tr>
      <tr><td><a href="/lx/xinghai-music-sourcev3.2.23.js">xinghai-music-sourcev3.2.23.js</a></td><td>3.2.23</td><td>2026-11-20</td></tr>
    </table></body></html>`
    const scripts = {
      'https://yy.kxwa.top/lx/xinghai-music-sourcev3.2.23.js': src('星海音乐源', '3.2.23'),
      'https://yy.kxwa.top/lx/xinghai-music-sourcev3.2.17.js': src('星海音乐源', '3.2.17')
    }
    const { Hunter: H, fetched } = loadHunterWithFakeNet((u) => {
      if (scripts[u]) return resp(u, scripts[u])
      return resp(u, page, 'text/html; charset=utf-8')
    })
    const h = mkHunter(H, {
      star: mkEntry('star', [{ url: 'https://yy.kxwa.top/lx/vers.php', msg: '新版本发布' }])
    })
    await h._followUpdateTips({})
    const added = addedIds(h)
    ok('从分发页采到脚本并入库', added.length === 1, JSON.stringify(Object.keys(h.store.db.sources)))
    ok('采到的是最新版 3.2.23', added.length === 1 && h.store.db.sources[added[0]].scriptVersion === '3.2.23',
      added.length ? String(h.store.db.sources[added[0]].scriptVersion) : 'none')
    ok('采集路径记为 distribution', added.length === 1 && h.store.db.sources[added[0]].updateTipVia === 'distribution')
    ok('入库条目的 url 指向真实脚本直链（不是分发页）',
      added.length === 1 && /\.js$/.test(String(h.store.db.sources[added[0]].url)),
      added.length ? String(h.store.db.sources[added[0]].url) : 'none')
    ok('下载了分发页 + 至少一个脚本', fetched.length >= 2, JSON.stringify(fetched))
    cleanup(h)
  }

  // ==========================================================================
  console.log('\n=== ④ 分发页里没有同名脚本 → 不瞎采，记进需手动清单 ===')
  // ==========================================================================
  {
    const page = `<html><body><a href="/lx/other-source.js">other</a></body></html>`
    const { Hunter: H } = loadHunterWithFakeNet((u) => {
      if (/\.js$/.test(u)) return resp(u, src('完全不同的音源', '9.0.0'))
      return resp(u, page, 'text/html; charset=utf-8')
    })
    const h = mkHunter(H, {
      star: mkEntry('star', [{ url: 'https://yy.kxwa.top/lx/vers.php', msg: '更新' }])
    })
    await h._followUpdateTips({})
    ok('没有把身份不符的脚本采进来', addedIds(h).length === 0, JSON.stringify(Object.keys(h.store.db.sources)))
    ok('写了 manualReason（进需手动清单）', !!((h.store.db.sources.star.updateTips[0] || {}).manualReason),
      JSON.stringify(h.store.db.sources.star.updateTips))
    cleanup(h)
  }

  // ==========================================================================
  console.log('\n=== ④b 内容已在库里 + 身份相符 → 算「已最新」，不写需手动 ===')
  //   实测踩中：星海 vers.php 的 v3.2.23 早被采过，旧逻辑因 hash 去重把它滤掉，
  //   然后误判成「分发页里没有身份相符的脚本」→ 天天催用户手动下载。
  // ==========================================================================
  {
    const body = src('星海音乐源', '3.2.23')
    const crypto = require('crypto')
    const sha = crypto.createHash('sha256').update(body).digest('hex')
    const { Hunter: H } = loadHunterWithFakeNet((u) => {
      if (/\.js$/.test(u)) return resp(u, body)
      return resp(u, '<html><body><a href="/lx/xinghai-music-sourcev3.2.23.js">dl</a></body></html>', 'text/html; charset=utf-8')
    })
    const h = mkHunter(H, {
      star: mkEntry('star', [{ url: 'https://yy.kxwa.top/lx/vers.php', msg: '更新' }]),
      // 库里已存在同内容条目（未废弃）
      already: { id: 'already', lxName: '星海音乐源', contentHash: sha, deprecated: false, status: 'ok' }
    })
    await h._followUpdateTips({})
    const tip = (h.store.db.sources.star.updateTips[0] || {})
    ok('内容已存在 → 不写 manualReason', !tip.manualReason, JSON.stringify(tip))
    ok('内容已存在 → 记为已跟进（不反复重试）',
      Array.isArray(h.store.db.sources.star.followedUpdateUrls) && h.store.db.sources.star.followedUpdateUrls.length === 1,
      JSON.stringify(h.store.db.sources.star.followedUpdateUrls))
    ok('内容已存在 → 不重复入库', addedIds(h).length === 0, JSON.stringify(Object.keys(h.store.db.sources)))
    cleanup(h)
  }

  // ==========================================================================
  console.log('\n=== ④c 内容已在库里但被误废 → 追更顺手恢复（实测：豆包 v9.3.3 被 v8.14.0 挤掉） ===')
  // ==========================================================================
  {
    const body = src('星海音乐源', '3.2.23')
    const crypto = require('crypto')
    const sha = crypto.createHash('sha256').update(body).digest('hex')
    const { Hunter: H } = loadHunterWithFakeNet((u) => resp(u, body))
    const h = mkHunter(H, {
      star: mkEntry('star', [{ url: 'https://example.com/new.js', msg: '更新' }]),
      // 库里已存在同内容条目，但被「同名旧版本」误废
      old: {
        id: 'old', lxName: '星海音乐源', contentHash: sha, deprecated: true,
        dupOf: 'older', dupReason: '同名旧版本（已有更新版本）', status: 'ok',
        deep: { checkedAt: Date.now(), depth: 'full', platforms: { wy: { status: 'usable' }, kw: { status: 'usable' } } }
      }
    })
    await h._followUpdateTips({})
    const old = h.store.db.sources.old
    ok('被误废的同内容条目被恢复', old.deprecated === false, String(old.deprecated))
    ok('恢复后 dupOf/dupReason 已清空', !old.dupOf && !old.dupReason, JSON.stringify([old.dupOf, old.dupReason]))
    ok('恢复后按 deep 证据重算 usable', old.usable === true, String(old.usable))
    ok('记了恢复日志', h.logs.some(l => /误废/.test(l.msg)), JSON.stringify(h.logs.map(l => l.msg).slice(-3)))
    cleanup(h)
  }

  // ==========================================================================
  console.log('\n=== ⑤ 网盘分享页 / APK → 不下载，写 manualReason ===')
  // ==========================================================================
  {
    const { Hunter: H, fetched } = loadHunterWithFakeNet(() => ({ res: null, url: '', attempts: [] }))
    const h = mkHunter(H, {
      n1: mkEntry('n1', [{ url: 'https://pan.quark.cn/s/abc123', msg: '网盘更新' }]),
      n2: mkEntry('n2', [{ url: 'https://www.kdocs.cn/l/cpb2oArQ6mUA', msg: '文档更新' }])
    })
    await h._followUpdateTips({})
    ok('网盘/文档页一条都没下载', fetched.length === 0, JSON.stringify(fetched))
    ok('网盘写了 manualReason',
      /网盘|登录/.test(String((h.store.db.sources.n1.updateTips[0] || {}).manualReason || '')),
      String((h.store.db.sources.n1.updateTips[0] || {}).manualReason))
    ok('文档页写了 manualReason',
      /网盘|登录/.test(String((h.store.db.sources.n2.updateTips[0] || {}).manualReason || '')),
      String((h.store.db.sources.n2.updateTips[0] || {}).manualReason))
    ok('都没有入库', addedIds(h).length === 0, JSON.stringify(Object.keys(h.store.db.sources)))
    cleanup(h)
  }

  // ==========================================================================
  console.log('\n=== ⑥ 直链 zip → 解压取脚本，身份相符才采 ===')
  // ==========================================================================
  {
    const zipBuf = makeZip([
      { path: 'xinghai-music-source.js', data: src('星海音乐源', '3.2.23') },
      { path: 'readme.txt', data: '说明文件，不是脚本' }
    ])
    const { Hunter: H } = loadHunterWithFakeNet((u) => resp(u, zipBuf, 'application/zip'))
    const h = mkHunter(H, {
      star: mkEntry('star', [{ url: 'https://example.com/dl/star.zip', msg: '打包更新' }])
    })
    await h._followUpdateTips({})
    const added = addedIds(h)
    ok('zip 里的音源脚本被采到', added.length === 1, JSON.stringify(Object.keys(h.store.db.sources)))
    ok('采集路径记为 zip', added.length === 1 && h.store.db.sources[added[0]].updateTipVia === 'zip',
      added.length ? String(h.store.db.sources[added[0]].updateTipVia) : 'none')
    ok('没把 readme.txt 当脚本采', added.every(id => !/readme/.test(String(h.store.db.sources[id].url))))
    cleanup(h)
  }

  // ==========================================================================
  console.log('\n=== ⑦ 去重衔接：已验证的追更条目不再被 R9 硬规则无条件废掉 ===')
  // ==========================================================================
  {
    const real = { id: 'real1', lxName: '星海音乐源', scriptName: '星海音乐源', scriptVersion: '2.3.0' }
    const verified = { id: 'updateurl::abc:def', lxName: '星海音乐源', updateTipVerified: true }
    const unverified = { id: 'updateurl::abc:xyz', lxName: '星海音乐源' }

    ok('isUpdateUrlEntry 认追更条目', isUpdateUrlEntry(verified) === true)
    ok('isVerifiedUpdateEntry 只认已验证的', isVerifiedUpdateEntry(verified) === true && isVerifiedUpdateEntry(unverified) === false)
    ok('真音源 vs 未验证追更 → 真音源胜（原 R9 防护不变）', preferRealSource(real, unverified) === real)
    ok('真音源 vs 已验证追更 → 无硬规则倾向（交给正常裁决）', preferRealSource(real, verified) === null)
    ok('已验证 vs 未验证 → 已验证方胜', preferRealSource(verified, unverified) === verified)
    ok('两个都真音源 → 无倾向', preferRealSource(real, { id: 'real2' }) === null)

    // betterKeeper 行为：未验证追更输，已验证追更走正常裁决（版本更高的赢）
    const { Hunter: H } = loadHunterWithFakeNet(() => ({ res: null, url: '', attempts: [] }))
    const h = mkHunter(H, {})
    const realOld = { id: 'real1', lxName: '星海音乐源', scriptVersion: '2.3.0' }
    const vNew = { id: 'updateurl::a:b', lxName: '星海音乐源', scriptVersion: '3.2.23', updateTipVerified: true }
    ok('未验证追更不能挤掉真音源', h.betterKeeper(realOld, { id: 'updateurl::a:c', lxName: '星海音乐源' }) === true)
    ok('已验证的更新版可以按版本胜出', h.betterKeeper(vNew, realOld) === true,
      JSON.stringify([vNew.scriptVersion, realOld.scriptVersion]))
    cleanup(h)
  }

  // ==========================================================================
  console.log('\n=== ⑧ 安全闸门没有被放宽（源码断言） ===')
  // ==========================================================================
  {
    const s = fs.readFileSync(CORE('hunter.js'), 'utf8')
    ok('第①层 checkUpdateTipUrl 仍在下载前调用', /checkUpdateTipUrl\(tip\.url\)/.test(s))
    ok('第③层 解析 IP 判定仍在', /_checkUpdateTipResolvedIp\(v\.host\)/.test(s))
    ok('逐跳 guard 仍在（重定向不能跳出白名单）', /REDIRECT_BLOCKED/.test(s) && /allowedHosts\.has\(hv\.host\)/.test(s))
    ok('恶意指纹硬否决仍在', /isMaliciousHash\(sha\)/.test(s))
    ok('内容身份校验是入库前的必经一步', /checkUpdateTipContentIdentity\(/.test(s))
    ok('网盘/APK 不落库（走 manualReason 分支）', /manualReason/.test(s))
  }

  console.log('\n' + (fail ? '✗' : '✓') + ' updateurl-content-identity: PASS ' + pass + ' / FAIL ' + fail)
  if (fail) {
    console.log('\n失败项：')
    for (const f of fails) console.log('  - ' + f)
    process.exit(1)
  }
  process.exit(0)
}

main().catch(e => { console.error('测试异常:', e); process.exit(1) })
