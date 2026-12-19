// Herdr 的 SSH ControlMaster 复用同一条连接。socket 不在时只允许直连同一已知主机。
// 不把系统提示、消息或用户数据拼进远程 shell；第一行是启动参数，其余是 Claude stream-json。
import fs from 'node:fs'
import { guardSettings } from './guard.mjs'

const quote = s => "'" + s.replaceAll("'", "'\\''") + "'"
const guard = fs.readFileSync(new URL('./guard.mjs', import.meta.url)).toString('base64')
const hook = `node --input-type=module -e 'import {guardDecision} from "data:text/javascript;base64,${guard}";import fs from "node:fs";const r=guardDecision(JSON.parse(fs.readFileSync(0,"utf8")));if(r)console.log(JSON.stringify(r))'`

// SSH 断开 / 本机进程被停止时，清理本轮独立进程组，避免远端继续跑。
function remoteMain() {
  const lines = require('node:readline').createInterface({ input: process.stdin })
  let child, complete = false
  function stop() {
    if (!child || complete) return
    const kill = signal => { try { process.kill(-child.pid, signal) } catch {} }
    kill('SIGTERM')
    setTimeout(() => kill('SIGKILL'), 3000).unref()
  }
  for (const sig of ['SIGTERM', 'SIGHUP', 'SIGINT']) process.once(sig, stop)
  lines.on('line', line => {
    if (!child) {
      const { args, cwd } = JSON.parse(line)
      process.env.PATH = process.env.HOME + '/.local/bin:' + process.env.PATH
      child = require('node:child_process').spawn('claude', args, { cwd, detached: true, stdio: ['pipe', 'inherit', 'inherit'] })
      child.stdin.on('error', () => {})
      child.on('exit', code => process.exit(code ?? 1))
    } else if (line === 'EOF') {
      complete = true
      child.stdin.end()
    } else child.stdin.write(line + '\n')
  })
  lines.on('close', stop)
}

export function remoteCommand(machine, args) {
  const { socket, target, cwd } = machine
  const opts = ['-T', '-oBatchMode=yes', '-oStrictHostKeyChecking=yes', '-oForwardAgent=no', '-oConnectTimeout=8', '-oServerAliveInterval=15', '-oServerAliveCountMax=3']
  if (socket && fs.existsSync(socket)) opts.push('-S', socket)
  return {
    exe: '/usr/bin/ssh',
    args: [...opts, '--', target, 'node -e ' + quote('(' + remoteMain.toString() + ')()') + ' her-chat-remote'],
    header: JSON.stringify({ cwd, args: [...args, '--strict-mcp-config', '--settings', JSON.stringify(guardSettings(hook))] }),
  }
}
