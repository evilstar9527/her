import {realpathSync} from 'node:fs'
// Optional read-only bridge for an existing Agent-VScreen display. No model
// output is accepted as a command. Only a fresh signed snapshot is consumed.
import {createHash,randomBytes,randomUUID,timingSafeEqual} from 'node:crypto'
import {isIPv4} from 'node:net'
import {pathToFileURL} from 'node:url'
import {screens} from './screen.mjs'
import {containsSecret,redact,MASK} from '../../infrastructure/util.mjs'

const hash=value=>createHash('sha256').update(value).digest('hex')
function endpoint(base){
  const url=new URL(base)
  const [a,b]=url.hostname.split('.').map(Number)
  if(!isIPv4(url.hostname) || !(url.hostname==='127.0.0.1'||(a===100 && b>=64 && b<=127)) ||
     url.protocol!=='http:' || url.username || url.password || url.search || url.hash || url.pathname!=='/')
    throw Error('expected loopback or Tailscale origin')
  return new URL('/v2/run',url)
}
export function observation(screen,pkg){
  if(!pkg || screen?.app!==pkg || !Array.isArray(screen.elements))throw Error('unexpected display')
  const nodes=[]
  for(const el of screen.elements){
    if(typeof el?.text!=='string' || el.password || el.sensitive)continue
    const label=redact(el.text).trim()
    if(!label || label.includes(MASK) || containsSecret(label) || /验证码|密码|支付|收货地址|https?:|\d{6}/i.test(label))continue
    // No clickable ids, screenshots, coordinates, or executable operations.
    nodes.push({label:label.slice(0,64),ops:[]})
    if(nodes.length>=65)break
  }
  return nodes
}
export function vScreen({base,token,request=fetch}){
  const url=endpoint(base)
  const match=/^avs_([a-zA-Z0-9-]+)_([a-zA-Z0-9_-]+)$/.exec(token||'')
  if(!match)throw Error('missing dedicated VScreen token')
  const key=hash(match[2])
  async function run(session,command,signal){
    const nonce=randomBytes(16).toString('hex')
    const time=String(Math.floor(Date.now()/1000))
    const request_id=randomUUID()
    const body=JSON.stringify({args:[command],session,request_id})
    const signature=hash([key,time,nonce,'POST',url.pathname,hash(body),key].join('\n'))
    const response=await request(url,{method:'POST',redirect:'error',signal,body,headers:{
      'Content-Type':'application/json','X-VScreen-Key':match[1],'X-VScreen-Time':time,
      'X-VScreen-Nonce':nonce,'X-VScreen-Sign':signature}})
    if(!response.ok)throw Error('VScreen transport error')
    const chunks=[]
    let size=0
    for await(const bytes of response.body){
      if((size+=bytes.length)>1024*1024)throw Error('VScreen response too large')
      chunks.push(bytes)
    }
    const raw=Buffer.concat(chunks)
    const proof=response.headers.get('X-VScreen-Proof')||''
    const expected=hash([key,nonce,'resp',hash(raw),key].join('\n'))
    if(!/^[a-f0-9]{64}$/.test(proof)||!timingSafeEqual(Buffer.from(expected),Buffer.from(proof)))
      throw Error('invalid VScreen proof')
    const result=JSON.parse(raw)
    if(result.request_id!==request_id || ![session,match[1]+'.'+session].includes(result.session) ||
       result.replayed || result.ok!==true)throw Error('VScreen unavailable')
    return result
  }
  return {async observe(pkg,{signal=AbortSignal.timeout(4500),endTurn=false}={}){
    const session='companion-'+randomUUID()
    const result=await run(session,'act',signal)
    try{return observation(result.screen,pkg)}
    finally{if(endTurn)await run(session,'done',AbortSignal.timeout(2000))}
  }}
}

// Optional adapter for a user-selected, already-open page. The ordinary
// controller may only return an evidenced answer. Never forward its actions.
const packages=new Map([['美团','com.sankuai.meituan'],['哔哩哔哩','tv.danmaku.bili'],['小红书','com.xingin.xhs']])
export async function readDisplay(client,{app,goal},ask){
  if(!packages.has(app) || !goal || containsSecret(goal))return
  const nodes=await client.observe(packages.get(app))
  if(!nodes.length)return
  const controller=screens(ask)
  const {id}=controller.start({app,goal,readOnly:true})
  try{
    const result=await controller.next({id,step:0,nodes})
    if(result.op==='done' && nodes[result.id]?.label)return result.summary
  }finally{controller.cancel()}
}

// Probe an explicitly selected test display. No page text in terminal output.
if(process.argv[1] && !process.argv[1].startsWith('-') && import.meta.url===pathToFileURL(realpathSync(process.argv[1])).href){
  try{
    const pkg=process.argv[2]
    if(!/^[a-zA-Z][\w.]+$/.test(pkg||''))throw Error()
    const nodes=await vScreen({base:process.env.VSCREEN_ORIGIN,token:process.env.VSCREEN_TOKEN}).observe(pkg)
    console.log(JSON.stringify({matchingDisplay:true,visible:nodes.length}))
  }catch{console.error('副屏未通过只读校验，请核对服务、令牌和目标应用。');process.exitCode=1}
}
