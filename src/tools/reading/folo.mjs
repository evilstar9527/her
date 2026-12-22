import {split,request} from '../../infrastructure/wire.mjs'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {clip,containsSecret,redact} from '../../infrastructure/util.mjs'

const run=promisify(execFile)
export function wantsFolo(text){
  return /\bfolo(?:w)?\b/i.test(text.replace(/[\u4e00-\u9fff]/g,' ')) &&
    /看看|看下|看一下|浏览|读一下|查|未读|资讯|更新|有什么|新闻|最新|总结|概括|新消息/.test(text) &&
    !/不要|别查|不用|停止|取消|提醒我|如果|转发|发给|标为|标记|删除|退订|打开.{0,5}(?:手机|应用)/.test(text)
}
export async function query(args,signal){
  if(split)return request('execution','folo',[args],{ms:8500,signal})
  if(process.env.HER_OFFLINE==='1')throw Error('offline')
  const {stdout}=await run('folo',['--format','json',...args],{timeout:6500,maxBuffer:8*1024*1024,signal})
  const result=JSON.parse(stdout)
  if(!result.ok)throw Error('Folo unavailable')
  return result.data
}

// The only executable arguments are fixed, read-only CLI options. Feed text
// goes straight to the answer, never back into the task or phone router.
export async function readFolo(text,signal,fetchData=query,feed){
  try{
    if(feed?feed.count:/未读/.test(text) && /多少|几条|数量/.test(text)){
      const {count}=await fetchData(['unread','count'],signal)
      if(!Number.isSafeInteger(count) || count<0)throw Error('count')
      return 'Folo 目前有 '+count+' 条未读。'
    }
    const unread=feed?feed.unread:/未读/.test(text)
    const {entries}=await fetchData(['timeline','--limit','10',...(unread?['--unread-only']:[])],signal)
    if(!Array.isArray(entries))throw Error('timeline')
    const titles=[]
    for(const row of entries){
      if(unread && row?.read===true)continue
      const title=row?.entries?.title
      if(typeof title!=='string' || containsSecret(title))continue
      const clean=clip(redact(title).replace(/https?:\/\/\S+|[\p{C}<>]/gu,' ').replace(/\s+/g,' ').trim(),48)
      if(clean && !titles.includes(clean))titles.push(clean)
      if(titles.length===3)break
    }
    if(!titles.length)return unread?'Folo 这次没有读到未读标题。':'Folo 这次没读到可用标题。'
    return 'Folo '+(unread?'未读':'最新')+'里有这几条，'+titles.map(t=>'《'+t+'》').join('，')+'。'
  }catch{
    signal?.throwIfAborted()
    return 'Mac 上暂时读不到 Folo，稍后再试。'
  }
}

// Timeline alone does not identify private subscriptions. Join locally;
// never pass subscription URLs, account IDs or personal categories onward.
export async function foloArticles(fetchData=query){
  const {subscriptions}=await fetchData(['subscription','list','--view','articles'])
  const feeds=new Set(subscriptions.filter(s=>s.isPrivate===false && !s.hideFromTimeline &&
    s.view===0 && s.feeds?.type==='feed' && typeof s.feedId==='string' && s.feedId).map(s=>s.feedId))
  if(!feeds.size)return []
  const {entries}=await fetchData(['timeline','--view','articles','--limit','40'])
  return entries.filter(r=>r.view===0 && feeds.has(r.feeds?.id)).map(({entries:e})=>({
    source:'FOLO',title:e?.title,summary:e?.description,url:e?.url,published:e?.publishedAt
  }))
}
