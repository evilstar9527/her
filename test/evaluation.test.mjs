import '../scripts/test-env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {controls,pairs,discover,score} from '../src/mind/replay.mjs'
import {evaluate,compare,report} from '../src/core/evaluation.mjs'

const rows=[
  {id:'1',user:'它怎么样',reply:'天气不错',at:10,replyAt:20},
  {id:'2',user:'我指的是刚才那本书',reply:'明白',at:30}
]
const [sample]=pairs(rows)
const runOptions=()=>({version:'old',model:'test',data:{runs:[],labels:{}},rows:()=>rows,
  review:async()=>new Map([[sample.id,'reply']]),save(){},
  measure:async r=>({id:r.id,ok:true,ms:100})})

test('排除控制消息、失效片段、转写存疑和跨时间段误配',()=>{
  for(const field of [{control:true},{reminder:true},{uncertainName:true},{at:400000},{at:15}]){
    assert.equal(pairs([rows[0],{...rows[1],...field}]).length,0)
  }
  assert.notEqual(pairs([{...rows[0],reply:'已修正'},rows[1]])[0].id,sample.id)
})

test('独立核查必须引用两个互不重叠的纠正片段，追问不计为错误',async()=>{
  for(const [type,correction,expected] of [['normal','那本书',undefined],['correction','不存在','suspect'],
      ['correction','我指','suspect'],['correction','那本书','reply']]){
    const results=[{items:[{index:0,kind:'clear',quote:'我指的是',expected:'reply'}]},
      {confirmed:[{index:0,type,correction,expected:'reply',cue:'我指的是',mistake:'天气不错'}]}]
    const labels=await discover([sample],undefined,()=>results.shift())
    assert.equal(labels.get(sample.id),expected)
  }
})

test('按纠正当时的输入回放，答案、未来发言和评分不泄漏，写入意图不执行',async()=>{
  const result=await score({...sample,expected:'reply'},async row=>{
    assert.equal(row.input.utterance,rows[1].user)
    assert.equal(row.input.context.thread.messages.at(-1).content,rows[0].reply)
    assert.doesNotMatch(JSON.stringify(row),/明白|expected/)
    return {name:'delegate'}
  },undefined,assert.fail)
  assert.equal(result.ok,false)
  const wrong=await score(controls.at(-1),async()=>({name:'revise',target:'different',operation:'stop'}))
  assert.equal(wrong.ok,false)
})

test('相同版本不重复跑，升级只比较共同样本，遗忘清除各版本引用',async()=>{
  const opt=runOptions()
  const data=await evaluate(opt)
  assert.equal(data.runs[0].results.length,controls.length+1)
  assert.doesNotMatch(JSON.stringify(data),/天气|那本书/)
  await evaluate({...opt,measure:assert.fail,review:assert.fail})
  await evaluate({...opt,version:'new',measure:async r=>({id:r.id,ok:false,ms:200})})
  const [a,b]=data.runs
  assert.equal(compare(b,a,'history').prior.correct,1)
  assert.equal(compare(b,a,'history').current.correct,0)
  assert.match(report(data),/100 ms.*200 ms/)
  await evaluate({...opt,version:'new',rows:()=>[]})
  assert.ok(!JSON.stringify(data).includes(sample.id))
})

test('中途失败只补未跑项；查询期间忘记内容时不归档',async()=>{
  const opt=runOptions()
  let calls=0
  await evaluate({...opt,measure:async r=>{
    if(++calls===2)throw Error('offline')
    return opt.measure(r)
  }})
  assert.equal(opt.data.runs[0].results.length,1)
  await evaluate({...opt,measure:async r=>{
    assert.notEqual(r.id,controls[0].id)
    if(r.id===sample.id)opt.rows=()=>[]
    return opt.measure(r)
  },rows:()=>opt.rows()})
  assert.equal(opt.data.runs[0].results.length,controls.length)
})

test('只回放有同一通话打断回执的未完成语音，测试输入不带最终回答',async()=>{
  const opt=runOptions()
  opt.rows=()=>[{id:'u',source:'voice',user:'讲个故事',at:10},
    {id:'v',source:'voice',user:'换个主角',at:1200},
    {id:'w',source:'voice',user:'主角是谁',reply:'小船长',at:2400}]
  opt.events=[{kind:'callEnd',at:2000},{kind:'interrupt',at:2400}]
  await evaluate(opt)
  assert.equal(opt.data.runs[0].results.length,controls.length)
  opt.events=[{kind:'interrupt',at:1201},{kind:'interrupt',at:2400}]
  await evaluate({...opt,measure:r=>score(r,async({input})=>{
    assert.equal(input.context.thread.messages.length,2)
    assert.doesNotMatch(JSON.stringify(input),/小船长/)
    return {name:'reply',answer:'小船长'}
  },undefined,async()=>({observed:'pass',replay:'pass'}))})
  assert.equal(opt.data.runs[0].results.at(-1).observed,true)
  assert.doesNotMatch(JSON.stringify(opt.data),/船长/)
  assert.match(report(opt.data),/插话接续.*1\/1/)
})
