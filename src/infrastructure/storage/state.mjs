// Only enrolled state is authoritative in SQLite. Configuration, credentials,
// locks, brain documents and transient device commands never enter the database.
import {createHash} from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {Readable} from 'node:stream'
import {STATE_DIR} from '../config.mjs'

const snapshots = new Set([
  'private/plans.json','private/runtime.json','private/runtime-reviews.json','private/tool-results.json',
  'private/memory.json','private/voice-corrections.json','private/quiet.json',
  'chat/state.json','voice/continuity.json','voice/task-dialog.json','voice/workspaces.json',
  'gate/state.json','companion/state.json','schedules.json','state.json'
])
const journals = new Set(['private/conversation.jsonl','private/voice-lines.jsonl'])
const location=root=>path.join(root,'storage','companion.sqlite')
function transaction(db,fn){
  db.exec('BEGIN IMMEDIATE')
  try {const value=fn();db.exec('COMMIT');return value}
  catch(e){db.exec('ROLLBACK');throw e}
}
function open(file){
  const db=new DatabaseSync(file)
  db.exec('PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON')
  return db
}
function validate(name,data){
  const obj=JSON.parse(data)
  if(!obj || typeof obj!=='object' || name==='private/runtime.json' &&
    (!Array.isArray(obj)||obj.some(x=>!x?.goalId||!Number.isFinite(x.at)||typeof x.status!=='string')))
    throw Error('Invalid Companion state: '+name)
  return obj
}
function put(db,name,data,type){
  const obj=validate(name,data)
  const ledger=name==='private/runtime.json'
  const old=(ledger||name==='private/plans.json')&&db.prepare('SELECT data FROM state WHERE name=?').get(name)
  const row=db.prepare(`INSERT INTO state(name,data,revision) VALUES(?,?,1)
    ON CONFLICT(name) DO UPDATE SET data=excluded.data,revision=revision+1
    WHERE state.data<>excluded.data RETURNING revision`).get(name,data)
  if(!row)return
  const at=Date.now()
  db.prepare('INSERT INTO events(at,source,kind,revision) VALUES(?,?,?,?)').run(at,name,type,row.revision)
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
      if(version===1){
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
  return connection=db
}
const relative=file=>path.relative(STATE_DIR,file)
export function stateText(file){
  const name=relative(file)
  if(snapshots.has(name)){
    const db=active()
    if(db)return db.prepare('SELECT data FROM state WHERE name=?').get(name)?.data
  }
  try{return fs.readFileSync(file,'utf8')}catch(e){if(e.code!=='ENOENT')throw e}
}
export function saveStateText(file,data){
  const name=relative(file)
  if(!snapshots.has(name))return false
  const db=active()
  if(!db)return false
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
