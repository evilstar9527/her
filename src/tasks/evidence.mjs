import {redact,containsSecret,MASK} from '../infrastructure/util.mjs'
import {isSensitive} from '../tools/feishu/history.mjs'

export const clean=(value,n=600)=>typeof value==='string'&&!containsSecret(value)&&!value.includes(MASK)?
  redact(value.trim()).slice(0,n):''
export const proof=value=>typeof value==='string'&&!isSensitive(value)?clean(value,1800):''
// Keep bounded evidence for follow-up calls; never persist raw tool responses.
export function safeRead(value){
  const data=value?.data
  if(!data)return ''
  const items=(Array.isArray(data.items)?data.items:undefined)?.slice(0,20).map(x=>({...(Number.isSafeInteger(x?.stars)?{stars:x.stars}:{}),...Object.fromEntries(
    ['id','ref','title','summary','text','value','time','publishedAt','start','end','status','state','host','category','source','feed','at','url','updatedAt','license']
      .filter(k=>typeof x?.[k]==='string'&&x[k]&&!isSensitive(x[k])).map(k=>[k,clean(x[k],240)]))}))
  const evidence={items,count:data.count,total:data.total,content:proof(data.content)||undefined,
    cursor:value.meta?.cursor,scope:value.meta?.scope,more:value.meta?.hasMore,partial:value.meta?.partial,
    acknowledged:data.acknowledged||data.changed}
  const json=JSON.stringify(evidence)
  return json==='{}'?'':clean(json,14000)
}

// Conversational context is not a replay token. Only personal titles stay
// in memory. Counts can also be reconstructed from the durable receipt.
export function titles(value){
  if(!Array.isArray(value?.data?.items))return
  const labels=value.data.items.slice(0,4).map(x=>proof(x?.title).slice(0,80)).filter(Boolean)
  if(labels.length)return labels
}
