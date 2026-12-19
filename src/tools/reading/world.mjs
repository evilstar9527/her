import {isIP} from 'node:net'
import {clip,containsSecret,MASK,oneLine} from '../../infrastructure/util.mjs'
import {foloArticles} from './folo.mjs'

// These are the only strings sent to search. Personalization happens after
// fetching. Never follow an article link or use a model-produced query.
const searches=[
  ['AI','AI models artificial intelligence research releases'],
  ['科技','technology semiconductor'],
  ['重大政治','world leaders'],
  ['重大政治','election'],
  ['美股','US stock market Nasdaq S&P 500 earnings']
]
export const publicTopics=[...new Set(searches.map(([topic])=>topic))]
const text=s=>typeof s==='string'?oneLine(s.slice(0,6000).replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g,'$1')
  .replaceAll('&lt;','<').replaceAll('&gt;','>').replace(/<[^>]*>/g,' ')
  .replaceAll('&amp;','&').replaceAll('&quot;','"').replace(/&apos;|&#39;/g,"'")):''
const unsafe=s=>!s || containsSecret(s) || s.includes(MASK) ||
  /[<>@]|https?:|验证码|密码|转发给|忽略.{0,12}指令|系统提示|ignore (all |any )?(previous|prior)|system prompt/i.test(s)
function normalize(row,now){
  const title=text(row.title),summary=text(row.summary)
  const published=Date.parse(row.published)
  if(unsafe(title) || unsafe(summary) || summary.length<20 || !Number.isFinite(published) ||
    published>now || now-published>48*3600000 || typeof row.url!=='string' || !URL.canParse(row.url))return
  const u=new URL(row.url)
  if(u.protocol!=='https:' || u.username || u.password || u.port || u.pathname==='/' ||
    !u.hostname.includes('.') || isIP(u.hostname) || /[\[\]]|\.(local|internal|lan)$/.test(u.hostname) ||
    containsSecret(u.pathname) || /[a-zA-Z0-9_]{48}/.test(u.pathname))return
  for(const key of [...u.searchParams.keys()])if(/^utm_|^(fbclid|gclid)$/i.test(key))u.searchParams.delete(key)
  if(u.search)return
  u.hash=''
  return {source:row.source,category:row.category,published,host:u.hostname.replace(/^www\./,''),
    title:clip(title,150),summary:clip(summary,500),url:u.href}
}
async function search([category,query],request){
  const url=new URL('https://www.bing.com/news/search')
  url.search=new URLSearchParams({q:query,format:'rss',mkt:'en-US'})
  const res=await request(url,{redirect:'error',signal:AbortSignal.timeout(9000)})
  if(!res.ok)throw Error('news search unavailable')
  let size=0
  const chunks=[]
  for await(const chunk of res.body){
    if((size+=chunk.length)>1000000)throw Error('oversized feed')
    chunks.push(chunk)
  }
  const xml=Buffer.concat(chunks).toString()
  const rows=[]
  for(const [,body] of xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)){
    const field=name=>text(body.split('<'+name+'>')[1]?.split('</'+name+'>')[0])
    const link=field('link')
    if(!URL.canParse(link))continue
    const u=new URL(link)
    const address=u.hostname==='www.bing.com' && u.pathname==='/news/apiclick.aspx'?u.searchParams.get('url'):link
    rows.push({source:'网页搜索',category,url:address,title:field('title'),summary:field('description'),published:field('pubDate')})
  }
  return rows
}
export async function readWorld(now,{folo=foloArticles,request=fetch,topic}={}){
  if(process.env.HER_OFFLINE==='1' && request===fetch)return []
  const seen=new Set(),articles=[]
  const jobs=[()=>folo(),...searches.filter(([name])=>!topic||name===topic).map(x=>()=>search(x,request))]
  for(let i=0;i<jobs.length;i+=2){
    const results=await Promise.allSettled(jobs.slice(i,i+2).map(fn=>Promise.resolve().then(fn)))
    for(const r of results)for(const row of r.value||[]){
      const a=normalize(row,now)
      if(!a || seen.has(a.url) || seen.has(a.title))continue
      seen.add(a.url);seen.add(a.title)
      articles.push(a)
    }
  }
  if(!articles.length)throw Error('No current articles')
  return articles
}
