// Fixed read-only trials only. No user text or action can enter via this protocol.
// Equal active time per field sample. Normal user jobs retain the full budget.
export const sampleMs=90000
export const arms=Object.freeze(['tree','vision','fusion','enhanced'])
export function trialPlan(arm,run){
  if(!arms.includes(arm)||typeof run!=='string'||!/^[a-f0-9]{24}$/.test(run))return
  return {trial:true,arm,run}
}
export function rotation(round){
  const n=round%arms.length
  return [...arms.slice(n),...arms.slice(0,n)]
}
export function compare(rows){
  return arms.map(arm=>{
    const completed=rows.filter(r=>r.trial && r.arm===arm && r.endedAt)
    const eligible=completed.filter(r=>r.learning?.instrumented && (arm==='tree'||r.learning.images>0))
    const verified=r=>r.state==='verified' && r.outcome==='completed'
    const disrupted=eligible.filter(r=>r.learning.disruptions>0)
    const rate=(group,predicate)=>group.length?group.filter(predicate).length/group.length:null
    return {arm,total:completed.length,eligible:eligible.length,unmeasured:completed.length-eligible.length,
      verified:eligible.filter(verified).length,success:rate(eligible,verified),endToEnd:rate(completed,verified),
      actions:eligible.length?eligible.reduce((n,r)=>n+r.learning.actions,0)/eligible.length:null,
      disrupted:disrupted.length,recovered:disrupted.filter(verified).length,recovery:rate(disrupted,verified)}
  })
}
