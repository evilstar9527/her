// Only enrolled state is authoritative in SQLite. Configuration, credentials,
// locks, brain documents and transient device commands never enter the database.
import {partitionState,writeDocument} from './records.mjs'
import {createHash} from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {isMainThread,Worker} from 'node:worker_threads'
import {Readable} from 'node:stream'
import {STATE_DIR} from '../config.mjs'

const additional=['voice/dialogue.json','private/follow.json','follow.json','voice/usage.json','voice-usage.json','llm-fallback.json']
const snapshots = new Set([
  ...additional,
  'private/dialogue-eval.json','private/plans.json','private/runtime.json','private/runtime-reviews.json','private/tool-results.json',
  'private/memory.json','private/voice-corrections.json','private/quiet.json',
  'chat/state.json','voice/continuity.json','voice/task-dialog.json','voice/workspaces.json',
  'gate/state.json','companion/state.json','schedules.json','state.json'
])
const journals = new Set(['private/conversation.jsonl','private/voice-lines.jsonl'])
const location=root=>path.join(root,'storage','companion.sqlite')
const foreground=isMainThread&&process.env.HER_SERVICES==='1'&&process.env.HER_EDGE_DIR&&process.env.HER_OFFLINE!=='1'
const waits=new Uint32Array(256),writes=new Uint32Array(256)
let writeCount=0
const performanceStats={slow:0,busy:0,maxWait:0,maxWrite:0,dropped:0}
export function storageHealth(){
  const times=writes.slice(0,Math.min(writes.length,writeCount)).sort()
  const pct=p=>times[Math.ceil(times.length*p)-1]??0
  const locks=waits.slice(0,times.length).sort()
  const bytes=suffix=>fs.statSync(location(STATE_DIR)+suffix,{throwIfNoEntry:false})?.size??0
  return {databaseBytes:bytes(''),walBytes:bytes('-wal'),...performanceStats,waitP95:locks[Math.ceil(locks.length*.95)-1]??0,samples:times.length,p95:pct(.95),p99:pct(.99)}
}
let writer,queued=0
// Only disposable, numeric telemetry leaves the request path. Never queue
// a user edit, task acknowledgement or memory checkpoint in this worker.
function enqueue(type,args){
  if(!foreground)return false
  if(queued>=256){performanceStats.dropped++;return true}
  if(!writer){
    writer=new Worker(new URL('./telemetry.mjs',import.meta.url),{execArgv:[]})
    writer.on('message',()=>queued--)
    writer.on('error',()=>console.error('telemetry worker unavailable'))
    writer.on('exit',()=>{performanceStats.dropped+=queued;queued=0;writer=null})
    writer.unref()
  }
  writer.postMessage({type,args})
  queued++
  return true
}
export function queueQuality(file,samples){
  if(!foreground||!['voice/quality.json','voice/mobile-steps.json'].includes(relative(file)))return false
  return enqueue('quality',[path.basename(file),samples])
}
function transaction(db,fn){
  const start=performance.now()
  try{db.exec('BEGIN IMMEDIATE')}
  catch(e){if(e.errcode===5){performanceStats.busy++;e.beforeBegin=true}throw e}
  const acquired=performance.now()
  waits[writeCount%waits.length]=Math.round(acquired-start)
  performanceStats.maxWait=Math.max(performanceStats.maxWait,Math.round(acquired-start))
  try {const value=fn();db.exec('COMMIT');return value}
  catch(e){db.exec('ROLLBACK');throw e}
  finally{
    const ms=Math.round(performance.now()-acquired)
    writes[writeCount++%writes.length]=ms
    if(ms>=50)performanceStats.slow++
    performanceStats.maxWrite=Math.max(performanceStats.maxWrite,ms)
  }
}
function open(file){
  const db=new DatabaseSync(file)
  db.exec('PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON')
  if(foreground)db.exec('PRAGMA busy_timeout=350')
  return db
}
function validate(name,data){
  const obj=JSON.parse(data)
  if(name.endsWith('follow.json')&&(!Array.isArray(obj?.items)||!Number.isSafeInteger(obj.next)))
    throw Error('Invalid follow state')
  if(name==='voice/usage.json'&&Object.values(obj??{}).some(n=>!Number.isSafeInteger(n)||n<0))
    throw Error('Invalid voice usage')
  if(!obj || typeof obj!=='object' || name==='private/runtime.json' &&
    (!Array.isArray(obj)||obj.some(x=>!x?.goalId||!Number.isFinite(x.at)||typeof x.status!=='string')))
    throw Error('Invalid Companion state: '+name)
  return obj
}
function putReceipts(db,obj,at){
    const upsert=db.prepare(`INSERT INTO deliveries VALUES(?,?,?,?,?) ON CONFLICT(trace) DO UPDATE SET
      ack=coalesce(excluded.ack,ack),echo=coalesce(excluded.echo,echo),status=excluded.status
      WHERE status<>excluded.status OR ack IS NOT excluded.ack OR echo IS NOT excluded.echo`)
    const cutoff=at-30*86400000
    for(const entry of obj.rows??[])for(const turn of entry.turns??[]){
      if(!turn.key||!(turn.at>=cutoff)||!['unknown','cancelled','queued','sent','consumed','rejected'].includes(turn.delivery))continue
      upsert.run(traceId(obj.epoch,entry.id,turn.key),turn.at,turn.ackAt??null,turn.observedAt??null,turn.delivery)
    }
    db.prepare('DELETE FROM deliveries WHERE at<?').run(cutoff)
}

// Existing, canonical row only. Structural changes still use the checked
// partition writer. Receipt, flight, revision and event share the transaction.
export function saveDialogRow(file,doc,entry,canRetry=false){
  if(!entry||relative(file)!=='voice/task-dialog.json')return false
  if(process.env.HER_SERVICE_ROLE&&process.env.HER_SERVICE_ROLE!=='conversation')throw Error('state writer mismatch')
  const hasEpoch=doc.epoch!==undefined
  if(Object.keys(doc).filter(k=>k!=='epoch'||hasEpoch).join()!==(hasEpoch?'epoch,rows':'rows'))return false
  const db=active()
  if(!db)return false
  const name='voice/task-dialog.json',index=doc.rows.indexOf(entry)
  if(index<0)return false
  const pos=index+Number(hasEpoch)
  // Only checkpoint callers with asynchronous BUSY retry opt in. Never
  // relax durability or change the deadline of an unrelated transaction.
  const short=foreground&&canRetry
  if(short)db.exec('PRAGMA busy_timeout=20')
  try{return transaction(db,()=>{
    const get=db.prepare('SELECT data FROM state_parts WHERE name=? AND pos=?')
    if(hasEpoch&&get.get(name,0)?.data!=='"epoch":'+JSON.stringify(doc.epoch))return false
    const prefix=index===0?'"rows":[':'',suffix=index===doc.rows.length-1?']':''
    const old=get.get(name,pos)?.data
    if(!old||!old.startsWith(prefix)||old.endsWith(']')!==!!suffix)return false
    const data=prefix+JSON.stringify(entry)+suffix
    if(old===data)return true
    if(JSON.parse(old.slice(prefix.length,old.length-suffix.length)).id!==entry.id)return false
    db.prepare('UPDATE state_parts SET data=? WHERE name=? AND pos=?').run(data,name,pos)
    const {revision}=db.prepare('UPDATE documents SET revision=revision+1 WHERE name=? RETURNING revision').get(name)
    const at=Date.now()
    db.prepare('INSERT INTO events(at,source,kind,revision) VALUES(?,?,?,?)').run(at,name,'write',revision)
    putReceipts(db,{epoch:doc.epoch,rows:[entry]},at)
    return true
  })}finally{if(short)db.exec('PRAGMA busy_timeout=350')}
}
function put(db,name,data,type){
  const obj=validate(name,data)
  const ledger=name==='private/runtime.json'
  const old=(ledger||name==='private/plans.json')&&db.prepare('SELECT data FROM state WHERE name=?').get(name)
  const row=writeDocument(db,name,data,obj)
  if(!row)return
  if(name===memoryName)writeMemoryVersion(db,row.revision,obj)
  const at=Date.now()
  db.prepare('INSERT INTO events(at,source,kind,revision) VALUES(?,?,?,?)').run(at,name,type,row.revision)
  if(name==='voice/task-dialog.json')putReceipts(db,obj,at)
  if(name==='private/plans.json'){
    const previous=new Map((JSON.parse(old?.data??'{}').rows??[]).map(p=>[p.id,p.version]))
    const event=db.prepare('INSERT INTO events(at,source,kind,revision,goal,step) VALUES(?,?,?,?,?,?)')
    for(const p of obj.rows??[]){
      if(previous.has(p.id)&&previous.get(p.id)===p.version)continue
      if(!['running','paused','blocked','completed','cancelled'].includes(p.state))continue
      const goal=createHash('sha256').update(p.id).digest('hex').slice(0,24)
      event.run(at,name,p.state,row.revision,goal,null)
    }
  }
  if(name==='private/runtime.json'){
    // Store transitions, never a second copy of prompts, contacts or tool arguments.
    const deliveries=new Map(JSON.parse(old?.data??'[]').filter(x=>x.tool==='session').map(x=>[x.stepId,x.delivery]))
    const previous=new Map(db.prepare('SELECT step,status FROM steps').all().map(x=>[x.step,x.status]))
    const update=db.prepare('INSERT OR REPLACE INTO steps VALUES(?,?,?,?,?)')
    const event=db.prepare('INSERT INTO events(at,source,kind,revision,goal,step) VALUES(?,?,?,?,?,?)')
    const seen=new Map()
    for(const x of obj){
      const legacy='legacy:'+x.goalId+':'+x.at
      const ordinal=seen.get(legacy)??0
      if(!x.stepId)seen.set(legacy,ordinal+1)
      const step=x.stepId??(legacy+':'+ordinal)
      if(previous.get(step)!==x.status){
        update.run(step,x.goalId,x.tool??'unknown',x.status,x.at)
        event.run(x.updatedAt??x.endedAt??x.at,name,x.status,row.revision,x.goalId,step)
      }
      if(x.tool==='session'&&x.delivery!==deliveries.get(step)&&['cancelled','queued','sent','consumed','unknown','rejected'].includes(x.delivery))
        event.run(x.updatedAt??at,name,'delivery.'+x.delivery,row.revision,x.goalId,step)
      previous.delete(step)
    }
    if(previous.size){
      // Transfer only route evidence leaving the hot ledger, in the same commit.
      const archive=db.prepare('INSERT OR REPLACE INTO route_history VALUES(?,?,?,?)')
      const ids=new Map()
      for(const x of JSON.parse(old?.data??'[]')){
        const prefix='legacy:'+x.goalId+':'+x.at
        const n=ids.get(prefix)??0
        if(!x.stepId)ids.set(prefix,n+1)
        const id=x.stepId??prefix+':'+n
        if(!previous.has(id)||x.diagnostic||!x.operation||['life','schedule'].includes(x.tool)||
           !['completed','partial','failed','unverified'].includes(x.status))continue
        const {goalId,parentGoal,tool,operation,workSpace,at,status,effect,replanned,attempts,error,coverage}=x
        const planRef=tool==='plan'&&x.taskId?createHash('sha256').update(x.taskId).digest('hex').slice(0,24):undefined
        archive.run(id,x.epoch??0,at,JSON.stringify({goalId,parentGoal,tool,operation,workSpace,at,status,effect,
          replanned,attempts,error,coverage,planRef,endedAt:x.endedAt,autonomous:x.autonomous,
          intervention:x.intervention,resultCount:x.resultCount,plan:x.plan,adapters:x.adapters,parallel:!!x.required}))
      }
      db.prepare('DELETE FROM route_history WHERE at<? OR epoch<?').run(at-180*86400000,obj[0]?.epoch??0)

      const drop=db.prepare('DELETE FROM steps WHERE step=?')
      for(const step of previous.keys())drop.run(step)
    }
  }
}
function append(db,name,line){
  const record=JSON.parse(line)
  if(!record || typeof record!=='object')throw Error('Invalid journal')
  const id=db.prepare('INSERT INTO journal(source,line) VALUES(?,?)').run(name,line).lastInsertRowid
  db.prepare('INSERT INTO events(at,source,kind,revision) VALUES(?,?,?,?)')
    .run(Number.isFinite(record.at)?record.at:Date.now(),name,'turn',id)
}
// Import only absent documents under the migration transaction. A marker
// prevents a stale export from reappearing after the upgrade, even on restart.
function enroll(db,root){
  db.exec('CREATE TABLE IF NOT EXISTS migrations(name TEXT PRIMARY KEY)')
  if(!db.prepare("INSERT OR IGNORE INTO migrations VALUES ('usage-follow-fallback')").run().changes)return
  for(const name of additional){
    const src=path.join(root,name)
    if(!db.prepare('SELECT 1 FROM state WHERE name=?').get(name)&&fs.existsSync(src))
      put(db,name,fs.readFileSync(src,'utf8'),'import')
  }
}
export function migrate(root=STATE_DIR,source=root){
  const file=location(root)
  fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700})
  fs.closeSync(fs.openSync(file,'a',0o600))
  const db=open(file)
  try{
    db.exec('PRAGMA journal_mode=WAL')
    return transaction(db,()=>{
      const version=db.prepare('PRAGMA user_version').get().user_version
      db.exec('CREATE TABLE IF NOT EXISTS route_history(step TEXT PRIMARY KEY,epoch INTEGER,at INTEGER,data TEXT NOT NULL)')
      db.exec(contextSchema)
      db.exec('CREATE TABLE IF NOT EXISTS device_observations(trace TEXT PRIMARY KEY,at INTEGER NOT NULL,data TEXT NOT NULL)')
      db.exec('CREATE TABLE IF NOT EXISTS task_inbox(id INTEGER PRIMARY KEY AUTOINCREMENT, payload TEXT NOT NULL, queued_at INTEGER)')
      if(!db.prepare('PRAGMA table_info(task_inbox)').all().some(x=>x.name==='queued_at'))
        db.exec('ALTER TABLE task_inbox ADD COLUMN queued_at INTEGER')
      db.exec('CREATE TABLE IF NOT EXISTS memory_version(id INTEGER PRIMARY KEY CHECK(id=1),revision INTEGER NOT NULL,fence INTEGER,context TEXT NOT NULL)')
      db.exec('CREATE TABLE IF NOT EXISTS usage_scope(id INTEGER PRIMARY KEY,workspace TEXT,run TEXT)')
      db.exec(`CREATE TABLE IF NOT EXISTS deliveries(
        trace TEXT PRIMARY KEY,at INTEGER NOT NULL,ack INTEGER,echo INTEGER,status TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS delivery_time ON deliveries(at);
        CREATE TABLE IF NOT EXISTS response_times(at INTEGER,ok INTEGER,ms INTEGER);
        CREATE INDEX IF NOT EXISTS response_time ON response_times(at);
        CREATE TABLE IF NOT EXISTS daily_tokens(
        day TEXT,model TEXT,samples INTEGER,input INTEGER,cached INTEGER,known INTEGER,output INTEGER,
        PRIMARY KEY(day,model))`)
      if(!db.prepare('SELECT 1 FROM daily_tokens LIMIT 1').get())
        db.exec(`INSERT INTO daily_tokens SELECT date(at/1000,'unixepoch'),model,count(*),sum(input),
          sum(coalesce(cached,0)),sum(CASE WHEN cached IS NOT NULL THEN input ELSE 0 END),sum(coalesce(output,0))
          FROM context_usage GROUP BY 1,2`)
      if(version===1){
        enroll(db,source)
        partitionState(db)
        if(process.env.HER_ROUTED==='1'||process.env.HER_REJOIN_PHONE==='1'){
          const old=JSON.parse(db.prepare('SELECT data FROM state WHERE name=?').get('voice/continuity.json')?.data??'{}')
          const {speech=[],work={},...phone}=old
          const dialog=db.prepare('SELECT data FROM state WHERE name=?').get('voice/dialogue.json')
          if(process.env.HER_REJOIN_PHONE==='1'){
            const prior=JSON.parse(dialog?.data??'{}')
            if(dialog&&prior.epoch===old.epoch&&!old.speech&&!old.work)
              put(db,'voice/continuity.json',JSON.stringify({...phone,speech:prior.speech,work:prior.work}),'write')
          }else if(!dialog||old.speech||old.work){
            put(db,'voice/dialogue.json',JSON.stringify({epoch:old.epoch,speech,work}),'import')
            if(old.speech||old.work)put(db,'voice/continuity.json',JSON.stringify(phone),'write')
          }
        }
        // Backfill under the migration lock, also after a rollback to an older writer.
        const doc=db.prepare('SELECT revision,data FROM state WHERE name=?').get(memoryName)
        if(doc)writeMemoryVersion(db,doc.revision,validate(memoryName,doc.data))
        if(db.prepare('PRAGMA quick_check').get().quick_check!=='ok')throw Error('Invalid Companion database')
        return {current:true}
      }
      if(version)throw Error('Unsupported Companion database version')
      db.exec(`CREATE TABLE state(name TEXT PRIMARY KEY,data TEXT NOT NULL,revision INTEGER NOT NULL);
        CREATE TABLE journal(id INTEGER PRIMARY KEY,source TEXT NOT NULL,line TEXT NOT NULL);
        CREATE INDEX journal_source ON journal(source,id);
        CREATE TABLE steps(step TEXT PRIMARY KEY,goal TEXT,tool TEXT,status TEXT,at INTEGER);
        CREATE TABLE events(id INTEGER PRIMARY KEY,at INTEGER,source TEXT,kind TEXT,revision INTEGER,goal TEXT,step TEXT);
        CREATE INDEX goal_history ON events(goal,id);
        CREATE TABLE traffic(day TEXT,model TEXT,calls INTEGER,errors INTEGER,totalMs INTEGER,PRIMARY KEY(day,model));
        CREATE TABLE scheduled(step TEXT PRIMARY KEY,at INTEGER,data TEXT NOT NULL);`)
      let documents=0,lines=0
      for(const name of [...snapshots,...journals]){
        const src=path.join(source,name)
        if(!fs.existsSync(src))continue
        const data=fs.readFileSync(src,'utf8')
        if(snapshots.has(name)){
          put(db,name,data,'import')
          if(db.prepare('SELECT data FROM state WHERE name=?').get(name)?.data!==data)throw Error('Invalid import')
          documents++
        }else for(const line of data.split('\n'))if(line.trim()){append(db,name,line);lines++}
      }
      if(db.prepare('SELECT count(*) AS n FROM journal').get().n!==lines ||
          db.prepare('PRAGMA quick_check').get().quick_check!=='ok')throw Error('Companion migration verification failed')
      enroll(db,source)
      partitionState(db)
      db.exec('PRAGMA user_version=1')
      return {documents,lines}
    })
  }finally{db.close()}
}
let connection
function active(){
  if(connection)return connection
  if(!fs.existsSync(location(STATE_DIR)))return
  const db=open(location(STATE_DIR))
  if(db.prepare('PRAGMA user_version').get().user_version!==1){
    db.close()
    throw Error('Companion storage migration incomplete')
  }
  try{
    if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='migrations'").get())
      transaction(db,()=>enroll(db,STATE_DIR))
    return connection=db
  }catch(e){db.close();throw e}
}
const relative=file=>path.relative(STATE_DIR,file)
// Read a coherent set of documents in one SQLite statement. Only explicitly
// requested documents are materialized. Offline fixtures use the same schema.
export function readSnapshot(root,names){
  names.forEach(checkDocumentReader)
  return documents(root,names)
}
function documents(root,names){
  if(names.some(name=>!snapshots.has(name)))throw Error('unknown state document')
  const db=root===STATE_DIR&&active()
  const data=db?db.prepare('SELECT name,data FROM state WHERE name IN ('+names.map(()=>'?').join(',')+')').all(...names):
    names.map(name=>({name,data:stateText(path.join(root,name))})).filter(x=>x.data!=null)
  return Object.fromEntries(data.map(({name,data})=>[name,validate(name,data)]))
}
// Include foreground admissions before the next execution tick. Avoid reading
// the private document in the live task board. Offline exports lack metadata.
export function boardSnapshot(root,names){
  const db=root===STATE_DIR&&active()
  if(!db||!db.prepare("SELECT 1 FROM sqlite_master WHERE name='memory_version'").get())
    return readSnapshot(root,[...names,memoryName,ledgerName])
  db.exec('BEGIN')
  try{
    const docs=readSnapshot(root,names)
    return {...docs,[memoryName]:{fence:memoryVersion().fence},[ledgerName]:ledgerRows(db)}
  }finally{db.exec('ROLLBACK')}
}
export function stateText(file){
  const name=relative(file)
  checkDocumentReader(name)
  if(snapshots.has(name)){
    const db=active()
    if(db)return db.prepare('SELECT data FROM state WHERE name=?').get(name)?.data
  }
  try{return fs.readFileSync(file,'utf8')}catch(e){if(e.code!=='ENOENT')throw e}
}
// Merge just this run and its counters while holding the SQLite write lock.
export function updateResults(file,row,delta,cutoff){
  if(!file||relative(file)!=='private/tool-results.json')return
  const db=active()
  if(!db)return
  return transaction(db,()=>{
    const name=relative(file)
    const {rows=[],stats={}}=JSON.parse(db.prepare('SELECT data FROM state WHERE name=?').get(name)?.data??'{}')
    if((memoryVersion().fence??0)!==(row.epoch??0))throw Error('stale')
    for(const [key,d] of Object.entries(delta)){
      const s=stats[key]??={total:0,ok:0}
      s.total+=d.total
      s.ok+=d.ok
    }
    const result={rows:[...rows.filter(x=>x.epoch===row.epoch&&x.at>cutoff).slice(-99),row],stats}
    put(db,name,JSON.stringify(result),'write')
    return result
  })
}
export function saveStateText(file,data){
  const name=relative(file)
  if(!snapshots.has(name))return false
  const db=active()
  if(!db)return false
  const owner=process.env.HER_SERVICE_ROLE
  if(owner&&(['chat/state.json','voice/dialogue.json'].includes(name)&&owner!=='conversation'||
      name==='voice/continuity.json'&&owner!==(process.env.HER_ROUTED==='1'?'execution':'conversation')||
      name==='private/plans.json'&&owner!=='execution'||
      name==='private/runtime.json'&&owner!=='execution'||
      name==='voice/task-dialog.json'&&owner!=='conversation'||
      name==='private/memory.json'))throw Error('state writer mismatch')
  transaction(db,()=>put(db,name,String(data),'write'))
  return true
}
export function appendHistory(file,line,options){
  const name=relative(file)
  const db=journals.has(name)&&active()
  if(db)transaction(db,()=>append(db,name,line.trimEnd()))
  try{fs.appendFileSync(file,line,options)}catch(e){if(!db)throw e;console.error('Companion journal export failed',name)}
}
// Timer workers run in separate processes. Each can only update its own
// run, never an older daemon snapshot of all other tasks.
export function scheduledCheckpoint(rows){
  const db=active()
  if(!db)return
  transaction(db,()=>{
    for(const row of rows){
      db.prepare('INSERT OR REPLACE INTO scheduled VALUES(?,?,?)').run(row.stepId,row.at,JSON.stringify(row))
      db.prepare('INSERT INTO events(at,source,kind,goal,step) VALUES(?,?,?,?,?)')
        .run(Date.now(),'schedule',row.status,row.goalId,row.stepId)
    }
  })
}
export function routeHistory(file,epoch,now){
  if(!file||relative(file)!=='private/runtime.json')return []
  const db=active()
  if(!db)return []
  return db.prepare('SELECT data FROM route_history WHERE epoch=? AND at>? ORDER BY at DESC,rowid DESC LIMIT 10000')
    .all(epoch??0,now-180*86400000).reverse().map(x=>JSON.parse(x.data))
}
// Only metadata from the selected, current-epoch goals. No event payloads.
export function taskEvents(root,goals,fence=0){
  const db=root===STATE_DIR&&active()
  if(!db||!goals.size)return []
  return db.prepare(`SELECT id,at,source,kind,goal,step FROM events
    WHERE at>=? AND goal IN (SELECT value FROM json_each(?)) ORDER BY id DESC LIMIT 100`)
    .all(fence??0,JSON.stringify([...goals])).map(x=>({...x}))
}
export function scheduledRuns(root){
  const db=root===STATE_DIR&&active()
  return db?db.prepare('SELECT data FROM scheduled ORDER BY at DESC LIMIT 500').all().reverse().map(x=>JSON.parse(x.data)):[]
}
// The conversational window may be shorter than an inference outage.
// Use journal order (not device time); never rewind a missing checkpoint.
export function afterCheckpoint(file,cursor,limit=1000){
  const name=relative(file)
  const db=journals.has(name)&&active()
  if(db){
    const row=cursor==null?{id:0}:db.prepare("SELECT id FROM journal WHERE source=? AND json_extract(line,'$.id')=? ORDER BY id DESC LIMIT 1").get(name,cursor)
    if(!row)return []
    return db.prepare('SELECT line FROM journal WHERE source=? AND id>? ORDER BY id LIMIT ?').all(name,row.id,limit).map(x=>JSON.parse(x.line))
  }
  const rows=historyTail(file,Number.MAX_SAFE_INTEGER).map(x=>JSON.parse(x))
  const i=cursor==null?-1:rows.findLastIndex(t=>t.id===cursor)
  return cursor!=null&&i<0?[]:rows.slice(i+1,i+1+limit)
}
export function historyTail(file,limit){
  const name=relative(file)
  const db=journals.has(name)&&active()
  if(db)return db.prepare('SELECT line FROM journal WHERE source=? ORDER BY id DESC LIMIT ?').all(name,limit).reverse().map(x=>x.line)
  return fs.existsSync(file)?fs.readFileSync(file,'utf8').trim().split('\n').filter(Boolean).slice(-limit):[]
}
export function historyStream(file){
  const name=relative(file)
  const db=journals.has(name)&&active()
  if(!db){
    const size=fs.statSync(file,{throwIfNoEntry:false})?.size
    return size?fs.createReadStream(file,{end:size-1}):Readable.from([])
  }
  const end=db.prepare('SELECT max(id) AS id FROM journal WHERE source=?').get(name).id
  return Readable.from((function*(){
    const page=db.prepare('SELECT id,line FROM journal WHERE source=? AND id>? AND id<=? ORDER BY id LIMIT 100')
    let cursor=0
    while(cursor<end){
      const rows=page.all(name,cursor,end)
      if(!rows.length)break
      for(const row of rows){cursor=row.id;yield row.line+'\n'}
    }
  })())
}

// HTTP timing ends at headers. Never retain requests, URLs or response bodies.
export function recordRequest(model,ok,ms){
  if(typeof model!=='string'||model.length>100)return
  try{
    if(process.env.HER_DECISION_CHILD==='1')return process.send({metric:'request',model,ok,ms})
    if(enqueue('request',[model,ok,ms]))return
    active()?.prepare(`INSERT INTO traffic VALUES(?,?,1,?,?)
      ON CONFLICT(day,model) DO UPDATE SET calls=calls+1,
        errors=errors+excluded.errors,totalMs=totalMs+excluded.totalMs`)
      .run(new Date().toISOString().slice(0,10),model,ok?0:1,Math.round(ms))
  }catch{/* Telemetry must never cause a tool retry. */}
}
export function modelTraffic(root){
  const db=root===STATE_DIR&&active()
  return db?db.prepare("SELECT * FROM traffic WHERE day>=date('now','-6 days') ORDER BY day DESC,model").all():[]
}

// Bounded samples, numeric counters only. The optional key deduplicates replay
// of a remote worker frame after restart, never identifies a person or prompt.
const contextSchema=`CREATE TABLE IF NOT EXISTS context_usage(
  id INTEGER PRIMARY KEY, at INTEGER, model TEXT, input INTEGER, cached INTEGER, output INTEGER,
  systemChars INTEGER, toolChars INTEGER, historyChars INTEGER, userChars INTEGER, frame TEXT UNIQUE)`
export function recordContext(model,usage,body,frame,scope){
  try{
    if(typeof model!=='string'||!/^[a-zA-Z0-9._:-]{1,90}$/.test(model)||!usage)return
    const num=x=>Number.isSafeInteger(x)&&x>=0?x:null
    const input=num(usage.prompt_tokens??usage.input_tokens)
    if(input===null)return
    const hit=num(usage.prompt_cache_hit_tokens??usage.prompt_tokens_details?.cached_tokens??usage.cached_input_tokens)
    const output=num(usage.completion_tokens??usage.output_tokens)
    const messages=body?.messages
    let sys=null,history=null,user=null,tools=null
    if(Array.isArray(messages)){
      sys=history=user=0
      tools=body.tools?JSON.stringify(body.tools).length:0
      const current=messages.findLast(m=>m.role==='user')
      for(const m of messages){
        const chars=typeof m.content==='string'?m.content.length:Array.isArray(m.content)?
          m.content.reduce((n,x)=>n+(x?.text?.length||0),0):0
        if(m.role==='system')sys+=chars
        else if(m===current)user+=chars
        else history+=chars
      }
    }
    const key=frame?createHash('sha256').update(frame).digest('hex'):null
    const sample={model,input,hit,output,sys,tools,history,user,key,scope}
    if(process.env.HER_DECISION_CHILD==='1')return process.send({metric:'context',sample})
    saveSample(sample)
  }catch{}
}
export function saveSample({model,input,hit,output,sys,tools,history,user,key,scope}){
  try{
    if(enqueue('sample',[{model,input,hit,output,sys,tools,history,user,key,scope}]))return
    const db=active()
    if(!db)return
    transaction(db,()=>{
      const result=db.prepare('INSERT OR IGNORE INTO context_usage VALUES(NULL,?,?,?,?,?,?,?,?,?,?)')
        .run(Date.now(),model,input,hit<=input?hit:null,output,sys,tools,history,user,key)
      if(result.changes){
        if(scope?.run&&/^[a-z][a-z0-9_-]{0,47}$/.test(scope.workspace))
          db.prepare('INSERT INTO usage_scope VALUES(?,?,?)').run(result.lastInsertRowid,scope.workspace,createHash('sha256').update(String(scope.run)).digest('hex'))
        db.prepare(`INSERT INTO daily_tokens VALUES(date('now'),?,1,?,?,?,?)
          ON CONFLICT(day,model) DO UPDATE SET samples=samples+1,input=input+excluded.input,
          cached=cached+excluded.cached,known=known+excluded.known,output=output+excluded.output`)
          .run(model,input,hit!==null&&hit<=input?hit:0,hit!==null&&hit<=input?input:0,output??0)
      }
      if(result.changes&&Number(result.lastInsertRowid)%100===0)
        db.exec('DELETE FROM context_usage WHERE id<=(SELECT max(id)-10000 FROM context_usage);DELETE FROM usage_scope WHERE id NOT IN (SELECT id FROM context_usage)')
    })
  }catch{} // Missing migration or a busy store never changes an answer.
}
export function contextTraffic(root){
  if(root!==STATE_DIR)return []
  try{
    return active()?.prepare(`SELECT model,count(*) samples,round(avg(input)) avgInput,max(input) peakInput,
      round(avg(input-cached)) avgUncached,count(cached) cacheSamples,sum(input) totalInput,
      sum(cached) totalCached,sum(CASE WHEN cached IS NOT NULL THEN input ELSE 0 END) cacheInput,sum(output) totalOutput,round(avg(systemChars)) avgSystemChars,
      round(avg(toolChars)) avgToolChars,round(avg(historyChars)) avgHistoryChars,round(avg(userChars)) avgUserChars
      FROM context_usage WHERE at>=? GROUP BY model ORDER BY model`).all(Date.now()-86400000)??[]
  }catch{return []}
}

export function traceId(epoch,id,key){
  return createHash('sha256').update(JSON.stringify([epoch,id,key])).digest('hex')
}
// Indexed receipt ledger, no text, device identity or task ids.
export function deliveryTrend(now=Date.now()){
  const db=active()
  if(!db)return []
  const midnight=Math.floor(now/86400000)*86400000
  const groups=new Map()
  for(const {at,echo,status} of db.prepare('SELECT at,echo,status FROM deliveries WHERE at>=? AND at<=? ORDER BY at DESC').iterate(midnight-6*86400000,now)){
    const day=new Date(at).toISOString().slice(0,10)
    if(!groups.has(day))groups.set(day,{day,total:0,consumed:0,rejected:0,unknown:0,sent:0,queued:0,cancelled:0,ms:[]})
    const g=groups.get(day)
    g.total++
    if(['consumed','rejected','unknown','cancelled','queued','sent'].includes(status))g[status]++
    if(status==='consumed'&&echo>=at)g.ms.push(echo-at)
  }
  return [...groups.values()].map(({ms,...g})=>{
    ms.sort((a,b)=>a-b)
    return {...g,p95:ms[Math.ceil(ms.length*.95)-1]}
  })
}
export function priorDelivery(file,epoch,id,key){
  if(!file||relative(file)!=='voice/task-dialog.json')return
  return active()?.prepare('SELECT status FROM deliveries WHERE trace=?').get(traceId(epoch,id,key))?.status
}
export function trends(root){
  if(root!==STATE_DIR)return
  const db=active()
  if(!db)return
  const delivery=db.prepare(`SELECT status,count(*) n,round(avg(ack-at)) ackMs,round(avg(echo-at)) echoMs
    FROM deliveries WHERE at>=? GROUP BY status`).all(Date.now()-86400000)
  const tokens=db.prepare(`SELECT day,model,samples,input,output,known,cached,round(cached*100.0/nullif(known,0)) hit
    FROM daily_tokens WHERE day>=date('now','-29 days') ORDER BY day DESC,model`).all()
  const workspaces=db.prepare(`SELECT workspace,model,count(distinct run) runs,sum(input) input,
    round(sum(input)*1.0/count(distinct run)) perRun,
    round(sum(cached)*100.0/nullif(sum(CASE WHEN cached IS NOT NULL THEN input END),0)) hit
    FROM usage_scope JOIN context_usage USING(id) WHERE at>=? GROUP BY workspace,model ORDER BY input DESC`).all(Date.now()-86400000)
  const total=delivery.reduce((n,row)=>n+row.n,0)
  const confirmed=delivery.find(row=>row.status==='consumed')?.n??0
  return {delivery,tokens,workspaces,total,confirmed}
}

// The sample describes generation through durable commit, not IM delivery.
export function recordResponse(ok,ms){
  try{
    if(enqueue('response',[ok,ms]))return
    const db=active()
    if(!db)return
    const at=Date.now()
    transaction(db,()=>{
      db.prepare('INSERT INTO response_times VALUES(?,?,?)').run(at,Number(ok),Math.round(ms))
      // Keep only aggregate timing after the existing detail retention window.
      const cutoff=at-7*86400000
      if(db.prepare('SELECT 1 FROM response_times WHERE at<? LIMIT 1').get(cutoff)){
        db.exec('CREATE TABLE IF NOT EXISTS response_daily(day TEXT PRIMARY KEY,total INTEGER,ok INTEGER,ms INTEGER)')
        db.prepare(`INSERT INTO response_daily SELECT date(at/1000,'unixepoch'),count(*),sum(ok),sum(ms)
          FROM response_times WHERE at<? GROUP BY 1
          ON CONFLICT(day) DO UPDATE SET total=total+excluded.total,ok=ok+excluded.ok,ms=ms+excluded.ms`).run(cutoff)
        db.prepare('DELETE FROM response_times WHERE at<?').run(cutoff)
      }
    })
  }catch{} // No telemetry error may trigger a second reply.
}
export function outcomeWindows(now=Date.now()){
  const db=active()
  if(!db)return []
  const daily=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='response_daily'").get()
  const start=Math.floor(now/86400000)*86400000
  return [7,30].map(days=>{
    const from=start-(days-1)*86400000
    const chat=db.prepare('SELECT count(*) total,coalesce(sum(ok),0) ok FROM response_times WHERE at BETWEEN ? AND ?').get(from,now)
    if(daily){
      const archived=db.prepare("SELECT coalesce(sum(total),0) total,coalesce(sum(ok),0) ok FROM response_daily WHERE day BETWEEN date(?/1000,'unixepoch') AND date(?/1000,'unixepoch')").get(from,now)
      chat.total+=archived.total
      chat.ok+=archived.ok
    }
    const delivery=db.prepare("SELECT count(*) total,count(CASE WHEN status IN ('consumed','cancelled','rejected') THEN 1 END) settled FROM deliveries WHERE at BETWEEN ? AND ?").get(from,now)
    return {days,chat,delivery}
  })
}
export function responseWindow(root){
  const db=root===STATE_DIR&&active()
  if(!db)return
  const rows=db.prepare('SELECT ok,ms FROM response_times WHERE at>=? ORDER BY ms').all(Date.now()-86400000)
  const ok=rows.filter(r=>r.ok)
  return {total:rows.length,ok:ok.length,p95:ok[Math.ceil(ok.length*.95)-1]?.ms}
}

// Only the memory document is shared by the interactive edit path and the
// independent consolidation service. Read data and revision from one snapshot.
const memoryName='private/memory.json'
function writeMemoryVersion(db,revision,value){
  const tags=[value.fence,value.next,value.edited,value.cursor,value.thinking?.revision,
    value.curiosity?.next,value.curiosity?.revision,value.growth?.revision]
  const context=createHash('sha256').update(JSON.stringify(tags)).digest('hex')
  db.prepare('INSERT OR REPLACE INTO memory_version VALUES(1,?,?,?)').run(revision,value.fence??null,context)
}
// Never serve a stale epoch, even after a downgrade or an incomplete migration.
export function memoryVersion(){
  const db=active()
  const row=db?.prepare(`SELECT v.context,v.fence FROM memory_version v
    JOIN documents d ON d.name=? AND d.revision=v.revision WHERE v.id=1`).get(memoryName)
  if(!row)throw Error('memory version unavailable')
  return {context:row.context,fence:row.fence??undefined}
}
function checkDocumentReader(name){
  const role=process.env.HER_SERVICE_ROLE
  if(process.env.HER_ROUTED==='1'&&name==='voice/continuity.json'){
    if(role&&role!=='execution')throw Error('phone boundary')
    return
  }
  if(!['devices','execution'].includes(role))return
  if(name===memoryName)throw Error('private memory boundary')
  if(['chat/state.json','voice/continuity.json','voice/dialogue.json','voice/task-dialog.json'].includes(name))throw Error('task evidence boundary')
}
export function memoryDocument(revision){
  checkDocumentReader(memoryName)
  const db=active()
  if(!db)throw Error('memory storage unavailable')
  if(revision!==undefined&&db.prepare('SELECT revision FROM documents WHERE name=?').get(memoryName)?.revision===revision)return
  const row=db.prepare('SELECT revision,data FROM state WHERE name=?').get(memoryName)
  if(!row)throw Error('missing memory document')
  return {revision:row.revision,value:validate(memoryName,row.data)}
}
export function commitMemory(revision,value){
  const role=process.env.HER_SERVICE_ROLE
  if(role&&role!=='conversation'&&role!=='memory')throw Error('state writer mismatch')
  const db=active()
  return transaction(db,()=>{
    if(memoryDocument(revision))throw Object.assign(Error('memory revision conflict'),{category:'conflict'})
    const next=value
    if(!Array.isArray(next.notes)||!Number.isSafeInteger(next.next))throw Error('invalid memory')
    put(db,memoryName,JSON.stringify(next),'write')
    return memoryDocument()
  })
}

// Conversation records synchronous admission/receipt events before returning to
// its caller. Only Execution folds them into the task ledger and history index.
// Both see the same version including events committed during an outage.
const ledgerName='private/runtime.json'
function ledgerVersion(db){
  const row=db.prepare("SELECT (SELECT revision FROM documents WHERE name=?) rev,(SELECT max(id) FROM task_inbox) tail").get(ledgerName)
  return [row.rev??0,row.tail??0].join('/')
}
function ledgerRows(db){
  const rows=JSON.parse(db.prepare('SELECT data FROM state WHERE name=?').get(ledgerName)?.data??'[]')
  const pending=db.prepare('SELECT payload FROM task_inbox ORDER BY id').all()
  if(!pending.length)return rows
  const byKey=indexSteps(rows)
  for(const {payload} of pending)for(const [key,value] of JSON.parse(payload)){
    if(value===null)byKey.delete(key)
    else byKey.set(key,value)
  }
  return [...byKey.values()]
}
export function indexSteps(rows){
  const counts=new Map()
  return new Map(rows.map(x=>{
    if(x.stepId)return [x.stepId,x]
    const key='legacy:'+x.goalId+':'+x.at
    const n=counts.get(key)??0
    counts.set(key,n+1)
    return [key+':'+n,x]
  }))
}
export function taskSnapshot(version){
  const db=active()
  if(!db)throw Error('task storage unavailable')
  if(version===ledgerVersion(db))return
  db.exec('BEGIN')
  try{return {version:ledgerVersion(db),rows:ledgerRows(db)}}
  finally{db.exec('ROLLBACK')}
}
export function admitSteps(version,changes){
  const db=active()
  if(process.env.HER_SERVICE_ROLE!=='conversation')throw Error('task admission denied')
  return transaction(db,()=>{
    if(version!==ledgerVersion(db))throw Error('stale task snapshot')
    const payload=JSON.stringify(changes)
    const {lastInsertRowid}=db.prepare('INSERT INTO task_inbox(payload,queued_at) VALUES(?,?)').run(payload,Date.now())
    if(!db.prepare('SELECT 1 FROM task_inbox WHERE id=? AND payload=?').get(lastInsertRowid,payload))
      throw Error('admission verification failed')
    return ledgerVersion(db)
  })
}
export function foldTasks(version,rows){
  if(process.env.HER_SERVICE_ROLE!=='execution')throw Error('task writer mismatch')
  const db=active()
  return transaction(db,()=>{
    if(version!==undefined&&version!==ledgerVersion(db))throw Error('stale task snapshot')
    const data=rows??ledgerRows(db)
    const encoded=JSON.stringify(data)
    if(indexSteps(data).size!==data.length)throw Error('duplicate task step')
    put(db,ledgerName,encoded,'write')
    if(!db.prepare('SELECT 1 FROM state WHERE name=? AND data=?').get(ledgerName,encoded))
      throw Error('ledger verification failed')
    db.exec('DELETE FROM task_inbox')
    return ledgerVersion(db)
  })
}
export function taskQueue(){
  return active().prepare('SELECT count(*) admissions,min(queued_at) oldest FROM task_inbox').get()
}
// Compare an execution view with the exact database revision it came from.
// A concurrent admission defers the audit. Never infer a new outcome from drift.
export function auditTasks(version,rows){
  checkExecutor()
  const db=active()
  db.exec('BEGIN')
  try{
    if(version!==ledgerVersion(db)||pendingSteps())return
    const saved=indexSteps(ledgerRows(db))
    const steps=new Map(db.prepare('SELECT step,status FROM steps').all().map(x=>[x.step,x.status]))
    let drift=0
    for(const [key,row] of saved)if(steps.get(key)!==row.status)drift++
    for(const [key,row] of indexSteps(rows)){
      if(row.tool==='life'&&row.status==='executing')continue
      if(saved.get(key)?.status!==row.status)drift++
    }
    return {drift,auditedAt:Date.now()}
  }finally{db.exec('ROLLBACK')}
}
export function pendingSteps(){
  return active().prepare('SELECT count(*) n FROM task_inbox').get().n
}

// Only this storage adapter knows the conversation checkpoint formats.
// No speech, drafts, arbitrary tool arguments or full turns cross the boundary.
function fields(row,names){
  return Object.fromEntries(names.split(' ').filter(k=>Object.hasOwn(row,k)).map(k=>[k,row[k]]))
}
function deliveryView(doc,device=false){
  return {epoch:doc?.epoch,rows:(doc?.rows??[]).map(e=>({
    id:e.id,flight:device?e.flight:e.flight?{}:undefined,
    turns:(e.turns??[]).filter(t=>t.delivery).map(t=>({
      ...fields(t,'key at delivery phase ackAt echoUid observedAt'),
      trace:t.trace&&fields(t.trace,'checked queue queueState phaseExpected phase round')
    }))
  }))}
}
export function deviceDeliveries(){
  if(process.env.HER_SERVICE_ROLE!=='devices')throw Error('denied')
  return deliveryView(documents(STATE_DIR,['voice/task-dialog.json'])['voice/task-dialog.json'],true)
}
function checkExecutor(){
  if(process.env.HER_SERVICE_ROLE&&process.env.HER_SERVICE_ROLE!=='execution')throw Error('denied')
}
export function taskInputs(fence,{audit=false,runId,taskId}={}){
  checkExecutor()
  const docs=documents(STATE_DIR,['chat/state.json','voice/continuity.json','voice/task-dialog.json'])
  if((memoryVersion().fence??0)!==(fence??0))throw Error('stale')
  const work=(docs['chat/state.json']?.personalWork?.jobs??[]).filter(j=>j.at>=(fence??0)).map(j=>({
    ...fields(j,'id root at state endedAt direct tool key acceptance project'),
    ...(j.messageId?{messageId:true}:{}),
    ...(runId!=null&&j.id===runId&&taskId==='work:'+(j.root??j.id)?{result:j.result}:{})
  }))
  const phone=docs['voice/continuity.json']
  const mobile=(phone?.epoch??0)===(fence??0)&&(phone?.version==null||phone.version===1)?
    (phone?.history??[]).filter(r=>r?.runId!=null).map(r=>({
      ...fields(r,'runId at state endedAt outcome goal app workSpace'),id:r.id??'mobile:'+r.runId,
      ...(r.runId===runId&&(r.id??'mobile:'+r.runId)===taskId?{summary:r.summary}:{})
    })):[]
  const raw=docs['voice/task-dialog.json']
  const dialog=(raw?.epoch??0)===(fence??0)?raw:null
  const originals=new Map()
  if(audit)for(const e of dialog?.rows??[])if(e.original&&e.id?.startsWith('tool:'))originals.set(e.id,e.original)
  return {work,mobile,dialog:deliveryView(dialog),originals}
}
export function phoneCheckpoint(fence,id,attempt){
  checkExecutor()
  const doc=documents(STATE_DIR,['voice/continuity.json'])['voice/continuity.json']
  if(doc?.version!==1||(doc.epoch??0)!==(fence??0)||(memoryVersion().fence??0)!==(fence??0))return
  const entry=doc.pending?.find(p=>p.id===id&&p.job?.attempt===attempt)
  if(entry)return {app:entry.app,job:entry.job}
}
export function dialogRevision(){
  return active()?.prepare("SELECT revision FROM documents WHERE name='voice/task-dialog.json'").get()?.revision
}
export function deviceObservations(){
  return active().prepare('SELECT trace,data FROM device_observations').all()
}
export function publishObservations(version,fence,rows){
  if(process.env.HER_SERVICE_ROLE!=='devices')throw Error('device writer mismatch')
  const db=active()
  return transaction(db,()=>{
    if(version!==dialogRevision()||memoryVersion().fence!==fence)return false
    const put=db.prepare('INSERT OR REPLACE INTO device_observations VALUES(?,?,?)')
    for(const row of rows)put.run(row.trace,row.at,JSON.stringify(row.data))
    db.prepare('DELETE FROM device_observations WHERE at<?').run(Date.now()-30*86400000)
    return true
  })
}
