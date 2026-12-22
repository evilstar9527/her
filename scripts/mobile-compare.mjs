// Explicit, serial, read-only field runs through the normal phone channel.
import {readFileSync,writeFileSync,linkSync,unlinkSync,existsSync} from 'node:fs'
import {randomBytes} from 'node:crypto'
import {join} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {STATE_DIR} from '../src/infrastructure/config.mjs'
import {rotation,compare} from '../src/tools/mobile/trials.mjs'
import {budget} from '../src/tools/mobile/lifetime.mjs'

const dir=join(STATE_DIR,'voice'),file=join(dir,'read-check.json')
const [app,rounds='3']=process.argv.slice(2)
if(!['附近','水果','音乐'].includes(app)||!['1','2','3','4'].includes(rounds))
  throw Error('mobile-compare.mjs <附近|水果|音乐> [1-4]')
const rows=[]
for(let round=0;round<Number(rounds);round++)for(const arm of rotation(round)){
  const run=randomBytes(12).toString('hex'),temp=join(dir,run+'.tmp'),at=Date.now()
  writeFileSync(temp,JSON.stringify({measure:true,app,at,arm,run}),{flag:'wx',mode:0o600})
  try{linkSync(temp,file)}finally{unlinkSync(temp)}
  for(;;){
    await delay(500)
    const snapshot=join(dir,'continuity.json')
    const row=existsSync(snapshot) && JSON.parse(readFileSync(snapshot,'utf8')).history?.find(r=>r.run===run)
    if(row?.endedAt && row.outcome){
      rows.push(row)
      console.table(compare(rows))
      if(!row.learning?.instrumented)throw Error('未收到新版设备回执，停止后续对照')
      break
    }
    if(!row && Date.now()-at>21000)throw Error('未接单或设备未就绪，停止对照')
    if(Date.now()-at>budget.wall+5000)throw Error('未取得终态，停止对照')
  }
}
