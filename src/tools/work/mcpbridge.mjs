// 本机 mcp-bridge（~/.mcp-bridge-local）接入飞书私聊会话：
// - MCP 服务器 tb：{ type: 'http', url: .../~mcp, headersHelper }，claude 自己跑 headersHelper 从钥匙串取 agent SK，mcp.json 里不落 SK
// - 系统提示里的"工具目录"：节点路径 + 常用工具名（大节点带参数签名），让模型直接 tb_call，省掉 tb_search / tb_help 的几轮。
//   缓存在 ~/.her/tb-catalog.json，过期（catalogTtlMin）后先用旧的、后台刷新；拉不到（mcp-bridge 没起、钥匙串读不到）就不注入目录、
//   也不挂 tb（省得 claude 启动时连一个连不上的服务器），只记日志，chat 照常跑。5 分钟后再试。
// 拉目录用 headersHelper 取的 agent SK（非 admin，和会话里看到的一致）；SK 只放在内存里的请求头，不打印、不写文件。
import { execFile } from 'node:child_process'
import path from 'node:path'
import { config, STATE_DIR } from '../../infrastructure/config.mjs'
import { readJSON, writeFileAtomic, log, redact, registerSecret, clip, oneLine, mapLimit } from '../../infrastructure/util.mjs'

export const CATALOG_FILE = path.join(STATE_DIR, 'tb-catalog.json')
export const FAIL_RETRY_MS = 5 * 60 * 1000
const REQ_TIMEOUT_MS = 4000

export const tbServer = (tb) => ({ type: 'http', url: tb.url, headersHelper: tb.headersHelper })

// headersHelper 的输出（JSON 对象）→ 请求头。出错信息里不带 stdout
export function helperHeaders(file, { timeoutMs = 5000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, [], { timeout: timeoutMs, maxBuffer: 64 * 1024 }, (err, stdout) => {
      if (err) return reject(new Error(`headersHelper 失败（exit ${err.code ?? err.signal ?? '?'}）`))
      let h
      try { h = JSON.parse(stdout) } catch { return reject(new Error('headersHelper 输出不是 JSON')) }
      if (!h || typeof h !== 'object' || Array.isArray(h)) return reject(new Error('headersHelper 输出不是对象'))
      for (const v of Object.values(h)) registerSecret(String(v).replace(/^Bearer\s+/i, '')) // 万一进了错误信息/日志也会被脱敏
      resolve(h)
    })
  })
}

// ---------------- 拉取 ----------------
const isExcluded = (p, exclude = []) => exclude.some((e) => p === e || p.startsWith(`${e}/`))
// /~tree → 叶子节点（kind 不是 directory、没有 children）
export function leafNodes(tree, exclude = []) {
  const out = []
  const walk = (n) => {
    for (const c of n?.children || []) {
      if (!c?.path || isExcluded(c.path, exclude)) continue
      if (c.children?.length || c.kind === 'directory') walk(c)
      else out.push({ path: c.path, description: c.description || '' })
    }
  }
  walk(tree)
  return out
}

// 返回 [{ path, description, cmds: [{ name, effect, h, inputSchema? }] }]；pinned 里的工具另拉一次单工具 ~help 取参数
export async function fetchNodes({ url, headers, exclude = [], pinned = {}, fetchFn = fetch, timeoutMs = REQ_TIMEOUT_MS }) {
  const base = new URL(url).origin
  const get = async (p) => {
    const r = await fetchFn(`${base}/${p}`, { headers: { ...headers, accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) })
    if (!r.ok) throw new Error(`GET /${p.replace(/\?.*/, '')} → HTTP ${r.status}`)
    return r.json()
  }
  const leaves = leafNodes(await get('~tree'), exclude)
  return mapLimit(leaves, 4, async (n) => {
    let cmds = []
    try { cmds = ((await get(`${n.path}/~help`)).cmds || []).filter((c) => c?.name) } catch (e) { log(`mcp-bridge 目录：${n.path} 拉取失败（跳过）：${redact(e.message)}`) }
    const pins = (pinned[n.path] || []).filter((name) => cmds.some((c) => c.name === name))
    const schemas = await mapLimit(pins, 4, async (name) => { try { return (await get(`${n.path}/${name}/~help`)).cmds?.[0]?.inputSchema || null } catch { return null } })
    pins.forEach((name, i) => { const c = cmds.find((x) => x.name === name); if (c && schemas[i]) c.inputSchema = schemas[i] })
    return { ...n, cmds }
  })
}

// ---------------- 渲染（纯函数） ----------------
const ARG_PRIORITY = ['owner', 'repo', 'pullNumber', 'pull_number', 'issueNumber', 'issue_number', 'number', 'ref', 'sha', 'path', 'query', 'q', 'state', 'branch', 'perPage', 'per_page', 'limit', 'sort', 'direction']
// 参数签名：必填在前，可选带 ?（按常用程度取前几个）
export function signature(name, schema, maxOptional = 3) {
  const props = Object.keys(schema?.properties || {})
  if (!props.length) return name
  const req = new Set(schema.required || [])
  const rank = (p) => { const i = ARG_PRIORITY.indexOf(p); return i < 0 ? 99 : i }
  const required = props.filter((p) => req.has(p)).sort((a, b) => rank(a) - rank(b))
  const optional = props.filter((p) => !req.has(p)).sort((a, b) => rank(a) - rank(b)).slice(0, maxOptional).map((p) => `${p}?`)
  return `${name}(${[...required, ...optional].join(', ')})`
}

const HEADER = [
  '## 工具目录（本机 mcp-bridge，MCP 服务器 tb）',
  '用 tb_call {"path":"<节点>/<工具>","args":{…}} 直接调，下列路径不用先 tb_search / tb_help；参数拿不准再 tb_help（? = 可选）。写操作先跟 用户 确认。brain 用直连的 mcp__brain__*，不走 tb。',
  'github 列表接口返回整份对象（会超长落盘）：查 PR / commit / issue 优先 gh CLI（--json 选字段），用 tb 时 perPage 设小。',
].join('\n')

function renderAt(nodes, { pinned = {}, pinSig, pinN, n, descMax = 36 }) {
  const lines = nodes.map((node) => {
    const pins = (pinned[node.path] || []).map((name) => node.cmds.find((c) => c.name === name)).filter(Boolean).slice(0, pinN)
    const rest = node.cmds.filter((c) => !pins.includes(c)).sort((a, b) => (a.effect === 'read' ? 0 : 1) - (b.effect === 'read' ? 0 : 1)) // 读操作在前（sort 稳定）
    const picked = pins.length ? pins : rest.slice(0, n)
    const names = picked.map((c) => (pins.length && pinSig ? signature(c.name, c.inputSchema) : c.name))
    const more = node.cmds.length - picked.length
    const desc = clip(oneLine(node.description), descMax)
    return `- ${node.path}（${desc ? `${desc}；` : ''}${node.cmds.length} 个工具）${names.length ? `：${names.join(' · ')}` : ''}${more > 0 && names.length ? `；其余 ${more} 个用 tb_search` : ''}`
  })
  return [HEADER, ...lines].join('\n')
}

// 不超过 max 字：逐级减少（参数签名 → 每个节点列几个工具），最后按行截断
export const CATALOG_LEVELS = [
  { pinSig: true, pinN: 12, n: 6 }, { pinSig: true, pinN: 12, n: 4 }, { pinSig: true, pinN: 8, n: 3 },
  { pinSig: false, pinN: 12, n: 3 }, { pinSig: false, pinN: 6, n: 2, descMax: 16 }, { pinSig: false, pinN: 4, n: 0, descMax: 0 },
]
export function renderCatalog(nodes, { max = 1500, pinned = {} } = {}) {
  const usable = nodes.filter((x) => x.cmds?.length)
  if (!usable.length) return ''
  let text = ''
  for (const lv of CATALOG_LEVELS) { text = renderAt(usable, { pinned, ...lv }); if (text.length <= max) return text }
  const lines = text.split('\n')
  while (lines.length > 2 && lines.join('\n').length > max) lines.pop()
  return lines.join('\n').slice(0, max)
}

// ---------------- 缓存 ----------------
let inflight = null
async function refresh({ tb, file, now, fetchFn, headersFn }) {
  try {
    const headers = await headersFn(tb.headersHelper)
    const nodes = await fetchNodes({ url: tb.url, headers, exclude: tb.exclude || [], pinned: tb.pinned || {}, fetchFn })
    const text = renderCatalog(nodes, { max: tb.catalogMax || 1500, pinned: tb.pinned || {} })
    if (!text) throw new Error('目录为空（没有可见的工具）')
    writeFileAtomic(file, JSON.stringify({ at: now(), ok: true, nodes: nodes.map((x) => `${x.path}:${x.cmds.length}`), text }, null, 2) + '\n', 0o600)
    return text
  } catch (e) {
    const error = redact(e?.name === 'TimeoutError' ? '请求超时' : e?.cause?.code || e.message)
    log(`mcp-bridge 工具目录拉取失败（本次不注入目录、不挂 tb，${FAIL_RETRY_MS / 60000} 分钟后再试）：${error}`)
    try { writeFileAtomic(file, JSON.stringify({ at: now(), ok: false, error }, null, 2) + '\n', 0o600) } catch {}
    return ''
  }
}

// 探活：mcp-bridge 能连上但不响应（挂住）时，claude 启动会卡在连 tb 上约 30 秒。挂 tb 之前用很短的超时探一下（任何 HTTP 响应都算活着），
// 探不通就本次不挂 tb、不注入目录，FAIL_RETRY_MS 内不再探（直接不挂）
let probeFailAt = 0
export const resetProbe = () => { probeFailAt = 0 }
export async function probeAlive(url, { fetchFn = fetch, timeoutMs = 500, now = Date.now } = {}) {
  if (probeFailAt && now() - probeFailAt < FAIL_RETRY_MS) return false
  try {
    const r = await fetchFn(`${new URL(url).origin}/healthz`, { signal: AbortSignal.timeout(timeoutMs) })
    try { await r.body?.cancel?.() } catch {}
    probeFailAt = 0
    return true
  } catch (e) {
    probeFailAt = now()
    log(`mcp-bridge 探活失败（${e?.name === 'TimeoutError' ? `${timeoutMs}ms 没响应` : redact(e?.cause?.code || e.message)}），${FAIL_RETRY_MS / 60000} 分钟内私聊会话不挂 tb`)
    return false
  }
}

// 返回 { server, catalog }：mcp-bridge 可用时 server = tb 的 MCP 定义、catalog = 目录文本；不可用或没启用时都为空。永不抛错。
// 缓存新鲜直接用；过期但有旧目录：先用旧的，后台刷新；没有可用缓存：等刷新（每个请求 4 秒超时）。有目录时先探活（probeAlive），探不通不挂
export async function chatMcpBridge({ tb = config.chat.mcpBridge, file = CATALOG_FILE, now = Date.now, fetchFn = fetch, headersFn = helperHeaders, probe = (u) => probeAlive(u, { fetchFn, now }) } = {}) {
  if (!tb?.enabled || !tb.url) return { server: null, catalog: '' }
  try {
    const c = readJSON(file, null)
    const age = c ? now() - (c.at || 0) : Infinity
    const ttl = (tb.catalogTtlMin ?? 60) * 60000
    let catalog = ''
    if (c?.ok && c.text && age < ttl) catalog = c.text
    else if (c && !c.ok && age < FAIL_RETRY_MS) catalog = ''
    else {
      inflight ||= refresh({ tb, file, now, fetchFn, headersFn }).finally(() => { inflight = null })
      if (c?.ok && c.text) { inflight.catch(() => {}); catalog = c.text } else catalog = await inflight
    }
    if (!catalog || !(await probe(tb.url))) return { server: null, catalog: '' }
    return { server: tbServer(tb), catalog }
  } catch (e) {
    log(`mcp-bridge 接入失败（本次不接）：${redact(e.message)}`)
    return { server: null, catalog: '' }
  }
}
