// Sends only a change signal, never names, session contents or network details.
import {spawn,execFile} from 'node:child_process'
import {watch,existsSync} from 'node:fs'
import {homedir,networkInterfaces} from 'node:os'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'

export function heartbeatDelay(idle,battery){
  return idle<60000?2000:battery?90000:30000
}
export function changedLink({last,ack,network,delay=2000},time,current){
  return time-last>delay+3000||time-ack>delay+4500||current!==network
}

function start(){
  const home=homedir(),dir=join(home,'.her/mac-link')
  const network=()=>Object.values(networkInterfaces()).flat().filter(x=>!x.internal&&x.family==='IPv4')
    .map(x=>x.address).sort().join(',')
  let dirty=true,changedAt=0,stopped=false,child,port=24222,backoff=500
  let battery=false,wake=()=>{}
  const power=()=>execFile('/usr/bin/pmset',['-g','batt'],{timeout:3000},(e,result)=>{
    if(!e)battery=result.includes('Battery Power')
  })
  power()
  setInterval(power,180000).unref()
  const helper=join(dir,'mac-screen')
  let screen,refresh
  function monitorScreen(){
    if(stopped||!existsSync(helper))return
    screen=spawn(helper,[],{stdio:['pipe','pipe','ignore']})
    screen.on('error',()=>{})
    screen.once('close',()=>{if(!stopped)setTimeout(monitorScreen,60000).unref()})
    screen.stdout.on('data',()=>{
      // Lock and wake can arrive together. Request one fresh directory scan
      // after the OS settles, even if no transcript changed.
      clearTimeout(refresh)
      refresh=setTimeout(()=>{dirty=true;changedAt=0;wake()},450)
    })
  }
  monitorScreen()
  const watchers=new Map()
  function observe(){
    for(const root of ['.codex/sessions','.claude/projects','.claude/sessions','.codex']){
      if(watchers.has(root))continue
      try{
        const w=watch(join(home,root),{recursive:root!=='.codex'},(_,name)=>{
          if(!name||/\.(jsonl|json|zst)$/.test(name)||/^state_5.sqlite(-wal)?$/.test(name)){dirty=true;wake()}
        })
        w.on('error',()=>{w.close();watchers.delete(root)})
        watchers.set(root,w)
      }catch{}
    }
  }
  observe()
  setInterval(observe,60000).unref()
  function connect(){
    const state={network:network(),last:Date.now(),ack:Date.now()}
    const ssh=child=spawn('/usr/bin/ssh',['-F',join(dir,'config'),'-T','-R','127.0.0.1:'+port+':127.0.0.1:22','her-pulse'],
      {stdio:['pipe','pipe','inherit']})
    port=port===24222?24223:24222
    dirty=true
    changedAt=0
    ssh.stdin.on('error',()=>ssh.kill())
    ssh.on('error',()=>{})
    ssh.stdout.on('data',()=>{state.ack=Date.now();backoff=500})
    let timer,lastActive=Date.now(),checked=lastActive,scheduled=false
    // A sleeping laptop may resume long before the next idle heartbeat.
    const watchWake=setInterval(()=>{
      const now=Date.now()
      if(state.delay>2000&&(now-checked>8500||state.network!==network()))ssh.kill()
      checked=now
    },5000)
    function beat(){
      scheduled=false
      clearTimeout(timer)
      const t=Date.now()
      if(changedLink(state,t,network())){ssh.kill();return}
      state.last=t
      const update=dirty&&t-changedAt>12000
      if(update){dirty=false;changedAt=lastActive=t}
      state.delay=heartbeatDelay(t-lastActive,battery)
      ssh.stdin.write(update?'change\n':state.delay===2000?'alive\n':battery?'battery\n':'idle\n')
      timer=setTimeout(beat,state.delay)
    }
    wake=()=>{
      if(state.delay>2000&&!scheduled){
        scheduled=true
        clearTimeout(timer)
        timer=setTimeout(beat,80)
      }
    }
    ssh.on('close',()=>{
      clearInterval(watchWake)
      wake=()=>{}
      clearTimeout(timer)
      if(!stopped)setTimeout(connect,backoff)
      backoff=Math.min(10000,backoff*2)
    })
    beat()
  }
  process.once('SIGTERM',()=>{stopped=true;screen?.kill();child?.kill();process.exit(0)})
  connect()
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url)start()
