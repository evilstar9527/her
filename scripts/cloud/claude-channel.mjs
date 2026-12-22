#!/usr/bin/env node
// Private adaptation of session-adapter/client/adapter.mjs 3518328 (ensureClaudeMcp,
// cmdMcpClaude). No team connection, credentials, or permission overrides.
import fs from 'node:fs'
import {execFileSync,spawn} from 'node:child_process'
import path from 'node:path'
import {createServer} from 'node:net'
import {createInterface} from 'node:readline'
import {fileURLToPath} from 'node:url'

const self=fileURLToPath(import.meta.url),home=process.env.HOME
const args=process.argv.slice(2)
const hc=path.join(home,'.local/bin/herdr-core')
const config=JSON.stringify({mcpServers:{'her-companion':{command:process.execPath,args:[self,'--mcp']}}})
const devFlag='--dangerously-load-development-channels'
const channel='server:her-companion'
if(process.argv[1]&&fs.realpathSync(process.argv[1])===self)main()

function main(){
  if(args[0]==='--confirm-companion'){
    const pid=Number(args[1]),terminal=process.env.HC_TERMINAL_ID
    if(pid===process.ppid&&pid>1&&/^t[a-z0-9]+$/.test(terminal)){
      const command=(op,...params)=>execFileSync(hc,[op,terminal,...params,'--json'],{
        encoding:'utf8',timeout:1200,maxBuffer:256*1024,stdio:['ignore','pipe','ignore']})
      watchCompanionPrompt({
        pid,terminal,bin:args[2],config,
        live:()=>process.ppid===pid&&!fs.existsSync(path.join(home,'.claude/sessions',pid+'.json')),
        inspect:()=>JSON.parse(command('get')),
        screen:()=>JSON.parse(command('read','--lines','0')),
        confirm:()=>command('keys','enter')
      }).catch(()=>{}) // A changed prompt or unavailable core leaves control with the user.
    }
  }else if(args[0]==='--mcp'){
    const pid=process.ppid
    const enabled=process.env.HER_CLAUDE_PID===String(pid)
    const write=(msg,cb)=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',...msg})+'\n',cb)
    let initialized=false,server
    const input=createInterface({input:process.stdin})
    input.on('line',line=>{
      let m
      try{m=JSON.parse(line)}catch{return}
      const id=m?.id
      if(m?.method==='initialize'){
        initialized=true
        write({id,result:{protocolVersion:m.params?.protocolVersion||'2025-06-18',
          serverInfo:{name:'her-companion',version:'1.0.0'},
          capabilities:enabled?{experimental:{'claude/channel':{}}}:{}}})
      }else if(m?.method==='notifications/initialized'&&enabled&&initialized&&!server){
        server=listen(pid,write)
      }else if(id!=null){
        if(m.method==='ping'||m.method==='tools/list')write({id,result:m.method==='ping'?{}:{tools:[]}})
        else write({id,error:{code:-32601,message:'Method not found'}})
      }
    })
    input.on('close',()=>server?.close())
  }else{
    const which=name=>process.env.PATH.split(':').filter(Boolean).map(d=>path.resolve(d,name)).find(f=>fs.existsSync(f))
    const bin=which('claude')
    if(!bin||!process.execve)throw Error('Requires Claude Code and Node 22.15+')
    const shell=args[0]==='--shell'
    const direct=args[0]==='--direct'
    if(shell||direct)args.shift()
    // Keep the original PID when already inside a Herdr terminal.
    if(!direct&&process.stdin.isTTY&&process.stdout.isTTY&&!process.env.HC_TERMINAL_ID&&
       !process.env.HC_TERMINAL_SOCKET&&fs.existsSync(hc)){
      attachClaude(hc)
    }
    const argv=[bin,'--mcp-config',config,...(shell?[]:['--permission-mode','default']),...args,devFlag,channel]
    if(process.stdin.isTTY&&process.stdout.isTTY&&/^t[a-z0-9]+$/.test(process.env.HC_TERMINAL_ID||'')&&
       process.env.HER_CLAUDE_CONFIRM!=='0'&&safeLaunch(argv,bin,config)){
      // execve preserves this PID. The short-lived child only watches its own parent.
      const helper=spawn(process.execPath,[self,'--confirm-companion',String(process.pid),bin],
        {detached:true,stdio:'ignore'})
      helper.on('error',()=>{})
      helper.unref()
    }
    process.execve(bin,argv,{...process.env,HER_CLAUDE_PID:String(process.pid)})
  }
}

function safeLaunch(argv,bin,expectedConfig){
  return Array.isArray(argv)&&argv[0]===bin&&argv[1]==='--mcp-config'&&argv[2]===expectedConfig&&
    argv.at(-2)===devFlag&&argv.at(-1)===channel&&
    !argv.slice(3,-2).some(a=>/^(?:--channels|--dangerously-load-development-channels|--mcp-config|--strict-mcp-config|--plugin-dir|--print|-p|--)(?:=|$)/.test(a))
}

export function isCompanionPrompt(view){
  if(view?.how!=='screen'||view.complete!==true||typeof view.text!=='string')return false
  // Match the entire visible dialog, including the selected choice. Never scan history.
  const text=view.text.trim().replace(/^─+\s+/, '').replace(/\s+/g,' ')
  return text==='WARNING: Loading development channels '+
    '--dangerously-load-development-channels is for local channel development only. '+
    'Do not use this option to run channels you have downloaded off the internet. '+
    'Please use --channels to run a list of approved channels. '+
    'Channels: server:her-companion ❯ 1. I am using this for local development 2. Exit enter to confirm · esc to cancel'
}

export async function watchCompanionPrompt({pid,terminal,bin,config,live,inspect,screen,confirm,
  wait=ms=>new Promise(resolve=>setTimeout(resolve,ms)),now=Date.now}){
  const end=now()+60000
  let born,turn,bound=false
  const owns=x=>x?.state==='live'&&x.address===terminal&&x.created_ms===born&&x.turn===turn&&
    x.foreground?.pid===pid&&safeLaunch(x.foreground.argv,bin,config)
  for(let i=0;i<80&&now()<end;i++){
    await wait(i<8?150:950)
    if(!live()||now()>=end)return
    const x=inspect()
    if(i===0){born=x.created_ms;turn=x.turn}
    if(!Number.isSafeInteger(born)||!Number.isSafeInteger(turn)||x.created_ms!==born||x.turn!==turn)return
    // Herdr may still be sampling the shell while Node execs Claude.
    if(!bound&&!owns(x)&&i<10)continue
    if(!owns(x))return
    bound=true
    if(x.status?.state==='blocked')continue
    if(x.status!=null)return
    const view=screen()
    if(!isCompanionPrompt(view)){
      if(view?.text?.includes('WARNING: Loading development channels'))return
      continue
    }
    await wait(100)
    if(!live())return
    const checked=inspect()
    if(owns(checked)&&checked.status==null&&isCompanionPrompt(screen())&&live()&&now()<end)confirm()
    return
  }
}

// Use a single local RPC submission. A lost reply can mean that Claude
// already started, so never retry terminal.run or start a second writer.
function attachClaude(hc){
  const env={...process.env}
  for(const key of ['HC_SESSION','HC_SCOPE','HC_TERMINAL_ID','HC_TERMINAL_SOCKET','HER_CLAUDE_PID','TERM','TERM_PROGRAM','TERM_PROGRAM_VERSION','COLORTERM','LINES','COLUMNS','SHLVL','_'])delete env[key]
  const params={argv:[process.execPath,self,...process.argv.slice(2)],cwd:process.cwd(),
    env,no_parent:true,no_notify:true,rm:true,
    size:{cols:process.stdout.columns||100,rows:process.stdout.rows||32}}
  const rpc=(id,method,params)=>JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n'
  const local={...process.env}
  delete local.HC_SESSION
  let address
  try{
    const reply=execFileSync(hc,['connect'],{input:rpc(1,'hello',{})+rpc(2,'terminal.run',params),
      encoding:'utf8',env:local,maxBuffer:2<<20,timeout:12000,stdio:['pipe','pipe','ignore']})
    address=reply.trim().split('\n').map(line=>JSON.parse(line)).find(x=>x.id===2)?.result?.address
  }catch{}
  if(!/^t[a-z0-9]+$/.test(address||'')){
    console.error('未确认 Herdr 启动结果。请先用 hc ls 核对，避免重复启动。')
    process.exit(1)
  }
  process.execve(hc,[hc,'attach',address],local)
}

function listen(pid,write){
  const dir=path.join(home,'.her-claude')
  fs.mkdirSync(dir,{recursive:true,mode:0o700})
  const st=fs.lstatSync(dir)
  if(!st.isDirectory()||st.uid!==process.getuid()||(st.mode&0o077))throw Error('Unsafe channel directory')
  const seen=new Set()
  const server=createServer({allowHalfOpen:true},socket=>{
    socket.on('error',()=>socket.destroy())
    socket.setTimeout(2000,()=>socket.destroy())
    let buf=''
    socket.setEncoding('utf8').on('data',s=>{
      buf+=s
      if(buf.length>10000)socket.destroy()
    }).on('end',()=>{
      try{
        const {sid,start,id,text,deadline,busy}=JSON.parse(buf)
        const r=JSON.parse(fs.readFileSync(path.join(home,'.claude/sessions',pid+'.json'),'utf8'))
        if(process.ppid!==pid||r.pid!==pid||!start||r.startedAt!==start||!sid||r.sessionId!==sid||
          !(busy?['busy','working']:['idle']).includes(r.status)||
          !Number.isSafeInteger(deadline)||Date.now()>=deadline||deadline>Date.now()+30000||
          !/^[a-f0-9-]{36}$/.test(id)||typeof text!=='string'||!text.trim()||text.length>1200||
          /^\s*[/!]|[\x00-\x08\x0b-\x1f\x7f]|<\/?channel\b/i.test(text))return socket.end('no')
        if(seen.has(id))return socket.end('duplicate')
        seen.add(id)
        if(seen.size>1024)seen.delete(seen.values().next().value)
        write({method:'notifications/claude/channel',params:{content:text,meta:{sender:'her',inbox_id:id}}},
          err=>socket.end(err?'unknown':'sent'))
      }catch{socket.end('no')}
    })
  })
  // Let Node release its own socket on graceful MCP shutdown.
  process.once('SIGTERM',()=>server.close(()=>process.exit(0)))
  server.on('error',()=>console.error('Claude channel unavailable'))
  return server.listen(path.join(dir,pid+'.sock'))
}
