import {paths} from './paths.mjs'
import {landmark} from './experience.mjs'
import {navigationSkill} from './skills.mjs'
import {appKey} from './app-pages.mjs'
import {createHash} from 'node:crypto'
import {readJSON,writeFileAtomic} from '../../infrastructure/util.mjs'

// Persist only generic UI vocabulary. Never store the goal, text, contacts,
// coordinates, screenshots, node IDs, or hashes of page content.
export const controls=/^(我的|美食|个人列表入口|音乐列表入口|搜索入口|搜索框|已填搜索框|搜索|查找|外卖|消息|聊天|通讯录|首页|发现|推荐|视频|动态|分类|书架|书城|阅读|目录|排行|短剧|购物车|商品|店铺|订单|客服|频道|历史记录|稍后再看|好友|文件传输助手|私信|会话|通知|评论和@|返回上一页|更多|笔记|综合|最新|全部|详情|选规格|返回|返回 按钮|关闭弹窗)$/
const digest=value=>createHash('sha256').update(value).digest('hex').slice(0,24)
function purpose(goal){
  if(/外卖|选餐|购物车|加购|结算/.test(goal))return 'meal'
  if(/消息|聊天|未读/.test(goal))return 'inbox'
  if(/搜索|搜|找/.test(goal))return 'search'
  return 'browse'
}
export function routes(file,clock=Date.now,seed=[]){
  const saved=readJSON(file,seed)
  const rows=Array.isArray(saved)?saved.filter(r=>r && /^[a-f0-9]{24}$/.test(r.key) && controls.test(r.label) &&
    r.op==='tap' && Number.isInteger(r.score) && r.at>clock()-90*86400000).slice(-384):[]
  // Edges share a prefix only when the app, goal class and all preceding
  // transitions agree. v1 entries remain useful as hints, never as proofs.
  function save({key,label,prefix,next},success,steps=[]){
    const i=rows.findIndex(r=>r.key===key && r.label===label && r.prefix===prefix && r.next===next)
    const prev=i<0?0:rows.splice(i,1)[0].score
    rows.push({key,label,prefix,next,op:'tap',steps,score:success?Math.min(5,Math.max(0,prev)+1):-1,at:clock()})
    if(rows.length>384)rows.shift()
  }
  function flush(){
    try{writeFileAtomic(file,JSON.stringify(rows),0o600)}catch{}
  }
  return function session(app,goal,{readOnly=false,semantic}={}){
    if(!app)return
    const capabilities=Object.keys(semantic?.permission??{}).filter(k=>semantic.permission[k]).sort()
    const intent=capabilities.length?digest(JSON.stringify(capabilities)):
      semantic?(['near','food'].includes(semantic.routine)?'meal':semantic.search?'search':'browse'):purpose(goal)
    const skill=navigationSkill(goal,semantic)
    const group=digest(appKey(app))
    let prefix=digest(JSON.stringify([group,skill?.key||intent])),pending,diverged=false
    const tree=semantic && paths(file+'.paths',digest(JSON.stringify([group,intent,skill?.key,readOnly])),controls,clock)
    let candidate
    const outcomes=new Map()
    const trail=[],steps=[]
    const anchors=new Map()
    let check
    const attempted=new Set()
    return {
      assess(edge){
        tree?.assess(edge)
        const item=candidate
        candidate=undefined
        if(!item || edge.op!=='tap' || item.id!==edge.id || edge.result==='skipped')return
        const key=item.key+':'+item.label
        if(edge.assessment==='blocked' && ['returned','unchanged'].includes(edge.result)){
          outcomes.delete(key)
          const loop=trail.findIndex(x=>x.state===item.state)
          if(loop>=0)trail.splice(loop)
          pending=null
          diverged=true
          save(item,false)
          flush()
        }else if(edge.assessment==='advanced' && edge.result==='new')outcomes.set(key,item)
      },
      observe(view,state,skipped,path=[]){
        const navigation=tree?.observe(view,state,skipped)
        let confirmed=false
        if(check){
          const {edge,arrived,replayed}=check
          if(!skipped && arrived(view,path)){
            anchors.set(edge.key,edge)
            confirmed=replayed
          }else if(replayed){
            save(edge,false)
            flush()
          }
          check=null
        }
        const anchor=readOnly?landmark(appKey(app),skill,view):undefined
        const label=anchor?.node.label
        // Android can publish the same navigation bar on a skeleton and
        // the populated feed. Keep broad size bands without hashing content.
        const density=Math.floor(Math.log2(Math.max(1,view.length)))
        const keyForAnchor=anchor && digest(JSON.stringify(['anchor-v2',group,skill.key,label,density]))
        const learned=anchor && !skipped && !attempted.has(keyForAnchor) &&
          rows.some(r=>r.key===keyForAnchor && r.label===label && r.score>=2)
        const edge=anchor && {key:keyForAnchor,label}
        const labels=view.filter(n=>controls.test(n.label)).map(n=>n.label).sort()
        const key=digest(JSON.stringify([group,intent,labels]))
        const shape=digest(JSON.stringify(view.filter(n=>controls.test(n.label))
          .map(n=>[n.label,...n.ops.slice().sort()]).sort()))
        if(pending){
          if(skipped || state===pending.state || (pending.expected && pending.expected!==shape)){
            if(!skipped && state===pending.state && !pending.waited){
              pending.waited=true
              return {hints:[],confirmed,record(){}}
            }
            if(pending.expected){
              save({...pending,next:pending.expected},false)
              flush()
            }
            diverged=true
          }else{
            confirmed ||= !!pending.expected
            trail.push({...pending,next:shape})
            prefix=digest(JSON.stringify([pending.prefix,pending.label,shape]))
          }
          pending=null
        }
        const branch=digest(JSON.stringify([prefix,shape]))
        const available=view.filter(n=>n.ops.includes('tap') && labels.filter(l=>l===n.label).length===1)
        const matches=rows.filter(r=>r.at>clock()-90*86400000 && r.key===key && r.score &&
          (!r.prefix || r.prefix===branch) && available.some(n=>n.label===r.label))
        const hints=matches.slice().sort((a,b)=>b.score-a.score).slice(0,4).map(({label,score,steps})=>({
          label,score,steps:Array.isArray(steps)?steps.filter(x=>controls.test(x)||/^(输入搜索词|滚动|打开详情|执行搜索)$/.test(x)).slice(0,8):[]
        }))
        const edges=matches.filter(r=>r.prefix===branch && r.score>0 && /^[a-f0-9]{24}$/.test(r.next))
        const best=edges.length===1 && edges[0]
        const fast=!anchor && !diverged && labels.length>=2 && best?.score>=2 && skill?.allows(best.label) &&
          available.find(n=>n.label===best.label)
        return {hints,confirmed,fast:learned?anchor.node:fast,routes:navigation?.candidates,record(action,replayed=false){
          navigation?.record(action)
          if(anchor && action.op==='tap' && action.id===anchor.node.id){
            attempted.add(keyForAnchor)
            check={edge,arrived:anchor.arrived,replayed}
          }
          const node=available.find(n=>n.id===action.id)
          candidate=node && action.op==='tap'?{key,label:node.label,id:node.id,state}:undefined
          if(action.op==='tap')steps.push(node?.label||'打开详情')
          if(action.op==='type')steps.push('输入搜索词')
          if(action.op==='search')steps.push('执行搜索')
          if(action.op==='scroll')steps.push('滚动')
          // The launcher may redraw or require a detour before a stable
          // entry appears. Learn the first verified navigation edge from
          // that entry for future runs. Keep replay disabled for this run.
          const restart=diverged && !skipped && !trail.length && labels.length>=2 &&
            skill?.allows(node?.label) && !steps.some(s=>s==='输入搜索词' || s==='执行搜索')
          if((diverged && !restart) || !node || action.op!=='tap'){
            // A content selection or input ends the reusable navigation prefix.
            diverged=true
            return
          }
          pending={key,label:node.label,state,waited:false,prefix:branch,expected:replayed && fast && node.id===fast.id?best.next:null}
        }}
      },
      finish(success){
        tree?.finish(success)
        if(success && (trail.length || anchors.size || outcomes.size)){
          for(const item of outcomes.values())save(item,true)
          for(const edge of anchors.values())save(edge,true)
          for(const item of trail)save(item,true,steps.slice(0,16))
          flush()
        }
        anchors.clear()
        trail.length=0
      }
    }
  }
}
