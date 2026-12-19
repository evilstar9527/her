// 网络是否可用：对模型 API 的 origin 发一次 HTTPS HEAD（5 秒墙钟上限，结果缓存 30 秒）。
// 为什么不用 DNS / TCP：Clash fake-ip 下任何域名都解析得到（198.18.x.x），Clash TUN 还会在本机直接接下 TCP 握手，断网时也显示"通"。
// HTTPS 要和对端真正完成 TLS 握手并拿到 HTTP 响应：任何状态码（含 4xx/5xx）= 通；超时 / TLS / 连接错误 = 不通。
// 用途：断网（夜里合盖、Wi-Fi 没连上）时 claude -p 调用直接快速失败（NetworkError），不起进程、不重试，distill / 交接摘要据此提前收手，
// 定时任务不记失败（不是任务本身的问题，联网后下一次 tick 照常跑）。
// 地址取 ~/.claude/settings.json 的 ANTHROPIC_BASE_URL（没有用 api.anthropic.com）；是 IP / localhost 时不查（本机代理之类，交给调用本身）
import net from 'node:net'

export class NetworkError extends Error {
  constructor(msg) { super(msg); this.name = 'NetworkError'; this.network = true }
}

const cache = new Map() // origin → { at, ok }
export const CACHE_MS = 30000

// 'chatgpt.com' / 'https://x.y/v1' → 'https://x.y'
export const originOf = (url) => { try { return new URL(/^[a-z][\w+.-]*:\/\//i.test(url) ? url : `https://${url}`).origin } catch { return 'https://api.anthropic.com' } }

export async function online(url = 'https://api.anthropic.com', { timeoutMs = 5000, fetchFn = fetch, now = Date.now } = {}) {
  const origin = originOf(url)
  const host = new URL(origin).hostname.replace(/^\[|\]$/g, '')
  if (host === 'localhost' || net.isIP(host)) return true
  const c = cache.get(origin)
  if (c && now() - c.at < CACHE_MS) return c.ok
  const ok = await Promise.resolve()
    .then(() => fetchFn(origin, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) }))
    .then((r) => { r?.body?.cancel?.().catch(() => {}); return true }, () => false)
  cache.set(origin, { at: now(), ok })
  return ok
}
export const clearNetCache = () => cache.clear()

// 不通就抛 NetworkError
export async function assertOnline(url, opts) {
  if (!(await online(url, opts))) throw new NetworkError(`网络不可用（连不上 ${originOf(url)}），跳过这次模型调用`)
}
