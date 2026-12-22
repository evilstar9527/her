import {rememberProposal} from './observation.mjs'
import {trialPlan} from './trials.mjs'
import {visualChat,resolveSound,visualRoute} from './wechat-vision.mjs'
import fs from 'node:fs'
import {directory} from './directory.mjs'
import {currentWechatEnabled} from './messages.mjs'
import path from 'node:path'

// A local, single-use integration test. Never accept arbitrary recipients,
// messages or actions from the marker. Claim before either action starts.
export function claimCheck(dir,phrase,now=Date.now()){
  if(!/^(?:助手|companion)?(?:请)?开始(?:微信和美团)?并行测试$/.test(phrase))return
  const file=path.join(dir,'parallel-check.json')
  try{
    const {at,tag}=JSON.parse(fs.readFileSync(file,'utf8'))
    if(!Number.isSafeInteger(at) || at>now || now-at>300000 || !/^[A-Z]{5}$/.test(tag))return
    fs.renameSync(file,file+'.used')
    return {
      wechat:{to:'文件传输助手',body:'Companion 通话测试 '+tag,expected:'Companion 收信测试 '+tag},
      meal:{app:'美团',goal:'在美团搜咖喱鸡米饭，帮我选一份不辣的单人餐加入购物车，选无需保温袋，去结算后切到主屏让我接管，不要下单。'}
    }
  }catch{return}
}

// Only fixed client status labels may enter the test log. Never log model
// summaries, screen text or an amount from the checkout.
export {checkStatus} from './receipt.mjs'

// Local, single-use smoke check through the same task channel as speech.
// No recipient, content or command is accepted from the marker.
export function transferCheck(dir,core,now=Date.now(),mobile){
  if(!core.online || core.inflight() || core.plans?.size)return
  const file=path.join(dir,'transfer-check.json')
  try{
    const {at,chat,lookup,foreground,verifyLast,resumeRun}=JSON.parse(fs.readFileSync(file,'utf8'))
    if(!Number.isSafeInteger(at) || at>now || now-at>60000)return
    // A redraw can leave a test draft. Only an explicit diagnostic
    // request tied to a negative device receipt can reuse its timestamp.
    if(resumeRun!==undefined){
      const previous=JSON.parse(fs.readFileSync(file+'.used','utf8'))
      fs.renameSync(file,file+'.used')
      if(typeof resumeRun!=='string' || !resumeRun || lookup || verifyLast || chat ||
         previous.chat!==true || previous.lookup || !Number.isSafeInteger(previous.at) ||
         previous.at>at || at-previous.at>900000)return
      const {history,pending}=JSON.parse(fs.readFileSync(path.join(dir,'continuity.json'),'utf8'))
      const last=history.findLast(r=>r.app==='微信')
      if(pending.length || last?.runId!==resumeRun || !last.endedAt || last.at<previous.at ||
         last.at-previous.at>60000 || last.data?.operation!=='messages.send' ||
         last.data.attempted!==false || last.data.status!=='not_attempted')return
      const time=new Date(previous.at).toLocaleTimeString('en-GB',{timeZone:'Asia/Shanghai'})
      mobile?.wechat({send:{to:'文件传输助手',body:'Companion 对话测试 '+time},background:true})
      return
    }
    if(verifyLast===true){
      const previous=JSON.parse(fs.readFileSync(file+'.used','utf8'))
      fs.renameSync(file,file+'.checked')
      if(!previous.chat || !Number.isSafeInteger(previous.at) || previous.at>at || at-previous.at>900000)return
      const time=new Date(previous.at).toLocaleTimeString('en-GB',{timeZone:'Asia/Shanghai'})
      mobile?.viewTransfer('Companion 对话测试 '+time,false,'文件传输助手',undefined,true)
      return
    }
    fs.renameSync(file,file+'.used')
    const id=crypto.randomUUID(),app='微信'
    const time=new Date(at).toLocaleTimeString('en-GB',{timeZone:'Asia/Shanghai'})
    const wechat=lookup===true?{to:'文件传输助手',lookup:true}:{to:'文件传输助手',body:(chat===true?'Companion 对话测试 ':'Companion 后台测试 ')+time}
    // Exercise the regular send + verify path, including the OCR target.
    // The file supplies neither the recipient nor the message.
    if(chat===true && lookup!==true){
      mobile?.wechat({send:wechat,background:true})
      return
    }
    core.track(id,{app,goal:'文件传输助手测试',wechatTarget:lookup===true?wechat:undefined,check:lookup!==true,diagnostic:true,testBody:wechat.body})
    const command={id,app,wechat}
    if(lookup===true && foreground===true && currentWechatEnabled())command.allowCurrentWeChat=true
    core.send('screen:'+JSON.stringify(command))
  }catch{}
}

import {execFile} from 'node:child_process'
import {trail,fingerprint} from './trails.mjs'
import {decideTransfer,transferFrame,transferPoint} from './transfer.mjs'
export {transferPoint} from './transfer.mjs'
export function pageRole(rows){
  const labels=new Set(rows.filter(r=>r.confidence>=0.5).map(r=>r.label))
  if(['选择一个聊天','发送给','留在微信','分享成功','选择联系人'].some(s=>labels.has(s)))return '分享页'
  if(labels.has('通讯录') && labels.has('发现') && labels.has('我'))return '会话列表'
  if(labels.has('recipient') && labels.has('body') && !labels.has('发送') && !labels.has('取消'))return '聊天页'
  return '页面未核实'
}
const observations=new WeakMap()
async function recentChats(dir,image,current){
  const names=await new Promise((resolve,reject)=>{
    const child=execFile(path.join(dir,'recents-ocr'),[],{timeout:5000},(err,out)=>{
      try{if(err)reject(err);else resolve(JSON.parse(out))}catch(e){reject(e)}
    })
    child.stdin.on('error',reject)
    child.stdin.end(Buffer.from(image,'base64'))
  })
  if(!current() || !names.length)return false
  directory(dir).note('微信',names.map(name=>({kind:'contact',name,source:'recent'})))
  return true
}
export async function inspectTransfer(req,res,dir,core){
  const answer=data=>res.writeHead(200,{'Cache-Control':'no-store','Content-Type':'application/json'}).end(JSON.stringify(data))
  try{
    if(req.headers.origin || req.headers['x-companion-client']!=='android')return answer({})
    let length=0
    const chunks=[]
    for await(const part of req){
      if((length+=part.length)>580000)return answer({})
      chunks.push(part)
    }
    const {id,stage,image,direct,focused,exactDraft}=JSON.parse(Buffer.concat(chunks))
    const passive=stage==='page' && core.pageRequest?.(id)
    const plan=passive?{wechatTarget:{...(core.chatTarget()||{to:''}),viewOnly:true},until:Date.now()+3000}:core.plans.get(id)
    const target=plan?.wechatTarget ?? (direct && plan?.testBody?{to:'文件传输助手',body:plan.testBody}:undefined)
    const visual=direct===true && target && !target.viewOnly && !passive
    const checking=target?.lookup===true && target.to==='文件传输助手' && plan.diagnostic && [5,6].includes(stage)
    if(!visual && target?.lookup && stage!==0 && !checking)return answer({})
    if((!plan?.testBody && !target) || plan.until<Date.now() || (!passive && !(visual?[0,2,3,4]:target?.viewOnly || checking?[5,6]:[0,3,4]).includes(stage)) || typeof image!=='string')return answer({})
    const observation={history:observations.get(plan)?.history??[]}
    observations.set(plan,observation)
    const current=()=>(passive?core.pageRequest(id):core.plans.get(id)===plan) && observations.get(plan)===observation && plan.until>Date.now()
    if(target?.directory && target.verifyOnly && stage===5 && !passive){
      if(await recentChats(dir,image,current))return answer({op:'indexed'})
      return answer({op:Date.now()-plan.at<6000?'wait':'stop'})
    }
    const identity=target?.to && !passive && directory(dir).identity(target.to)
    function propose(result,hit){
      if(visual && current())core.observeStep?.(id,result.op,hit)
      return answer(result)
    }
    if(identity?.ambiguous)return propose({op:'ambiguous'})
    const names=identity?.names
    const contacts=!names && visual && stage===2 && !plan.diagnostic && target.to!=='文件传输助手'
      ?directory(dir).list('微信','contact'):[]
    const rows=await new Promise((resolve,reject)=>{
      const child=execFile(path.join(dir,'transfer-ocr'),target?['--private']:[plan.testBody.replaceAll(' ','')],{timeout:6000},(err,out)=>{
        try{if(err)reject(err);else resolve(JSON.parse(out))}catch(e){reject(e)}
      })
      child.stdin.on('error',reject)
      if(target)child.stdin.write(JSON.stringify(visual?{...target,names,direct:true,contacts:contacts.map(c=>c.name)}:checking?{...target,viewOnly:true}:{...target,names})+'\n')
      child.stdin.end(Buffer.from(image,'base64'))
    })
    if(!current())return answer({})
    if(visual){
      if(target.to==='文件传输助手')for(const row of rows)if(row.label===target.to)row.label='recipient'
      const sound=resolveSound(rows,contacts)
      if(sound.ambiguous)return propose({op:'ambiguous'})
      if(sound.name)sound.match.label='recipient'
      const resolved=sound.name?{...target,to:sound.name}:names?{...target,names}:target
      if(!plan.diagnostic && !plan.navigation)plan.navigation=trail(dir,plan.app,['visual',!!target.lookup])
      const route=plan.navigation && visualRoute(plan.navigation,rows,stage,focused)
      let trace='evidence'
      const result=await visualChat({onObservation:value=>{trace=value},route,practice:plan.diagnostic?undefined:core.practiceNote?.(plan.app),rows,image,target:resolved,stage,focused,exactDraft:exactDraft===true,history:observation.history}).catch(()=>{trace='decisionError';return {op:'wait'}})
      if(!current())return answer({})
      const hit=route?.accept(result)
      if(hit)plan.navigationHit=true
      if(sound.name && result.op==='openChat')target.to=sound.name
      observation.history=rememberProposal(observation.history,stage,result.op)
      // Current phone clients use openChat for a navigation tap followed
      // by a fresh observation. It never writes to the editor.
      const op=['keyboard','refocus'].includes(result.op)?'openChat':result.op
      return propose({...result,op,controls:rows.map(x=>x.label).concat(result.editor??[],trace).join(',')},hit)
    }
    // A built-in recipient may be split by OCR spaces or returned at 0.5.
    // Allow an exact normalized label to open its preview only. Sending
    // requires a new, independently verified recipient and body in stage 3.
    if((stage===0 || target?.viewOnly || checking) && target?.to==='文件传输助手' && rows.some(x=>x.label==='文件传输助手')){
      for(const row of rows)if(row.label==='文件传输助手')row.label='recipient'
      if(!rows.some(x=>x.label==='recipient' && x.confidence>=0.5))return answer({op:'wait'})
    }
    if(passive)return answer({page:pageRole(rows)})
    if(target?.viewOnly && stage===5 && pageRole(rows)==='会话列表' && !plan.readRecents){
      plan.readRecents=true
      void recentChats(dir,image,()=>!plan.forgotten && Date.now()<plan.until).catch(()=>{})
    }
    if(!current())return answer({})
    const key=target?'recipient':'文件传输助手'
    const frame=transferFrame(rows,key)
    const from=fingerprint([stage,frame])
    // OCR supplies roles only. Re-resolve the exact recipient on this frame.
    // Never replay coordinates, scroll, submit or infer a successful send.
    const candidate=transferPoint(rows,stage,key,!!target?.lookup)
    const eligible=!plan.diagnostic && target && !target.lookup && !target.directory
    if(eligible && !plan.navigation)plan.navigation=trail(dir,'微信',['ocr',!!target.viewOnly])
    const route=plan.navigation
    // Same-stage redraws can invalidate the proposed action before Android
    // acts. Only the next validated role can demonstrate a transition.
    if(candidate.op==='send' || candidate.op==='chat')route?.see(from)
    const via=fingerprint(candidate.op)
    const navigation=['openChat','pick'].includes(candidate.op)
    const cached=navigation && route?.edges.some(e=>e.from===from && e.via===via)
    const result=cached?candidate:await decideTransfer(rows,stage,key,!!target?.lookup,undefined,observation.history)
    if(current() && navigation && result.op===candidate.op){
      route?.choose(from,via)
      if(cached)plan.navigationHit=true
    }
    if(!current())return answer({})
    observation.history=[...observation.history,{stage,proposal:result.op,frame:transferFrame(rows,target?'recipient':'文件传输助手')}].slice(-5)
    core.observeStep?.(id,result.op,navigation && result.op===candidate.op?!!cached:undefined)
    answer({...result,controls:rows.map(x=>x.label).join(',')})
  }catch{answer({})}
}

// Explicit owner-only local smoke checks. No caller-controlled goals, links,
// search strings, writes or main-display transfers.
export function claimReadCheck(dir,now=Date.now()){
  const file=path.join(dir,'read-check.json')
  try{
    const {at,app,measure,baseline,freshEntry,contactId,main,arm,run}=JSON.parse(fs.readFileSync(file,'utf8'))
    if(!Number.isSafeInteger(at) || at>now || now-at>20000)return
    // Fixed read-only field trials use the production planner and acceptance.
    // No target, permission or text from the file reaches the executor.
    if(measure===true){
      const samples=new Map([
        ['微信',{app,lookup:{to:'文件传输助手',lookup:true}}],
        ['附近',{app:'美团',goal:'看看美团附近有哪些外卖',freshEntry:true,routine:'near'}],
        ['水果',{app:'美团',goal:'美团外卖找一根大一点的苹果约300克，预算15元左右，优先20分钟送达，只查候选，不加购不下单',query:'苹果',structuredSearch:true}],
        ['音乐',{app:'哔哩哔哩',goal:'看看B站音乐收藏夹里的曲目',freshEntry:true,routine:'music'}]
      ])
      const sample=samples.get(app)
      const trial=trialPlan(arm,run)
      if(!sample || ((arm!=null || run!=null) && (!trial || sample.lookup)))return
      fs.renameSync(file,file+'.used')
      return {...sample,...trial,...(trial?{freshEntry:true}:{}),trial:true,readOnly:true,objective:!sample.lookup,
        semantic:{routine:sample.routine,search:!!sample.query,permission:{}}}
    }
    if(app==='微信'){
      const to=directory(dir).ownerContact(contactId)
      if(!to)return
      fs.renameSync(file,file+'.used')
      return {app,diagnostic:true,...(main===true?{main:true}:{}),lookup:{to,lookup:true}}
    }
    const tasks=new Map([['美团','看看美团附近有哪些外卖'],['小红书','看看小红书首页推荐的新闻'],['B站','看看B站音乐收藏夹里的曲目'],['汉堡','美团搜附近好吃便宜的汉堡']])
    if(!tasks.has(app))return
    fs.renameSync(file,file+'.used')
    const goal=tasks.get(app)
    return {app:app==='B站'?'哔哩哔哩':app==='汉堡'?'美团':app,goal,readOnly:true,diagnostic:true,
      freshEntry:freshEntry===true,baseline:baseline===true,...(app==='汉堡'?{structuredSearch:true,query:'汉堡'}:{})}
  }catch{}
}
