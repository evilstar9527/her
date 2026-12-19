import {query} from '../tools/reading/folo.mjs'
import {clip,redact,containsSecret} from '../infrastructure/util.mjs'

function clean(value,max=160){
  if(typeof value==='string'&&!containsSecret(value))
    return clip(redact(value).replace(/<[^>]*>/g,' ').replace(/https?:\/\/\S+/g,'').trim(),max)
}
function article(row){
  const e=row.entries
  if(!e?.id)throw Error('invalid_result')
  return {id:e.id,title:clean(e.title),author:clean(e.author),feed:clean(row.feeds?.title),
    publishedAt:e.publishedAt,read:row.read,summary:clean(e.summary||e.description,320)}
}
export async function foloOperation(r,{signal,utterance,trace},cli=query){
  const call=(...args)=>cli(args,signal)
  const limit=r.limit??8
  const op=r.operation==='get'?(r.count?'unread.count':'timeline.list'):r.operation
  if(op==='unread.count'){
    const {count}=await call('unread','count')
    if(!Number.isSafeInteger(count)||count<0)throw Error('invalid_result')
    return {data:{count}}
  }
  if(op==='subscriptions.list'){
    const {subscriptions}=await call('subscription','list','--view','articles')
    const items=subscriptions.filter(x=>x.feedId && x.feeds?.type==='feed')
    return {data:{total:items.length,items:items.slice(0,40).map(x=>({
      ref:trace.bind('feed',x.feedId),title:clean(x.feeds.title),private:x.isPrivate
    }))},meta:{partial:items.length>40}}
  }
  if(op==='entries.get'||op==='entries.markRead'){
    const {id}=trace.resolve(r.target,'entry')
    if(op==='entries.markRead'){
      if(!utterance?.includes(r.authorization) || r.authorization.length<2)throw Error('authorization')
      signal?.throwIfAborted()
      await call('entry','mark-read',id)
      return {data:{ref:r.target,acknowledged:true},literal:'FOLO 已确认标为已读。'}
    }
    const item=await trace.choose({
      'folo.get':async()=>{
        const row=await call('entry','get',id)
        if(row.entries?.id!==id)throw Error('invalid_result')
        const content=clean(row.entries.content,3600)
        if(!content)throw Error('invalid_result')
        return {...article(row),content}
      },
      'folo.read':async()=>{
        const row=await call('entry','read',id)
        const content=clean(row.content||row.readability?.content,3600)
        if(!content)throw Error('invalid_result')
        return {id,title:clean(row.title),content}
      }
    })
    return {data:{...item,ref:r.target}}
  }
  const args=['timeline','--limit',String(limit)]
  if(r.unread)args.push('--unread-only')
  if(r.target)args.push('--feed',trace.resolve(r.target,'feed').id)
  if(r.cursor)args.push('--cursor',trace.resolve(r.cursor,'cursor').id)
  const {entries,nextCursor,hasNext}=await call(...args)
  const items=entries.slice(0,limit).filter(x=>!r.unread||x.read!==true).map(article)
    .filter(x=>!r.query||[x.title,x.summary,x.author,x.feed].join(' ').toLowerCase().includes(r.query.toLowerCase()))
    .map(x=>({...x,ref:trace.bind('entry',x.id)}))
  return {data:{items,scanned:entries.length},meta:{scope:r.query?'timeline_page':'timeline',
    hasMore:!!hasNext,cursor:hasNext&&nextCursor?trace.bind('cursor',nextCursor):undefined}}
}
