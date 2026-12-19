// MCP stdio 服务器的通用部分：按行分隔的 JSON-RPC 2.0，手写零依赖。brain-server、mail-server 共用。
import readline from 'node:readline'

export const PROTOCOL_VERSION = '2025-06-18'
const ok = (id, result) => ({ jsonrpc: '2.0', id, result })
const fail = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } })

// tools(opts) → 工具列表；call(name, args, opts) → 文本或 Promise<文本>（抛错 = isError 结果）。返回 handle(msg, opts)：通知返回 null，异步工具返回 Promise
export function makeHandler({ serverInfo, instructions = '', tools, call }) {
  return function handle(msg, opts = {}) {
    if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return msg && 'id' in msg && (msg.result !== undefined || msg.error !== undefined) ? null : fail(msg?.id ?? null, -32600, 'Invalid Request')
    }
    const { id, method, params = {} } = msg
    if (!('id' in msg)) return null // notifications/initialized、notifications/cancelled 等
    switch (method) {
      case 'initialize':
        return ok(id, { protocolVersion: PROTOCOL_VERSION, capabilities: { tools: { listChanged: false } }, serverInfo, ...(instructions ? { instructions } : {}) })
      case 'ping':
        return ok(id, {})
      case 'tools/list':
        return ok(id, { tools: tools(opts) })
      case 'tools/call': {
        if (!tools(opts).some((t) => t.name === params.name)) return fail(id, -32602, `未知工具：${params.name}`)
        const done = (text) => ok(id, { content: [{ type: 'text', text }], isError: false })
        const failed = (e) => ok(id, { content: [{ type: 'text', text: e.message }], isError: true })
        try {
          const r = call(params.name, params.arguments || {}, opts)
          return typeof r?.then === 'function' ? r.then(done, failed) : done(r)
        } catch (e) {
          return failed(e)
        }
      }
      default:
        return fail(id, -32601, `Method not found: ${method}`)
    }
  }
}

export function serveLines(handle, { input = process.stdin, output = process.stdout, ...opts } = {}) {
  const rl = readline.createInterface({ input, crlfDelay: Infinity })
  const write = (obj) => obj && output.write(JSON.stringify(obj) + '\n')
  const pending = new Set() // 异步工具调用：输入关闭后等它们写完再结束
  rl.on('line', (line) => {
    if (!line.trim()) return
    let msg
    let p
    try { msg = JSON.parse(line) } catch { p = Promise.resolve(fail(null, -32700, 'Parse error')).then(write) } // 也走微任务，保持应答顺序
    if (!p) p = Array.isArray(msg)
      ? Promise.all(msg.map((m) => handle(m, opts))).then((rs) => rs.filter(Boolean).forEach(write))
      : Promise.resolve(handle(msg, opts)).then(write)
    pending.add(p)
    p.finally(() => pending.delete(p))
  })
  return new Promise((resolve) => rl.on('close', () => Promise.allSettled([...pending]).then(resolve)))
}

// ---------------- Streamable HTTP（无状态，只回 application/json）----------------
// 给 mcp-bridge 挂的节点用（mcp/mail）：只监听 127.0.0.1，且每个请求都要带 Authorization: Bearer <token>（mcp-bridge 节点的 authRef 注入）——
// OrbStack 下任何容器都能经 host.docker.internal 连到本机端口，不能只靠"只听本机"。Host 头只认 127.0.0.1 / localhost（防浏览器 DNS rebinding）。
// GET（SSE 流）/ DELETE 不支持（405）；POST 的通知 / 响应返回 202，请求返回 JSON（批量返回数组）。
import http from 'node:http'
import crypto from 'node:crypto'

const sameToken = (got, want) => {
  const a = crypto.createHash('sha256').update(String(got)).digest(), b = crypto.createHash('sha256').update(String(want)).digest()
  return crypto.timingSafeEqual(a, b)
}
export function httpHandler(handle, { token, path: mcpPath = '/mcp', maxBytes = 1 << 20, opts = {} } = {}) {
  if (!token || String(token).length < 16) throw new Error('HTTP MCP 需要至少 16 位的访问令牌')
  const send = (res, status, body, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(body == null ? '' : JSON.stringify(body)) }
  return (req, res) => {
    const port = req.socket.localPort
    if (![`127.0.0.1:${port}`, `localhost:${port}`].includes(String(req.headers.host || '').toLowerCase())) return send(res, 403, { error: 'forbidden host' })
    const auth = String(req.headers.authorization || '')
    if (!/^Bearer\s+\S+$/i.test(auth) || !sameToken(auth.replace(/^Bearer\s+/i, ''), token)) return send(res, 401, { error: 'unauthorized' }, { 'www-authenticate': 'Bearer' })
    if (new URL(req.url, 'http://x').pathname !== mcpPath) return send(res, 404, { error: 'not found' })
    if (req.method !== 'POST') return send(res, 405, { error: 'method not allowed' }, { allow: 'POST' })
    let size = 0
    const chunks = []
    req.on('data', (c) => { size += c.length; if (size > maxBytes) { send(res, 413, { error: 'too large' }); req.destroy() } else chunks.push(c) })
    req.on('end', async () => {
      if (res.headersSent) return
      let msg
      try { msg = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { return send(res, 400, fail(null, -32700, 'Parse error')) }
      const list = Array.isArray(msg) ? msg : [msg]
      const out = (await Promise.all(list.map((m) => handle(m, opts)))).filter(Boolean)
      if (!out.length) return send(res, 202, null)
      send(res, 200, Array.isArray(msg) ? out : out[0])
    })
  }
}
export function serveHttp(handle, { port, host = '127.0.0.1', token, opts = {} } = {}) {
  const server = http.createServer(httpHandler(handle, { token, opts }))
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => resolve(server))
  })
}
