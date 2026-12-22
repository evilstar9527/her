import {desktopReply,watchTranscript} from './session-watch.mjs'
import {desktopControl,terminalControl} from './client-control.mjs'
import {queueMessageId} from '../../tasks/session-adapter/flight.mjs'
import {activateDesktop,queueCodex,codexOwner} from './codex-control.mjs'
import {codexRpc} from '../../tasks/session-adapter/rpc.mjs'
import {workerSource} from './launch.mjs'
import {remoteTask} from './task-worker.mjs'
import {bounded} from './session-provider.mjs'
import {spawn} from 'node:child_process'
import {readFileSync} from 'node:fs'
import {sshPath,sshArgs,remoteGuard} from '../../tools/work/remote.mjs'
import {readerSource,controlClaude,transcriptText} from '../../tasks/session-stream.mjs'
import {containsSecret,MASK,redact} from '../../infrastructure/util.mjs'
import {repoLabels} from '../../tasks/projects.mjs'

const worker=readFileSync(new URL('./ssh-session-worker.mjs',import.meta.url),'utf8')
const command=sshPath+'node --input-type=module'
const active=new Set(),submitted=new Set()
export async function sshSession(machine,device,request){
  if(!machine?.sessions||!['discover','observe','execute','watch'].includes(request.operation))throw Error('unavailable')
  const write=request.operation==='execute'
  const key=device+'/'+request.id
  if(write){
    if(!['add','resume','redirect','pause'].includes(request.action)||typeof request.text!=='string'||!request.text.trim()||request.text.length>1200||
       containsSecret(request.text)||request.text.includes(MASK)||active.has(key))throw Error('stale')
    if(request.id){
      const stamp=JSON.stringify([key,request.key??[request.binding,request.turn,request.busy,request.last,request.action]])
      if(submitted.has(stamp))throw Error('already submitted')
      submitted.add(stamp)
      if(submitted.size>512)submitted.delete(submitted.values().next().value)
    }
    active.add(key)
  }
  const input={root:machine.cwd,desktop:machine.desktop,controlSocket:machine.controlSocket,roots:machine.roots,nativeIndex:machine.nativeIndex,legacySessionIds:machine.legacySessionIds,namespace:machine.namespace,includeHome:machine.includeHome,device,request,settings:write?remoteGuard():undefined}
  const code=sessionProgram(write)+'\nawait serveSession('+JSON.stringify(input)+')'
  const args=sshArgs(machine)
  if(request.operation==='watch'){
    const {signal,notify}=request
    if(signal.aborted)return
    return new Promise((resolve,reject)=>{
      const child=spawn('/usr/bin/ssh',[...args,command],{stdio:['pipe','pipe','ignore']})
      let buf=''
      const close=()=>{child.kill();finish()}
      const timer=setTimeout(close,25000)
      function finish(code){
        clearTimeout(timer);signal.removeEventListener('abort',close)
        if(signal.aborted||code===0)resolve()
        else reject(Error(child.killed?'worker-timeout':'transport'))
      }
      signal.addEventListener('abort',close,{once:true})
      child.once('error',finish)
      child.once('close',finish)
      child.stdin.on('error',close)
      child.stdout.setEncoding('utf8')
      child.stdout.on('data',chunk=>{
        if(signal.aborted)return
        timer.refresh()
        buf+=chunk
        if(buf.length>500000)return close()
        let n
        while((n=buf.indexOf('\n'))>=0){
          try{
            const row=JSON.parse(buf.slice(0,n))
            buf=buf.slice(n+1)
            if(row.changed)notify({changed:true})
            else if(typeof row.text==='string')notify({after:row.after,text:redact(row.text)})
          }catch{return close()}
        }
      })
      child.stdin.end(code)
    })
  }
  const value=await new Promise((resolve,reject)=>{
    const child=spawn('/usr/bin/ssh',[...args,command],{stdio:['pipe','pipe','ignore']})
    const timeout=setTimeout(()=>child.kill(),write?45000:machine.fast?8000:25000)
    const fail=code=>reject(Error(child.killed?'worker-timeout':code===255?'transport':Number.isInteger(code)?'worker-exit':'invalid-response'))
    child.on('error',fail)
    child.on('close',code=>{clearTimeout(timeout);if(write)active.delete(key);fail(code)})
    child.stdin.on('error',()=>{})
    child.stdin.end(code)
    let out=''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data',chunk=>{
      out+=chunk
      if(out.length>900000){child.kill();return fail()}
      if(!out.includes('\n'))return
      try{resolve(JSON.parse(out.split('\n')[0]))}catch{fail()}
    })
  })
  return decodeSession(value,request)
}
export function sessionProgram(write){
  return [readerSource,desktopReply.toString(),watchTranscript.toString(),"import {spawn} from 'node:child_process'",codexRpc.toString(),queueMessageId.toString(),queueCodex.toString(),activateDesktop.toString(),codexOwner.toString(),desktopControl.toString(),terminalControl.toString(),controlClaude.toString(),bounded.toString(),remoteTask.toString(),write?"const workerSource="+JSON.stringify(workerSource):"",worker].join('\n')
}
export function decodeSession(value,request){
  const write=request.operation==='execute'
  if(value.error)throw Error('stale')
  if(write){
    if(['rejected','queued','unknown'].includes(value.delivery))return value
    if(value.receipt)return value.receipt
    if(!value.accepted)throw Error('unavailable')
    return '原会话已接收，等待执行结果。'
  }
  if(request.operation==='discover'){
    const items=value.items.map(({area,name,...x})=>{
      const repo=containsSecret(x.repository)?'':redact(x.repository)
      return {...x,origin:x.origin??x.id,repository:repo,title:name&&!containsSecret(name)&&!name.includes(MASK)?redact(name):undefined,
        project:repoLabels(repo),workSpace:area?[area]:[],readOnly:true}
    })
    return {items,providers:value.providers,unavailable:[...new Set(value.unavailable??[])],
      unchanged:value.unchanged??[],indexIssue:value.indexIssue,screenLocked:value.screenLocked}
  }
  return {...value,events:value.events.map(x=>({...x,text:transcriptText(x.role,x.text)}))}
}
