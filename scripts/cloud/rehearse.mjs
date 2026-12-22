import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {STATE_DIR,config} from '../../src/infrastructure/config.mjs'
import {migrate,saveDialogRow,stateText} from '../../src/infrastructure/storage/state.mjs'
import {ChatDaemon} from '../../src/core/daemon.mjs'
import {privateRuntime} from '../../src/core/runtime.mjs'
import {tmpdir} from 'node:os'
import {realpathSync} from 'node:fs'
assert.ok(process.env.HER_OFFLINE==='1'&&realpathSync(STATE_DIR).startsWith(realpathSync(tmpdir())+'/'))
const db=new DatabaseSync(STATE_DIR+'/storage/companion.sqlite')
const rows=()=>db.prepare('SELECT name,data FROM state ORDER BY name').all()
const before=rows()
migrate();migrate()
assert.ok(JSON.stringify(before)===JSON.stringify(rows()))
const file=STATE_DIR+'/voice/task-dialog.json'
const doc=JSON.parse(stateText(file))
if(doc.rows?.length){
  const row=doc.rows.at(-1)
  const saved=row.original
  row.original='offline rehearsal'
  assert.ok(saveDialogRow(file,doc,row))
  assert.equal(JSON.parse(stateText(file)).rows.at(-1).original,row.original)
  if(saved===undefined)delete row.original
  else row.original=saved
  assert.ok(saveDialogRow(file,doc,row))
  assert.ok(JSON.stringify(before)===JSON.stringify(rows()))
}
const daemon=new ChatDaemon({io:{},cfg:{...config.chat,cleanupDays:0,closeIdleHours:0},catchUp:false,mcpConfig:false,
  handoffFn:async()=>{throw Error('offline rehearsal')}})
// Never adopt recorded PIDs, start real tools, or requeue a snapshot's work.
assert.ok(!daemon.interrupted.length&&!daemon.queue.length)
assert.ok(!Object.values(daemon.threads).some(t=>t.deferredHandoffs?.length||t.pendingHandoff))
const runtime=privateRuntime()
await daemon.start()
assert.ok(runtime.execution.onStart()?.textHub)
await runtime.execution.onShutdown()
await daemon.shutdown('test')
assert.equal(db.prepare('pragma integrity_check').get().integrity_check,'ok')
console.log('Offline boot and shutdown OK',before.length,'documents',doc.rows.length,'dialogs')
db.close()
