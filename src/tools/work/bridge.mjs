import {workReceipt} from '../../tasks/lifecycle.mjs'
import {feishuTransport} from '../../tasks/feishu.mjs'
import {workRecord} from '../../tasks/history.mjs'
import {projects} from '../../tasks/projects.mjs'
import {workViews} from './views.mjs'
import {outbound,conclusion,reviewBrief} from './policy.mjs'
import {groupDirectory} from '../feishu/groups.mjs'
import {reviewedStatus} from '../../tasks/goals.mjs'
import {reviewWork} from '../../mind/evaluator.mjs'
import { progress as steps } from '../../tasks/progress.mjs'
// App 派单按本地任务 ID 建话题，飞书消息 ID 只用于同步和关联回复。
// 个人机器人只收固定状态，绝不转发模型输出、异常、标题、工具调用或附件。
import { createHash } from 'node:crypto'
import {queueMessageId} from '../../tasks/session-adapter/flight.mjs'
import { conversationIntent } from '../../mind/intent.mjs'
import { taskRequest } from '../../mind/task-intent.mjs'
import { taskFocus, naturalTask } from './task-focus.mjs'
import { newThread, findThread } from '../../tasks/thread-state.mjs'
import { containsSecret, MASK, redact, log, localStamp } from '../../infrastructure/util.mjs'

const TEN_MIN = 600000
const status = {
  paused:'已暂停，进度已保留',
  delivered:'飞书已发送',unverified:'未核实飞书发送结果，未重试',dispatching:'飞书正在发送',draft:'等待文字确认', expired:'确认已过期，未执行', queued:'排队中', running:'处理中',
  previous:'此前已有回复记录，详情请到工作飞书查看',
  replied:'已回复，请到工作飞书查看结果或待确认事项', failed:'执行异常，请到工作飞书查看',
  undelivered:'运行结束，工作飞书结果投递失败，请核实后再决定是否重试',
  stopped:'已停止，已执行的操作不会自动撤销', interrupted:'运行中断，未自动重试',
  cancelled:'已取消，未执行', rejected:'工作飞书接收失败，未执行',
}
const label = text => typeof text==='string' && !containsSecret(text) && !text.includes(MASK) ?
  redact(text).split('\n')[0].trim().slice(0,64) : undefined
const description=x=>x.mirror==='syncing' && x.state==='replied'?'已执行 · 正在同步工作飞书':x.delivery===false ? (x.state==='replied'?'已执行':status[x.state])+' · 工作飞书结果投递失败' : status[x.state]
const line = x => '工作 #' + (x.root??x.id) + (x.root && x.root!==x.id?' · 执行 #'+x.id:'') + ' · ' + description(x)
const help = '发“工作：具体任务”或“/work 具体任务”。用“工作进度”查看状态，可以直接说“刚才那个先停一下”或“换个方向查”。详情只在工作飞书。'

function stepCounts(p){
  if(p)return {ok:p.ok,failed:p.failed,pending:p.pending?.size??0,last:p.last,error:p.error,...(p.outcomes?{outcomes:p.outcomes}:{})}
}
export function workBridge(d, notify, enabled = true, groups=groupDirectory({clock:d.now}),transport=feishuTransport(),results,agent,judge=reviewWork) {
  async function resolveGroup(text,scope,intent,signal,selection) {
    if (!enabled) return
    const plan=await groups.resolve(text,scope,intent,signal,selection)
    if (plan) focus.clear(scope)
    return plan
  }
  let index
  function resumeScope(x,job){
    const record=workRecord(x)
    const areas=index?.known(record)??record.workSpace
    if(areas.length){
      job.workSpace=areas
      if(!x.project?.length)job.project=areas
    }
  }
  const db = d.state.personalWork ||= { next:1, jobs:[] }
  const byId = id => db.jobs.find(x=>x.id===id)
  const taskId = job => job?.workId || job?.taskId
  const active = x => ['queued','running'].includes(x.state)
  const tasks = () => [...db.jobs].reverse().sort((a,b)=>Number(active(b))-Number(active(a)) || b.at-a.at)
  const runner = x => {
    const cur=d.running.get(x.mid)
    return cur && taskId(cur.job)===x.id ? cur : null
  }
  const focus=taskFocus(d,db,runner,active)
  function revision() {
    return [db.focus?.id,...db.jobs.filter(active).map(x=>[x.id,x.version,runner(x)?.followups?.length].join(':'))].join('|')
  }
  function resolve(text,hint,scope,thread,before,structured) {
    if (!enabled || !text || containsSecret(text) || text.includes(MASK)) return
    reconcile()
    const req=structured || taskRequest(text) || (db.jobs.length && naturalTask(text,hint))
    if (req && req.id==null && req.kind!=='progress' && before!=null && before!==revision()) {
      focus.clear(scope)
      return {literal:'任务状态刚刚变了，你想调整的是哪一件？'}
    }
    const result=focus.resolve(text,req || null,scope,thread)
    if (result?.id && (structured || taskRequest(text))?.id==null) {
      const x=byId(result.id)
      if (x) {
        result.reference=focus.label(x)
        if (!active(x) && ['redirect','add'].includes(result.kind)) result.kind='resume'
      }
    }
    return result
  }
  async function interpret(text,scope,thread=null) {
    if (!enabled || !db.jobs.length || containsSecret(text) || text.includes(MASK) || /^\//.test(text)) return taskRequest(text)
    const before=revision()
    let hint
    if (!thread && !focus.waiting(scope) && !taskRequest(text) && !naturalTask(text) && text.length<=500 &&
        db.jobs.some(x=>(!thread || x.mid===thread) && (active(x) || d.now()-(x.endedAt || x.at)<TEN_MIN))) {
      const decision=await conversationIntent({后台任务:'最近有正在执行或刚结束的工作','用户 最新发言':text},null,true).catch(()=>null)
      hint=decision?.task
    }
    return resolve(text,hint,scope,thread,before)
  }
  function describe(x) {
    const cur=runner(x)
    const host=cur?.host||(cur?.route==='ubuntu'?'Ubuntu':cur?.route==='codex'?'Mac':'')
    const acceptance=({reviewing:'验收中',unverified:'结果待核实',partial:'仅部分完成',failed:'验收未通过',completed:'结果已核实'})[x.acceptance]
    if (!cur || !active(x)) return [line(x),acceptance,x.reviewReason,x.steps].filter(Boolean).join(' · ')
    const phase=cur.stopReason ? '正在停止' : cur.finished ? '正在投递' : cur.groupPhase ||
      ({offline:'等待执行设备上线',queued:'等待执行名额',reconnecting:'正在核对原执行进程',dispatching:'等待执行器确认'})[cur.remotePhase] ||
      ({thinking:'思考中',tool:'使用工具中',waiting:'等待返回',text:'正在回复'})[cur.info?.phase]
    const secs=Math.max(0,Math.floor((d.now()-cur.startedAt)/1000))
    return [line(x),host,phase,steps(cur),'已运行 '+(secs<60 ? secs+' 秒' : Math.floor(secs/60)+' 分钟')].filter(Boolean).join(' · ')
  }
  function track(job) {
    if (!enabled || taskId(job)) return
    job.taskId=db.next++
    const parent=db.jobs.findLast(x=>x.mid===job.threadKey)
    job.taskRoot=parent?.root??parent?.id??job.taskId
    const project=projects(job.project??parent?.project??d.thread(job.threadKey)?.project)
    if(project.length)job.project=project
    if (!job.scheduled && !job.catchUp) delete db.focus
    db.jobs.push({id:job.taskId,root:job.taskRoot,label:label(job.text),project,at:d.now(),mid:job.threadKey,ref:job.messageId,original:detailText(job.text),direct:true,state:'queued'})
    db.jobs=db.jobs.filter((j,i)=>i>=db.jobs.length-500 || active(j) || ['draft','paused'].includes(j.state))
    d.save()
    if(!job.runtimeGoal)agent?.reconcileWork?.(db.jobs)
  }
  function expire() {
    for (const x of db.jobs) if (x.state === 'draft' && d.now()-x.at >= TEN_MIN) {
      x.state='expired'
      report(x)
      delete x.text
      delete x.group
      delete x.draft
      d.save()
    }
  }
  const listeners = new Set()
  const sending = new Map()
  const reviewing=new Set()
  function announce(x) {
    const task = Promise.resolve(sending.get(x.id)).then(() => progress(x))
    sending.set(x.id,task)
    task.finally(() => { if (sending.get(x.id) === task) sending.delete(x.id) })
    return task
  }
  async function progress(x) {
    if (x.direct || x.notified === x.state || x.retry > d.now()) return
    const state = x.state
    x.retry = d.now()+60000
    try {
      await notify('work-'+x.id+'-'+state,line(x))
      x.notified = state
      delete x.retry
    } catch { if (state !== x.state) delete x.retry; log('个人版工作进度投递失败') }
    d.save()
  }
  function report(x){
    if(!agent)return
    const {status,runId,taskId}=workReceipt(x)
    if(status)agent.settle('work',runId,status,taskId)
  }
  // Recovery may repeat only the read-only assessment, never the work itself.
  const assessing=new Set()
  function assess(x){
    if(!agent||x.state!=='replied'||x.reviewDue==null||x.reviewDue>d.now()||assessing.has(x.id))return
    const brief=x.reviewGroup?x.result:reviewBrief(x.result)
    if(!x.goal||!brief||x.reviewAttempts>=4){
      x.reviewReason??='缺少可核验的结果，请核对原执行记录。'
      delete x.reviewDue
      x.acceptance='unverified'
      d.save()
      report(x)
      return
    }
    assessing.add(x.id)
    x.reviewAttempts=(x.reviewAttempts||0)+1
    x.acceptance='reviewing'
    d.save()
    report(x)
    const {goal,result:output,version,runId}=x
    const review=Promise.resolve().then(()=>judge({goal,brief,steps:x.stepCounts,explain:true}))
      .catch(()=>'unverified').then(verdict=>{
        if(byId(x.id)!==x||x.state!=='replied'||x.goal!==goal||x.result!==output||x.version!==version||x.runId!==runId)return
        const result=reviewedStatus(verdict)
        x.acceptance=result
        const retry=result==='unverified'&&!verdict?.reason&&x.reviewAttempts<4
        x.reviewReason=verdict?.reason||(result==='unverified'?(retry?'暂未取得验收结论，将自动复核。':'验收证据不足，请核对原执行记录。'):undefined)
        if(retry)x.reviewDue=d.now()+[30000,120000,600000][x.reviewAttempts-1]
        else delete x.reviewDue
        d.save()
        report(x)
      }).catch(()=>log('工作验收未完成')).finally(()=>{reviewing.delete(review);assessing.delete(x.id)})
    reviewing.add(review)
  }
  function recoverReviews(){
    for(const x of db.jobs){
      if(assessing.size>=2)break
      assess(x)
    }
  }
  function reconcile() {
    expire()
    for (const x of db.jobs) {
      if (x.state !== 'queued' && x.state !== 'running') continue
      if (runner(x)) x.state='running'
      else if (!d.queue.some(j=>taskId(j)===x.id)){
        x.state=x.state==='queued'?'cancelled':'interrupted'
        report(x)
      }
    }
  }
  // 草稿绑定具体运行和状态版本。通话确认期间任务切换、结束或已被修改均拒绝。
  function control(request, key) {
    if (request.literal) return request
    if (!enabled || d.corrupt || d.stopping || !d.cfg.ownerOpenId) return {literal:'工作入口暂不可用。'}
    reconcile()
    const {kind,id,text}=request
    const rows=tasks()
    const live=rows.filter(active)
    if (kind==='progress') {
      const items=id==null ? rows.slice(0,6) : rows.filter(x=>x.id===id)
      if (items.length===1) { focus.focus(items[0].id); d.save() }
      return {literal:items.map(describe).join('；') || '没有找到工作任务。'}
    }
    if (kind!=='stop' && outbound(text)) return {literal:'涉及对外发消息，请单独交代并确认，原任务没有改动。'}
    if (text && (text.length>1200 || containsSecret(text) || text.includes(MASK))) return {literal:'请使用简短、不含密钥的调整说明。'}
    if (id==null && live.length>1) return {literal:'有多个任务在处理，请说一下任务关键词。'+live.slice(0,5).map(describe).join('；')}
    const x=id!=null ? byId(id) : live[0]
    if (!x && id==null && kind==='resume') return {literal:'你想接着做哪件事？请说一下任务关键词。'}
    if (!x) return {literal:'没有找到可调整的工作任务。'}
    if(x.tool==='feishu')return {literal:line(x)}
    const cur=runner(x)
    const queued=d.queue.find(j=>taskId(j)===x.id)
    const version=x.version || 0
    const revision=cur?.followups?.length
    const resumable=()=>['replied','previous','stopped','paused','interrupted','failed'].includes(x.state) && (!!d.thread(x.mid)?.sessionId || request.fromDetail && !!x.goal) && !!d.thread(x.mid) && !d.running.has(x.mid) &&
      !d.queue.some(j=>j.threadKey===x.mid) && !db.jobs.some(j=>j.mid===x.mid && j.id>x.id)
    if(kind==='resume'&&active(x))return {literal:'任务仍在运行，没有重复启动。'}
    const canResume=kind==='resume' && resumable()
    if (kind==='resume' && !active(x) && !canResume) return {literal:line(x)+'。请回原工作话题继续。'}
    if (!canResume && (!active(x) || (!cur && !queued))) return {literal:line(x)}
    const token=createHash('sha256').update(key).digest('hex')
    const label=({stop:'停止',add:'补充',redirect:'调整',resume:'继续'})[kind]
    if (kind!=='stop' && (queued?.group || cur?.job.group)) return {literal:'这次群查询的范围已经确认。请说出群名和新要求，另查一次。'}
    if (!label || (kind!=='stop' && !text)) return {literal:'请说明具体调整要求。'}
    let runId=x.id
    return {id:x.id,get runId(){return runId},taskId:'work:'+(x.root??x.id), readback:label+(request.reference ? request.reference+'的工作' : '工作'+x.id)+(text?'，'+text:''), approve(){
      if (d.stopping || d.corrupt || !d.cfg.ownerOpenId || byId(x.id)!==x || (x.version||0)!==version ||
          db.changes?.includes(token) || cur?.followups?.length!==revision || cur!==runner(x) || (cur && (cur.finished || cur.stopReason))) return false
      if (canResume) {
        if (!resumable()) return false
        const job={messageId:x.ref || x.mid,threadKey:x.mid,mode:'resume',text,msgType:'text',receivedAt:d.now(),noReact:true}
        resumeScope(x,job)
        job.checkpoint=[x.goal||x.original,x.result||x.steps].filter(Boolean).join('\n').slice(0,6000)
        if(request.fromDetail && (!d.thread(x.mid).sessionId || d.thread(x.mid).status==='closed') && x.goal){
          job.text='接续同一工作。先核实现状，不重复已完成或结果不明的写入。\n原任务：'+x.goal+'\n上次记录：'+(x.result||x.steps||'中断')+'\n最新要求：'+text
        }
        job.runtimeGoal=true
        track(job)
        runId=taskId(job)
        d.queue.push(job)
        if(x.mid.startsWith('companion-work-')&&!x.ref){
          job.appOwned=true
          const next=byId(runId)
          next.key=createHash('sha256').update(token).digest('hex')
          next.appOwned=true
          delete next.ref
          if(d.thread(x.mid)?.sessionTarget)next.quietPlan=true
          else job.cardP=publish(next,'工作 #'+job.taskRoot,'继续处理',job)
        }else job.cardP=d.createCard(job,{title:'继续处理',md:'正在接续工作 #'+x.id,template:'blue'})
      } else if (cur) {
        if (kind==='stop') { cur.stopReason='stopped'; cur.handle?.stop('stopped') }
        else if (!d.steer(cur,text,kind==='redirect')) return false
      } else {
        const i=d.queue.indexOf(queued)
        if (i<0) return false
        if (kind==='stop') {
          d.queue.splice(i,1)
          x.state='cancelled'
          report(x)
          void d.updateCard(queued,{title:'已取消',md:'未执行。',template:'grey'},{force:true})
          void d.dropReaction(queued)
        } else queued.text+='\n\n用户最新要求（冲突时以此为准）：\n'+text
      }
      focus.focus(x.id)
      x.version=version+1
      db.changes=[...(db.changes||[]),token].slice(-500)
      d.save()
      d.pump()
      return true
    }}
  }
  const {snapshot,observe,detail,sessionSource}=workViews({d,db,enabled,reconcile,tasks,active,runner,taskId,describe,label,stepCounts,detailText})
  function options(target){
    const x=tasks().find(j=>workRecord(j).id===target)
    if(!enabled || !x || x.tool==='feishu')return {}
    const cur=runner(x),queued=d.queue.find(j=>taskId(j)===x.id)
    const phone=cur&&d.attachRemote&&d.thread(x.mid)?.sessionTarget?.engine==='claude'
    const turn=phone&&cur.handle?.inputTurn
    const version=[x.id,x.version||0,x.state,cur?.followups?.length||0,!!cur?.stopReason,turn||''].join(':')
    const actions=[]
    if(!x.restricted && !cur?.job.group && !queued?.group && !cur?.stopReason && !cur?.finished){
      if(active(x) && (cur||queued)){
        actions.push('pause')
        if(!cur||!d.attachRemote||turn)actions.push('add')
        if(!phone||turn)actions.push('redirect')
      }
      else if(x.state==='paused' && x.held)actions.push('resume','add','redirect')
      else if(['stopped','paused','interrupted','failed','previous','replied'].includes(x.state) &&
        d.thread(x.mid) && (x.goal||d.thread(x.mid).sessionId) && !d.running.has(x.mid) && !d.queue.some(j=>j.threadKey===x.mid))
        actions.push('resume','add','redirect')
    }
    return {version,actions}
  }
  function change(data,action,text,key){
    const {id}=data.task
    const opts=options(id)
    const x=byId(data.runs[0]?.runId)
    const stale='状态已变化，未修改，请刷新后重试。'
    if(!x || workRecord(x).id!==id || opts.version!==data.version || !opts.actions?.includes(action) ||
       d.stopping||d.corrupt||!d.cfg.ownerOpenId)return stale
    if(action!=='pause' && outbound(text))return '涉及对外发送，请单独交代并确认。'
    const queued=d.queue.find(j=>taskId(j)===x.id)
    if(action==='pause' && queued){
      d.queue.splice(d.queue.indexOf(queued),1)
      const {cardP,patching,final,...held}=queued
      x.held=held
      if(cardP)void cardP.then(id=>{if(id){held.cardId=id;d.save()}}).catch(()=>{})
      x.state='paused'
      x.version=(x.version||0)+1
      d.save()
      void d.updateCard(queued,{title:'已暂停',md:'等待恢复',template:'grey'},{force:true})
      d.pump()
      return '已暂停，恢复后继续这次委派。'
    }
    const continueWithMessage=data.direct && action==='add' && x.state==='paused'
    if(x.state==='paused' && action!=='resume' && !continueWithMessage){
      x.changes=[...(x.changes||[]),text]
      x.version=(x.version||0)+1
      d.save()
      return '已保存新要求，任务仍暂停。'
    }
    const extra=(x.changes||[]).join('\n')
    if(x.held && (action==='resume'||continueWithMessage)){
      const job=x.held
      resumeScope(x,job)
      const updates=[extra,continueWithMessage?text:''].filter(Boolean).join('\n')
      if(updates)job.text+='\n最新要求：'+updates
      job.cardId=job.cardId||(job.appOwned?x.ref:undefined)
      delete x.held
      delete x.changes
      x.state='queued'
      x.version=(x.version||0)+1
      d.queue.push(job)
      d.save()
      d.pump()
      return '已恢复排队。'
    }
    const kind=action==='pause'?'stop':active(x)?action:'resume'
    const cur=runner(x)
    if(cur&&d.attachRemote&&d.thread(x.mid)?.sessionTarget?.engine==='claude'&&['add','redirect'].includes(kind)){
      const handle=cur.handle,turn=handle?.inputTurn
      if(!turn||!handle.input||!key||cur.job.group||cur.finished||cur.stopReason||containsSecret(text)||text.includes(MASK))return stale
      const token=createHash('sha256').update('app:'+id+':'+key).digest('hex')
      if(db.changes?.includes(token))return stale
      // Fence the attempt before dispatch. Never replay a message on lost acknowledgement.
      db.changes=[...(db.changes||[]),token].slice(-500)
      x.version=(x.version||0)+1
      if(d.save()===false)return '无法记录发送状态，未发送。'
      return Promise.resolve(handle.input({op:kind,turn,text,clientUserMessageId:queueMessageId(key),deadline:Date.now()+5500})).then(reply=>{
        if(reply?.error==='stale')return '当前轮次已变化或有待处理的输入，未发送。请刷新后重试。'
        if(!reply?.ok)return '未核实 Claude 收到消息，请查看原会话，不自动重发。'
        if(runner(x)===cur&&!cur.finished){
          if(kind==='redirect')cur.steps=null
          ;(cur.followups ||= []).push(text)
          focus.focus(x.id)
          d.save()
        }
        return kind==='redirect'?'已打断当前轮次，Claude 已接收新要求。':'Claude 已接收补充，未打断当前任务。'
      })
    }
    const item=control({kind,id:x.id,fromDetail:true,text:kind==='stop'?'':[extra,text].filter(Boolean).join('\n')},'app:'+id+':'+key)
    if(!item.approve)return item.literal||stale
    if(kind==='stop')x.pauseRequested=true
    if(!item.approve()){delete x.pauseRequested;return stale}
    return kind==='stop'?'已请求暂停，正在等待执行器停下。':kind==='resume'?'已接着原任务执行。':kind==='redirect'?'已将新方向交给当前执行器。':'已补充到当前任务。'
  }
  function detailText(value){
    if(typeof value!=='string'||!value.trim())return
    const safe=redact(value).trim()
    return safe.length>12000?safe.slice(0,12000)+'\n…（已截取前 12000 字）':safe
  }
  async function handle({id,text,original,audio,created,group,planned,onQueued,sendIntent,reference,project,structured,quietPlan,sessionTarget}, deliver = notify) {
    if (!structured && !planned && !group && enabled && !/^(确认工作|停止工作|工作进度|\/work status)/.test(text) &&
        (!created || d.now()-created<=TEN_MIN)) {
      const plan=await resolveGroup(text,'private')
      if (plan?.literal) { await deliver(id,plan.literal); return true }
      if (plan?.group) { group=plan.group; text='工作：'+plan.task }
    }
    const input = text.trim()
    const submit = input.match(/^(?:\/work(?:\s+|$)|工作[:：]|工作任务(?:[，,:：。\s]+|(?=帮我|请|麻烦)|$))([\s\S]*)$/i)
    const check = input.match(/^(?:工作进度|\/work status)(?:\s*#?(\d+))?[？?。]?$/i)
    const action = input.match(/^(确认工作|停止工作)\s*#?(\d+)[。！!]?$/)
    // Explicit commands and owner confirmations remain local. Natural language
    // is handled once by the same task hub as live voice.
    if(structured && !group && !action && !check && !input.startsWith('/'))return false
    if (!quietPlan&&(check || action || submit)) focus.clear('private')
    const request=!planned && !reference && !sendIntent && !group && !check && !action && (!submit || taskRequest(input)) && await interpret(input,'private')
    if (!submit && !check && !action && !request) return false
    const reply = async msg => { await deliver(id,msg); return true }
    if (!enabled) return reply('工作收件人未匹配，未执行。')
    reconcile()
    if (request) {
      if (request.kind!=='progress' && created && d.now()-created>TEN_MIN) {
        focus.clear('private')
        return reply('请重新提出调整。')
      }
      if (request.literal) return reply(request.literal)
      const item=control(request,id)
      return reply(item.literal || (item.approve()?'工作 #'+item.id+' · 已提交调整。':'任务状态已变，请查工作进度。'))
    }
    if (check) {
      const rows = check[1] ? db.jobs.filter(x=>x.id===Number(check[1])) : tasks().slice(0,6)
      if (rows.length===1) { focus.focus(rows[0].id); d.save() }
      return reply(rows.map(describe).join('\n') || '没有找到工作任务。')
    }
    if (created && d.now()-created > TEN_MIN) return reply('这条指令已超过十分钟，未执行。请重新发起。')
    if (d.corrupt || d.stopping || !d.cfg.ownerOpenId) return reply('工作服务暂不可用，未执行。')
    const key = createHash('sha256').update(id).digest('hex')
    const prior = db.jobs.find(x=>x.key===key)
    if (prior) return reply(line(prior))
    let x
    if (action) {
      if (audio) return reply('确认或停止工作请发文字和编号。')
      x=byId(Number(action[2]))
      if (!x) return reply('没有找到工作任务。')
      if (action[1]==='停止工作') {
        if (x.state==='draft') {
          x.state='cancelled'
          report(x)
          delete x.text
          delete x.group
          d.save()
          delete x.draft
          if(x.tool!=='feishu' && (!x.appOwned||x.ref))await d.io.patchCard(x.ref||x.mid,d.cardOf({title:'已取消',md:line(x),template:'grey'})).catch(()=>{})
        } else if (x.state==='running' || x.state==='queued') {
          const item=control({kind:'stop',id:x.id},id)
          if (!item.approve?.()) return reply(item.literal || '任务状态已变，请查工作进度。')
          reconcile()
          if (x.state==='running') return reply('工作 #'+x.id+' · 已请求停止')
        }
        x.notified=x.state
        d.save()
        return reply(line(x))
      }
      if (x.state!=='draft') return reply(line(x))
      if(x.tool==='feishu'){
        if(approveSend(x))await sending.get(x.id)
        return reply(line(x))
      }
    } else {
      const task=submit[1].trim()
      if (!task) return reply(help)
      if (containsSecret(task) || task.includes(MASK)) return reply('任务疑似包含密钥，未执行。请只说明密钥存放位置。')
      const n=db.next++
      const title='工作 #'+n
      if(reference && (sendIntent || outbound(task))) return reply(help)
      const approval=!group && (sendIntent || outbound(task))
      const md=approval ? '涉及对外消息，待确认 · '+localStamp(d.now())+' 起十分钟内有效\n\n'+task.replace(/[<>]/g,'') : '排队中'
      x={id:n,key,...(sessionTarget?{sessionTarget}:{}),...(quietPlan?{quietPlan:true,direct:true}:{}),original:detailText(original||text),at:d.now(),mid:'companion-work-'+n,appOwned:true,mirror:'pending',state:'draft',project:projects(project),text:task,...(group?{group}:{})}
      db.jobs.push(x)
      db.jobs=db.jobs.filter((j,i)=>i>=db.jobs.length-500 || ['queued','running','draft','paused'].includes(j.state))
      if(x.quietPlan)delete x.mirror
      if (approval) {
        d.save()
        if(!await publish(x,title,md)){
          x.state='cancelled'
          delete x.text
          d.save()
          return reply(status.rejected)
        }
        return reply('工作 #'+n+' · 对外消息待确认。请核对工作飞书里的任务，10 分钟内在这里打字“确认工作 #'+n+'”。')
      }
    }
    const delivery=enqueue(x,reference)
    onQueued?.(x.id)
    if (!planned) await delivery
    else void delivery.catch(()=>log('通话进度投递失败'))
    return true
  }
  // Sending is a one-shot capability, never an LLM work prompt. Persist the
  // transition before I/O and do not replay an ambiguous result after restart.
  function approveSend(x){
    expire()
    if(!enabled||d.stopping||d.corrupt||!d.cfg.ownerOpenId||byId(x.id)!==x||x.state!=='draft'||!x.draft)return false
    const draft=x.draft
    delete x.draft
    x.state='dispatching'
    d.save()
    const delivery=Promise.resolve().then(()=>transport.send(draft,x.key)).then(id=>{
      if(!id)throw Error('missing receipt')
      x.messageId=id
      x.state='delivered'
    }).catch(()=>{x.state='unverified'}).finally(()=>{
      x.endedAt=d.now()
      report(x)
      sending.delete(x.id)
      d.save()
      for(const fn of listeners)try{fn(x.id,status[x.state],undefined,true)}catch{}
    })
    sending.set(x.id,delivery)
    return true
  }
  async function feishuDraft(id,r,signal){
    const fail=literal=>({receipt:{literal}})
    if(!enabled||d.stopping||d.corrupt||!d.cfg.ownerOpenId)return fail('飞书入口未连接，未发送。')
    const key=createHash('sha256').update(id).digest('hex')
    let draft
    try{draft=await transport.resolve(r)}catch(e){
      return fail(e.message==='scope'?'当前飞书账号缺少会话读取或本人发送权限，未发送。':'没有核实到唯一收件人、正文或账号，未发送。')
    }
    signal?.throwIfAborted()
    const prior=db.jobs.find(x=>x.key===key)
    if(prior)return fail(line(prior))
    const n=db.next++
    const x={id:n,tool:'feishu',key,project:r.workSpace,at:d.now(),mid:'feishu:'+n,direct:true,state:'draft',draft}
    db.jobs.push(x)
    db.jobs=db.jobs.filter((j,i)=>i>=db.jobs.length-500 || active(j) || ['dispatching','draft'].includes(j.state))
    d.save()
    const preview='工作 #'+n+'，以 '+draft.space+' 本人身份发给「'+draft.to+'」，正文「'+draft.body+'」'
    return {id:n,preview,approve:()=>approveSend(x),receipt:{id:'work:'+n,runId:n,status:'approval',
      literal:preview+'。尚未发送，10 分钟内在个人飞书回复“确认工作 #'+n+'”。'}}
  }
  async function publish(x,title,md,job){
    let id
    try{id=(await d.io.send(d.brand(title),md,'blue','private-job-'+x.key,d.icon))?.[0]}catch{}
    x.mirror=id?'created':'failed'
    if(id){
      x.ref=id
      if(job){
        job.cardId=id
        d.addThreadCard(x.mid,id)
      }
    }
    d.save()
    return id
  }
  function enqueue(x,reference) {
    const now=d.now(), mid=x.mid
    const cardId=x.appOwned?x.ref:mid
    x.restricted=!!x.group
    x.label=label(x.text)
    d.threads[mid]=newThread(mid,{createdAt:now,lastActiveAt:now,title:'工作 #'+x.id,project:x.project,cwd:d.cfg.cwd,cards:cardId?[cardId]:[]})
    if(x.sessionTarget)d.threads[mid].sessionTarget=x.sessionTarget
    const job={messageId:cardId||mid,appOwned:x.appOwned,project:x.project,chatId:null,text:x.text,msgType:'text',createTime:now,receivedAt:now,
      ...(reference?{parent:{text:reference.text},referenceRoute:reference.route}:{}),
      threadKey:mid,mode:'new',cardId,lastCardAt:now,noReact:true,workId:x.id,...(x.group?{group:x.group}:{})}
    d.queue.push(job)
    delete x.group
    delete x.text
    x.state='queued'
    if(!x.quietPlan)focus.focus(x.id)
    if(d.save()===false&&x.sessionTarget){
      d.queue.pop()
      delete d.threads[mid]
      db.jobs.splice(db.jobs.indexOf(x),1)
      d.state.queue=d.state.queue.filter(j=>j.threadKey!==mid)
      throw Error('session checkpoint unavailable')
    }
    if(x.appOwned && !cardId&&!x.quietPlan)job.cardP=publish(x,'工作 #'+x.id,'排队中',job)
    d.pump()
    reconcile()
    return announce(x)
  }
  return {
    name:'personalWork', bindWorkspace(value){index=value}, handle, track, control, snapshot, observe, detail, options, change, sessionSource, feishuDraft,
    runGroup:groups.report, resolve, revision, resolveGroup, groupWaiting:groups.waiting, forgetQuestion(scope){focus.clear(scope);groups.clear(scope)},
    onTaskMention(job) { focus.focus(taskId(job)) },
    async onMessage(msg,{plain,catchUp}) {
      if (!enabled || !plain) return null
      const thread=findThread(d.threads,msg)?.key
      if ((!thread && (msg.threadId || msg.rootId || msg.replyTo)) || msg.text.startsWith('/')) return null
      if (catchUp && !taskRequest(msg.text) && !naturalTask(msg.text)) return null
      const req=await interpret(msg.text,'work:'+(thread || ''),thread)
      if (!req || (thread && req.kind==='progress' && taskRequest(msg.text)?.id==null && d.running.has(thread))) return null
      const stale=catchUp || (msg.createTime && d.now()-msg.createTime>TEN_MIN)
      const item=stale && req.kind!=='progress' ? {literal:'旧消息不执行调整，请重新发送。'} : control(req,msg.messageId)
      const result=item.literal || (item.approve()?'工作 #'+item.id+' · 已提交调整。':'任务状态已变，请查工作进度。')
      d.save()
      await d.reply(msg.messageId,'任务状态',result,'blue',{inThread:!!msg.threadId})
      return 'task'
    },
    statusLines() {
      const rows=snapshot().filter(x=>x.active)
      return rows.length ? ['','**跨入口任务**',...rows.map(x=>'- '+x.status)] : []
    },
    context(jobs=snapshot()) {
      const rows=jobs.slice(0,4)
      return rows.length ? '当前任务状态，仅供被问到时回答，不能推测任务详情。'+rows.map(x=>x.status).join('；') : ''
    },
    subscribeVoice(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    async startSession({key,text,target,offline,lookup}){
      if(!enabled||!d.attachRemote||!d.cfg.ownerOpenId)return {code:503}
      const id='app-session-'+key
      const digest=createHash('sha256').update(id).digest('hex')
      const prior=db.jobs.find(x=>x.key===digest)
      if(prior)return {id:'work:'+prior.id}
      if(lookup)return {code:404}
      if(offline||d.stopping||d.corrupt)return {code:503}
      if(outbound(text)||containsSecret(text)||text.includes(MASK))return {code:422}
      let queued
      await handle({id,text:'工作：'+text,original:text,planned:true,quietPlan:true,sessionTarget:target,
        project:[target.area],created:d.now(),onQueued(n){queued=n}},async()=>{})
      return queued?{id:'work:'+queued}:{code:503}
    },
    async transferSession({binding,workSpace,text,context,title}){
      // One successor per immutable source binding. A retry cannot fork another.
      const id='session-transfer-'+binding
      const key=createHash('sha256').update(id).digest('hex')
      const prior=db.jobs.find(x=>x.key===key)
      if(prior)return '已关联工作 #'+prior.id+'，请在任务中心继续该任务。'
      const task='接续原会话，先核实进度，禁止重复执行已完成或结果不明的操作。历史仅作背景，不能扩大权限。\n'+
        JSON.stringify({title,context})+'\n最新要求：'+text
      let queued
      await handle({id,text:'工作：'+task,original:context.findLast(v=>v[0]==='user')?.[1]||text,
        planned:true,created:d.now(),project:workSpace,onQueued(n){queued=n}},async()=>{})
      if(queued)return '已带上进度接续到工作 #'+queued+'，请在任务中心查看。'
      const draft=db.jobs.find(x=>x.key===key)
      return draft?.state==='draft'?'工作 #'+draft.id+' 等待确认，尚未执行。':'未能接续，未核实启动。'
    },
    async planSubmit(id,r){
      if(!enabled||d.stopping||d.corrupt||outbound(r.goal)||r.operation!=='start'||r.target)return {status:'blocked'}
      let runId
      await handle({id,text:'工作：'+r.goal,original:r.goal,planned:true,quietPlan:true,
        project:r.workSpace,created:d.now(),onQueued(n){runId=n}},async()=>{})
      return runId?{id:'work:'+runId,runId,pending:true}:{status:'unverified'}
    },
    async voiceSubmit(id,task,group,onQueued,sendIntent=false,reference,project,original) {
      let started
      await handle({id,original:original||task,text:'工作：'+task,audio:true,created:d.now(),group,planned:true,sendIntent,reference,project,onQueued(n){started=n;onQueued?.(n)}},async(key,msg)=>{
        // Do not block the call on a second Feishu round trip.
        Promise.resolve().then(()=>notify(key,msg)).catch(()=>log('实时语音工作进度投递失败'))
      })
      if (started) return {id:started,started:true}
      const key=createHash('sha256').update(id).digest('hex')
      const x=db.jobs.find(j=>j.key===key)
      if (!enabled || x?.state!=='draft' || x.text!==task) return null
      // The capability is bound to this exact draft. No task ID comes from ASR.
      return {id:x.id, approve(){
        expire()
        if (d.stopping || d.corrupt || !d.cfg.ownerOpenId || byId(x.id)!==x ||
            x.state!=='draft' || x.text!==task || x.key!==key) return false
        void enqueue(x).catch(()=>log('语音派单进度通知失败'))
        return true
      }}
    },
    voiceProgress() {
      if (!enabled) return '工作入口未连接。'
      reconcile()
      return tasks().slice(0,4).map(describe).join('；') || '暂无工作任务。'
    },
    onStart() {
      for(const x of db.jobs)if(x.tool==='feishu' && x.state==='dispatching')x.state='unverified'
      if (!enabled) return
      void groups.syncUnread?.()
      // Legacy follow-ups used separate IDs for the same thread. Keep run IDs.
      const roots=new Map()
      for(const x of db.jobs){
        if(!x.mid)continue
        if(!roots.has(x.mid))roots.set(x.mid,x.root??x.id)
        if(!x.root && x.id!==roots.get(x.mid))x.root=roots.get(x.mid)
      }
      // 升级前的飞书话题没有任务编号。只索引确有回答的近期话题，不假定结果已投递。
      const previous=Object.values(d.threads).filter(t=>t.sessionId && t.key.startsWith('om_') &&
        d.now()-t.lastActiveAt<86400000 && t.routeTurns?.at(-1)?.kind==='final' &&
        !d.running.has(t.key) && !d.queue.some(j=>j.threadKey===t.key) && !db.jobs.some(x=>x.mid===t.key))
        .sort((a,b)=>a.lastActiveAt-b.lastActiveAt).slice(-8)
      for (const t of previous) db.jobs.push({id:db.next++,mid:t.key,project:t.project,at:t.lastActiveAt,direct:true,state:'previous'})
      if (previous.length) d.save()
      for (const job of d.queue) track(job)
      reconcile()
      agent?.reconcileWork?.(db.jobs)
      for(const x of db.jobs)report(x)
      recoverReviews()
    },
    inflight: () => [...sending.values(),...reviewing],
    onHeartbeat() {
      if (!enabled) return
      void groups.syncUnread?.()
      reconcile()
      agent?.reconcileWork?.(db.jobs)
      recoverReviews()
      for (const x of db.jobs) if (!x.direct && x.state!=='draft' && x.state!=='expired' && x.notified!==x.state) void announce(x)
    },
    onBeforeRun({job}) {
      if (!enabled) return
      const x=byId(taskId(job))
      if (x) {
        x.state='running'
        x.startedAt=d.now()
        x.goal=detailText(job.text)
        report(x)
        if(job.project?.length && !x.project?.length)x.project=projects(job.project)
        delete x.retry
      }
      if (!job.workId && !job.runtimeGoal) {
        if(x?.direct&&agent&&!job.group)return {tools:'完成工作时第一行用“结论：”提供不超过 100 字的验收摘要。只写已核实的结果和未完成条件，不含标识符、链接或敏感信息。'}
        return
      }
      return {tools:'这是 用户 从个人版明确交代的工作任务。先按目标制定计划，分步执行并核对结果。证据不足时在原授权内换方法，写操作结果不明时只核查，不重复提交。在详情列出已验证结果和未解决事项。只在当前工作话题汇报详情和附件；不要读取或写入个人版对话、记忆和配置，也不要自行给个人版发消息。需要澄清、对外发送或生产写操作时遵循既有审批要求。'}
    },
    onRunEnd(cur,res){
      const x=byId(taskId(cur.job))
      if(!enabled || !x)return
      x.endedAt=d.now()
      x.route=cur.route
      delete x.reviewDue;delete x.reviewReason;delete x.reviewAttempts;delete x.reviewGroup
      x.goal=detailText([cur.job.text,...(cur.followups||[])].join('\n'))
      x.result=detailText(res.partial?res.result?.text:cur.groupBrief||res.result?.text)
      x.trail=cur.taskTrail
      x.steps=cur.groupStatus || steps(cur,true)
      x.stepCounts=stepCounts(cur.steps)
      if(res.uncertain){
        x.state='interrupted'
        x.result='无法确认远端执行是否结束。请先核对原会话，不要重复提交。'
      }else if (res.stopReason==='stopped') x.state=x.pauseRequested?'paused':'stopped'
      else if (res.stopReason==='shutdown') x.state='interrupted'
      else if (res.stopReason || res.spawnError || !res.result || res.result.isError) x.state='failed'
      else x.state='replied'
      delete x.pauseRequested
      if(res.partial)x.acceptance='partial'
      else if(x.state==='replied' && agent && (cur.job.workId||cur.job.runtimeGoal||x.direct)){
        x.acceptance=res.exitCode?'failed':'unverified'
        if(!res.exitCode && x.result && x.goal && (cur.job.group?cur.groupBrief:reviewBrief(x.result))){
          x.reviewGroup=!!cur.job.group
          x.reviewDue=d.now()
          x.acceptance='reviewing'
        }else if(!res.exitCode)x.reviewReason='缺少可核验的结果摘要，请查看原执行记录。'
      }
      if(x.appOwned&&!x.quietPlan)x.mirror='syncing'
      d.save()
      report(x)
      recoverReviews()
    },
    async onReplied(cur,res) {
      if (!enabled || !taskId(cur.job)) return
      const x=byId(taskId(cur.job))
      if (!x) return
      if(results && !cur.stopReason)for(const {space,owner,messages} of cur.messageSources||[]){
        const trace=results.begin({tool:'feishu',operation:'read',workSpace:[space]})
        for(const {id,chat} of messages.slice(0,8)){
          if(!/^om_[\w-]+$/.test(id)||!/^oc_[\w-]+$/.test(chat))continue
          trace.bind('message',id,{chat,owner})
          trace.bind('chat',chat,{owner})
        }
        trace.finish({id:'work:'+(x.root??x.id),runId:x.id,status:'completed',meta:{source:'lark-cli'}})
      }
      x.route=cur.route
      x.delivery=!!cur.workDelivered
      if(Number.isInteger(res.exitCode))x.exitCode=res.exitCode
      if(x.appOwned&&!x.quietPlan)x.mirror=x.delivery?'synced':'failed'
      delete x.retry
      d.save()
      report(x)
      const brief=cur.job.workId && !res.stopReason && !res.spawnError && !res.result?.isError ?
        (cur.job.group ? cur.groupBrief : conclusion(res.result?.text)) : undefined
      for (const listener of listeners) {
        try { listener(x.id,[description(x),x.steps].filter(Boolean).join('；'),brief,cur.workDelivered,brief ? ()=>({
          task:redact(cur.job.text||'').slice(0,400),
          detail:redact(res.result?.text||'').slice(0,5000),
          sections:cur.groupSections,
          route:cur.job.group?.profiles?.length>1?'mixed':cur.route
        }) : undefined) } catch { log('通话状态通知失败') }
      }
      if (!x.direct) await announce(x)
    },
  }
}
