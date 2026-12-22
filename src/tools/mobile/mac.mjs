import {creatorRequest} from './updates.mjs'
import {execFile} from 'node:child_process'
import {join} from 'node:path'
import {homedir} from 'node:os'
import {containsSecret,MASK,clip,redact} from '../../infrastructure/util.mjs'
import {appKey,namedApps,supports} from './app-pages.mjs'
import {defaultApps} from './routines.mjs'

function nearbyMeal(goal,app,request){
  const s=request.replace(/[，,。！!？?\s]/g,'').replace(/^(?:助手|companion)/i,'')
  if(!/附近|外卖/.test(s) || !/想吃|好吃|外卖/.test(s) || /然后|顺便|接着|并且/.test(s))return
  const found=/^(?:我想吃(.{1,20}?)了)?(?:请|麻烦)?(?:帮我|给我)?(?:用|在|去)?上?(?:搜一搜|搜一下|搜索|搜|找一下|找找|找|推荐一下|推荐)(?:附近)?(?:的)?(?:既|又|好吃|便宜|实惠|性价比高|好评|且)*(?:的)?([\p{L}0-9]{1,24}?)(?:的)?(?:外卖)?(?:(?:给我|帮我)?推荐(?:一下|几家)?)?$/u.exec(s)
  if(!found || (found[1] && found[1]!==found[2]) || /^(?:附近|美食|店铺|商家|外卖|好吃的|吃的|推荐|有什么)$/.test(found[2]))return
  return {app:app||defaultApps.delivery,topic:found[2],goal,structuredSearch:true}
}

export function readRequest(text){
  if(!text || text.length>120 || containsSecret(text) || text.includes(MASK))return
  const names=namedApps(text)
  if(names.length>1)return
  const app=names.length?appKey(names[0]):undefined
  const request=text.replace(names[0]??'','')
  if(app && /^(?:请|帮我|请帮我)?(?:看看|查看|看一下)(?:的)?(?:音乐)?收藏夹(?:里(?:的|有)?(?:哪些|什么)?(?:曲目|歌|音乐))?[。？?]?$/.test(request))
    return {app,goal:text,phoneOnly:true}
  const creator=creatorRequest(text,request,app)
  if(creator)return creator
  if(
    /取消|不用|不要|别|先不|不想|暂停|停止|如果|假如|提醒|比如|他说|怎么操作|如何|主屏|接管|独立屏|手机上|打开|登录|回复|发送|转发|关注|点赞|收藏|投币|私信|消息|通知|未读|购物车|加购|结算|下单|支付|付款|帮我点|播放|听歌|[“”「」<>]|https?:/i.test(text))return
  const meal=nearbyMeal(text,app,request)
  if(meal)return meal
  if(!supports(app,'publicRead'))return
  const s=text.replace(/[，,。！!？?\s]/g,'').replace(/^(?:助手|companion)/i,'')
  if(!s.startsWith(names[0]) && !/^(?:请|麻烦)?(?:帮我|给我|我想)?(?:在|用|去|查|看|搜|找|浏览|推荐)/i.test(s))return
  if(!/看看|看一下|看下|查|搜索|搜一搜|搜|找|浏览|推荐|热门|有什么|有哪些|附近|热榜/.test(s))return
  const topic=s.replace(names[0],'').replace(/^(?:(?:请|麻烦|帮我|给我|我想|上面|上|里面|里|在|去|用|的|看看|看下|看一下|浏览|查一下|查查|查|搜一搜|搜索|搜一下|搜|找一下|找找|找|推荐一下|推荐|有没有|有什么|有哪些|附近|几个|一些|一下|最近|今天))+/,'')
    .replace(/(?:的|相关|热门|热榜|推荐|首页|视频|笔记|资讯|内容|外卖|商家|店铺|餐厅|好吃的|吃的|吃什么|美食|吧|吗|呢)+$/,'')
  if(topic.length>40 || /[\p{C}]/u.test(topic))return
  const bv=text.match(/BV[a-zA-Z0-9]{10}/)?.[0]
  return {app,topic,bv,goal:text}
}

export function destination({app,topic,bv}){
  const q=encodeURIComponent(topic)
  if(app==='哔哩哔哩')return bv?'https://www.bilibili.com/video/'+bv:topic?'https://search.bilibili.com/all?keyword='+q:'https://www.bilibili.com/v/popular/all'
  if(app==='小红书')return topic?'https://www.xiaohongshu.com/search_result?keyword='+q:'https://www.xiaohongshu.com/explore'
  if(app==='美团')return 'https://h5.waimai.meituan.com/'
  throw Error('unsupported app')
}

// Executed inside a temporary browser page. Return only public list fields.
// Never return raw hydration state, cookies, delivery coordinates or tracking links.
export function extract({app,topic,bv}){
  const body=document.body?.innerText||''
  const many=sel=>Array.from(document.querySelectorAll(sel))
  if(/安全验证|请完成验证|验证码登录后继续|访问异常/.test(body))return {blocked:true}
  if(app==='美团'){
    if(/开启定位才能|点击授权获取|请选择收货地址|定位失败|选择配送地址|重新定位/.test(body))return {blocked:true}
    const items=many('.poilist-item').filter(n=>n.getClientRects().length && (!topic || n.innerText.includes(topic)))
      .map(n=>({title:n.querySelector('.poilist-item-info1name,.shop-name')?.innerText}))
    return {items,source:'h5'}
  }
  if(app==='小红书'){
    if(topic && /扫码登录|登录后|手机号登录/.test(body))return {blocked:true}
    const state=window.__INITIAL_STATE__,raw=topic?state?.search?.feeds:state?.feed?.feeds
    const rows=raw?.value||raw?._value||raw
    if(Array.isArray(rows)){
      const items=rows.map(r=>({title:r.noteCard?.displayTitle,id:r.id})).filter(x=>x.title)
      if(items.length)return {items,source:'state'}
    }
    return {items:many('.note-item').map(n=>({title:n.querySelector('.title')?.innerText,id:n.querySelector('a[href*="/explore/"]')?.pathname.split('/').pop()})),source:'web'}
  }
  if(bv)return {items:[{title:document.querySelector('h1')?.innerText,id:bv}],source:'web'}
  const cards=many('.bili-video-card,.video-card')
  return {items:cards.map(n=>({title:n.querySelector('.bili-video-card__info--tit,.video-name')?.innerText,
    id:n.querySelector('a[href*="/video/BV"]')?.pathname.match(/BV[a-zA-Z0-9]{10}/)?.[0]})),source:'web'}
}

export function browserScript(req,space=null){
  const url=destination(req)
  const input=JSON.stringify({app:req.app,topic:req.topic,bv:req.bv})
  return `const task=await taskSpace(${space===null?JSON.stringify('Companion '+req.app+' '+crypto.randomUUID()):Number(space)})
const page=task.page('p1')
try{
  await page.goto(${JSON.stringify(url)},{timeout:6500})
  const extract=${extract.toString()}
  for(let i=0;i<8;i++){
    await page.waitForTimeout(300)
    if(new URL(await page.url()).hostname!==${JSON.stringify(new URL(url).hostname)})break
    const result=await page.evaluate(extract,${input})
    if(result.blocked||result.items?.some(x=>x.title)){
      console.log('COMPANION_RESULT='+JSON.stringify({...result,items:result.items?.slice(0,12)}))
      break
    }
  }
}finally{${space===null?'await task.finish({keep:[]})':''}}`
}

export function browserRead(req,signal,space=null){
  return new Promise((resolve,reject)=>{
    const child=execFile(join(homedir(),'.local/bin/ego-browser'),['nodejs'],{timeout:13500,signal,maxBuffer:256000},(error,out,diagnostics)=>{
      if(error)return reject(Error('browser unavailable'))
      try{resolve(JSON.parse((out+'\n'+diagnostics).split('\n').find(x=>x.startsWith('COMPANION_RESULT=')).slice(12)))}
      catch{resolve({})}
    })
    child.stdin.on('error',()=>{})
    child.stdin.end(browserScript(req,space))
  })
}

async function bili(req,signal){
  const path=req.bv?'view?bvid='+encodeURIComponent(req.bv):req.topic?'search/type?search_type=video&keyword='+encodeURIComponent(req.topic):'popular?ps=10&pn=1'
  const response=await fetch('https://api.bilibili.com/x/web-interface/'+path,{signal:AbortSignal.any([signal,AbortSignal.timeout(1800)]),redirect:'error'})
  if(!response.ok)return
  const data=await response.json()
  if(data.code!==0)return
  const rows=req.bv?[data.data]:data.data?.result||data.data?.list
  return {source:'api',items:rows?.map(x=>({title:x.title,id:x.bvid}))}
}

export function normalize(req,result){
  if(!result || result.blocked || !Array.isArray(result.items))return
  const items=[]
  for(const row of result.items){
    if(typeof row?.title!=='string')continue
    const title=clip(redact(row.title.replace(/<[^>]*>/g,'').replace(/\s+/g,' ').trim()),25)
    if(!title || title.includes(MASK) || containsSecret(title) || /[<>@\p{C}]|https?:|\d{6}|确认发送|确认执行|验证码|密码/u.test(title) || items.some(x=>x.title===title))continue
    const id=req.app==='哔哩哔哩' && /^BV[a-zA-Z0-9]{10}$/.test(row.id) || req.app==='小红书' && /^[a-f0-9]{24}$/.test(row.id)?row.id:undefined
    items.push({title,id})
    if(items.length===3)break
  }
  if(items.length)return {app:req.app,items,source:result.source,summary:req.app+'里看到'+items.map(x=>'《'+x.title+'》').join('、')+'。'}
}

export async function readMac(req,{signal=new AbortController().signal,api=bili,browser=browserRead}={}){
  if(process.env.HER_OFFLINE==='1' && browser===browserRead && api===bili)return
  if(req.app==='哔哩哔哩'){
    const value=normalize(req,await api(req,signal).catch(()=>null))
    if(value)return value
  }
  signal.throwIfAborted()
  const result=await browser(req,signal).catch(()=>null)
  signal.throwIfAborted()
  return normalize(req,result)
}
