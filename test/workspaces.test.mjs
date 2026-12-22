import test from 'node:test'
import assert from 'node:assert/strict'
import {workspaceIndex,workspaceService} from '../src/tasks/workspaces.mjs'
import {resumeRoute} from '../src/tasks/run-session.mjs'
import {sessionStream} from '../src/tasks/session-stream.mjs'
import {taskHub} from '../src/tasks/hub.mjs'
import {sessions} from '../src/tasks/sessions.mjs'
import {mkdtempSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

test('scope labels survive restart without storing excerpts, explicit scopes and epochs win',async()=>{
  const file=join(mkdtempSync(join(tmpdir(),'companion-areas-')),'index')
  let fence=1,calls=0
  const idx=()=>workspaceIndex({file,epoch:()=>fence,classify:async inputs=>{
    calls++
    assert.equal(inputs.length,1)
    return [{n:0,workSpace:['studio']}]
  }})
  const x={id:'work:1',goal:'sensitive context'},a=idx()
  await a.update([x,{...x,id:'work:2'},{id:'work:3',project:['demo_ios']}])
  const b=idx()
  await b.update([x])
  assert.equal(calls,1)
  assert.equal(readFileSync(file,'utf8').includes(x.goal),false)
  assert.deepEqual(b.known(x),['studio'])
  assert.deepEqual(b.known({...x,workSpace:['personal']}),['personal'])
  assert.deepEqual(b.known({...x,project:['demo-android']}),['alpha'])
  fence++
  assert.deepEqual(b.known(x),[])
})
test('invalid or duplicate replies cannot bind scopes or resurrect forgotten data',async()=>{
  let epoch=0
  const row={id:'work:2'}
  for(const result of [[{n:0,workSpace:['other']}],[{n:0,workSpace:['personal']},{n:0,workSpace:['alpha']}],null]){
    const index=workspaceIndex({epoch:()=>epoch,classify:async()=>result||(++epoch,[{n:0,workSpace:['alpha']}])})
    await index.update([row])
    assert.deepEqual(index.known(row),[])
  }
})
test('a private session title can inform the classifier but never enter cards; scope filters cover phone and sessions',async()=>{
  const source={local:async()=>[{id:'abc',cwd:'/tmp/demo',title:'secret title',rollout_path:'/missing'}],herdr:async()=>[]}
  const workspaceIndex=workspaceService({classify:async items=>items.map((x,n)=>({n,workSpace:[x.topic?'studio':'personal']}))})
  const external=r=>sessions(r,source)
  const phone={id:'mobile:2',app:'a',state:'done'}
  await workspaceIndex.update([phone,...(await external({evidence:workspaceIndex.evidence})).items])
  const hub=taskHub({core:{snapshot:()=>({recent:[]}),taskHistory:()=>[phone]},memory:{workspaceIndex},external})
  const list=await hub.overview()
  assert.equal(JSON.stringify(list).includes('secret title'),false)
  assert.deepEqual(list.sessions.items[0].workSpace,['studio'])
  assert.deepEqual((await hub.detail(phone.id)).task.workSpace,['personal'])
  const result=await hub.execute({tool:'observe',scope:'all',goal:'看任务',context:'',workSpace:['personal']})
  assert.deepEqual(result.items.map(x=>x.id),[phone.id])
})
test('resume keeps compatible IDs and switches providers with a checkpoint only',()=>{
  for(const [scope,route] of [['alpha','ubuntu'],['studio','codex'],['personal','codex']]){
    const job={workSpace:[scope],text:'继续',checkpoint:'已有成果'}
    const t={route:route==='ubuntu'?'codex':'ubuntu',sessionId:'old',routeTurns:[]}
    assert.equal(resumeRoute(job,t),true)
    assert.equal(t.route,route)
    assert.equal(t.sessionId,null)
    assert.deepEqual(t.pastSessions,['old'])
    assert.match(job.text,/已有成果/)
    t.sessionId='new'
    resumeRoute(job,t)
    assert.equal(t.sessionId,'new')
  }
})
test('external resume migrates only idle sessions and excludes tool results',async()=>{
  const stream=sessionStream({resolve:async()=>({kind:'codex',sid:'old'}),read:async()=>({sid:'old',events:[
    {role:'user',uid:'u',text:'task'},{role:'tool_result',uid:'t',text:'do not forward'},{role:'assistant',uid:'a',text:'progress'}
  ]}),transfer:async data=>data.context})
  const id='codex:abc'
  const data={task:{id,state:'running',workSpace:['alpha']},stream:await stream.page(id)}
  assert.match(await stream.apply(data,'resume','继续'),/未重复执行/)
  data.task.state='done'
  assert.deepEqual(await stream.apply(data,'resume','继续'),[['user','task'],['assistant','progress']])
})
test('archived LegacyApp repositories and nested worktrees stay unclassified without inference',async()=>{
  const idx=workspaceService({classify:assert.fail})
  const a={id:'codex:1',project:['legacyapp-backend']},b={id:'codex:2',project:['feature']}
  idx.evidence(b,{cwd:'/Users/local/legacyapp-backend/worktrees/feature'})
  await idx.update([a,b])
  assert.deepEqual(idx.decorate(a).workSpace,[])
  assert.deepEqual(idx.decorate(b).workSpace,[])
})
test('paired cards split provider names from repository tags without changing observation',async()=>{
  const providers={local:async()=>[],herdr:async()=>[{agent:'claude',address:'fixture',cwd:'/home/me/demo_backend',where:'demo_backend / 1',sessionName:'排查告警'}]}
  const hub=taskHub({core:{snapshot:()=>({recent:[]})},memory:{},external:r=>sessions(r,providers)})
  const item=(await hub.overview()).list.items[0]
  assert.equal(item.title,'排查告警')
  assert.equal(item.repository,'demo_backend')
  assert.equal((await hub.detail(item.id)).task.title,item.title)
  assert.doesNotMatch(JSON.stringify(await sessions({},providers)),/排查告警/)
})
test('Mac Claude is a ALPHA signal only for ambiguous Herdr sessions, never an override',async()=>{
  const local={id:'herdr:mac',host:'Mac',agent:'claude-code',project:['home'],title:'排查生产告警'}
  const studio={...local,id:'herdr:h',project:['studio-server']}
  const personal={...local,id:'herdr:p',project:['her']}
  const legacyapp={...local,id:'herdr:t',project:['legacyapp-backend']}
  const idx=workspaceIndex({classify:async rows=>{
    assert.equal(rows.length,1)
    assert.equal(rows[0].source,'Herdr')
    assert.equal(rows[0].host,'Mac')
    assert.equal(rows[0].agent,'Claude')
    return [{n:0,workSpace:['alpha']}]
  }})
  await idx.update([local,studio,personal,legacyapp])
  assert.deepEqual([local,studio,personal,legacyapp].map(idx.known),[['alpha'],['studio'],['personal'],[]])
  assert.deepEqual(idx.known({...local,host:'Ubuntu'}),[])
})
test('a neutral title and final reply retain repository evidence from the middle of the conversation',async()=>{
  const {transcriptEvidence}=await import('../src/tasks/workspaces.mjs')
  const result=transcriptEvidence([
    {role:'user',text:'看看现在的流程'},
    {role:'assistant',text:'检查 Example-Org 里的 demo_backend 和 demo_android'},
    {role:'tool_result',text:'studio'},
    {role:'user',text:'继续'},
    {role:'assistant',text:'已完成'}])
  assert.deepEqual(result.portfolio,{alpha:1})
  assert.equal(result.user,'继续')
  assert.equal(result.answer,'已完成')
  assert.equal(result.sample.length,1)
})
test('existing workspace IDs survive classification and mixed tags stay filterable',async()=>{
  const idx=workspaceIndex({classify:assert.fail})
  const mixed={id:'work:custom',workSpace:['studio','personal','studio']}
  const single={id:'work:single',workSpace:'设计组'}
  await idx.update([mixed,single])
  assert.deepEqual(idx.decorate(mixed).workSpace,['studio','personal'])
  assert.deepEqual(idx.decorate(single).workSpace,['设计组'])
})
