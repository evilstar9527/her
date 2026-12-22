import '../scripts/test-env.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {STATE_DIR} from '../src/infrastructure/config.mjs'
import {serveConversation} from '../src/core/conversation-host.mjs'
import {decideTurn} from '../src/mind/decision.mjs'
import {conversationalMind} from '../src/mind/dialogue.mjs'

const proposal=(name,args)=>({tool_calls:[{id:'one',type:'function',function:{name,arguments:JSON.stringify(args)}}]})
test('real process boundary cancels interrupted turns and replaces a crashed backend without replay',{timeout:8000},async()=>{
  const entry=join(mkdtempSync(join(STATE_DIR,'host-')),'adapter.mjs')
  writeFileSync(entry,`
    import assert from 'node:assert/strict'
    import {turnClient} from '${new URL('../src/core/turn-port.mjs',import.meta.url)}'
    import {conversationalMind} from '${new URL('../src/mind/dialogue.mjs',import.meta.url)}'
    const requestTurn=turnClient(process,1500)
    const mind=conversationalMind({requestTurn},()=>assert.fail('unexpected planner'))
    const n=await requestTurn({pid:process.pid})
    if(n===1){
      const abort=new AbortController()
      const a=requestTurn({slow:true},abort.signal)
      abort.abort()
      await assert.rejects(a,{name:'AbortError'})
      process.kill(process.pid,'SIGKILL')
    }
    const prefetch={tool_calls:[{function:{name:'reply',arguments:JSON.stringify({answer:'接着聊'})}}]}
    assert.deepEqual(await mind({utterance:'在吗'},{prefetch}),{answer:'接着聊'})
    process.exit(0)
  `)
  const pids=[]
  let aborted=0,replies=0
  const code=await serveConversation({entry,decide:(packet,signal)=>{
    if(packet.pid)return pids.push(packet.pid)
    if(packet.slow)return new Promise(resolve=>signal.addEventListener('abort',()=>{aborted++;resolve()}))
    replies++
    return decideTurn(packet,signal)
  }})
  assert.equal(code,0)
  assert.equal(aborted,1)
  assert.equal(replies,1)
  assert.equal(new Set([process.pid,...pids]).size,3)
})

const work={tool:'work',operation:'start',workSpace:['personal'],goal:'核对文档并列出差异'}
test('one model call delivers a complete validated delegation, including multiple independent actions',async()=>{
  let count=0
  const steps=[work,{tool:'mobile',operation:'start',goal:'查找文章',app:'阅读器',workSpace:['personal']}]
  const mind=conversationalMind({key:async()=>'test',request:async()=>{
    count++
    return Response.json({choices:[{message:proposal('delegate',{goal:'核对文档，查找文章',steps})}]})
  }})
  const result=await mind({utterance:'核对文档，查找文章'},{runtime:{}})
  assert.equal(count,1)
  assert.deepEqual(result.executions,steps.map(s=>({...s,context:''})))
})
test('incomplete or conflicting first plans fall back as a whole without dispatching a prefix',async()=>{
  let calls=0
  const mind=conversationalMind({},async(_,io)=>{
    assert.equal(io.prefetch,undefined)
    calls++
    return {answer:'需要核对'}
  })
  for(const steps of [[work,work],[work,{...work,operation:'stop'}],[{...work,authorization:'invented'}]]){
    await mind({utterance:'做事'},{runtime:{},prefetch:proposal('delegate',{goal:'做事',steps})})
  }
  assert.equal(calls,3)
})

test('foreground import graph excludes the task runtime, coordinator, adapters and tool implementations',async()=>{
  const {execFileSync}=await import('node:child_process')
  const modules=execFileSync(process.execPath,['--input-type=module','-e',`
    import {registerHooks} from 'node:module'
    registerHooks({load(url,c,next){
      if(url.includes('/src/'))console.log(url.split('/src/').at(-1))
      return next(url,c)
    }})
    await import('${new URL('../src/core/conversation-host.mjs',import.meta.url)}')
  `],{encoding:'utf8'}).trim().split('\n')
  assert.ok(modules.includes('mind/decision.mjs'))
  assert.deepEqual(modules.filter(m=>/^(tools|channels|core|tasks|life)\//.test(m)&&
    !['core/conversation-host.mjs','core/turn-port.mjs','tasks/fulfillment.mjs'].includes(m)),[])
})
