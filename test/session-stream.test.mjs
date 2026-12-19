import '../scripts/test-env.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {Tail,readTail,codexEvents,claudeEvents} from '../src/tasks/session-adapter/reader.mjs'
import {sessionStream} from '../src/tasks/session-stream.mjs'
import {taskDialog} from '../src/tasks/dialog.mjs'

test('session-adapter 增量读完整行，保留多事件、工具调用与补丁，丢弃思考内容',()=>{
  const file=path.join(fs.mkdtempSync(path.join(os.tmpdir(),'companion-stream-')),'a.jsonl')
  const tail=new Tail(file)
  const row={type:'assistant',uuid:'x',message:{content:[{type:'thinking',thinking:'PRIVATE'},{type:'text',text:'开始'},{type:'tool_use',name:'Edit',id:'t',input:{path:'demo'}}]}}
  fs.writeFileSync(file,JSON.stringify(row))
  assert.equal(readTail(tail,claudeEvents).evts.length,0)
  fs.appendFileSync(file,'\n')
  const events=readTail(tail,claudeEvents).evts
  assert.deepEqual(events.map(x=>x.role),['assistant','tool'])
  assert.doesNotMatch(JSON.stringify(events),/PRIVATE/)
  assert.equal(readTail(tail,claudeEvents).evts.length,0)
  const {off,fp}=tail.at(),other=new Tail(file)
  other.seek(off,fp)
  fs.appendFileSync(file,JSON.stringify({type:'event_msg',payload:{type:'item_completed',item:{type:'FileChange',id:'a',changes:{x:{type:'update',unified_diff:'+new'}}}}})+'\n')
  assert.match(readTail(other,codexEvents).evts[0].detail,/\+new/)
})
const id='herdr:test'
function fixture(){
  let sid='one',turn=7,state='working'
  const sent=[]
  const stream=sessionStream({
    resolve:async()=>({kind:'claude',pid:45,address:'t1',state,turn}),
    read:async()=>({sid,events:Array.from({length:70},(_,i)=>({uid:String(i),role:'assistant',text:'x'+i}))}),
    command:async(_,args)=>{
      sent.push(args)
      if(args[0]==='interrupt'){turn++;state='idle';return '{"outcome":"stopped"}'}
      return '{"started":true}'
    }
  })
  const dialog=taskDialog({stream,lookup:async()=>({task:{id,readOnly:true},runs:[]})})
  return {dialog,sent,replace(){sid='two'},block(){state='blocked'}}
}
test('历史分页与重复轮询去重，直接改方向必须等同一个窗口确认中断',async()=>{
  const {dialog,sent}=fixture()
  const first=await dialog.detail(id)
  assert.equal(first.stream.events[0].uid,'35')
  assert.equal((await dialog.detail(id,first.stream.before)).stream.events[0].uid,'0')
  const edit={action:'redirect',text:'先看数据库',revision:first.revision,key:crypto.randomUUID()}
  assert.equal((await dialog.send(id,edit)).code,200)
  assert.equal((await dialog.send(id,edit)).code,200)
  assert.deepEqual(sent.map(a=>a[0]),['interrupt','wait','send'])
  assert.equal(sent.at(-1).at(-1),edit.text)
})
test('会话身份变化、授权弹窗和未绑定窗口不允许投递',async()=>{
  const {dialog,sent,replace,block}=fixture()
  const {revision}=await dialog.detail(id)
  replace()
  assert.equal((await dialog.send(id,{action:'add',key:crypto.randomUUID(),text:'检查',revision})).code,409)
  block()
  assert.deepEqual((await dialog.detail(id)).actions,['reply'])
  assert.equal(sent.length,0)
})
test('任务详情只分页显示对话，不暴露工具参数、原始输出和执行轨迹',async()=>{
  const stream=sessionStream({resolve:async()=>({kind:'codex'}),read:async()=>({sid:'x',events:[
    {role:'user',uid:'q',text:'问题'},
    ...Array.from({length:75},(_,n)=>({role:n%2?'tool':'tool_result',uid:'x'+n,text:'internal'})),
    {role:'assistant',uid:'a',text:'回答',output:'internal'}]})})
  const dialog=taskDialog({stream,lookup:async()=>({task:{id,readOnly:true},runs:[{result:'完成',trail:['internal'],process:'internal'}]})})
  const detail=await dialog.detail(id)
  assert.deepEqual(detail.stream.events.map(x=>x.text),['问题','回答'])
  assert.equal(detail.stream.total,2)
  assert.equal(detail.stream.before,0)
  assert.doesNotMatch(JSON.stringify(detail),/internal/)
})
test('任务页直发保留问题原文、只送到当前窗口一次，回执不作为 Companion 回复',async()=>{
  const {dialog,sent}=fixture()
  const {revision}=await dialog.detail(id)
  const edit={action:'direct',text:'现在进展如何？\n先给我结论',revision,key:crypto.randomUUID()}
  const result=await dialog.send(id,edit)
  assert.equal(result.data.turns.at(-1).direct,true)
  await dialog.send(id,edit)
  assert.deepEqual(sent.map(a=>[a[0],a.at(-1)]),[['send',edit.text]])
})
