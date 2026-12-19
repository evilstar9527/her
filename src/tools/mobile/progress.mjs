// Ephemeral graph. IDs are local to this run. Labels, screenshots and model
// notes never cross the persistence boundary.
export function progress(clock){
  const pages=new Map(),edges=[]
  // Resolve earlier actions against the *current* control IDs, including
  // pages re-ordered by ads, loading indicators and recommendation feeds.
  const targets=new Map(),pagesById=new Map()
  let projection=new Map()
  function index(view){
    const result=new Map(),unique=new Map()
    for(const {label,id,ops=[]} of view){
      if(!label || !ops.length)continue
      const key=JSON.stringify([label,ops.slice().sort()])
      unique.set(key,unique.has(key)?null:id)
    }
    for(const [key,id] of unique)if(id!=null)result.set(id,key)
    return result
  }
  let appeared=new Set()
  let current,pending,last,plan,started=clock(),revision=0
  function observe(state,view,skipped){
    const ids=index(view)
    let page=pages.get(state)
    const known=!!page
    if(!page){
      page={id:pages.size+1,visits:0,labels:new Set(view.map(n=>n.label).filter(Boolean))}
      pages.set(state,page)
    }
    if(page!==current)page.visits++
    if(pending){
      const from=current
      const signature=projection.get(pending.id)
      last={...pending,to:page.id,result:skipped?'skipped':from===page?'unchanged':known?'returned':'new'}
      appeared=new Set()
      if(!skipped && from!==page){
        appeared=new Set(view.filter(n=>n.label && !from.labels.has(n.label)).map(n=>n.id))
        last.appeared=[...appeared].slice(0,5)
      }
      if(signature && !skipped)targets.set(last,signature)
      edges.push(last)
      pending=null
    }
    projection=ids
    const mapping=new Map([...ids].map(([id,key])=>[key,id]))
    const related=[]
    for(const [edge,key] of targets){
      if(edge.from===page.id || !mapping.has(key))continue
      const source=pagesById.get(edge.from)
      if(!source || source.size<2)continue
      const shared=[...source].filter(x=>mapping.has(x)).length
      if(shared/Math.max(source.size,mapping.size)>=0.75)
        related.push({op:edge.op,id:mapping.get(key),result:edge.result,assessment:edge.assessment})
    }
    if(!pagesById.has(page.id))pagesById.set(page.id,new Set(mapping.keys()))
    current=page
    return {page:page.id,visits:page.visits,last,elapsedSinceProgressMs:clock()-started,
      related:related.slice(-5),recent:edges.slice(-5),here:edges.filter(x=>x.from===page.id).slice(-6),plan,revision}
  }
  function assess(out,view){
    if(!['advanced','blocked','uncertain','loading'].includes(out.progress))return
    const evidence=view.find(n=>n.id===out.evidence && n.label)
    let assessment
    if(last && !last.assessment && last.result!=='skipped'){
      last.assessment=out.progress==='advanced' && (!evidence || !appeared.has(evidence.id))?'uncertain':out.progress
      if(last.assessment==='advanced')started=clock()
      if(last.assessment==='blocked')revision++
      assessment=last
    }
    if(typeof out.nextGoal==='string')plan=out.nextGoal.slice(0,100)
    return assessment
  }
  function record(op,id){
    pending={from:current.id,op,id}
  }
  return {observe,record,assess}
}
