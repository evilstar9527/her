import {searchPublic} from '../tools/reading/search.mjs'
import {readWorld} from '../tools/reading/world.mjs'
import {localStamp} from '../infrastructure/util.mjs'
import {foloOperation} from './folo.mjs'
import {feishuTransport} from './feishu.mjs'

async function headlines(world,topic){
  const articles=await world(Date.now(),{folo:()=>[],topic})
  const groups=new Map()
  for(const a of articles.toSorted((a,b)=>b.published-a.published)){
    const key=a.category||a.source
    if(!groups.has(key))groups.set(key,[])
    const bucket=groups.get(key)
    if(bucket.length<4)bucket.push({
      source:a.source,category:key,host:a.host,url:a.url,published:a.published,time:localStamp(a.published),title:a.title,summary:a.summary.slice(0,120)
    })
  }
  const items=[...groups.values()].flat()
  if(!items.length)throw Error('unavailable')
  return {data:{items,count:articles.length}}
}

export function structuredTools({search=searchPublic,world=readWorld,folo,feishu=feishuTransport()}={}){
  return async function run(r,env){
    const source=r.tool==='web'?'Bing News':r.tool==='folo'?'folo':'lark-cli'
    try{
      if(r.cursor&&env.trace?.pageSize)r={...r,limit:env.trace.pageSize(r.cursor)}
      const result=await (r.tool==='web'?(r.operation==='news.search'?headlines(world,r.topic):search(r,env)):r.tool==='folo'?foloOperation(r,env,folo):feishu.read(r,env))
      env.signal?.throwIfAborted()
      return {...result,status:'completed',meta:{source,...result.meta}}
    }catch(e){
      env.signal?.throwIfAborted()
      const write=r.operation==='entries.markRead'
      const code=['identity','scope','stale_ref','invalid_document','authorization','offline','invalid_result'].includes(e.message)?
        e.message:e.code===3||e.exitCode===3?'scope':e.code==='LARK_AUTH'?'auth':'unavailable'
      return {status:write?'unverified':'failed',error:{code},meta:{source},
        literal:write?'没有核实标为已读的结果，未重试。':code==='scope'?'当前账号缺少读取权限。':'没有核实到查询结果。'}
    }
  }
}
