import '../scripts/test-env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {STATE_DIR} from '../src/infrastructure/config.mjs'
import {screens} from '../src/tools/mobile/screen.mjs'
import {reader} from '../src/tools/mobile/perception.mjs'
import {fusion,resolvePoint,telemetry} from '../src/tools/mobile/observation.mjs'
import {layout} from '../src/tools/mobile/decision.mjs'
import {decidePage} from '../src/tools/mobile/agent.mjs'
import {claimReadCheck} from '../src/tools/mobile/parallel-check.mjs'
import {compare,rotation} from '../src/tools/mobile/trials.mjs'
import {checkpoint,continuation,admit} from '../src/tools/mobile/lifetime.mjs'
import {mobileHistory} from '../src/tasks/history.mjs'

const nodes=['首页','发现','搜索'].map((label,id)=>({id,label,ops:['tap'],navigation:true,parent:7,role:'button',box:[0,20*id,40,20*id+16]}))
const positions=layout(nodes).positions
const run='ab'.repeat(12)
test('hierarchy, duplicate text, overlapping hits and corrupt OCR never mint a control',()=>{
  assert.deepEqual(layout(nodes).hierarchy.siblings,[[0,1,2]])
  const line={text:'入口',box:[5,23,20,33]}
  assert.equal(fusion([line],positions,nodes)[0].near,1)
  const overlap=[...positions,[2,5,20,33,40]]
  assert.equal(fusion([line],overlap,nodes)[0].near,undefined)
  assert.equal(resolvePoint([100,280],overlap,nodes),undefined)
  assert.deepEqual(fusion([null,{...line,box:[2,3,200,20]},{...line,text:'发现'}],positions,nodes),[])
  assert.equal(telemetry({version:1,method:'shell',result:'accepted'}),undefined)
})
test('vision-only cannot see tree or OCR and location must bind to current navigation',async()=>{
  let model
  const see=reader(async()=>({rows:[]}),async(_,d)=>{model=d;return {supported:false,point:[110,280],id:2}},null,()=>assert.fail())
  assert.equal((await see({goal:'查询',controls:nodes,positions,visionOnly:true},'jpeg')).id,1)
  assert.equal(model.controls,undefined)
  assert.equal(model.positions,undefined)
})
test('fusion passes local OCR to verifier and degrades when OCR fails',async()=>{
  for(const fail of [true,false]){
    let model
    const see=reader(async()=>({rows:[]}),async(_,d)=>{model=d;return {supported:false,id:1}},null,
      async()=>{if(fail)throw Error();return [{text:'新入口',box:[5,22,18,33]}]})
    assert.equal((await see({goal:'查询',controls:nodes,positions},'jpeg')).id,1)
    assert.equal(model.ocr?.[0].near,fail?undefined:1)
  }
})
test('blocked parent cannot be retried through a different child when a safe alternative exists',async()=>{
  const geometry=layout(nodes.map((n,id)=>({...n,group:id===2?1:0})))
  let choices
  const out=await decidePage(async(_,data)=>{
    if(data.choices){choices=data.choices;return {index:0}}
    return {op:'tap',id:1}
  },{readOnly:true},{nodes,layout:geometry,history:[],allowed:nodes.map(n=>['tap',n.id]),
    journey:{here:[{op:'tap',id:0,result:'unchanged'}]}},false)
  assert.deepEqual(choices.map(c=>c.id),[2])
  assert.equal(out.id,2)
})
test('field trial arms survive recovery, isolate grants and count only verified results',()=>{
  const dir=mkdtempSync(join(STATE_DIR,'trial-')),rows=[]
  for(const arm of rotation(1)){
    writeFileSync(join(dir,'read-check.json'),JSON.stringify({at:10,app:'附近',measure:true,arm,run,main:true,permission:{cart:true}}))
    const plan=claimReadCheck(dir,11)
    assert.deepEqual(plan.semantic.permission,{})
    const job=checkpoint(arm,plan,12)
    assert.equal(continuation({...plan,job},13).arm,arm)
    assert.equal(admit(job,{op:'cart'},14),false)
    const h=mobileHistory([],()=>15)
    h.begin(arm,plan)
    h.end(arm,'verified',{...job,instrumented:true,disruptions:1,actions:3,images:1})
    rows.push({...h.rows[0],outcome:arm==='vision'?'unverified':'completed'})
  }
  assert.deepEqual(compare(rows).map(r=>r.recovered),[1,0,1,1])
  assert.equal(compare([])[0].success,null)
})
for(const arm of rotation(0))test(arm+' drops a moved target, reobserves and verifies current evidence',async()=>{
  const s=screens(async(_,data,image)=>{
    if(image)return data.controls.some(c=>c.label==='发现')?{op:'hint',id:1}:{op:'done',summary:'找到最新条目'}
    return data.nodes.some(n=>n.label==='发现')?{op:'tap',id:1}:{op:'done',id:0,summary:'找到最新条目'}
  })
  try{
    const args=s.start({app:'示例',goal:'查询',objective:true,semantic:{permission:{}},trial:true,arm,readOnly:true,visualRead:arm!=='tree'})
    let step=0
    const next=(page,extra)=>s.next({...args,step:step++,visual:true,nodes:page,...extra})
    const image='/9j/2Q=='
    if(arm!=='tree'){
      assert.equal((await next(nodes)).op,'inspect')
      assert.equal((await next(nodes.slice(1),{image})).op,'wait')
      if(arm==='vision' || arm==='fusion' || arm==='enhanced'){
        const current=await next(nodes)
        if(current.op==='inspect'){
          assert.equal((await next(nodes,{image})).op,'wait')
          assert.equal((await next(nodes)).op,'tap')
        }else assert.equal(current.op,'tap')
      }
    }else assert.equal((await next(nodes)).op,'tap')
    const result=[{label:'最新条目',ops:[],box:[2,5,27,32]}]
    if(arm!=='tree')assert.equal((await next(result)).op,'inspect')
    assert.equal((await next(result,arm==='tree'?{}:{image})).op,'done')
  }finally{s.cancel()}
})
test('a citation retry can repair the same row but cannot change targets or issue actions',async()=>{
  for(const row of [0,1]){
    let calls=0
    const see=reader(async()=>({surface:'图书目录',rows:['第一章 晨光','第二章 晚风']}),async(_,data,image)=>{
      assert.equal(image,'immutable')
      calls++
      if(calls===1)return {supported:true,row:0,quote:'缺失',summary:'不可靠'}
      assert.equal(data.selected,0)
      return {supported:true,row,quote:data.rows[row],summary:data.rows[row],scope:'图书目录',id:0}
    })
    const answer=await see({goal:'查看第一章',controls:nodes,positions},'immutable')
    assert.equal(answer.op,row===0?'done':'observe')
    assert.equal(calls,2)
  }
})
test('unverified writes are spent even after a worker restarts',()=>{
  const plan={objective:true,app:'示例',goal:'选一份',semantic:{permission:{cart:true}}}
  const job=checkpoint('first',plan,1)
  assert.equal(admit(job,{op:'cart'},2),true)
  const restored=structuredClone(job)
  assert.equal(continuation({...plan,job:restored},3).semantic.permission.cart,false)
  assert.equal(admit(restored,{op:'cart'},4),false)
})
test('a stale image and a no-op are recorded, ordinary waits are not counted as failed taps',async()=>{
  let failures=0
  const s=screens(async()=>({op:'tap',id:0}))
  const id=s.start({app:'示例',goal:'查询',objective:true,readOnly:true,visualRead:true,
    semantic:{permission:{}},disrupted:()=>failures++}).id
  try{
    await s.next({id,step:0,nodes,visual:true})
    await s.next({id,step:1,nodes:nodes.slice(1),image:'/9j/2Q==',visual:true})
    assert.equal(failures,1)
    assert.equal((await s.next({id,step:2,nodes,visual:false})).op,'tap')
    await s.next({id,step:3,nodes,visual:false})
    assert.equal(failures,2)
  }finally{s.cancel()}
})
test('field arms relaunch an independent read with the same active budget and separate unavailable vision',()=>{
  const dir=mkdtempSync(join(STATE_DIR,'trial-'))
  for(const arm of rotation(0)){
    writeFileSync(join(dir,'read-check.json'),JSON.stringify({at:10,app:'水果',measure:true,arm,run}))
    const plan=claimReadCheck(dir,11)
    const s=screens()
    const command=s.start(plan)
    try{
      assert.equal(command.freshEntry,true)
      assert.equal(command.timeoutMs,checkpoint('field',plan,11).remaining)
      assert.deepEqual(plan.semantic.permission,{})
      assert.equal(plan.query,'苹果')
    }finally{s.cancel()}
  }
  const result=compare([{trial:true,arm:'vision',endedAt:10,learning:{instrumented:true,images:0}}])[1]
  assert.equal(result.success,null)
  assert.equal(result.endToEnd,0)
})
test('scrolling back to a visited page triggers live visual grounding or an independent path',async()=>{
  const input={nodes,history:[],allowed:[['scroll',0],['tap',1]],
    journey:{here:[{op:'scroll',id:0,result:'returned'}]}}
  const ask=async(_,data)=>data.choices?{index:0}:{op:'scroll',id:0}
  assert.deepEqual(await decidePage(ask,{readOnly:true},input,true),{op:'inspect'})
  assert.deepEqual(await decidePage(ask,{readOnly:true},input,false),{op:'tap',id:1})
})
test('a pre-upgrade trial cannot obtain a fresh budget by restarting',async()=>{
  const {recoverMobile}=await import('../src/tasks/recovery.mjs')
  const id='a'.repeat(36),job={trial:true,readOnly:true,attempt:id,arm:'tree',run,issued:[],
    deadline:1800000,paused:'locked',remaining:438000}
  const plans=new Map()
  recoverMobile({db:{pending:[{id,job}]},plans,life:{attach(){}},history:{rows:[]},now:()=>200000,fresh:()=>true})
  assert.equal(plans.get(id).job.remaining,0)
})
test('a stream of waits retains the last proposal without replaying it or retaining private data',async()=>{
  const {rememberProposal,visualFeedback}=await import('../src/tools/mobile/observation.mjs')
  let h=rememberProposal([],0,'search')
  for(let i=0;i<30;i++)h=rememberProposal(h,0,'wait')
  assert.equal(h.length,2)
  assert.equal(visualFeedback(h).observations,30)
  assert.equal(visualFeedback(h).previous,'search')
  assert.equal(visualFeedback(rememberProposal(h,2,'openChat')),undefined)
  assert.equal(rememberProposal(h,2,'wait').length,3)
})
test('vision reacquires an unbound frame once and never guesses a gesture',async()=>{
  for(const resolved of [true,false]){
    const s=screens(async(_,data,image)=>{
      assert.ok(image)
      return data.relocate && resolved?{op:'hint',id:1}:{op:'observe'}
    })
    try{
      const args=s.start({app:'示例',goal:'查询',objective:true,semantic:{permission:{}},trial:true,arm:'vision',readOnly:true,visualRead:true})
      let step=0
      const next=image=>s.next({...args,step:step++,visual:true,nodes,image})
      for(let i=0;i<2;i++){
        assert.equal((await next()).op,'inspect')
        assert.equal((await next('/9j/2Q==')).op,'wait')
        if(!i)assert.equal((await next()).op,'wait')
      }
      assert.equal((await next()).op,resolved?'tap':'stop')
    }finally{s.cancel()}
  }
})
for(const arm of ['fusion','enhanced'])test(arm+' does not mistake an unavailable frame for a completed observation',async()=>{
  let failed=false
  const s=screens(async(_,data,image)=>{
    if(!image)return {op:'tap',id:1}
    if(!failed){
      failed=true
      throw Object.assign(Error('provider offline'),{inference:true})
    }
    return {op:'done',summary:'已核对结果'}
  })
  try{
    const args=s.start({app:'示例',goal:'查询',objective:true,semantic:{permission:{}},trial:true,arm,readOnly:true,visualRead:true})
    let step=0
    const next=image=>s.next({...args,step:step++,visual:true,nodes,image})
    assert.equal((await next()).op,'inspect')
    assert.equal((await next('/9j/2Q==')).inferenceUnavailable,true)
    assert.equal((await next()).op,'inspect')
    assert.equal((await next('/9j/2Q==')).op,'done')
  }finally{s.cancel()}
})
