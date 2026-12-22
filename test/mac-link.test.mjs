import '../scripts/test-env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,copyFileSync,writeFileSync,mkdirSync,existsSync,readFileSync,realpathSync} from 'node:fs'
import {execFileSync} from 'node:child_process'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {readerSource} from '../src/tasks/session-stream.mjs'
const source=readFileSync(new URL('../src/core/nodes/ssh-session-worker.mjs',import.meta.url),'utf8')
const sid='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
function setup(){
  const home=realpathSync(mkdtempSync(join(tmpdir(),'mac #link-')))
  const dir=home+'/.codex/sessions/2026/12/21'
  const claude=home+'/.claude/projects/demo'
  for(const d of [dir,claude])mkdirSync(d,{recursive:true})
  const file=dir+'/'+sid+'.jsonl',db=home+'/.codex/state_5.sqlite'
  writeFileSync(file,JSON.stringify({type:'session_meta',payload:{id:sid,cwd:home}})+'\n')
  writeFileSync(claude+'/'+sid+'.jsonl',JSON.stringify({type:'user',sessionId:sid,cwd:home})+'\n')
  function scan(known){
    const args={device:'mac',nativeIndex:true,root:home,request:{operation:'discover',known}}
    return JSON.parse(execFileSync(process.execPath,['--input-type=module'],{input:readerSource+'\n'+source+'\nawait serveSession('+JSON.stringify(args)+')',env:{HOME:home,PATH:'/usr/bin'},encoding:'utf8'}))
  }
  return {home,db,file,scan}
}
test('checkpointed WAL database remains readable without sidecars, incremental scan skips unchanged rows',()=>{
  const {db,file,home,scan}=setup()
  execFileSync('/usr/bin/sqlite3',[db+'.fixture',`pragma journal_mode=wal; create table threads(id,cwd,rollout_path,source,title,archived);
    insert into threads values('${sid}','${home}','${file}','cli','demo',0);pragma wal_checkpoint(truncate);`])
  copyFileSync(db+'.fixture',db)
  const a=scan()
  assert.equal(a.items.length,2)
  assert.equal(existsSync(db+'-wal'),false)
  const known=Object.fromEntries(a.items.map(i=>[i.id,i.tag]))
  assert.equal(scan(known).unchanged.length,2)
  writeFileSync(file,'{}\n')
  assert.equal(scan(known).items.length,1)
})
test('unreadable native index never expands scope and keeps Claude reachable',()=>{
  const {db,scan}=setup()
  writeFileSync(db,'bad db'.repeat(100))
  const a=scan()
  assert.deepEqual(a.items.map(x=>x.agent),['Claude'])
  assert.ok(a.unavailable.includes('codex'))
})

import {directory} from '../src/core/nodes/directory.mjs'
import {linkHealth,monitorLinks} from '../src/core/nodes/link-health.mjs'
import {gatewaySSH} from '../src/core/nodes/gateway-ssh.mjs'
import {changedLink} from '../scripts/cloud/mac-link.mjs'

test('partial provider failure keeps healthy controls, snapshots cannot write or cross a reset',async()=>{
  let t=1000,epoch=1,failed=false,sends=0
  const codex='codex:aaaaaaaaaaaa',claude='claude:bbbbbbbbbbbb'
  const items=[codex,claude].map(id=>({id,tag:id,project:[],workSpace:[],status:'done'}))
  const d=directory({status:()=>[{role:'mac',sessions:true,checkedAt:t,reachable:true}],call:async(role,r)=>{
    if(r.operation==='discover'){
      if(!failed)return {items,unavailable:[]}
      assert.equal(r.known[claude],claude)
      return {items:[],unchanged:[claude],unavailable:['codex']}
    }
    if(r.operation==='execute'){sends++;return 'sent'}
    return {binding:'a',controls:['add'],events:[{uid:'1',role:'assistant',text:'safe'}]}
  }},{epoch:()=>epoch,now:()=>t})
  const stream=await d.page(codex)
  failed=true
  await d.refresh('mac')
  const rows=(await d.discover()).items
  assert.ok(rows.find(x=>x.id===codex).stale)
  assert.ok(!rows.find(x=>x.id===claude).stale)
  assert.deepEqual((await d.page(codex)).controls,[])
  assert.equal((await d.page(codex)).events[0].text,'safe')
  assert.match(await d.apply({task:{id:codex},stream},'add','x'),/未发送/)
  assert.equal(await d.apply({task:{id:claude},stream:await d.page(claude)},'add','x'),'sent')
  assert.equal(sends,1)
  epoch++
  assert.equal((await d.page(codex)).events.length,0)
})
test('heartbeat wakes the directory after sleep or network change without replaying tasks',()=>{
  let t=10000,beat='a',scans=0
  const gateway={sessions:['mac'],pulses:['mac'],health:new Map(),prepare:async()=>{}}
  const tick=monitorLinks(gateway,{refresh:()=>scans++},()=>beat,()=>t)
  tick();tick()
  assert.equal(scans,1)
  const state={last:t,ack:t,network:'wifi'}
  assert.equal(changedLink(state,t+2000,'wifi'),false)
  assert.equal(changedLink(state,t+2000,'hotspot'),true)
  assert.equal(changedLink(state,t+80000,'wifi'),true)
  assert.equal(changedLink({...state,last:t+6000},t+8000,'wifi'),true)
  beat=null;tick()
  t+=80000;beat='b';tick();tick()
  assert.equal(scans,2)
})
test('a stuck direct probe cannot block the reverse route or overwrite recovery',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'routes-'))
  writeFileSync(dir+'/direct.json',JSON.stringify({mac:{target:'direct',alternates:['reverse'],pulse:true,area:'personal',cwd:'/work',sessions:true}}))
  const g=gatewaySSH(dir,async(m,engine,signal)=>{
    if(m.target==='direct')await new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(Error('cancelled'))))
  })
  assert.equal((await g.prepare('mac')).target,'reverse')
  assert.equal(g.health.get('mac').reachable,true)
})
test('link sampling separates transport, directory and delivery, retains bounded recovery timings',()=>{
  const dir=mkdtempSync(join(tmpdir(),'metrics-'))
  let t=10000
  const h=linkHealth(dir,()=>t)
  h.record('mac','ssh','ok',23)
  h.record('mac','directory','index',25)
  h.record('mac','delivery','unknown',200)
  t+=4000;h.record('mac','directory','ok',33);h.flush()
  const day=JSON.parse(readFileSync(dir+'/node-health.json')).mac['1970-01-01']
  assert.equal(day.directory.lastRecoveryMs,4000)
  assert.equal(day.ssh.ok,1)
  assert.equal(day.delivery.unknown,1)
})

import {diagnostics} from '../src/core/nodes/link-health.mjs'
test('diagnostic probes are scoped, coalesced, rate limited and surface partial outages',async()=>{
  let t=10000,scans=0,ready=false
  const gateway={sessions:['mac'],pulses:['mac'],health:new Map(),routes:[{device:'mac',engine:'codex'}],
    async prepare(role,engine){if(engine&&!ready)throw Error('missing')}}
  const d=diagnostics(gateway,{refresh:async()=>{scans++;return {unavailable:[]}}},linkHealth(null,()=>t),()=>t)
  assert.equal(d.probe('other'),false)
  d.probe('mac');d.probe('mac')
  assert.equal(d.snapshot().mac.probe.running,true)
  await new Promise(setImmediate)
  assert.equal(d.snapshot().mac.probe.ok,false)
  d.probe('mac');assert.equal(scans,1)
  ready=true;t+=11000;d.probe('mac');await new Promise(setImmediate)
  assert.equal(d.snapshot().mac.probe.ok,true)
  assert.equal(scans,2)
})
test('last heartbeat expires independently of SSH and reports recovery without private details',()=>{
  let t=10000
  const h=linkHealth(null,()=>t)
  h.pulse('mac',{at:t,ttl:105});t+=90000
  assert.equal(h.report('mac').pulse.live,true)
  t+=16000;h.pulse('mac',null)
  assert.equal(h.report('mac').pulse.live,false)
  t+=5000;h.pulse('mac',{at:t,ttl:7})
  assert.equal(h.report('mac').events[0].ms,5000)
  h.record('mac','ssh','sensitive message',1)
  h.record('mac','ssh','ok',49)
  assert.equal(h.report('mac').layers.ssh.p95,49)
  assert.ok(!JSON.stringify(h.report('mac')).includes('sensitive'))
  t+=86400001;assert.deepEqual(h.report('mac').events,[])
})
test('successful failover sticks only for reads, writes never replay',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'read-routes-')),seen=[]
  writeFileSync(join(dir,'direct.json'),JSON.stringify({mac:{area:'personal',target:'local',pulse:true,sessions:true,cwd:'/work',alternates:['tunnel']}}))
  const g=gatewaySSH(dir,async()=>{},()=>{},async(m,d,r)=>{
    seen.push(m.target+' '+r.operation)
    if(m.target==='local')throw Error('transport')
    return {items:[],unchanged:[],unavailable:[]}
  })
  await g.call('mac',{operation:'discover'})
  await g.call('mac',{operation:'observe'})
  await assert.rejects(g.call('mac',{operation:'execute'}),/transport/)
  assert.deepEqual(seen,['local discover','tunnel discover','tunnel observe','local execute'])
})

import {serveHistory} from '../src/channels/app/history.mjs'
test('phone board diagnostics are optional, bound to pairing and unavailable to another client',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'phone-board-'))
  let calls=0
  const memory={probeDevice:r=>r==='mac'&&!!++calls,diagnostics:()=>({at:12}),taskOverview:async()=>({tasks:{counts:{}},insights:{},list:[]})}
  async function board(extra){
    const headers={'x-companion-client':'android','x-companion-history':'a'.repeat(64),'x-her-board':'compact',...extra}
    let status,body
    await serveHistory({url:'/tasks',method:'GET',headers},{writeHead(s){status=s;return this},end(data){body=JSON.parse(data)}},memory,dir)
    return {status,body}
  }
  assert.equal((await board()).body.insights.diagnostics,undefined)
  assert.equal((await board({'x-her-probe':'mac','x-companion-history':'b'.repeat(64)})).status,403)
  assert.equal((await board({'x-her-probe':'bad'})).status,400)
  assert.equal((await board({'x-her-diagnostics':'1'})).body.insights.diagnostics.at,12)
  assert.equal(calls,0)
  assert.equal((await board({'x-her-probe':'mac'})).status,200)
  assert.equal(calls,1)
})
