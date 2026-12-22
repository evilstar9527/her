import test from 'node:test'
import assert from 'node:assert/strict'
import {visualChat} from '../src/tools/mobile/wechat-vision.mjs'
const row=(label,x,y)=>({label,x,y,confidence:1})
const title=row('recipient',500,65),body=row('body',600,870),send=row('发送',880,873)
const decide=(rows,stage,op,props={},lookup=false)=>visualChat({rows,stage,target:{to:'小明',lookup}},async()=>({page:'chat',op,x:450,y:850,...props}))
test('search by sound, select by identity',async()=>{
  const page={page:'search',x:300,y:310},match=row('recipient',280,310)
  assert.equal((await decide([],0,'query',{page:'search',y:80})).op,'query')
  assert.equal((await decide([],2,'openChat',page)).op,'wait')
  assert.equal((await decide([match],2,'openChat',page)).op,'openChat')
  assert.equal((await decide([match,match],2,'openChat',page)).op,'ambiguous')
})
test('no write on lookup, missing title or draft',async()=>{
  assert.equal((await decide([title],0,'compose',{},true)).op,'found')
  assert.equal((await decide([],0,'compose')).op,'wait')
  assert.equal((await decide([title],0,'stop')).op,'stop')
  assert.equal((await decide([title],0,'send')).op,'wait')
})
test('send requires verified chat, draft and button. Receipt stage never resends',async()=>{
  assert.deepEqual(await decide([title,body,send],3,'send'),{op:'send',x:880,y:873})
  for(const rows of [[title,body],[title,send],[body,send],[title,body,send,row('发送给',200,100)]])
    assert.notEqual((await decide(rows,3,'send')).op,'send')
  assert.equal((await decide([title,body,send],4,'send')).op,'wait')
  assert.equal((await decide([title,body],4,'verified')).op,'verified')
  assert.equal((await decide([title,body,row('发送失败',150,875)],4,'verified')).op,'wait')
})
test('use toolbar evidence for search and the right edge for long outgoing messages',async()=>{
  assert.deepEqual(await decide([row('searchIcon',800,90)],0,'search',{page:'list',y:40}),{op:'search',x:800,y:90})
  assert.equal((await decide([title,{...body,x:416,right:744}],4,'verified')).op,'verified')
})
test('only a locally verified editor can replace occluded draft OCR',async()=>{
  const input={rows:[title,send],stage:3,target:{to:'小明'},exactDraft:true}
  const model=async()=>({op:'send',page:'chat'})
  assert.equal((await visualChat(input,model)).editorProof,true)
  assert.equal((await visualChat({...input,rows:[send]},model)).op,'wait')
})
test('inspect a draft only inside the target conversation and away from send',async()=>{
  assert.equal((await decide([title,send],0,'inspectDraft')).op,'inspectDraft')
  assert.equal((await decide([title,send],0,'inspectDraft',{x:880})).op,'wait')
  assert.equal((await decide([title,send],0,'inspectDraft',{},true)).op,'wait')
})
test('a phonetic correction requires prior verified delivery and a unique current result',async()=>{
  const {resolveSound}=await import('../src/tools/mobile/wechat-vision.mjs')
  const hit={label:'knownSound',index:0},contact={name:'小明',source:'send',uses:1}
  assert.equal(resolveSound([hit],[contact]).name,'小明')
  for(const rows of [[hit,hit],[hit,{label:'recipient'}],[{label:'homonyms'}]])
    assert.equal(resolveSound(rows,[contact]).ambiguous,true)
  assert.equal(resolveSound([hit],[{...contact,uses:0}]).ambiguous,true)
})
test('查人只验证聊天标题，无需点击输入框；搜索框和错误标题不能通过',async()=>{
  for(const rows of [[title],[],[row('recipient',300,450)]]){
    const result=await visualChat({rows,stage:0,target:{lookup:true,to:'ABC'}},async()=>({page:'chat',op:'found'}))
    assert.equal(result.op,rows[0]===title?'found':'wait')
  }
  assert.equal((await decide([title],0,'found',{page:'search'},true)).op,'wait')
  assert.equal((await decide([title],0,'found')).op,'wait')
})
test('微信二级页只点模型识别的返回入口，切换空帧重新观察，有草稿不退出',async()=>{
  const entry={page:'other',editor:'empty',x:60,y:70}
  assert.equal((await decide([],0,'stop',entry)).op,'wait')
  assert.deepEqual(await decide([],0,'back',entry),{op:'back',x:60,y:70})
  assert.equal((await decide([],0,'back',{...entry,editor:'draft'})).op,'wait')
  assert.equal((await decide([],0,'back',{...entry,x:530})).op,'wait')
  assert.equal((await decide([send],0,'back',entry)).op,'wait')
})
test('duplicate OCR needs independent section evidence agreeing with the proposed row',async()=>{
  const rows=[row('recipient',454,491),row('recipient',345,713)]
  async function check(roles){
    return visualChat({rows,stage:0,target:{to:'小明'},image:'frame'},async(_,input,image)=>{
      assert.equal(image,'frame')
      if(input.points){
        assert.deepEqual(input.points,[[454,491],[345,713]])
        return {roles}
      }
      return {page:'search',op:'openChat',x:450,y:490}
    })
  }
  assert.deepEqual(await check(['contact','history']),{op:'openChat',x:454,y:491})
  assert.deepEqual(await check(['unknown','suggestion']),{op:'openChat',x:454,y:491})
  for(const roles of [['unknown','unknown'],['unknown','contact'],['contact','group'],['contact','contact'],['history','contact'],['contact','unknown'],['contact'],undefined])
    assert.equal((await check(roles)).op,'ambiguous')
})

test('搜索框未获焦点只重新定位，不进入输入正文或发送阶段',async()=>{
  const query=async()=>({op:'query',page:'search',x:200,y:90})
  const request={rows:[],target:{to:'测试'},stage:0,focused:true,history:[{proposal:'query'}]}
  assert.equal((await visualChat(request,query)).op,'refocus')
  assert.equal((await visualChat({...request,stage:4},query)).op,'wait')
})
test('初次弃权后只有分区和独立复核一致才允许打开，不能用记录猜同名对象',async()=>{
  const rows=[row('recipient',250,310),row('recipient',250,600)]
  const run=(roles,y=310)=>visualChat({rows,stage:2,target:{to:'测试'},image:'frame'},async(_,input)=>
    input.points?{roles}:input.instruction?{page:'search',op:'openChat',x:250,y}:{page:'search',op:'ambiguous'})
  assert.deepEqual(await run(['contact','history']),{op:'openChat',x:250,y:310})
  assert.equal((await run(['contact','history'],600)).op,'ambiguous')
  assert.equal((await run(['contact','group'])).op,'ambiguous')
  assert.equal((await run(['contact','unknown'])).op,'ambiguous')
})

test('search navigation on filtered frames retains only closed vocabulary diagnostics',async()=>{
  let trace
  const result=await visualChat({rows:[],stage:0,target:{lookup:true,to:'private'},onObservation:v=>{trace=v}},
    async()=>({page:'search',op:'query',editor:'private',x:320,y:80}))
  assert.equal(result.op,'query')
  assert.equal(trace,'search/query/unknown/point')
  await visualChat({rows:[],stage:0,target:{lookup:true},onObservation:v=>{trace=v}},
    async()=>({page:'private',op:'private',editor:'private'}))
  assert.equal(trace,'unknown/unknown/unknown/noPoint')
})
test('a redraw before dispatch cannot put the model back into editing or re-send during verification',async()=>{
  for(const [stage,op] of [[3,'send'],[4,'verified']]){
    const result=await visualChat({stage,rows:stage===3?[title,body,send]:[title,body],target:{to:'测试'},
      history:[{proposal:'inspectDraft'}]},async(prompt,d)=>{
        assert.equal(d.history,undefined)
        assert.doesNotMatch(prompt,/inspectDraft|compose/)
        assert.match(prompt,/JSON/)
        return {page:'chat',op}
      })
    assert.equal(result.op,op)
  }
})
