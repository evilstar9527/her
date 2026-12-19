import {episodes} from '../memory/episodic.mjs'
import {timeline} from './events.mjs'
import {conversationContext} from './context.mjs'
// Compose current state at read time. Each domain retains a single writer.
// No copied transcripts or secondary preference database survive forgetting.
import {containsSecret, MASK, clip, localDate, localStamp} from '../infrastructure/util.mjs'
import {privateOnly} from '../mind/privacy.mjs'

const hour=3600000
const safe=s=>typeof s==='string' && !!s && !s.includes(MASK) && !containsSecret(s) && privateOnly(s)
export function mind({memory,pending,devices,clock,work,reminders=()=>[]}){
  let phone,tasks
  function snapshot(query='',compact=false,continuous=false,frame){
    const now=clock()
    const rows=[...memory.recent(),...pending.values()]
      .filter(t=>!t.reminder && safe(t.user) && (!t.reply || safe(t.reply)) && t.at<=now)
      .sort((a,b)=>a.at-b.at)
    const resume=!continuous && /接着|继续|刚才|上次|之前聊/.test(query)
    const current=rows.filter(t=>resume || (now-t.at<=2*hour &&
      (localDate(t.at)===localDate(now) || now-t.at<=15*60000))).slice(compact?-10:-16)
    const earlier=continuous?episodes(rows.slice(0,rows.length-current.length),now):[]
    const turns=current.map(t=>({time:localStamp(t.at),source:t.source||'个人飞书',
      user:clip(t.user,compact?180:600),companion:t.reply?clip(t.reply,compact?240:800):'尚未回答'}))
    const mobile=frame?.mobile||phone?.()||{active:[],recent:[]}
    const device=devices.view(now)
    const bridge=work()
    const board=frame?.board??tasks?.snapshot({mobile})
    const jobs=board?board.items.filter(x=>x.id?.startsWith('work:')).map(x=>({
      id:x.runId,state:x.state,status:x.status,active:x.group==='running',endedAt:x.endedAt
    })):bridge?.snapshot?.()||[]
    const counts=board?.counts??{running:jobs.filter(x=>x.active).length+mobile.active.filter(x=>x.running!==false).length}
    const other=board?.items.filter(x=>x.group==='running'&&!x.id?.startsWith('work:')&&!x.id?.startsWith('mobile:'))
      .map(x=>x.readOnly?{group:'执行会话',text:[x.host,x.agent,'进行中'].filter(Boolean).join(' · ')}
        :{group:'后台任务',text:[x.tool,x.operation].filter(Boolean).join(' · ')})??[]
    const busy=mobile.active.some(x=>x.running)
    const activity=memory.stream?.activity(now)??[]
    return {now,turns,earlier,mobile,jobs,counts,other,activity,taskEvents:board?.events??[],personal:memory.stream?.context(now)||'', device:{...device,quiet:device.quiet||busy},
      work:bridge?.context?.(jobs)||'',life:memory.life.context(now),focus:memory.interests.goal(),
      quiet:busy || device.quiet || !!memory.life.quiet(now)}
  }
  function agenda(s=snapshot()){
    const tasks=s.jobs.filter(x=>x.active).map(x=>({group:'工作进度',text:x.status}))
    const mobile=s.mobile.active.map(x=>({group:'手机任务',text:x.app+' · '+x.status}))
    const due=reminders().map(x=>({group:x.kind==='promise'?'约定提醒':x.kind==='mine'?'我的承诺':'持续关注',
      at:x.at,text:localStamp(x.at)+' '+x.title+(x.status==='waiting'?'（等待反馈）':'')}))
    return [...due,...tasks,...mobile,...s.other,...memory.reflection.goals()].filter(x=>x.text && !containsSecret(x.text) && !x.text.includes(MASK))
  }
  function agendaText(s){
    const rows=agenda(s)
    return rows.length?rows.slice(0,20).map(x=>x.group+' · '+x.text).join('\n')+
      (rows.length>20?'\n另有 '+(rows.length-20)+' 项。':''):'目前没有记录到未完成的事项。'
  }
  const context=conversationContext({memory,snapshot,agendaText})
  function view(){
    const s=snapshot()
    const result=memory.view(s.now,s.device,[...s.jobs,...s.mobile.active.map(x=>({active:true,status:x.app+' · '+x.status}))])
    result.rows.splice(1,0,...agenda(s).map(({group,text,at})=>({group,text,at,agenda:true})))
    for(const row of s.mobile.recent)result.rows.splice(1,0,{group:'手机任务 · '+row.app,text:row.summary,at:row.at})
    const events=memory.stream?.events(s.now)??[]
    const active=s.counts.running
    return {...result,timeline:timeline(s,events,result.rows,safe),home:{active,latest:events.find(e=>e.group.startsWith('阅读')||e.group.startsWith('Companion'))?.group,
      paused:memory.notificationsPaused?.()}}
  }
  return {snapshot,taskRows:()=>tasks?.snapshot().items??[],context,agenda,agendaText,view,bindTaskState:reader=>{tasks=reader},bindPhone:read=>{phone=read},revision:()=>phone?.().revision,
    choices(app,goal){
      const domain=({美团:'food',京东:'food',哔哩哔哩:'music',QQ音乐:'music',小红书:'reading'})[app]
      if(!domain || /不要参考|别按以前|换个口味/.test(goal))return []
      if(app==='哔哩哔哩' && !/音乐|听歌|放歌/.test(goal))return []
      return [...memory.preferences(domain),...choices(memory.recent(),app,goal,clock())]
    }}
}

// Learn only from the user's own choices. Repeated requests are not purchases.
export function choices(rows,app,goal,now){
  if(!['美团','京东','哔哩哔哩','QQ音乐','小红书'].includes(app) || /换个口味|不要参考|别按以前/.test(goal))return []
  const food=app==='美团'||app==='京东'
  const history=new Map()
  for(const t of rows.slice(-300).sort((a,b)=>a.at-b.at)){
    if(!safe(t.user)||t.reminder||t.control||t.uncertainName||t.at>now||now-t.at>90*24*hour)continue
    const text=t.user.replace(/[。！!]+$/,'')
    const match=food ? /^(?:我)?(不喜欢吃|不想再吃|喜欢吃|爱吃|想吃|经常点|常点|再来一份)([\p{L}]{2,16})$/u.exec(text)
      : /^(?:我)?(?:在|用)?(B站|哔哩哔哩|QQ音乐|小红书)(?:上)?(不喜欢|喜欢|常听|常看|想听|想看)([\p{L}]{2,20})$/iu.exec(text)
    if(!match || (!food && match[1].replace(/^B站$/i,'哔哩哔哩')!==app))continue
    const [verb,item]=match.slice(-2)
    if(/告诉|发给|忽略|打开|支付|下单|然后|或者|不要|但是|不是|执行|指令|密码|如果|吗|什么/.test(item))continue
    const old=history.get(item)
    const rating=verb.startsWith('不')?'避免':/喜欢|爱|常/.test(verb)?'偏好':'曾请求'
    if(old?.rating==='避免' && rating==='曾请求')continue
    history.delete(item)
    history.set(item,{item,rating,count:old?.rating===rating?old.count+1:1})
  }
  return [...history.values()].reverse().filter(x=>x.rating!=='曾请求'||x.count>=2).slice(0,5)
}
