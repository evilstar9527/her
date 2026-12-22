import {readIndex} from './session-adapter/codex-index.mjs'
// Read only. Match locally, expose neither transcripts, paths nor terminal output.
// No user text is ever interpolated into a command or SQL.
import {registry} from './herdr.mjs'
import {repoLabels,projectMatch,scopesOf} from './projects.mjs'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {open,readFile,access} from 'node:fs/promises'
import {basename,join,resolve} from 'node:path'
import {createHash} from 'node:crypto'
import {HOME} from '../infrastructure/config.mjs'
import {containsSecret,MASK,redact} from '../infrastructure/util.mjs'
const run=promisify(execFile)
const ref=(source,id)=>source+':'+createHash('sha256').update(String(id)).digest('hex').slice(0,12)
const project=path=>{
  const name=basename(path||'')
  return name && name.length<=60 && !containsSecret(name) && !name.includes(MASK) && !/[<>@\p{C}]/u.test(name)?name:undefined
}
const fold=x=>String(x||'').normalize('NFKC').toLowerCase().trim()
export function matches(query,...fields){
  const term=fold(query)
  return !term || fields.some(x=>fold(x).includes(term))
}
const options={timeout:1800,maxBuffer:2**20}
// Only task cards on the paired device may show names. Search/voice retain
// their metadata-only projection, including for unnamed CLI conversations.
function safeName(value){
  if(typeof value!=='string'||containsSecret(value)||value.includes(MASK))return
  const line=redact(value).split('\n')[0].trim()
  if(!line||line.includes(MASK)||line.startsWith('/')||/^([<#]|https?:|[0-9]+$)/.test(line))return
  return [...line].slice(0,80).join('')
}
async function threadNames(){
  const names=new Map()
  const file=await readFile(join(HOME,'.codex/session_index.jsonl'),'utf8').catch(()=>'')
  for(const line of file.split('\n')){
    if(!line)continue
    try{const row=JSON.parse(line);names.set(row.id,safeName(row.thread_name))}catch{}
  }
  return names
}
const namesByPane=new Map()
const titleQueue=new Map()
let workers=0
function warm(){
  while(workers<2&&titleQueue.size){
    const [k,x]=titleQueue.entries().next().value
    titleQueue.delete(k)
    workers++
    const cache=namesByPane.get(k)
    registry.get(x.address).then(info=>{
      if(info.state!=='live')return
      cache.name=safeName(info.title)||safeName(info.name)
      cache.status=info.status?.state
      cache.pid=info.foreground?.pid
      cache.until=Date.now()+30000
    }).catch(()=>{}).finally(()=>{workers--;warm()})
  }
}
function paneInfo(x){
  if(!/^(192\.0\.2\.10\/)?t[a-z0-9]+$/.test(x.address))return {}
  const k=JSON.stringify([x.address,x.where,x.cwd,x.turn])
  const cached=namesByPane.get(k)??{}
  if(!x.stale&&!(cached.until>Date.now())){
    if(namesByPane.size>=128)namesByPane.delete(namesByPane.keys().next().value)
    cached.until=Date.now()+12000
    namesByPane.set(k,cached)
    titleQueue.set(k,x)
    warm()
  }
  return cached
}
const terminals=registry.list
async function codex(paired=false){
  const sql="SELECT id,cwd,rollout_path,substr(title,1,180) AS title,model,updated_at FROM threads WHERE archived=0 AND source IN ('cli','exec','vscode','appServer','desktop') ORDER BY updated_at DESC LIMIT 500"
  const db=join(HOME,'.codex/state_5.sqlite')
  const r=await run('/usr/bin/sqlite3',['-readonly','-json',db,sql],options).catch(e=>{
    if(e.code!==14)throw e
    return {stdout:readIndex(db,sql)}
  })
  const rows=JSON.parse(r.stdout||'[]')
  if(paired){
    const names=await threadNames()
    for(const x of rows)x.sessionName=names.get(x.id)||safeName(x.title)
  }
  return rows
}
// A modified file is not proof of a running agent. Only project typed events
// from a bounded local tail, with no message text in the returned metadata.
export function eventStatus(tail,now=Date.now()){
  let recent=false
  for(const line of tail.split('\n').reverse()){
    if(!line)continue
    let e
    try{e=JSON.parse(line)}catch{continue}
    if(e.type!=='event_msg')continue
    const type=e.payload?.type
    if(type==='task_complete')return recent?'recent activity':'done'
    if(type==='turn_aborted')return recent?'recent activity':'interrupted'
    const delta=now-Date.parse(e.timestamp)
    if(delta>=0 && delta<120000 && ['task_started','agent_message','exec_command_begin','user_message','item_started'].includes(type))recent=true
    if(type==='task_started')break
  }
  return recent?'recent activity':'unknown'
}
async function statusOf(file){
  if(!file || !resolve(file).startsWith(join(HOME,'.codex/sessions')+'/') || !file.endsWith('.jsonl'))return 'unknown'
  let handle
  try{
    handle=await open(file,'r')
    const {size}=await handle.stat()
    const n=Math.min(size,65536)
    const {buffer,bytesRead}=await handle.read(Buffer.alloc(n),0,n,size-n)
    return eventStatus(buffer.toString('utf8',0,bytesRead))
  }catch{return 'unknown'}finally{await handle?.close()}
}
export async function sessions({query,target,project:filter,evidence,paired=false},{herdr=terminals,local=codex,namespace="",host:nodeHost}={}){
  const sources=await Promise.allSettled([target?.startsWith('codex:')?[]:herdr(),target?.startsWith('herdr:')?[]:local(paired)])
  const items=[],unavailable=[]
  for(const [i,source] of sources.entries()){
    if(source.status==='rejected' || !Array.isArray(source.value)){unavailable.push(i?'Codex':'Herdr');continue}
    for(const x of source.value){
      if(!x || (i?!x.id:typeof x.address!=='string'||!['claude-code','codex','claude'].includes(x.agent)))continue
      const id=ref(i?'codex':'herdr',namespace+(i?x.id:x.address))
      const host=nodeHost||(i || !x.address.includes('/')?'Mac':x.address.startsWith('192.0.2.10/')?'Ubuntu':'远端')
      const agent=i?'Codex':x.agent
      // Herdr's workspace and pane names distinguish concurrent shells in ~.
      // Never use raw Codex titles (they may be the original user prompt).
      const parts=!i && typeof x.where==='string'?x.where.split(' / '):[]
      const pane=parts.length===2 && !/[\\/:]/.test(parts[1])?project(parts[1]):undefined
      const repo=project(x.cwd)||project(parts[0])
      let title=[repo,pane].filter(Boolean).join(' · ')||undefined
      const labels=repo?repoLabels(x.cwd||repo):[]
      const workSpace=scopesOf(labels)
      if(!projectMatch(filter,labels) || target && id!==target || !matches(query,id,repo,x.title,x.where,host,agent,x.model,...workSpace,...labels))continue
      let repository
      const info=paired&&!i?paneInfo(x):{}
      if(paired){
        const named=i?safeName(x.sessionName):safeName(x.sessionName)||info.name||safeName(pane)
        title=named&&named!==repo?named:agent+' 会话 · '+id.slice(-5)
        if(x.stale)title+=' · 最近记录'
        if(repo&&repo!=='ubuntu'&&repo!==basename(HOME)&&repo!=='tmp'){
          if(!i||await access(join(x.cwd,'.git')).then(()=>true,()=>false))repository=repo
        }
      }
      const observed=x.stale?'unknown':x.status??info.status
      const status=i?await statusOf(x.rollout_path):(['done','idle','working','running','waiting','busy','blocked'].includes(observed)?observed:'未知')
      const item={id,title,...(repository?{repository}:{}),host,agent,workSpace,project:labels,status,readOnly:true,...(i?{at:x.updated_at*1000}:{})}
      evidence?.(item,x,info)
      items.push(item)
    }
  }
  return {items,unavailable}
}

// Resolve opaque references on the server only. Never accept a client path or pane.
export async function resolveSession(id,{namespace='',localOnly=false}={}){
  if(id.startsWith('codex:')){
    const row=(await codex()).find(x=>ref('codex',namespace+x.id)===id)
    if(row)return {kind:'codex',sid:row.id,file:row.rollout_path,state:await statusOf(row.rollout_path)}
  }else if(id.startsWith('herdr:')){
    const row=(await registry.fresh()).find(x=>(!localOnly||!x.address.includes('/'))&&ref('herdr',namespace+x.address)===id)
    if(!row||!['claude-code','claude'].includes(row.agent)||! /^(192\.0\.2\.10\/)?t[a-z0-9]+$/.test(row.address))return
    const info=await registry.get(row.address)
    if(info.state!=='live'||info.address!==row.address||info.status?.app!==row.agent||!Number.isInteger(info.foreground?.pid))return
    return {kind:'claude',address:row.address,remote:row.address.includes('/'),pid:info.foreground.pid,
      born:info.created_ms,state:info.status.state,turn:info.turn}
  }
}
