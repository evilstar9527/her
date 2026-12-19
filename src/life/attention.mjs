// Queue only references to existing evidence. Muted or superseded topics drop
// out at read time; no private conversation or model output becomes a URL.
export function attention(book){
  const eligible=id=>book.finds.find(x=>x.id===id && x.feedback!=='mute' && !x.outcome)
  function queue(){
    const seen=new Set()
    return [book.goal,...(book.backlog||[])].filter(entry=>{
      const topic=entry && eligible(entry.id)?.topic
      if(!topic || seen.has(topic))return false
      seen.add(topic)
      return true
    }).slice(0,5)
  }
  function schedule(item,front=false){
    const list=queue()
    if(item && eligible(item.id)){
      const index=list.findIndex(x=>eligible(x.id).topic===item.topic)
      if(index<0 || front){
        const current=index<0?null:list.splice(index,1)[0]
        const entry=current?.id===item.id?current:{id:item.id,attempts:0}
        if(front)list.unshift(entry)
        else list.push(entry)
      }
    }
    book.goal=list.shift()
    book.backlog=list.slice(0,4)
  }
  function advance(focus,latest,attemptAt){
    if(focus && book.goal?.id===focus.id){
      const changed=latest?.parent===focus.id && latest.evidence.trim()!==focus.evidence.trim()
      if(attemptAt)book.goal.attempts++
      if(changed || book.goal.attempts>=4){
        focus.outcome=changed?{at:latest.at,child:latest.id}:{at:attemptAt}
        book.goal=undefined
      }
    }
    schedule(latest)
  }
  return {schedule,advance,topics:()=>queue().map(x=>eligible(x.id).topic)}
}

export function rankArticles(articles,focus,preferred,grams){
  const interests=grams([focus?.topic,focus?.question,...preferred].filter(Boolean).join(' '))
  const score=a=>[...grams(a.title+' '+a.summary)].filter(x=>interests.has(x)).length
  // Keep one slot for serendipity even when one topic dominates the feed.
  if(articles.length<=5 || !interests.size)return articles.slice(0,5)
  const ranked=articles.map(a=>({a,n:score(a)})).sort((a,b)=>b.n-a.n)
  const top=ranked.slice(0,4).map(x=>x.a)
  return [...top,articles.find(a=>!top.includes(a))]
}
