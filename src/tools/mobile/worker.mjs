import {recognize,fusion} from './observation.mjs'
import {reader} from './perception.mjs'
import {mobileModel} from './model.mjs'
// Each child owns one page. The parent owns the phone socket and all receipts.
import {screens} from './screen.mjs'
import {routes} from './routes.mjs'
import {readJSON} from '../../infrastructure/util.mjs'
import {existsSync} from 'node:fs'

import {budget} from './lifetime.mjs'
import {mobilePolicy} from '../../infrastructure/models/gateway.mjs'
import {planner} from './planner.mjs'
import {localVision} from './owl.mjs'
const model=mobileModel({settings:mobilePolicy('action',budget.request)}),vision=localVision()
const see=reader(mobileModel({maxTokens:420,settings:mobilePolicy('vision')}),
  mobileModel({settings:mobilePolicy('review')}),localVision({ground:true}),recognize)
let strategy,confirmedEntries,visualRead,interrupted
let page,source,confirmed,replanned=false
async function ask(prompt,data,image){
  source=image?'vision':'model'
  if(data.journey?.last?.result==='skipped' || data.reconsider ||
      data.journey?.last?.assessment==='blocked')replanned=true
  if(image){
    if(visualRead){
      try{return await see(data,image)}
      catch(error){throw Object.assign(new Error('observation unavailable',{cause:error}),{inference:true})}
    }
    const local=await vision(prompt,data,image).catch(()=>null)
    if(local)return local
    const text=fusion(await recognize(image),data.positions,data.controls)
    if(text.length)data={...data,ocr:text}
  }
  try{return await model(prompt,data,image)}
  catch(error){throw Object.assign(new Error('inference unavailable',{cause:error}),{inference:true})}
}
process.on('disconnect',()=>process.exit(0))
process.on('message',async ({op,id,payload,file,legacy})=>{
  try{
    if(op==='init'){
      visualRead=!!(payload.objective && payload.readOnly && !payload.diagnostic && !payload.observeOnly)
      if(payload.trial && payload.arm)payload={...payload,diagnostic:true,baseline:true}
      const learn=payload.diagnostic && payload.baseline?undefined:routes(file,Date.now,existsSync(file)?[]:readJSON(legacy,[]))
      if(payload.objective && !payload.diagnostic)
        learn.confirmed=(_,entries)=>{confirmedEntries=entries}
      page=screens(ask,Date.now,learn,undefined,()=>{source='replay'},()=>{confirmed=true},model)
      if(payload.objective && payload.arm!=='vision')strategy=planner(model,payload,file+'.outcomes',()=>{replanned=true})
      if(payload.routeGoals)strategy.selection.then(routeIndex=>{
        if(process.connected)process.send({routeIndex})
      })
      page.start({...payload,visualRead,strategy,disrupted:()=>{interrupted=true},playerReady:title=>process.send({title})},id)
    }else if(op==='step'){
      interrupted=false
      confirmed=false
      source='local'
      const result=await page.next(payload)
      if(result.op==='stop')strategy?.finish(false)
      process.send({result,source,confirmed,replanned,learning:{...strategy?.report(),interrupted}})
    }else if(op==='plan'){
      process.send({result:await screens().plan(payload.goal,payload.previous)})
    }else if(op==='verified'){
      if(page.verified(id))strategy?.finish(true)
      if(confirmedEntries?.length)
        process.send({confirmedEntries},()=>process.exit(0))
      else process.exit(0)
    }
  }catch{process.exit(1)}
})
