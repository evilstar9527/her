import {queueMessageId} from '../src/tasks/session-adapter/flight.mjs'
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

test('SSH 回显跨重启按消息认领，旧同文和重复请求不重投',async()=>{
  const file=path.join(fs.mkdtempSync(path.join(os.tmpdir(),'dialog-')),'log.json')
  const id='codex:abc',key='test-key-abcdefgh',text='继续'
  let calls=0
  const events=[{uid:'old',role:'user',text,ts:1}]
  const make=()=>taskDialog({file,lookup:async()=>({task:{readOnly:true,id},runs:[]}),
    stream:{page:async()=>({events,total:events.length,controls:['add']}),apply:async(_,action,msg,k)=>{
      calls++;assert.deepEqual([action,msg,k],['add',text,key]);return 'queued'
    }}})
  const dialog=make(),{revision}=await dialog.detail(id)
  const body={key,revision,action:'direct',text}
  const result=await dialog.send(id,body)
  assert.equal(result.data.turns[0].answer,'queued')
  assert.equal(result.data.turns[0].delivery,'sent')
  events.push({uid:'new',role:'user',text,ts:Date.now()-4000,clientId:queueMessageId(key)})
  assert.equal((await make().send(id,body)).data.turns[0].delivery,'consumed')
  assert.equal((await make().detail(id)).turns[0].delivery,'consumed')
  assert.equal(calls,1)
})

test('task dialogue renders structured replies without leaking transport metadata',async()=>{
  const {transcriptText}=await import('../src/tasks/session-stream.mjs')
  const raw='<send_user_message_question_reply>\n[{"questionItemId":"internal","question":"Which?","answer":"A"}]\n</send_user_message_question_reply>'
  assert.equal(transcriptText('user',raw),'问　Which?\n\n答　A')
  assert.equal(transcriptText('assistant',raw),raw)
})

test('明确拒绝的直发不进入回显队列，后来手动输入同文也不算送达',async()=>{
  const file=path.join(fs.mkdtempSync(path.join(os.tmpdir(),'dialog-')),'log.json')
  const id='codex:test',text='继续',events=[]
  const make=()=>taskDialog({file,lookup:async()=>({task:{readOnly:true,id},runs:[]}),
    stream:{page:async()=>({events,total:events.length,controls:['add']}),apply:async()=>({delivery:'rejected',receipt:'未发送'})}})
  const d=make(),{revision}=await d.detail(id)
  const result=await d.send(id,{key:crypto.randomUUID(),revision,action:'direct',text})
  assert.equal(result.data.turns[0].delivery,'rejected')
  events.push({role:'user',text,ts:Date.now(),uid:'manual'})
  assert.equal((await make().detail(id)).turns[0].delivery,'rejected')
})

test('旧版写入的占用回执纠正为未发送，解锁后只接受主动重试',async()=>{
  const file=path.join(fs.mkdtempSync(path.join(os.tmpdir(),'dialog-')),'log.json')
  const id='codex:test',key=crypto.randomUUID(),text='继续'
  fs.writeFileSync(file,JSON.stringify({epoch:0,rows:[{id,turns:[{key,text,delivery:'sent',answer:'原客户端未开放直控，未排队。'}],flight:{[key]:{state:'sent',at:Date.now()}}}]}))
  let calls=0
  const d=taskDialog({file,lookup:async()=>({task:{readOnly:true,id},runs:[]}),
    stream:{page:async()=>({events:[],total:0,controls:['add']}),apply:async()=>{calls++;return '已接收'}}})
  const {revision,turns}=await d.detail(id)
  assert.equal(turns[0].delivery,'rejected')
  assert.deepEqual(d.context(id).flight,{})
  const body={key,revision,action:'direct',text}
  assert.equal((await d.send(id,body)).data.submission.delivery,'rejected')
  assert.equal(calls,0)
  assert.equal((await d.send(id,{...body,key:crypto.randomUUID()})).data.submission.delivery,'sent')
  assert.equal(calls,1)
})
