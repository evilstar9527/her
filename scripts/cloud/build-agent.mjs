// Build locally. The network can only supply JSON requests, never a program
// or workspace configuration. The SSH fallback shares the same session code.
import {createHash} from 'node:crypto'
import {codexRpc} from '../../src/tasks/session-adapter/rpc.mjs'
import {queueMessageId} from '../../src/tasks/session-adapter/flight.mjs'
import {activateDesktop,queueCodex,codexOwner} from '../../src/core/nodes/codex-control.mjs'
import {sessionProgram} from '../../src/core/nodes/ssh-sessions.mjs'
import {remoteGuard} from '../../src/tools/work/remote.mjs'
import {readFileSync,writeFileSync,copyFileSync} from 'node:fs'
import {join,isAbsolute} from 'node:path'
import {execFileSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
const dir=process.argv[2]
if(process.platform==='darwin')execFileSync('/usr/bin/swiftc',['-O',fileURLToPath(new URL('./mac-screen.swift',import.meta.url)),'-o',join(dir,'mac-power')])
const {roots,desktop,namespace,includeHome,nativeIndex,controlSocket,device='mac',legacySessionIds=false,desktopQueue=false}=JSON.parse(readFileSync(0,'utf8'))
if(!desktop||!Object.values(roots).every(isAbsolute))throw Error('invalid Mac profile')
const profile={roots,desktop,namespace,includeHome,nativeIndex,controlSocket,device,legacySessionIds,root:Object.values(roots)[0],settings:remoteGuard()}
writeFileSync(join(dir,'profile'),createHash('sha256').update(JSON.stringify([roots,desktop,namespace,includeHome,nativeIndex,controlSocket,...(legacySessionIds?[device,true]:[])])).digest('hex'),{mode:0o600})
writeFileSync(join(dir,'worker.mjs'),sessionProgram(true)+
  '\nlet body=""; for await(const chunk of process.stdin.setEncoding("utf8"))body+=chunk;'+
  '\nawait serveSession({...'+JSON.stringify(profile)+',queueBin:JSON.parse(body).localQueue?'+JSON.stringify(desktopQueue?'/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex':'/opt/homebrew/bin/codex')+':null,request:JSON.parse(body)})\n',{mode:0o600})
copyFileSync(new URL('./mac-agent.mjs',import.meta.url),join(dir,'agent.mjs'))
copyFileSync(new URL('./claude-channel.mjs',import.meta.url),join(dir,'claude-channel.mjs'))
writeFileSync(join(dir,'queue-mode'),desktopQueue?'desktop':'cli',{mode:0o600})

// Package only the isolated smoke harness. No dependency on the live checkout.
const fixture=readFileSync(new URL('./check-codex.mjs',import.meta.url),'utf8')
  .split('\n').filter(s=>!s.startsWith('import ')||!s.includes("from '../../")).join('\n')
writeFileSync(join(dir,'probe.mjs'),["import crypto from 'node:crypto'",codexRpc,queueMessageId,queueCodex,codexOwner,activateDesktop,
  'const sessionProgram=()=>'+JSON.stringify(sessionProgram(true)),fixture].join('\n'),{mode:0o600})
