// Device receipts refer to the route issued for this attempt. Each edge can
// be consumed once. A missing or divergent successor cannot earn a hit.
export function deviceSteps(offered,results,frame){
  if(!Array.isArray(results) || !offered?.size)return []
  const steps=[],seen=new Set(),issued=[]
  for(const row of results){
    if(!offered.has(row?.from) || seen.has(row.from))continue
    seen.add(row.from)
    issued.push(row)
  }
  for(const [i,row] of issued.entries()){
    const to=offered.get(row?.from)
    if(!to)break
    offered.delete(row.from)
    const next=issued[i+1]?.from??frame
    const ok=row.ok===true && next===to && Number.isSafeInteger(row.ms) && row.ms>=0
    steps.push({from:row.from,ok,ms:row.ms,rejoined:row.rejoined===true})
    if(!ok)break
  }
  return steps
}
