import {strength,reinforce,retain} from './recency.mjs'
import {join} from 'node:path'
import {appKey,contactChannel} from './app-pages.mjs'
import {controls} from './routes.mjs'
import {containsSecret,readJSON,writeFileAtomic} from '../../infrastructure/util.mjs'

const day=86400000
const kinds=new Set(['feature','collection','contact','merchant','creator','playlist','channel'])
const valid=s=>typeof s==='string' && s.trim()===s && s.length>0 && s.length<=40 &&
  !/[\p{C}<>@]|https?:|\d{6}|验证码|密码|口令/u.test(s) && !containsSecret(s)
const norm=s=>s.normalize('NFKC').toLowerCase().replaceAll(' ','')
export function directory(dir,clock=Date.now){
  const file=join(dir,'mobile-directory.json')
  // Only an owner assertion can bind a remark to a nickname. Recency,
  // phonetic matches and model guesses cannot create or change this link.
  const bindings=join(dir,'wechat-identities.json')
  function identities(){
    return readJSON(bindings,[]).filter(r=>r?.source==='owner'&&valid(r.remark)&&valid(r.nickname))
  }
  function bindWechat(remark,nickname){
    if(![remark,nickname].every(s=>valid(s)&&s.length<=20))throw Error('invalid WeChat identity')
    const rows=identities().filter(x=>x.remark!==remark)
    rows.push({id:crypto.randomUUID(),remark,nickname,source:'owner',at:clock()})
    writeFileAtomic(bindings,JSON.stringify(rows),0o600)
  }
  function identity(name){
    const matches=identities().filter(r=>[r.remark,r.nickname].some(s=>norm(s)===norm(name)))
    if(!matches.length)return
    if(matches.length!==1)return {ambiguous:true}
    const {id,remark,nickname}=matches[0]
    const names=[...new Set([remark,nickname])]
    const keys=new Set(names.map(norm))
    if(identities().some(r=>r.id!==id&&[r.nickname,r.remark].some(n=>keys.has(norm(n)))) ||
       names.some(s=>contact(s)?.ambiguous))return {ambiguous:true}
    return {id,remark,names}
  }
  function ownerContact(id){
    if(typeof id!=='string'||!id)return
    const row=identities().find(x=>x.id===id)
    if(row&&identity(row.remark)?.id===id)return row.remark
  }
  function load(){
    const data=readJSON(file,[])
    return Array.isArray(data)?data.filter(r=>r && valid(r.name) && kinds.has(r.kind) && r.at>clock()-(r.uses?90:30)*day && r.at<=clock()):[]
  }
  function note(app,entries,verified=false){
    if(!entries.length || !app)return
    const rows=load(),key=appKey(app),seen=new Set()
    for(const {kind,name,source} of entries){
      if(!valid(name) || !kinds.has(kind) || !['recent','pinned','send','collection','navigation','selection'].includes(source))continue
      const idx=rows.findIndex(r=>r.app===key && r.kind===kind && r.name===name)
      const prev=idx>=0?rows.splice(idx,1)[0]:null
      const duplicate=seen.has(kind+':'+name)
      seen.add(kind+':'+name)
      if(verified && duplicate){if(prev)rows.push(prev);continue}
      if(!verified && prev?.uses){
        if(duplicate)prev.ambiguous=true
        rows.push(prev)
        continue
      }
      const activity=verified&&!duplicate?reinforce(prev,clock()):{at:clock(),uses:0,weight:0}
      rows.push({app:key,kind,name,source,...activity,
        ambiguous:!!prev?.ambiguous || duplicate && !verified})
    }
    try{writeFileAtomic(file,JSON.stringify(retain(rows)),0o600)}catch{}
  }
  function list(app,kind){
    return load().filter(r=>r.app===appKey(app) && (!kind || r.kind===kind)).map(r=>({...r,score:Math.round(100*strength(r,clock()))/100}))
      .sort((a,b)=>b.score-a.score || b.at-a.at)
  }
  function contact(name){
    const rows=list(contactChannel,'contact').filter(r=>norm(r.name)===norm(name))
    if(rows.length>1 || rows[0]?.ambiguous)return {ambiguous:true}
    if(rows.length===1 && rows[0].name===name)return rows[0]
  }
  // Character spans only. Never send unrelated names from the directory.
  function mentions(text){
    const result=[]
    for(const r of list(contactChannel,'contact')){
      const start=text.indexOf(r.name)
      if(start<0 || r.name.length<2 || r.ambiguous)continue
      result.push({start,end:start+r.name.length,priority:r.score})
    }
    return result.slice(0,5)
  }
  function verifiedNames(){
    const contacts=list(contactChannel,'contact').filter(r=>r.uses&&!r.ambiguous).slice(0,30)
    return [...identities().flatMap(r=>[r.remark,r.nickname]),...contacts.map(r=>r.name)]
  }
  return {note,list,contact,mentions,bindWechat,identity,ownerContact,verifiedNames}
}

// Match current, unambiguous UI handles only. No private name list in a prompt.
function displayName(label){
  return typeof label==='string'?label.replace(/^(.+)列表入口$/u,'$1'):label
}
export function familiar(rows,nodes,goal){
  const hints=[]
  for(const r of rows){
    if(r.kind==='contact'||r.ambiguous||(!(r.score>0.1) && !goal.includes(r.name)))continue
    const matches=nodes.filter(n=>(r.kind==='collection'?displayName(n.label):n.label)===r.name && n.ops.includes('tap'))
    if(matches.length===1)hints.push({id:matches[0].id,kind:r.kind,priority:r.score,requested:goal.includes(r.name)})
  }
  return hints.sort((a,b)=>Number(b.requested)-Number(a.requested)||b.priority-a.priority).slice(0,8)
}
export function selection(view,action,goal,kind,rows=[]){
  if(action.op!=='tap')return
  const name=view.find(n=>n.id===action.id)?.label
  if(!valid(name)||view.filter(n=>n.label===name).length!==1)return
  const folder=rows.find(r=>r.kind==='collection' && r.name===displayName(name) && !r.ambiguous)
  if(folder && goal.includes(folder.name))return {kind:'collection',name:folder.name,source:'selection'}
  if(controls.test(name))return {kind:'feature',name,source:'navigation'}
  if(kinds.has(kind) && kind!=='contact' && goal.includes(name))
    return {kind,name,source:'selection'}
}

// A count badge needs collection context. A generic navigation label alone
// is never evidence of a user's collection. Older clients used list aliases.
export function collections(nodes){
  const header=/^(?:我的收藏|收藏夹|收藏列表|Favorites|Library|.+收藏夹|.+列表入口)$/u
  if(!nodes.some(n=>typeof n.label==='string' && header.test(n.label)))return []
  const rows=[]
  for(const [i,n] of nodes.entries()){
    if(!/^\d{1,6}\s*(?:个内容|个视频|个项目|篇笔记|首歌曲|items?)$/iu.test(n.label))continue
    const label=nodes[i-1]?.label
    const name=displayName(label)
    if(valid(name) && !header.test(name) && !/^\d/.test(name))rows.push({name,kind:'collection',source:'collection'})
  }
  return rows
}
