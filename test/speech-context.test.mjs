import '../scripts/test-env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {alternatives,hotwords} from '../src/channels/voice/vocabulary.mjs'
import {conversationalMind} from '../src/mind/dialogue.mjs'
import {mobileDialogue} from '../src/tools/mobile/dialogue.mjs'
import {thread} from '../src/core/thread.mjs'

const sound=s=>[...s].map(x=>({丽:'li',栗:'li',梨:'li',阿:'a'}[x]??x))
const call=(name,args)=>({tool_calls:[{function:{name,arguments:JSON.stringify(args)}}]})
function mock(...answers){
  const requests=[]
  const think=conversationalMind({key:async()=>'test',request:async(_,opts)=>{
    requests.push(JSON.parse(opts.body))
    return Response.json({choices:[{message:answers.shift()}]})
  }},assert.fail)
  return {think,requests}
}

test('人名候选要求发音一致、唯一、不重复，不上传通讯录或整条笔记给 ASR',()=>{
  const text='阿丽去哪了'
  const vocab={corrected:['阿栗'],written:['无关的笔记'],names:['其他人']}
  assert.deepEqual(alternatives(text,vocab,sound).map(x=>x.word),['阿栗'])
  assert.deepEqual(alternatives(text,{...vocab,names:['阿梨']},sound),[])
  assert.deepEqual(alternatives(text+text,vocab,sound),[])
  assert.deepEqual(alternatives('阿栗',vocab,sound),[])
  const hints=JSON.stringify(hotwords({voiceVocabulary:()=>vocab}))
  assert.match(hints,/阿栗/)
  assert.doesNotMatch(hints,/其他人|无关/)
  assert.equal(alternatives('我用 Paper Plane',{written:['PaperPlane']})[0].word,'PaperPlane')
})

test('模型只可选择受支持的写法，回答保留新名称时不误改',async()=>{
  for(const name of ['阿丽','阿栗']){
    const {think}=mock(call('reply',{answer:name+'是小狗',spelling:'阿栗'}))
    const utterance='阿丽呢'
    const spellings=alternatives(utterance,{corrected:['阿栗']},sound)
    const r=await think({utterance,context:{thread:{spellings}}},{})
    assert.equal(r.transcript,name==='阿丽'?undefined:'阿栗呢')
  }
  const row={id:'a',at:10,user:'阿丽',inferredTranscript:'阿栗',reply:'好的'}
  assert.match(thread({rows:[row],now:20}).messages[0].content,/未经本人核实.*阿栗/)
  assert.match(thread({rows:[{...row,verifiedName:'阿丽'}],now:20}).messages[0].content,/阿丽/)
})

test('后台日志变化复用纯对话，不能复用动作；对话话题变化重新判断',async()=>{
  for(const change of ['log','action','conversation']){
    const {think,requests}=mock(change==='action'?call('camera',{lens:'front',authorization:'看看我'}):call('reply',{answer:'第一句'}),call('reply',{answer:'第二句'}))
    const agent=mobileDialogue(assert.fail,{think})
    const before={context:{thread:{messages:[]},work:'old'}}
    const preview=agent.prepare('看看我',before,new AbortController(),()=>{})
    await preview.response
    const context={...before.context,work:'new'}
    if(change==='conversation')context.thread={messages:[{role:'user',content:'换话题'}]}
    const out=await agent.resolve('看看我',{context,preview})
    assert.equal(out.answer,change==='log'?'第一句':'第二句')
    assert.equal(requests.length,change==='log'?1:2)
  }
})

test('跨语言近音只作项目候选，原文和上下文一并交给模型，普通词义不被覆盖',async()=>{
  const pronounce=s=>[...s].map(x=>({哈:'ha',西:'xi',的:'de'}[x]??x))
  const encode=s=>[({hashed:'HXT',hashide:'HXT',studio:'HXT',love:'LF',alpha:'LF',laughing:'LFNK'})[s.toLowerCase()]??'']
  for(const [utterance,word,answer] of [
    ['换成在哈西的上班','Studio','团子现在在 Studio 上班'],
    ['Laughing.','ALPHA','好，团子在 ALPHA 上班'],
    ['I love you','ALPHA','我也喜欢和你聊天']
  ]){
    const spellings=alternatives(utterance,{names:['Hashed']},pronounce,encode)
    assert.deepEqual(spellings.map(x=>x.word),[word])
    const {think,requests}=mock(call('reply',{answer,spelling:word}))
    const r=await think({utterance,context:{thread:{spellings}}},{})
    const content=requests[0].messages.at(-1).content
    assert.ok(content.includes(utterance))
    const reading=utterance.replace(spellings[0].heard,word)
    assert.ok(content.includes(reading))
    assert.equal(r.transcript,answer.includes(word)?reading:undefined)
  }
})

test('被打断的语音推测保留来源，接着聊时区分原话与已确认的写法',()=>{
  const t={id:'v',user:'阿丽',inferredTranscript:'阿栗',reply:'阿栗出门了',at:10,partial:true}
  const out=thread({rows:[],live:[t],unheard:[{...t,key:'v'}],now:20}).messages
  assert.equal(out.length,2)
  assert.match(out[0].content,/未经本人核实.*阿栗/)
  assert.match(out[1].content,/未播完/)
})

test('转写调整分句标点可以沿用聊天，改词、删除停顿或设备操作必须重判',async()=>{
  for(const [text,action,hit] of [['它叫什么？现在在哪？',false,true],['它叫什么现在在哪？',false,false],
    ['它叫什么？以前在哪？',false,false],['它叫什么？现在在哪？',true,false]]){
    const {think,requests}=mock(action?call('camera',{lens:'front',authorization:'看看我'}):call('reply',{answer:'团子'}),call('reply',{answer:'重判'}))
    const agent=mobileDialogue(assert.fail,{think})
    const preview=agent.prepare('它叫什么，现在在哪',{},new AbortController(),()=>{})
    await preview.response
    const r=await agent.resolve(text,{preview})
    assert.equal(r.answer,hit?'团子':'重判')
    assert.equal(requests.length,hit?1:2)
  }
})

test('近音候选可以参考用户刚提过的同类对象，不能让助手之前说错的名字自证',async()=>{
  const pronounce=s=>[...s].map(x=>({哈:'ha',西:'xi',的:'de'}[x]??x))
  const encode=s=>[['studio','hashide'].includes(s.toLowerCase())?'HXT':'']
  const utterance='换成在哈西的上班'
  for(const role of ['assistant','user']){
    const messages=[{role,content:'在 ALPHA 上班'},{role:'assistant',content:'之前说的是哈西'}]
    const spellings=alternatives(utterance,{messages},pronounce,encode)
    assert.equal(spellings[0].anchor,role==='user'?'ALPHA':undefined)
    const {think,requests}=mock(call('reply',{answer:'团子在 Studio 上班',spelling:'Studio'}))
    const result=await think({utterance,context:{thread:{messages,spellings}}},{})
    assert.equal(requests[0].messages.at(-1).content.includes('本轮优先辨音'),role==='user')
    assert.equal(result.transcript,'换成在Studio上班')
  }
})
