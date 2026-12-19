import '../scripts/test-env.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { STATE_DIR } from '../src/infrastructure/config.mjs'
import { conversation } from '../src/core/conversation.mjs'
import { receive } from '../src/channels/feishu/personal.mjs'

const start = Date.parse('2026-12-15T10:00:00+08:00')
const hour = 3600000
const quote = '上次在山顶等日出，我们一直在聊蓝色'
const evidence = 'Dust in this nebula scatters blue light.'
const thought = '我想从身边看得见的光讲起。'
const link = '这让我想起上次聊日出时，我们好奇的那一抹蓝。'
function setup(){
  const dir = fs.mkdtempSync(path.join(STATE_DIR,'life-'))
  fs.mkdirSync(path.join(dir,'companion'))
  fs.writeFileSync(path.join(dir,'companion/card.json'),JSON.stringify({name:'Companion',personality:'好奇而清醒'}))
  let now=start, system, article=0, relation
  const reads=[], diaries=[]
  const options={dir,root:dir,clock:()=>now,gateFile:path.join(dir,'gate.json'),
    readPublic:async()=>[{source:'NASA',title:'Dust',url:'https://www.nasa.gov/image-detail/'+(++article)+'/',summary:evidence}],
    answer:(_,o)=>{system=o.system;return '光有好多种颜色。'},
    parse:q=>{
      const data=JSON.parse(q)
      if(data.messages) return {notes:data.messages[0].text===quote?[{n:1,quote}]:[]}
      if(data.exchanges){
        diaries.push(data)
        const last = data.exchanges.at(-1)
        return {entries:[{n:last.n,thought:'我想弄懂蓝色。',spark:'天文'}],
          growth:{n:last.n,quote:last.user,idea:thought,topic:'聊光',...(diaries.length>1?{id:1}:{})}}
      }
      if(data.items){
        reads.push(q)
        return {n:1,evidence,topic:'天文'+article,fact:'星云的尘埃散射蓝光。',thought:'我好奇光的路径。',question:'蓝光去了哪里？',share:true}
      }
      relation=data
      return {source:1,bridge:link}
    }}
  return {dir, reads, diaries,relation:()=>relation,open:()=>conversation(options),system:()=>system,now:()=>now,advance:n=>{now+=n*hour}}
}

test('共同经历 → 发现 → 私人分享 → 次日回复 → 成长，公开阅读只拿到主题',async()=>{
  const s=setup(), c=s.open()
  await c.chat('first',quote)
  s.advance(1)
  await c.reflect(s.now())
  await c.explore(s.now())
  assert.ok(s.reads[0].includes('天文'))
  assert.ok(!s.reads[0].includes(quote))
  assert.ok(JSON.stringify(s.relation()).includes(quote))
  const sent=[]
  await c.due(s.now(), async(_,text)=>{sent.push(text);return {message_id:'om_share'}})
  assert.ok(sent[0].includes(link))
  s.advance(24)
  const next=s.open()
  await next.chat('other','今天下雨了')
  await receive({sender_id:'me',sender_type:'user',message_id:'om_answer',message_type:'text',chat_type:'p2p',reply_to:'om_share',content:'喜欢从身边的光讲起'},'me',next,{text:()=>{}})
  s.advance(1)
  await next.reflect(s.now())
  await next.reflect(s.now())
  assert.equal(s.diaries.at(-1).exchanges.at(-1).reading?.topic,'天文1')
  assert.ok((await next.chat('g','你的成长')).includes('已形成'))
  const basis=await next.chat('basis','成长依据 #1')
  assert.match(basis,/喜欢从身边的光讲起/)
  assert.doesNotMatch(basis,/今天下雨了/)
  await next.explore(s.now())
  assert.ok(s.relation().ideas.some(x=>x.idea===thought))
  assert.ok(!s.reads.at(-1).includes(thought))
  assert.ok((await next.chat('t','昨天的日记')).includes('阅读'))
})

test('主动查看老文章后接话会对上主题，忘记来源不再使用私人联想',async()=>{
  const s=setup(), c=s.open()
  await c.chat('a',quote)
  s.advance(1)
  await c.reflect(s.now())
  for(let i=0;i<5;i++){await c.explore(s.now());s.advance(24)}
  const next=s.open()
  assert.ok((await next.chat('b','看看发现 #1')).includes(link))
  await next.chat('c','为什么想到这个？')
  assert.ok(s.system().includes('天文1'))
  await next.chat('d','看看发现 #1')
  assert.match(await next.chat('e','多聊这个'),/留意/)
  await next.chat('f','忘记 #1')
  assert.ok(!(await s.open().chat('z','看看发现 #1')).includes(link))
})

test('反馈只作用于确切的分享，问句、闲聊和不存在的引用不算偏好', async()=>{
  const s=setup(), c=s.open()
  await c.explore(s.now())
  const send=async(message_id,content,reply_to)=>receive({message_id,content,reply_to,sender_id:'me',chat_type:'p2p',message_type:'text'},'me',c,{text:async id=>({message_id:'reply-'+id})})
  await send('read','最近的发现')
  await send('question','以后多给我分享这种内容吗？','reply-read')
  await send('unrelated','以后多给我分享这种内容','unknown')
  assert.doesNotMatch(await c.chat('check','你的兴趣'),/继续关注/)
  await send('positive','以后多给我分享这种内容','reply-read')
  assert.match(await c.chat('check2','你的兴趣'),/继续关注/)
  s.advance(24)
  await c.explore(s.now())
  assert.ok(s.reads.at(-1).includes('prefer'))
  await send('negative','这种内容不用再发了','reply-read')
  assert.match(await c.chat('check3','你的兴趣'),/已静音/)
})

test('语音查看的发现也能被隔天引用，陌生回复不带入最近的文章',async()=>{
  const s=setup(), c=s.open()
  await c.explore(s.now())
  await receive({message_id:'om_audio',sender_id:'me',chat_type:'p2p',message_type:'audio',content:'file_test'},'me',c,{
    listen:async()=> '最近的发现',speak:async()=>({message_id:'om_voice'}),text:assert.fail,
  })
  s.advance(24)
  await s.open().chat('unrelated','继续说吧',false,'not-found')
  assert.ok(!s.system().includes('天文1'))
  await s.open().chat('quoted','再解释一下',false,'om_voice')
  assert.ok(s.system().includes('天文1'))
})
