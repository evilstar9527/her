import '../scripts/test-env.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {mkdirSync,writeFileSync,readFileSync,readdirSync} from 'node:fs'
import {DatabaseSync} from 'node:sqlite'
import {STATE_DIR} from '../src/infrastructure/config.mjs'
import {migrate,readSnapshot,stateText} from '../src/infrastructure/storage/state.mjs'
import {agentRuntime} from '../src/tasks/runtime.mjs'
import {workRecord} from '../src/tasks/history.mjs'
import {card,phase} from '../src/tasks/overview.mjs'
import {route} from '../src/infrastructure/models/request.mjs'

test('升级已有数据库只导入缺失文档，旧副本不能覆盖运行状态',()=>{
  migrate()
  const db=new DatabaseSync(join(STATE_DIR,'storage/companion.sqlite'))
  db.exec('DROP TABLE migrations')
  db.close()
  mkdirSync(join(STATE_DIR,'voice'),{recursive:true})
  const file=join(STATE_DIR,'voice/usage.json')
  writeFileSync(file,'{"today":33}')
  const follow=join(STATE_DIR,'follow.json')
  writeFileSync(follow,'{"items":[{"id":7}],"next":8}')
  migrate()
  writeFileSync(file,'{}')
  writeFileSync(follow,'{}')
  migrate()
  const snapshot=readSnapshot(STATE_DIR,['voice/usage.json','follow.json'])
  assert.equal(snapshot['voice/usage.json'].today,33)
  assert.equal(snapshot['follow.json'].items[0].id,7)
  assert.equal(JSON.parse(stateText(file)).today,33)
})
test('工作与计划的界面和账本都要求验收证据',()=>{
  for(const row of [workRecord({id:4,state:'delivered'}),workRecord({id:5,state:'replied'}),
    {tool:'plan',state:'completed',verified:0,summary:'已完成'}]){
    assert.equal(phase(row),'attention')
    assert.equal(card(row).acceptance,'unverified')
  }
  assert.equal(phase(workRecord({id:4,state:'delivered',messageId:'ok'})),'done')
})
test('旧任务按初始边界恢复，合法的长期租约不被三十天统计窗口截断',()=>{
  const file=join(STATE_DIR,'legacy.json')
  const now=40*86400000
  writeFileSync(file,JSON.stringify([{goalId:'old',at:10,status:'pending',deadline:now+1000,executor:'plan'}]))
  assert.equal(agentRuntime({file,now:()=>now}).snapshot().length,1)
  assert.equal(agentRuntime({file,now:()=>now,epoch:()=>11}).snapshot().length,0)
})
test('网关取消后即使提供商返回有效结果也不得继续或降级',async()=>{
  const controller=new AbortController()
  const session=route({timeout:5000,signal:controller.signal,attempts:2})
  const calls=[]
  await assert.rejects(session.run(['primary','backup'],async name=>{
    calls.push(name)
    controller.abort()
    return 'late'
  }),{name:'AbortError'})
  assert.deepEqual(calls,['primary'])
})
test('业务模块不能绕过统一模型网关',()=>{
  const root=new URL('../src/',import.meta.url)
  for(const f of readdirSync(root,{recursive:true}).filter(x=>x.endsWith('.mjs')&&!x.startsWith('infrastructure/models/'))){
    const src=readFileSync(new URL(f,root),'utf8')
    assert.doesNotMatch(src,/['"][^'"]*models\/(?!gateway\.mjs)[^'"]+\.mjs['"]/,f)
  }
})
