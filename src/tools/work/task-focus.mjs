// 模型只判断动作。任务身份和追问选项在本机绑定，不把工作内容发回私人入口。
import { localStamp } from '../../infrastructure/util.mjs'

const recent = 15 * 60000
const normalize = text => text.toLowerCase().replace(/[\p{P}\s]/gu,'')
const ordinal = /^(?:就|选|是|我要|我说的是)?(?:第?([一二三四五六七八九1-9])|([前后])|([最]?[早晚新]))(?:个|件|项|面|者)?(?:的|那个|那项|那一个|一个)?(?:吧|呀|啊)?$/
const machines = {ubuntu:/ubuntu|乌班图|远程|工作机/i, codex:/mac|本机|本地|苹果电脑/i}
const noise = /帮我|麻烦|请你|刚才|刚刚|之前|那个|那件事|那项|那边|这边|后台|工作|任务|正在|先停一下|停止|暂停|停掉|停了|取消|继续|进度|怎么样了|查的|一下|把|的|吧|啊|先|了|是|就|我说/g
const blocked = /如果|假如|比如|举例|他说|她说|不要停|别停|不用停|别取消|不要取消|不要改|别改|别说话|闭嘴|安静|停止播放|停止服务|停服|静音|怎么才能|如何取消|能不能|[「“"]/
export function naturalTask(text,hint) {
  const s=normalize(text)
  if (!s || blocked.test(text) || /^(工作任务|工作[:：]|确认执行|\/)/.test(text)) return
  if (/^(?:刚才那个|刚才那件事|刚刚那个|那个任务|那件事)(?:先|暂时)?(?:停一下|停一停|停了吧|放一放吧?|别查了|别做了)$/.test(s)) hint='stop'
  if (/^(?:刚才那个|这次|我们)?(?:先)?(?:换个方向|换个思路|换个角度)(?:再)?(?:查查|查一下|查|看看|排查)$/.test(s)) hint='redirect'
  if (!['stop','redirect','add','resume','progress'].includes(hint)) return
  if (hint==='resume' && /别|不要|不用|不必|先停/.test(s)) return
  if (hint!=='progress' && /[?？]|吗[。！]?$/.test(text)) return
  if (hint==='stop' && /服务器|服务|进程|容器|播放|音乐|闹钟|应用|机器|下载|播报|说话/.test(text)) return
  return {kind:hint,implicit:true,...(hint==='stop'||hint==='progress'?{}:{text})}
}

export function taskFocus(d,db,runner,active) {
  const questions=new Map()
  function focus(id) {
    if (id) db.focus={id,at:d.now()}
  }
  function route(x) { return runner(x)?.route || d.thread(x.mid)?.route }
  function label(x) {
    const where={ubuntu:'Ubuntu',codex:'Mac'}[route(x)] || (x.state==='queued'?'排队中':'')
    return [localStamp(x.at).slice(-5),x.direct?'工作飞书':'个人端',where].filter(Boolean).join(' ')
  }
  function match(text,choices,answer) {
    const s=normalize(text)
    const order=answer && s.match(ordinal)
    if (order) {
      const i=order[1] ? Number(order[1]) || '零一二三四五六七八九'.indexOf(order[1])
        : order[2] ? (order[2]==='前'?1:choices.length) : order[3].includes('早')?choices.length:1
      return choices.slice(i-1,i)
    }
    const hosts=Object.entries(machines).filter(([,re])=>re.test(s))
    if (answer && (hosts.length || /工作飞书|个人飞书|个人端/.test(s)) &&
        !/^(?:就|选|是|我要|我说的是|在)*(?:ubuntu|乌班图|远程|工作机|mac|本机|本地|苹果电脑|工作飞书|个人飞书|个人端)(?:上|跑|的|那|个|项|件|任务|工作|吧|啊|发起|运行|里|边)*$/i.test(s)) return []
    if (hosts.length) return hosts.length===1 ? choices.filter(x=>route(x)===hosts[0][0]) : []
    if (/工作飞书|个人飞书|个人端/.test(s)) return choices.filter(x=>!!x.direct===s.includes('工作飞书'))
    const subject=s.match(/^(.{2,30}?)(?:那个|那项|那件|那条)/)?.[1]
    const words=(subject || s).replace(noise,'').replace(/^查|那条$|相关$/g,'')
    if (words.length<2) return []
    return choices.filter(x=>{
      const job=runner(x)?.job || d.queue.find(j=>(j.taskId||j.workId)===x.id)
      const t=d.thread(x.mid)
      const source=normalize(job?.text || t?.routeTurns?.findLast(m=>m.kind==='user')?.text || t?.title || '')
      return source.includes(words)
    })
  }
  function ask(scope,req,choices) {
    for (const [k,q] of questions) if (d.now()-q.at>90000) questions.delete(k)
    const items=[...choices].sort((a,b)=>b.at-a.at || b.id-a.id).slice(0,5)
    questions.set(scope,{req,at:d.now(),items:items.map(x=>({x,version:x.version,run:runner(x),revision:runner(x)?.followups?.length,state:x.state}))})
    const options=items.map((x,i)=>'第'+(i+1)+'个是'+label(x)).join('，')
    return {literal:'你指的是哪一件？按从新到旧，'+options+'。可以说关键词、运行位置或第几个。'}
  }
  function resolve(text,req,scope='private',thread=null) {
    const question=questions.get(scope)
    questions.delete(scope)
    if (req?.id!=null) return req
    if (question && !/[?？]|不是|别|不要|都停|和|或者|还是|怎么|怎样|如何|进度|什么|为什么|在哪|吗|呢|能否|帮我|请你/.test(text) && !blocked.test(text) && !/算了|取消选择|都不是|都不要|不用了/.test(text)) {
      const {items}=question
      const hits=match(text,items.map(i=>i.x),true)
      if (hits.length===1 && (!req || req.implicit && req.kind===question.req.kind)) {
        const x=hits[0], saved=items.find(i=>i.x===x)
        if (d.now()-question.at>90000 || !db.jobs.includes(x) || saved.version!==x.version ||
            saved.state!==x.state || saved.run!==runner(x) || saved.revision!==runner(x)?.followups?.length)
          return {literal:'刚才的任务状态变了，请重新告诉我要做什么。'}
        return {...question.req,id:x.id}
      }
      if (hits.length>1 && !req && d.now()-question.at<=90000) return ask(scope,question.req,hits)
    }
    if (!req) return
    if (!thread && req.kind==='progress' && !req.implicit && !/刚才|之前|那个/.test(text)) return req
    const all=db.jobs.filter(x=>!thread || x.mid===thread).sort((a,b)=>b.at-a.at || b.id-a.id)
    const live=all.filter(active)
    const pointed=db.focus && d.now()-db.focus.at<recent && all.find(x=>x.id===db.focus.id)
    const past=all.filter(x=>['stopped','previous','replied'].includes(x.state) && d.now()-(x.endedAt || x.at)<recent)
    const canContinue=['redirect','add'].includes(req.kind)
    const latest=past.filter(x=>!all.some(y=>y.mid===x.mid && y.id>x.id))
    const options=req.kind==='resume' || req.kind==='progress' || (canContinue && !live.length)
      ? [...live,...latest] : live
    const hits=match(text,options,false)
    if (hits.length===1) return {...req,id:hits[0].id}
    const named=/ubuntu|mac|本机|远程|工作飞书|个人端/i.test(text) ||
      /^.{2,}(?:那个|那项|那件)/.test(normalize(text).replace(/^(?:请|帮我)?(?:先)?把?(?:刚才|刚刚|之前)/,"")) ||
      (req.kind==='stop' && normalize(text).replace(noise,'').replace(/暂时|停一停|放一放|别查|别做|别再|不用|再查|停下|停|算|查|做|了/g,'').length>=2)
    if (!named && hits.length===0 && pointed) {
      if (options.includes(pointed) || (canContinue && latest.includes(pointed))) return {...req,id:pointed.id}
      if (!active(pointed) && req.kind!=='progress') return {literal:'刚才那件事已经结束。你想调整哪一件？请说任务关键词。'}
    }
    if (!named && options.length===1) return {...req,id:options[0].id}
    if (options.length) return ask(scope,req,hits.length?hits:options)
    if (thread) return {literal:'这个话题没有可调整的任务。'}
    if (req.kind==='progress') return req
    return {literal:'没有找到正在处理的那件事。请告诉我任务关键词。'}
  }
  return {focus,resolve,label,clear:scope=>questions.delete(scope),waiting:scope=>questions.has(scope)}
}
