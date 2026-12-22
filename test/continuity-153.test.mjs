import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,realpathSync,writeFileSync,mkdirSync,appendFileSync} from 'node:fs'
import {execFileSync} from 'node:child_process'
import {controlClaude} from '../src/tasks/session-stream.mjs'
import {readerSource} from '../src/tasks/session-stream.mjs'
import {gatewaySSH} from '../src/core/nodes/gateway-ssh.mjs'
import {deliveryOutcome,submission,sessionCapabilities} from '../src/core/nodes/session-provider.mjs'
import {serveInput} from '../src/channels/app/input.mjs'
const temp=()=>realpathSync(mkdtempSync('/tmp/companion153-'))
test('transport never upgrades ambiguous or malformed receipts',()=>{
  for(const value of [undefined,{},'',{delivery:'unknown',receipt:'check'},{delivery:'new'}]){
    assert.equal(deliveryOutcome(value),'unknown')
    assert.equal(submission(value).delivery,'unknown')
  }
  for(const delivery of ['sent','queued','consumed','rejected'])assert.equal(submission({delivery}).delivery,delivery)
  assert.equal(submission('ack').delivery,'sent')
  const s={controls:['add','queue','redirect','pause']}
  assert.equal(sessionCapabilities(s).append,'queue')
  assert.equal(sessionCapabilities({...s,stale:true}).interrupt,false)
})
test('one offline probe per Mac cooldown, interactive and wake bypass; no automatic writes',async()=>{
  let probes=0,writes=0
  const dir=temp()
  writeFileSync(dir+'/direct.json',JSON.stringify({mac:{target:'direct',pulse:true,area:'personal',cwd:'/work',sessions:true}}))
  const gateway=gatewaySSH(dir,async()=>{probes++;throw Error('offline')},()=>{},()=>writes++)
  const bg=()=>gateway.prepare('mac',undefined,true,true)
  await Promise.allSettled([bg(),bg(),gateway.prepare('mac',undefined,false,true)])
  for(let i=0;i<5;i++)await assert.rejects(bg(),/offline/)
  assert.equal(probes,1)
  await assert.rejects(gateway.prepare('mac'))
  assert.equal(probes,2)
  gateway.wake('mac')
  await assert.rejects(bg())
  assert.equal(probes,3)
  assert.equal(writes,0)
})
test('Claude offsets preserve block order and coalesce channel echoes over partial appends',()=>{
  const home=temp(),sid='01234567-aaaa-aaaa-aaaa-0123456789ab',dir=home+'/.claude/projects/example'
  mkdirSync(dir,{recursive:true})
  const file=dir+'/'+sid+'.jsonl'
  const line=o=>JSON.stringify({...o,sessionId:sid})+'\n'
  const msg=i=>line({type:'assistant',uuid:'a'+i,message:{content:[{type:'text',text:'a'+i},{type:'text',text:'b'+i}]}})
  const channel=line({type:'user',origin:{kind:'channel'},message:{content:'<channel source="her-companion" inbox_id="'+sid+'">hello</channel>'}})
  writeFileSync(file,Array.from({length:50},(_,i)=>msg(i)).join('')+channel+msg(51).trim())
  const read=window=>JSON.parse(execFileSync(process.execPath,['--input-type=module'],{env:{HOME:home,TMPDIR:home},
    input:readerSource+'\nconsole.log(JSON.stringify(readSession('+JSON.stringify({sid,kind:'claude',window})+')))',encoding:'utf8'}))
  const first=read({})
  assert.equal(first.total,101)
  assert.equal(first.events.length,35)
  assert.equal(first.events.at(-1).clientId,sid)
  appendFileSync(file,'\n'+channel)
  const next=read({limit:3})
  assert.equal(next.total,103)
  assert.deepEqual(next.events.map(e=>e.text),['hello','a51','b51'])
  assert.deepEqual(read({before:2}).events.map(e=>e.text),['a0','b0'])
})
test('phone response metrics contain duration only and telemetry errors never repeat a reply',async()=>{
  const req={headers:{'x-companion-client':'android','content-type':'application/json'},async *[Symbol.asyncIterator](){yield Buffer.from('{"text":"hello"}')}}
  const sent=[],samples=[]
  await serveInput(req,{writeHead(code){return {end:()=>sent.push(code)}}},{hasExecution:()=>true,chat:async()=>'hi',metric:(...args)=>{samples.push(args);throw Error('unavailable')}})
  assert.deepEqual(sent,[200])
  assert.equal(samples[0][0],'phoneReply')
  assert.ok(samples[0][1]>=0)
})
test('Herdr missing acknowledgement stays unknown, preflight refusal is rejected',async()=>{
  const send=text=>controlClaude({structured:true,turn:0,target:{state:'idle',turn:0},text,action:'add',command:async()=>'{"started":false}'})
  assert.equal((await send('hello')).delivery,'unknown')
  assert.equal((await send('/quit')).delivery,'rejected')
})
