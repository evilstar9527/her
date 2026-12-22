import {isDeepStrictEqual} from 'node:util'

// The state view preserves readers, including the offline recovery tools.
// Only the daemon migrates. Existing steps/events remain the history index.
const groups=new Set(['private/runtime.json','private/memory.json','private/plans.json',
  'voice/task-dialog.json','voice/workspaces.json'])
const enabled=new WeakMap()
function split(name,value){
  if(!groups.has(name))return
  const parts=[]
  if(Array.isArray(value)){
    for(const row of value)parts.push(JSON.stringify(row))
    return ['[',']',parts]
  }
  for(const [key,item] of Object.entries(value)){
    const field=JSON.stringify(key)+':'
    if(Array.isArray(item)&&item.length){
      item.forEach((v,i)=>parts.push((i?'':field+'[')+JSON.stringify(v)+(i===item.length-1?']':'')))
    }else if(name==='voice/workspaces.json'&&item&&typeof item==='object'&&Object.keys(item).length){
      const entries=Object.entries(item)
      entries.forEach(([k,v],i)=>parts.push((i?'':field+'{')+JSON.stringify(k)+':'+JSON.stringify(v)+(i===entries.length-1?'}':'')))
    }else parts.push(field+JSON.stringify(item))
  }
  return ['{','}',parts]
}
function partition(db,name,value,version){
  const [prefix,suffix,parts]=split(name,value)
  const before=db.prepare('SELECT data FROM state_parts WHERE name=? ORDER BY pos').all(name)
  const put=db.prepare('INSERT INTO state_parts VALUES(?,?,?) ON CONFLICT(name,pos) DO UPDATE SET data=excluded.data')
  let changed=version!=null||parts.length!==before.length
  for(let i=0;i<parts.length;i++){
    if(parts[i]===before[i]?.data)continue
    put.run(name,i,parts[i])
    changed=true
  }
  if(!changed&&before.length===0){
    changed=db.prepare('SELECT data FROM documents WHERE name=?').get(name)?.data!==prefix+suffix
  }
  if(!changed)return
  if(parts.length<before.length)db.prepare('DELETE FROM state_parts WHERE name=? AND pos>=?').run(name,parts.length)
  return db.prepare(`INSERT INTO documents(name,data,revision) VALUES(?,?,?)
    ON CONFLICT(name) DO UPDATE SET data=excluded.data,revision=documents.revision+1 RETURNING revision`)
    .get(name,prefix+suffix,version??1)
}
export function writeDocument(db,name,data,obj){
  if(!enabled.has(db))enabled.set(db,!!db.prepare("SELECT 1 FROM sqlite_master WHERE name='state_parts'").get())
  if(enabled.get(db)&&groups.has(name))return partition(db,name,obj)
  const table=enabled.get(db)?'documents':'state'
  return db.prepare(`INSERT INTO ${table}(name,data,revision) VALUES(?,?,1)
    ON CONFLICT(name) DO UPDATE SET data=excluded.data,revision=revision+1
    WHERE ${table}.data<>excluded.data RETURNING revision`).get(name,data)
}
// Run inside the same immediate transaction as the schema and equality checks.
export function partitionState(db){
  if(db.prepare("SELECT 1 FROM sqlite_master WHERE name='state_parts'").get())return
  const rows=db.prepare('SELECT * FROM state').all().filter(r=>groups.has(r.name))
  db.exec(`ALTER TABLE state RENAME TO documents;
    CREATE TABLE state_parts(name TEXT,pos INTEGER,data TEXT NOT NULL,PRIMARY KEY(name,pos)) WITHOUT ROWID;
    CREATE VIEW state AS SELECT name, CASE WHEN name IN (${[...groups].map(n=>"'"+n+"'").join(',')})
      THEN substr(data,1,1)||coalesce((SELECT group_concat(data,',') FROM
        (SELECT data FROM state_parts WHERE state_parts.name=d.name ORDER BY pos)),'')||substr(data,2,1)
      ELSE data END AS data,revision FROM documents d;`)
  const drop=db.prepare('DELETE FROM documents WHERE name=?')
  for(const {name,data,revision} of rows){
    const value=JSON.parse(data)
    drop.run(name)
    partition(db,name,value,revision)
    if(!isDeepStrictEqual(JSON.parse(db.prepare('SELECT data FROM state WHERE name=?').get(name).data),value))
      throw Error('State round trip failed: '+name)
  }
  enabled.set(db,true)
}
// Offline downgrade on a verified copy, or with all writers stopped.
export function flattenState(db){
  const rows=db.prepare('SELECT * FROM state').all()
  const put=db.prepare('UPDATE documents SET data=? WHERE name=?')
  for(const {name,data} of rows)put.run(data,name)
  db.exec('DROP VIEW state; DROP TABLE state_parts; ALTER TABLE documents RENAME TO state')
  enabled.set(db,false)
}
