import {sampleMs,trialPlan} from '../tools/mobile/trials.mjs'
import {budget,suspend} from '../tools/mobile/lifetime.mjs'

export const validId=id=>typeof id==='string' && /^[a-f0-9-]{36}$/.test(id)

// Migrate metadata on read. An unversioned checkpoint has no authority to
// execute an action. Only a matching v1 owner epoch can restore capabilities.
export function mobileCheckpoint(raw,epoch){
  if(!raw || (raw.epoch??null)!==(epoch??null) || (raw.version!=null && raw.version!==1))return {}
  const history=Array.isArray(raw.history)?raw.history.filter(r=>r?.runId!=null)
    .map(r=>r.id?r:{...r,id:'mobile:'+r.runId}):[]
  return raw.version===1?{...raw,history}:{history}
}
export function recoverMobile({db,plans,life,history,transition,agent,now,fresh}){
  for(const p of Array.isArray(db.pending)?db.pending:[]){
    if(validId(p?.id) && fresh(p.at) && p.job && validId(p.job.attempt) && Array.isArray(p.job.issued) && p.job.deadline>now()){
      // A legacy read that already reported a loop may offer the planner
      // an independent entry. Never restore spent or write capabilities.
      const j=p.job
      if(j.canReenter==null && j.readOnly && j.query && !j.baseline && !j.issued.length &&
          !j.permissions?.showResult && j.causes?.includes('loop'))j.canReenter=true
      suspend(p.job,now(),'restart')
      // Carry consumed active time forward across comparison protocol changes.
      if(j.trial && j.readOnly && trialPlan(j.arm,j.run) && j.sampleBudgetMs!==sampleMs){
        const spent=Math.max(0,(j.sampleBudgetMs??(j.remaining<=sampleMs?sampleMs:budget.active))-j.remaining)
        j.remaining=Math.min(j.remaining,Math.max(0,sampleMs-spent))
        j.sampleBudgetMs=sampleMs
      }
      const active={...p,goal:p.job.goal,readOnly:p.job.readOnly,objective:true,semantic:{permission:p.job.permissions},until:p.job.deadline}
      plans.set(p.id,active)
      life.attach(p.id,active)
      continue
    }
    if(p?.job)continue
    if(validId(p?.id) && fresh(p.at))plans.set(p.id,{app:p.app,at:p.at,until:p.at+budget.legacy,orphan:true,
      taskId:p.taskId,callbackId:p.callbackId,sentPreviously:p.sentPreviously,reviewTransfer:p.reviewTransfer,handoff:p.handoff,awaitChat:p.awaitChat,sendOnly:p.sendOnly,
      wechatTarget:p.viewOnly?{viewOnly:true}:p.lookup?{lookup:true}:undefined})
  }
  // Repair a crash between writing a checkpoint and recording its outcome.
  for(const row of history.rows){
    const p=plans.get(row.runId)
    if(p?.job)transition(row.runId,'paused',p.job.deadline)
    else if(row.outcome)agent?.settle('mobile',row.runId,row.outcome,row.id)
    else if((!p||p.orphan) && row.state==='running')agent?.settle('mobile',row.runId,'unverified',row.id)
  }
}
