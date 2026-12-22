import {existsSync,readFileSync} from 'node:fs'
import {join} from 'node:path'
// Repository labels are metadata, never paths supplied to a shell.
export function projectName(value){
  if(typeof value!=='string')throw Error('invalid project')
  const name=value.trim().normalize('NFKC').toLowerCase().replaceAll('_','-')
  if(!/^[\p{L}\p{N}][\p{L}\p{N}.-]{0,63}$/u.test(name))throw Error('invalid project')
  return name==='studio-sever'?'studio-server':name
}
export function projects(value){
  if(value==null)return []
  const names=Array.isArray(value)?value:[value]
  if(names.length>16)throw Error('too many projects')
  return [...new Set(names.map(projectName))]
}
export function projectMatch(filter,labels){
  const requested=projects(filter)
  return !requested.length || [...projects(labels),...scopesOf(labels)].some(x=>requested.includes(x))
}
export function projectRoute(labels){
  const names=projects(labels)
  if(!names.length)return
  const areas=scopesOf(names)
  if(areas.some(x=>policy.engine(x)==='codex'))return 'codex'
  if(names.every(x=>policy.engine(x)==='claude'))return 'ubuntu'
  if(names.every(x=>x.startsWith('demo-')||['alpha','example-org'].includes(x)))return 'ubuntu'
  if(names.some(x=>x.startsWith('demo-')))return 'codex'
}
export function repoLabels(cwd){
  const parts=String(cwd||'').split('/')
  const parent=parts.lastIndexOf('studio')
  const demo=parts.find(x=>x.startsWith('demo_')||x.startsWith('demo-'))
  const repo=parent>=0 && parts[parent+1]?'studio-'+parts[parent+1]:demo||parts.at(-1)
  try{return projects(repo)}catch{return []}
}

// Scope is an ownership boundary. Repository names are useful evidence for
// existing sessions, never a list of directories the executor must edit.
const defaults={
  alpha:{description:'ALPHA（Example-Org 产品，demo_* 和 demo-* 系列仓库）',engine:'claude',legacyDevice:'ubuntu'},
  studio:{description:'Studio（第二工作区，~/studio 下的相关仓库）',engine:'codex',legacyDevice:'mac'},
  personal:{description:'个人事务和个人项目（含 Companion / her）',engine:'codex',legacyDevice:'mac'}
}
// These are routing preferences only. The SSH registry independently authorizes
// each device, engine and root. Never infer a new device for a resumed writer.
export function workspacePolicy(entries={}){
  const registry={...defaults}
  for(const [area,item] of Object.entries(entries)){
    if(!/^[a-z][a-z0-9_-]{0,47}$/.test(area)||!['codex','claude'].includes(item?.engine)||
      !item.description?.trim()||item.description.length>300||
      item.legacyDevice&&!/^[a-z][a-z0-9_-]{0,47}$/.test(item.legacyDevice))throw Error('invalid workspace policy')
    registry[area]={...defaults[area],...item}
  }
  const descriptions=Object.fromEntries(Object.entries(registry).map(([k,v])=>[k,v.description]))
  function placement(areas,engine){
    const selected=areas.filter(a=>Object.hasOwn(registry,a)&&registry[a].engine===engine)
    const area=selected.find(a=>!Object.hasOwn(defaults,a))??selected[0]??(engine==='claude'?'alpha':'personal')
    return {area,engine,legacyDevice:registry[area].legacyDevice}
  }
  return {descriptions,placement,engine:area=>registry[area]?.engine}
}
const policyFile=process.env.HER_EDGE_DIR&&join(process.env.HER_EDGE_DIR,'routing.json')
export const policy=workspacePolicy(policyFile&&existsSync(policyFile)?JSON.parse(readFileSync(policyFile,'utf8')):{})
export const workAreas=Object.freeze(policy.descriptions)
export function executionTarget(job,t,engine){
  if(t.sessionTarget){
    const {area,device,engine:expected}=t.sessionTarget
    if(engine!==expected||!device||!area)throw Error('session target mismatch')
    return {area,device}
  }
  const areas=scopesOf(job.workSpace?.length?job.workSpace:job.project?.length?job.project:t.project)
  const target=policy.placement(areas,engine)
  if(t.sessionId&&t.executionArea)target.area=t.executionArea
  return {area:target.area,device:t.device||(t.sessionId?target.legacyDevice:undefined)}
}
export function workScopes(value){
  const areas=projects(value)
  if(areas.some(x=>!Object.hasOwn(workAreas,x)))throw Error('invalid work scope')
  return areas
}
export function scopesOf(labels){
  const areas=new Set()
  for(const x of projects(labels)){
    if(Object.hasOwn(workAreas,x))areas.add(x)
    else if(x.startsWith('demo-')||x==='example-org')areas.add('alpha')
    else if(x.startsWith('studio-'))areas.add('studio')
    else if(x==='her')areas.add('personal')
  }
  return [...areas]
}
export function scopePrompt(labels){
  const areas=scopesOf(labels)
  if(!areas.length)return ''
  return '\n工作范围为'+areas.map(x=>workAreas[x]).join('、')+'。根据目标和实际目录自行判断需要哪些仓库，可跨仓库协作，无需用户指定仓库。仅操作与目标相关的部分，保持不同范围的数据隔离。'
}
