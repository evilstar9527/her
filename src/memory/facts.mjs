// Existing notes have one source. Reinforcement retains only references,
// never a second transcript. Corrections invalidate the whole evidence chain.
export const activeFact=m=>!m.outdated&&!m.muted&&!m.closed
export const sourcesOf=m=>[m.source,...(m.support??[])]
export const lastSeen=m=>m.seenAt??m.at
export const newestFact=(a,b)=>lastSeen(b)-lastSeen(a)||b.id-a.id
export const excludedTurns=db=>new Set([...(db.superseded??[]),...db.notes.filter(m=>!activeFact(m)).flatMap(sourcesOf)])
export function reinforce(m,turn){
  if(!activeFact(m)||!turn.id||turn.at<lastSeen(m)||sourcesOf(m).includes(turn.id))return
  ;(m.support??=[]).push(turn.id)
  m.seenAt=turn.at
}
