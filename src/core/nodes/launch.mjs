import {spawn} from 'node:child_process'
import {compactPreference} from '../../infrastructure/terminal/codex-profile.mjs'
import {workerCatalog} from './codex-context.mjs'
import {createInterface} from 'node:readline'
import {sshArgs,sshPath,remoteGuard} from '../../tools/work/remote.mjs'
import {codexRpc} from '../../tasks/session-adapter/rpc.mjs'
import {taskWorker,remoteTask,missingProfile} from './task-worker.mjs'

export const workerSource="import {spawn} from 'node:child_process'\n"+compactPreference.toString()+'\n'+workerCatalog.toString()+'\n'+missingProfile.toString()+'\n'+codexRpc.toString()+'\nawait ('+taskWorker.toString()+')()'
export function connect(machine,m){
  const child=spawn('/usr/bin/ssh',[...sshArgs(machine),sshPath+'node --input-type=module'],{stdio:['pipe','pipe','ignore']})
  child.stdin.on('error',()=>{})
  child.on('error',()=>{})
  const input=JSON.stringify(m)
  const code='const reply=await ('+remoteTask.toString()+')('+input+','+(m.op==='start'?JSON.stringify(workerSource):'null')+');if(reply)console.log(JSON.stringify(reply))'
  child.stdin.end(code)
  return child
}

export function launch(machine,m,send,open=connect,reconnect){
  const {id,engine,resume,readOnly}=m
  const args=engine==='claude'?['-p','--output-format','stream-json','--verbose','--strict-mcp-config','--settings',remoteGuard(),
    '--permission-mode',readOnly?'plan':'default',...(readOnly?['--no-session-persistence','--tools','']:[]),
    ...(resume?['--resume',resume]:[])]:undefined
  let offset=m.attach&&Number.isSafeInteger(m.offset)?m.offset:0,ended=false,child,timer,lost,stopTimer,attempts=0
  function finish(code,stopped=false){
    if(ended)return
    ended=true
    clearTimeout(timer)
    clearTimeout(stopTimer)
    child?.kill()
    send({type:'done',code,...(stopped?{stopped:true}:{})})
  }
  function follow(request){
    try{child=open(machine,{...request,...(m.device&&m.area?{device:m.device,area:m.area,engine}:{} )})}catch{return finish(1)}
    createInterface({input:child.stdout}).on('line',line=>{
      if(ended)return
      try{
        const event=JSON.parse(line)
        if(event.missing&&request.op==='attach'&&attempts<3)return
        if(event.gap||event.seq!==offset+1)return finish(1)
        offset=event.seq
        if(lost!=null)send({type:'reconnected',ms:Date.now()-lost})
        lost=undefined
        attempts=0
        if(event.code!=null)return finish(event.code,event.stopped===true)
        send({type:'event',line:event.line,seq:event.seq})
      }catch{finish(1)}
    })
    child.once('close',()=>{
      if(ended)return
      if(lost==null){lost=Date.now();send({type:'disconnected'})}
      // Continue attachment while the original lease could still be active.
      // No request body crosses the connection a second time.
      if(Date.now()-lost>Math.max(75000,m.timeout??0))return finish(1)
      const delay=Math.min(reconnect?3000:30000,1500*2**Math.min(5,attempts++))
      timer=setTimeout(async()=>{
        if(reconnect)try{machine=await reconnect()}catch{}
        if(!ended)follow({id,op:'attach',offset})
      },delay)
    })
  }
  if(m.attach)follow({op:'attach',id,offset})
  else follow({op:'start',id,engine,resume,readOnly,...(m.phoneClaude?{phoneClaude:true}:{}),args,cwd:machine.cwd,timeout:m.timeout,...(m.managed?{managed:true,profile:m.profile}:{}),prompt:m.system+'\n\n'+m.prompt})
  return {input({op,turn,text,clientUserMessageId,deadline}){
    if(ended||lost!=null||stopTimer||!m.phoneClaude||readOnly||engine!=='claude'||
       !['add','redirect'].includes(op)||!turn||!Number.isSafeInteger(deadline)||deadline<=Date.now()||
       typeof text!=='string'||!text.trim()||text.length>1200)return {error:'stale'}
    // One control attempt, addressed to the original run socket. No reconnect/replay.
    return new Promise(resolve=>{
      const control=open(machine,{op,id,turn,text,clientUserMessageId,deadline})
      const guard=setTimeout(()=>control.kill(),6000)
      let reply
      createInterface({input:control.stdout}).once('line',line=>{try{reply=JSON.parse(line)}catch{}})
      control.once('close',()=>{clearTimeout(guard);resolve(reply??{unknown:true})})
    })
  },detach(){
    ended=true
    clearTimeout(timer)
    clearTimeout(stopTimer)
    child?.kill()
  },stop(){
    if(ended||stopTimer)return
    // A control acknowledgement alone cannot prove process termination.
    stopTimer=setTimeout(()=>finish(1),5000)
    try{
      const control=open(machine,{op:'stop',id})
      const guard=setTimeout(()=>control.kill(),5000)
      control.once('close',()=>clearTimeout(guard))
      control.stdout.resume()
    }catch{finish(1)}
  },disconnect(){child?.kill()}}
}
