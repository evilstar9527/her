import '../scripts/test-env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {mkdtempSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {once} from 'node:events'
import {serveHistory} from '../src/channels/app/history.mjs'
import {desktopReply} from '../src/core/nodes/session-watch.mjs'

test('only paired readers get previews, reconnect reconciles from the authoritative journal', {timeout:5000}, async t=>{
  const id='codex:aaaaaaaaaaaa',dir=mkdtempSync(join(tmpdir(),'events-'))
  let notify,closed
  const events=[{uid:'a',text:'hello'}]
  const memory={taskDetail:()=>({task:{id},stream:{events}}),nodes:{
    watch:(_,after,cb,signal)=>{notify=cb;return closed=once(signal,'abort')}
  }}
  const server=createServer((req,res)=>serveHistory(req,res,memory,dir))
  server.listen(0,'127.0.0.1')
  t.after(()=>{server.closeAllConnections();server.close()})
  await once(server,'listening')
  const open=(k='a')=>fetch('http://127.0.0.1:'+server.address().port+'/tasks?id='+id,{headers:{accept:'text/event-stream','x-companion-history':k.repeat(64),'x-companion-client':'android'}})
  const reader=async()=>{
    const r=await open()
    assert.match(r.headers.get('content-type'),/event-stream/)
    const body=r.body.pipeThrough(new TextDecoderStream()).getReader()
    let buf=''
    return {read:async()=>{
      while(!buf.includes('\n\n')){
        const {done,value}=await body.read()
        assert.ok(!done)
        buf+=value
      }
      const n=buf.indexOf('\n\n'),msg=buf.slice(0,n)
      buf=buf.slice(n+2)
      return JSON.parse(msg.split('data: ')[1])
    },close:async()=>{await body.cancel();await closed}}
  }
  const a=await reader()
  assert.deepEqual((await a.read()).stream.events,events)
  assert.equal((await open('b')).status,403)
  notify({after:'other',text:'wrong'})
  notify({after:'a',text:'part'})
  notify({after:'a',text:'part'})
  assert.equal((await a.read()).text,'part')
  events.push({uid:'b',text:'full'})
  notify({changed:true});notify({changed:true})
  assert.deepEqual((await a.read()).stream.events,events)
  await a.close()
  events.push({uid:'c',text:'same'},{uid:'d',text:'same'})
  const b=await reader()
  assert.deepEqual((await b.read()).stream.events,events)
  await b.close()
})
test('desktop previews require a matching turn and plain response without tool UI',()=>{
  const text='AXHeading "你说："\nAXStaticText = "question"\nAXHeading "ChatGPT 说："\nAXStaticText = "partial"\nAXHeading "最新一条回复"\nAXButton "停止"'
  assert.equal(desktopReply(text,'question'),'partial')
  assert.equal(desktopReply(text,'other'),'')
  assert.equal(desktopReply(text.replace('partial"','partial"\nAXButton "tool"'),'question'),'')
})
