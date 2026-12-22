import '../scripts/test-env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {privateJSON,privateAnswer} from '../src/infrastructure/models/gateway.mjs'
import {transcribe} from '../src/tools/audio/transcribe.mjs'

process.env.HER_EDGE_DIR='fixture'
test('private cloud reflection and answers use a tool-free API, reject incomplete results',async()=>{
  let content='{"notes":[]}',finish_reason='stop'
  const options={key:async()=>'test',request:async(url,init)=>{
    assert.equal(new URL(url).hostname,'api.deepseek.com')
    const body=JSON.parse(init.body)
    assert.equal(body.tools,undefined)
    assert.equal(body.response_format?.type,content==='ok'?undefined:'json_object')
    return Response.json({choices:[{finish_reason,message:{content}}]})
  }}
  assert.deepEqual(await privateJSON('test',options),{notes:[]})
  content='not JSON'
  await assert.rejects(privateJSON('test',options),SyntaxError)
  content='{"notes":[]}'
  finish_reason='length'
  await assert.rejects(privateJSON('test',options),/missing private/)
  content='ok';finish_reason='stop'
  assert.equal(await privateAnswer('test',options),'ok')
})

test('Android microphone WAV goes directly to ASR, failures never invoke a local CLI on the gateway',async()=>{
  const header=Buffer.from('524946460000000057415645666d74201000000001000100803e0000007d0000020010006461746100000000','hex')
  function wave(n){
    const wav=Buffer.concat([header,Buffer.alloc(n)])
    wav.writeUInt32LE(n+36,4);wav.writeUInt32LE(n,40)
    return wav
  }
  const wav=wave(32000)
  assert.equal(await transcribe(wav,{asr:async b=>{assert.equal(b,wav);return ' 你好 '}}),'你好')
  await assert.rejects(transcribe(wav,{asr:async()=>''}),{code:'NO_SPEECH'})
  await assert.rejects(transcribe(wav,{asr:async()=>{throw Error('offline')}}),/offline/)
  await assert.rejects(transcribe(wave(120*32000+2),{asr:assert.fail}),RangeError)
})

test('cloud handoff, summaries and JSON cannot fall through to a local CLI',async()=>{
  const {ask,askJSON,askCodex}=await import('../src/infrastructure/models/gateway.mjs')
  const calls=[]
  const options={key:async()=>'test',request:async(url,init)=>{
    const body=JSON.parse(init.body)
    calls.push(body.model)
    if(calls.length===1)return new Response(null,{status:503})
    return Response.json({choices:[{message:{content:'{"ok":true}'}}]})
  }}
  assert.equal(await ask('handoff',options),'{"ok":true}')
  assert.equal(calls[1],'deepseek-v4-pro')
  assert.deepEqual(await askJSON('json',options),{ok:true})
  assert.equal(await askCodex('group',options),'{"ok":true}')
  await assert.rejects(ask('mail',{...options,allowedTools:['send']}),{code:'TOOLS_REQUIRED'})
  assert.equal(calls.length,4)
})
test('cloud Astra fallback delegates only ephemeral read-only inference',async t=>{
  const {dialogueRoute,bindDesktopInference}=await import('../src/infrastructure/models/gateway.mjs')
  t.after(()=>bindDesktopInference(undefined))
  bindDesktopInference(async(args,input)=>{
    assert.ok(args.includes('read-only')&&args.includes('--ephemeral'))
    assert.ok(!args.includes('-o')&&!args.join(' ').includes('private-content'))
    assert.match(input,/private-content/)
    return '{"answer":"ok"}'
  })
  const route=dialogueRoute({models:['gpt-6.3-astra']})
  assert.deepEqual(await route.generate([{content:'private-content'}],[],false),{content:'ok'})
})

test('cloud scoped inbox inference rejects unlisted tools and cannot mix mail and brain',async()=>{
  const {bindSummaryTools,cloudText}=await import('../src/infrastructure/models/gateway.mjs')
  const calls=[]
  const provider=names=>({TOOLS:names.map(name=>({name,inputSchema:{type:'object'}})),
    callTool:name=>{calls.push(name);return 'test'}})
  bindSummaryTools(provider(['brain_search','brain_prefer']),provider(['mail_read']))
  const options={key:async()=>'fixture',mcpConfig:'ignored',allowedTools:['mcp__brain__brain_search'],
    request:async(url,init)=>{
      const body=JSON.parse(init.body)
      assert.deepEqual(body.tools.map(t=>t.function.name),['brain_search'])
      return Response.json({choices:[{message:calls.length?{content:'ok'}:{role:'assistant',tool_calls:[{id:'c',function:{name:'brain_search',arguments:'{}'}}]}}]})
    }}
  assert.equal(await cloudText('test',options),'ok')
  for(const name of ['mcp__brain__brain_prefer','mcp__mail__mail_read']){
    await assert.rejects(cloudText('test',{...options,allowedTools:[...options.allowedTools,name]}),{code:'TOOLS_REQUIRED'})
  }
  assert.deepEqual(calls,['brain_search'])
})
