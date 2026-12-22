import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {fileURLToPath} from 'node:url'
import {join} from 'node:path'
import {config,STATE_DIR} from '../infrastructure/config.mjs'
import {readJSON,writeFileAtomic,localDate,log} from '../infrastructure/util.mjs'
import {reliability} from '../tasks/growth.mjs'
import {controls,pairs,discover,predictor,score} from '../mind/replay.mjs'

const file=join(STATE_DIR,'private','dialogue-eval.json')
const fixed=new Set(controls.map(x=>x.id))
const load=()=>readJSON(file,{runs:[],labels:{}})
const persist=data=>writeFileAtomic(file,JSON.stringify(data),0o600)
const classified=x=>typeof x.ok==='boolean'
const median=xs=>xs.map(x=>x.ms).sort((a,b)=>a-b)[Math.ceil(xs.length/2)-1]
function stats(xs){
  const valid=xs.filter(classified)
  return {correct:valid.filter(x=>x.ok).length,n:valid.length,ms:median(valid),unknown:xs.length-valid.length}
}

export function compare(run,previous,group){
  const selected=run.results.filter(x=>x.group===group)
  const before=new Map(previous?.results.filter(x=>x.group===group&&classified(x)).map(x=>[x.id,x]))
  const common=selected.filter(x=>classified(x)&&before.has(x.id))
  return {all:stats(selected),current:stats(common),prior:stats(common.map(x=>before.get(x.id)))}
}

// Use device play acknowledgements, never server inference time. The event
// source is a rolling window, so keep bounded, timestamped samples per build.
export function fieldMetrics(run,events,ledger){
  const samples=new Map(run.field?.samples??[])
  for(const x of events)if(x.at>=run.at&&x.kind==='audible'&&Number.isFinite(x.ms))samples.set(x.at,x.ms)
  const window=[...samples].slice(-150)
  const sorted=window.map(([,ms])=>ms).sort((a,b)=>a-b)
  const voice={total:sorted.length,p50:sorted[Math.ceil(sorted.length*.5)-1],
    p90:sorted[Math.ceil(sorted.length*.9)-1],fast:sorted.filter(ms=>ms<1000).length}
  const {total,pending,completed,recovered,troubled,outcomes}=reliability(ledger.filter(x=>x.at>=run.at))
  return {samples:window,voice,tasks:{total,pending,completed,recovered,troubled,outcomes}}
}

export function report(data=load()){
  const run=data.runs.at(-1),prev=data.runs.at(-2)
  if(!run)return '尚无评测结果。'
  const labels=Object.values(data.labels)
  const lines=[run.version+' · '+run.model+' · 复盘 '+labels.length+' 组，疑似 '+labels.filter(x=>x==='suspect').length+' 组']
  for(const [group,title] of [['fixed','固定场景意图'],['continuity','话题和回执接续（模型评估）'],['history','历史纠错（模型评估）'],['interrupt','插话接续（模型评估）']]){
    const {all,current,prior}=compare(run,prev,group)
    const describe=x=>x.n?x.correct+'/'+x.n+'，中位 '+x.ms+' ms':'暂无有效样本'
    lines.push(title+' '+describe(all)+'，待核实 '+all.unknown)
    if(current.n)lines.push('共同样本 '+prev.version+' '+describe(prior)+' → '+describe(current))
  }
  const observed=run.results.filter(x=>typeof x.observed==='boolean')
  if(observed.length)lines.push('原始插话回答理解偏差 '+observed.filter(x=>!x.observed).length+'/'+observed.length)
  if(run.field){
    const {voice:v,tasks:t}=run.field
    lines.push(v.total?'本版手机起播 '+v.total+' 次，P50 '+v.p50+' ms，P90 '+v.p90+' ms，1 秒内 '+v.fast+' 次':'本版暂无手机起播回执')
    lines.push('本版新目标 '+t.total+'，验收完成 '+t.completed+'，待处理 '+t.pending+'，未核实 '+(t.outcomes.unverified??0)+'，自主恢复 '+t.recovered+'/'+t.troubled)
  }
  if(run.pending)lines.push('尚有 '+run.pending+' 项待测')
  if(data.error)lines.push('最近一批未完成，将自动重试。')
  return lines.join('\n')
}

// Persist only bounded, content-addressed references. Every pass reprojects
// the authoritative conversation after edits, forgetting and retention.
export function interruption(row,events){
  const window=events.filter(x=>x.at>=row.from&&x.at<=row.at+100)
  return !window.some(x=>x.kind==='callEnd'||x.kind==='callStart')&&
    window.some(x=>x.kind==='interrupt'&&Math.abs(x.at-row.at)<=100)
}

export async function evaluate({version,model,rows,signal,ledger,now=Date.now(),data=load(),save=persist,
  events=readJSON(join(STATE_DIR,'voice','quality.json'),[]),
  review=discover,predict=predictor(model),measure=score}){
  const dirty=JSON.stringify(data)
  const known=new Set(data.runs.flatMap(r=>r.results.map(x=>x.id)))
  const recent=pairs(rows()).filter(x=>!x.interrupted||known.has(x.id)||interruption(x,events))
  const live=new Set(recent.map(x=>x.id))
  const day=localDate(now)
  if(data.day!==day)Object.assign(data,{day,reviewed:0})
  data.labels=Object.fromEntries(Object.entries(data.labels).filter(([id])=>live.has(id)))
  for(const entry of data.runs)entry.results=entry.results.filter(x=>fixed.has(x.id)||live.has(x.id))
  let run=data.runs.at(-1)
  if(run?.version!==version||run?.model!==model){
    run={version,model,at:now,results:[]}
    data.runs=[...data.runs.slice(-11),run]
  }
  if(ledger)run.field=fieldMetrics(run,events,ledger())
  const checkpoint=()=>{
    signal?.throwIfAborted()
    save(data)
  }
  const batch=recent.filter(x=>!x.interrupted&&!data.labels[x.id]).slice(-5).reverse().slice(0,Math.max(0,40-data.reviewed))
  let error=false
  if(batch.length){
    data.reviewed+=batch.length
    try{
      const labels=await review(batch,signal)
      const valid=new Set(pairs(rows()).map(x=>x.id))
      for(const row of batch)if(valid.has(row.id))data.labels[row.id]=labels.get(row.id)??'none'
    }catch{error=true}
    checkpoint()
  }
  const corpus=[...controls,...recent.filter(x=>x.interrupted).slice(-8),...recent.filter(x=>data.labels[x.id]&&!['suspect','none'].includes(data.labels[x.id]))
    .slice(-20).map(x=>({...x,expected:data.labels[x.id]}))]
  const todo=corpus.filter(row=>!run.results.some(r=>r.id===row.id))
  run.pending=todo.length
  run.failures??=0
  if(run.retryDay!==day)Object.assign(run,{retryDay:day,failures:0})
  for(const row of todo.slice(0,run.failures>=6?0:16)){
    signal?.throwIfAborted()
    const active=()=>fixed.has(row.id)||pairs(rows()).some(x=>x.id===row.id)
    if(!active())continue
    try{
      const result=await measure(row,predict,signal)
      if(!active())continue
      run.results.push({...result,group:row.expectedFact?'continuity':fixed.has(row.id)?'fixed':row.interrupted?'interrupt':'history'})
      run.pending--
      checkpoint()
    }catch{run.failures++;error=true;break}
  }
  data.error=error||run.failures>=6
  if(JSON.stringify(data)!==dirty)checkpoint()
  return data
}

export function monitorConversation(memory){
  const stop=new AbortController()
  let busy,version,timer
  async function run(){
    if(stop.signal.aborted||busy||process.env.HER_OFFLINE==='1')return
    const model=config.companion.voiceModels[0]
    if(!model.startsWith('deepseek-'))return
    busy=true
    try{
      version??=process.env.HER_RELEASE || (await promisify(execFile)('git',['rev-parse','--short=12','HEAD'],{
        cwd:fileURLToPath(new URL('../../',import.meta.url)),timeout:5000})).stdout.trim()
      const now=Date.now()
      try{await memory.refreshTopics?.(stop.signal)}catch{if(!stop.signal.aborted)log('话题索引暂不可用，保留上次有效引用')}
      await evaluate({version,model,now,rows:memory.evaluationRows,ledger:memory.agent?.snapshot,signal:stop.signal})
    }catch{if(!stop.signal.aborted)log('对话评测暂停，稍后重试')}
    finally{busy=false}
  }
  timer=setInterval(run,120000).unref()
  void run()
  return ()=>{clearInterval(timer);stop.abort()}
}
