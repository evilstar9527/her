import {localDate,localStamp} from '../infrastructure/util.mjs'

const day=86400000
const asks=/你的.{0,5}(目标|计划|研究)|你.{0,8}(想做什么|打算|长期|在研究|在想|进展|最近做了什么)|我不在/
const status={active:'进行中',done:'已形成阶段结论',retired:'暂时搁置'}
const valid=(item,refs)=>item?.refs.length && item.refs.every(k=>refs.has(k))
export function pursuits(book,safe){
  const plans=book.plans??=[]
  const current=refs=>plans.findLast(p=>p.status==='active' && valid(p,refs))
  function prune(refs){
    for(let i=plans.length-1;i>=0;i--)if(!valid(plans[i],refs))plans.splice(i,1)
  }
  function seed(thought,refs){
    if(!valid(thought,refs)||current(refs)||plans.some(p=>p.goal===thought.question ||
        localDate(p.updated)===localDate(thought.at)))return false
    plans.push({goal:thought.question,started:thought.at,updated:thought.at,keywords:thought.keywords,
      refs:[...thought.refs],status:'active',history:[],next:thought.next||thought.question})
    if(plans.length>8)plans.shift()
    return true
  }
  function expire(plan,now){
    if(!plan || (now-plan.updated<7*day && now-plan.started<30*day))return false
    plan.status='retired'
    plan.updated=now
    return true
  }
  function advance(plan,result,keys,refs,now){
    if(!plan || !valid(plan,refs) || localDate(plan.updated)>=localDate(now))return
    const fresh=keys.filter(k=>!plan.refs.includes(k)&&refs.get(k)?.at>plan.updated)
    const {decision,finding,next}=result||{}
    if(expire(plan,now))return
    if(!fresh.length || !['continue','revise','finish','retire'].includes(decision) ||
      !safe(finding) || finding.length>100)return
    if(plan.history.some(h=>h.finding===finding))return
    plan.history.push({at:now,decision,finding,refs:fresh})
    plan.refs=[...new Set([...plan.refs,...keys])]
    if(decision==='finish')plan.status='done'
    if(decision==='retire')plan.status='retired'
    plan.next=safe(next)&&next.length<=60?next:plan.goal
    plan.updated=now
  }
  function describe(p){
    return [p.goal,status[p.status],...p.history.slice(-2).map(x=>localStamp(x.at)+' '+x.finding),
      p.status==='active'?'接下来想'+p.next:''].filter(Boolean).join(' · ')
  }
  return {current,expire,prune,seed,advance,asks:q=>asks.test(q),
    rows:refs=>plans.filter(p=>valid(p,refs)).slice(-3).reverse().map(p=>({id:'life:'+p.started,goal:p.goal,next:p.status==='active'?p.next:undefined,state:p.status,at:p.updated,text:describe(p)}))}
}
