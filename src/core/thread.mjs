import {episodes} from '../memory/episodic.mjs'
import {privateOnly} from '../mind/privacy.mjs'
import {containsSecret,MASK,clip,localStamp,redact} from '../infrastructure/util.mjs'

const safe=s=>typeof s==='string'&&s.trim()&&!containsSecret(s)&&!s.includes(MASK)&&privateOnly(s)
const hour=3600000

// A projection, not another transcript. Committed, corrected turns always
// supersede the corresponding in-flight exchange, including across channels.
export function thread({rows,live=[],now,interrupted,unheard=[],exclude,topics=[],superseded=new Set()}){
  const merged=new Map()
  for(const t of [...unheard,...live,...rows]){
    if(superseded.has(t.id??t.key)||t.id&&t.id===exclude||t.reminder||t.control||!safe(t.user)||t.reply&&!safe(t.reply))continue
    if(!Number.isFinite(t.at)||t.at>now||now-t.at>7*24*hour)continue
    merged.set(t.id??t.key??t.at,t)
  }
  const sorted=[...merged.values()].sort((a,b)=>a.at-b.at)
  const messages=[]
  let left=sorted.length,budget=3600
  while(left){
    const t=sorted[left-1]
    if(now-t.at>2*hour||messages.length>=24)break
    const inferred=!t.verifiedName&&!t.uncertainName&&safe(t.inferredTranscript)
    const user=clip(inferred?'[语音推测写法，未经本人核实] '+t.inferredTranscript:t.user,650),answer=clip(t.reply||'',750)
    if(user.length+answer.length>budget)break
    budget-=user.length+answer.length
    left--
    if(answer)messages.unshift({role:'assistant',content:redact((t.partial?'[未播完，不能假定已听到] ':'')+answer)})
    messages.unshift({role:'user',content:redact(user)})
  }
  if(safe(interrupted)&&messages.at(-1)?.content!==interrupted)
    messages.push({role:'user',content:'[未回应，不补执行] '+redact(clip(interrupted,400))})
  const visible=new Set(sorted.slice(left).map(t=>t.id))
  // Supply only displaced turns. The foreground model chooses which thread
  // to continue. Don't inject archived topic evidence into a tool request.
  const displaced=topics.map(group=>group.filter(t=>!visible.has(t.id))
    .map(({id,...entry})=>entry)).filter(group=>group.length)
  const indexed=new Set(topics.flat().map(t=>t.id))
  const earlier=episodes(sorted.slice(0,left).filter(t=>!t.partial&&!indexed.has(t.id)),now)
  // The last full exchange carries the choices that a short next-day reply can refer to.
  const prior=sorted.slice(0,left).findLast(t=>t.reply&&!t.partial&&!t.uncertainName&&!indexed.has(t.id))
  const previousSession=!messages.length&&prior?{at:localStamp(prior.at),user:clip(prior.user,200),reply:clip(prior.reply,600)}:undefined
  return {messages,earlier,...(previousSession?{previousSession}:{}),...(displaced.length?{topics:displaced}:{}),asOf:localStamp(now),since:sorted[left]&&localStamp(sorted[left].at)}
}

// Recent communication style is a weak, reversible signal, not a preference
// write. Explicit feedback from the existing growth store takes precedence.
export function interaction(rows,now){
  const sample=rows.filter(t=>!t.uncertainName&&!t.control&&!t.reminder&&safe(t.user)&&safe(t.reply)&&
    t.at<=now&&now-t.at<30*24*hour).slice(-40)
  if(sample.length<4)return
  const lengths=sample.map(t=>[...t.user].length).sort((a,b)=>a-b)
  return {samples:lengths.length,medianUserChars:lengths[Math.floor(lengths.length/2)]}
}
