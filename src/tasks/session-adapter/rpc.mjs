// Adapted from session-adapter/client/adapter.mjs via sync.sh
import {spawn} from 'node:child_process'
const VERSION='1.0.0'
async function codexRpc(fn, timeoutMs = 600000) {
  const p = spawn(process.env.COMPANION_CODEX_BIN||'codex', ['app-server'], { stdio: ['pipe', 'pipe', 'ignore'] })
  let id = 0, buf = ''
  const closed=new Promise((_,reject)=>{const fail=()=>reject(Error("Codex disconnected"));p.once("exit",fail);p.on("error",fail);p.stdin.on("error",fail)})
  const timer=setTimeout(()=>p.kill(),timeoutMs);timer.unref()
  const pending = new Map(), waiters = new Set()
  p.stdout.on('data', (d) => {
    buf += d; let k
    while ((k = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, k); buf = buf.slice(k + 1)
      let m; try { m = JSON.parse(line) } catch { continue }
      if (m.id != null && pending.has(m.id)) { const h = pending.get(m.id); pending.delete(m.id); m.error ? h.no(new Error(m.error.message || JSON.stringify(m.error))) : h.ok(m.result) }
      else if (m.method) for (const w of waiters) if (w.pred(m)) { waiters.delete(w); w.ok(m.params) }
    }
  })
  const req = (method, params) => new Promise((ok, no) => { const i = ++id; pending.set(i, { ok, no }); p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: i, method, params }) + '\n') })
  const waitFor = (pred, ms = timeoutMs) => new Promise((ok, no) => { const w = { pred, ok }; waiters.add(w); setTimeout(() => { waiters.delete(w); no(new Error('超时')) }, ms).unref() })
  try {
    await Promise.race([closed,req('initialize', { clientInfo: { name: 'companion', title: 'Companion', version: VERSION }, capabilities: {} })])
    p.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'initialized' }) + '\n')
    return await Promise.race([fn({ req, waitFor }),closed])
  } finally { clearTimeout(timer);p.kill() }
}
export {codexRpc}
