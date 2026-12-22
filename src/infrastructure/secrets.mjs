import {readFileSync} from 'node:fs'
import {join} from 'node:path'

export function cloudSecret(name){
  if(!process.env.HER_EDGE_DIR||process.env.HER_OFFLINE==='1')return null
  const values=JSON.parse(readFileSync(join(process.env.HER_EDGE_DIR,'providers.json'),'utf8'))
  if(!Object.hasOwn(values,name))return null
  registerSecret(values[name])
  return values[name]
}
// macOS 钥匙串。service 统一加前缀 local-assistant.（项目改名为 her 之前的历史名字；保持不变，免得搬运已存的密钥），值只在内存里流转，读出来就登记到脱敏表。
import { spawn } from 'node:child_process'
import { run, registerSecret, childEnv } from './util.mjs'

export const PREFIX = 'local-assistant.'
const SECURITY = '/usr/bin/security'
const svc = (name) => (name.startsWith(PREFIX) ? name : PREFIX + name)

// HER_OFFLINE=1（测试环境，见 scripts/test-env.mjs）：一律读不到钥匙串，任何代码路径都换不到真实 token、发不出真实消息/邮件
const offline = () => process.env.HER_OFFLINE === '1'

export async function get(service, account) {
  if (offline()) return null
  if(process.env.HER_EDGE_DIR)return cloudSecret(svc(service)+"/"+account)
  try {
    const { stdout } = await run(SECURITY, ['find-generic-password', '-s', svc(service), '-a', account, '-w'], { timeout: 15000 })
    const v = stdout.replace(/\n$/, '')
    registerSecret(v)
    return v
  } catch (e) {
    if (e.code === 44) return null // 没有这一项
    throw new Error(`读取钥匙串 ${svc(service)}/${account} 失败：${e.message}`)
  }
}

// 不加前缀的完整 service 名（her 改名后新加的条目，如 her.companion-mail）
export async function getService(service, account) {
  if (offline()) return null
  if(process.env.HER_EDGE_DIR)return cloudSecret(service+"/"+account)
  try {
    const { stdout } = await run(SECURITY, ['find-generic-password', '-s', service, '-a', account, '-w'], { timeout: 15000 })
    const v = stdout.replace(/\n$/, '')
    registerSecret(v)
    return v
  } catch (e) {
    if (e.code === 44) return null
    throw new Error(`读取钥匙串 ${service}/${account} 失败：${e.message}`)
  }
}

// 值通过 `security -i` 的 stdin 传入，不出现在进程参数里（ps 看不到）
export const quoteForSecurity = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
export async function set(service, account, value) {
  if (!value || /[\r\n]/.test(value)) throw new Error('值不能为空，也不能包含换行')
  registerSecret(value)
  const line = `add-generic-password -U -s ${quoteForSecurity(svc(service))} -a ${quoteForSecurity(account)} -w ${quoteForSecurity(value)}\n`
  await run(SECURITY, ['-i'], { input: line, timeout: 15000 })
}

// 解析 `security dump-keychain`（不带 -d，不含任何密码数据）里属于本项目的条目
export function parseDump(text) {
  const out = []
  for (const block of text.split(/^keychain: /m)) {
    const s = block.match(/"svce"<blob>="([^"]*)"/)?.[1]
    if (!s?.startsWith(PREFIX)) continue
    out.push({ service: s.slice(PREFIX.length), account: block.match(/"acct"<blob>="([^"]*)"/)?.[1] ?? '' })
  }
  return out
}
export async function list() {
  const { stdout } = await run(SECURITY, ['dump-keychain'], { timeout: 30000 })
  return parseDump(stdout)
}

// 按 {ENV: [service, account]} 从钥匙串取值注入环境变量后运行命令（stdio 直通），返回退出码
export async function runWith(envMap, cmd, args = []) {
  const extra = {}
  for (const [k, [service, account]] of Object.entries(envMap)) {
    const v = await get(service, account)
    if (v == null) throw new Error(`钥匙串里没有 ${svc(service)}/${account}`)
    extra[k] = v
  }
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: 'inherit', env: childEnv(extra) })
    child.on('error', reject)
    child.on('exit', (code) => resolve(code ?? 1))
  })
}
