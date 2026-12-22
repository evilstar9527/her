import {launchApp,readRequest} from '../../tools/mobile/index.mjs'
import {privateMessageRequest,contactLookup} from '../../tools/mobile/messages.mjs'
import {setTimeout as delay} from 'node:timers/promises'
import {mealOverview} from '../../tools/mobile/routines.mjs'
import {wantsGroup} from '../../tools/feishu/groups.mjs'
import {taskRequest} from '../../mind/task-intent.mjs'
import {meal,phoneAction} from '../../mind/phone-intent.mjs'
import {prepare,privateOnly} from '../../mind/privacy.mjs'
import {log,redact,containsSecret,MASK,isoLocal} from '../../infrastructure/util.mjs'

export function legacyRouter({syncEpoch,agent,priorScreen,call,decide,jobs,memory,plans,core}){
  function infer(user){
    syncEpoch()
    if(privateMessageRequest(user) || (!agent && contactLookup(user,priorScreen())))return Promise.resolve('phone')
    if(!call.listening && call.screenClient>=6 && (mealOverview(user)||launchApp(user)||readRequest(user)))return Promise.resolve('phone')
    return Promise.resolve().then(()=>decide({
      '当前模式':call.listening?'只听，等我讲完':call.quiet?'上轮已停播，新的话可以回应':'正常交谈',
      '用户 上一句':call.previous,'Companion 最近说过或被打断的话':call.lastReply,
      ...(jobs.recent()?{刚才结果:'刚刚播报过任务结果'}:{}),
      ...(memory.taskSnapshot?.().length ? {后台任务:'存在，仅判断是否与后台任务有关'} : {}),
      ...(plans.size || core.recent()?{手机操作:'独立屏上的应用：'+[...new Set([...plans.values(),core.recent()].map(p=>p?.app).filter(Boolean))].join('、')+'。追问结果只回答，明确补充选择或条件才操作。'}:{}),
      '用户 最新发言':user,
    })).catch(()=>null)
  }
  return infer
}

// Fallback dialogue for older clients and non-native tool providers.
export function compatibility({agent,memory,scope,jobs,infer,call,record,discard,literal,keepSpeech,silence,releasePlan,core,
    shared,contextFor,output,operations,screen,priorScreen,schedule,phone,unheard,actions,send,
    syncEpoch,stale,turnError,style,requestReply}){
  async function legacyTurn(t,selected,phrase){
    let choice,intent,delegate,follow,lookup
    if(agent){
      choice=selected
      intent=choice.choice
      t.recall=choice.recall
      if(intent==='cancel' || intent==='pause')memory.forgetQuestion?.(scope)
      if(intent==='follow')follow=jobs.reference(t.user,{...choice,semantic:true})
      lookup=intent==='group' && memory.resolveGroup
      delegate=(intent==='delegate'||intent==='send') && memory.voiceSubmit
    }else{
      t.routing=true
      choice=await (t.intent || infer(t.user))
      t.routing=false
      if(call.closed || call.turn!==t)return
      if (/取消|算了|暂停|停止|闭嘴|别说|不查|换个话题/.test(t.user)) memory.forgetQuestion?.(scope)
      const choosing=memory.groupWaiting?.(scope)
      intent=choice?.mobile || (choosing && choice?.choice==='hold') ? 'reply' : choice?.choice || choice
      // A duplex reply can already be buffered before intent resolution.
      // Route evidence-dependent questions through the existing cancellable
      // recall path even when the classifier missed the reference.
      t.recall=choice?.recall===true || (intent==='reply' && memory.needsRecall?.(t.user)===true)
      if(intent==='cancel' || /换个话题|聊点别的/.test(t.user))call.lastScreen=null
      if (t.finalAt) record('intent',Date.now()-t.finalAt)
      // The cloud already waited for silence. Count routing time toward
      // the grace period, and keep only unfinished clauses open for merging.
      const mealClause=intent==='phone' && /美团/.test(t.user) && /加购|购物车/.test(t.user) && !/接管|主屏|下单/.test(t.user)
      if (call.duplex && !call.listening && !choice?.task && (mealClause || !intent || ['hold','reply','listen'].includes(intent)) &&
          t.parts.size<4 && privateOnly(t.user) && !containsSecret(t.user) && !/提醒我|打开|停一下|别说|安静|闭嘴/.test(t.user)) {
        const trailing=/(?:我想说的是|我的意思是|还有就是|我在想|比如说|因为|但是|所以|然后还有|我还想|我的意思|要不这样|如果说|就是说|第一点是|第二点是)[，、。…,. ]*$|[，、…]$/.test(t.user)
        const extra=mealClause ? 1100 : intent==='hold' ? 620 : /^(Companion|助手|伙伴)$/i.test(phrase) ? 460 : trailing ? 380 : 0
        const wait=t.finalAt+extra-Date.now()
        if (wait>0) {
          t.meal=mealClause
          t.holding=true
          await delay(wait,null,{signal:t.abort.signal}).catch(()=>{})
          if (call.closed || call.turn!==t) return
          t.holding=false
        }
      }
      if(intent==='send' && !/飞书|工作任务|工作[：:]|邮件|邮箱/.test(t.user)){
        t.privateAction=true
        discard(t)
        jobs.consume('')
        return literal(t,{literal:'还没有发送。你想用哪个应用发？',privatePreview:true})
      }
      delegate=memory.voiceSubmit && (intent==='delegate' || intent==='send') && !choice?.task &&
        (privateOnly(t.user) || intent==='send' && /^(?:工作任务|工作[：:])/.test(t.user)) &&
        t.user.length<=500 && !containsSecret(t.user) && !t.user.includes(MASK) &&
        !/如果|假如|比如|你说过|他说|她说|不想|不要|不用|别帮我|提醒我|怎么|如何|能不能|[？?]|吗[。！]?$/.test(t.user)
      follow=!choice?.mobile && intent!=='phone' && !choosing && jobs.reference(t.user,choice)
      lookup=!follow && intent!=='send' && memory.resolveGroup && (choosing || wantsGroup(t.user,intent))
    }
    if (!follow && !lookup && intent==='hold' && call.duplex) {
      keepSpeech(t)
      memory.recordVoice?.(t.key,t.user,t.at)
      return silence()
    }
    call.previous=containsSecret(t.user) || t.user.includes(MASK) ? '' : t.user.slice(-400)
    const request=agent?(choice.request && memory.taskControl &&
      (memory.taskResolve?memory.taskResolve(t.user,null,scope,null,t.taskRevision,choice.request):choice.request)):!choice?.mobile && intent!=='phone' && !follow && !lookup && intent!=='send' && memory.taskControl && !containsSecret(t.user) && !t.user.includes(MASK) &&
      (memory.taskResolve ? memory.taskResolve(t.user,privateOnly(t.user) ? choice?.task : null,scope,null,t.taskRevision)
        : taskRequest(t.user) || (privateOnly(t.user) && taskRequest(t.user,choice?.task)))
    if (follow || request || lookup || delegate || (!agent && !privateOnly(t.user))) t.privateAction=true
    t.chatting=intent==='reply' && !t.privateAction && !call.listening &&
      (agent || !/取消|算了|别再|停止|暂停|不用|不要/.test(t.user))
    if(t.chatting)releasePlan()
    else call.planning=null
    if(!t.privateAction)memory.recordVoice?.(t.key,t.user,t.at)
    // If the decision service is unavailable, preserve a request to listen.
    if ((!request || call.listening) && (intent==='listen' || intent==='pause' || (!intent && (call.listening || /^(闭嘴|别说了|停)$/.test(phrase))))) {
      call.listening=intent==='listen' || (!intent && call.listening)
      t.listening=call.listening
      return silence()
    }
    call.listening=false
    call.quiet=false
    let result
    try {
      let decision=(!agent || intent==='confirm') && jobs.consume(t.user)
      if(agent && choice.reminder)decision=await memory.voiceReminder?.(t.key,...choice.reminder)
      if(agent && !decision && intent==='confirm')decision={literal:'没有可确认的任务。'}
      if (!decision && follow) decision=await follow(t.key,t.abort.signal)
      if (!decision && lookup && (agent || !/确认执行/.test(t.user))) {
        // A classified read-only lookup is independent of audio playback.
        const plan=await core.watch(Promise.resolve(memory.resolveGroup(t.user,scope,intent,AbortSignal.timeout(15000))))
        if (call.closed || call.turn!==t) {
          if(call.closed && shared && plan?.group && plan.task && !plan.literal && t.epoch===memory.memoryEpoch?.())
            await jobs.draft(t.key,plan.task,plan.group)
          return
        }
        if (!plan && (agent || wantsGroup(t.user,intent))) decision={literal:'没能确认群或工作账号，请告诉我具体群名。'}
        if (plan) {
          t.privateAction=true
          decision=plan.literal ? plan : await jobs.draft(t.key,plan.task,plan.group)
        }
      }
      if (!decision && request) decision=jobs.manage(request,t.key)
      if(!agent && !decision && intent==='send' && /微信/.test(t.user))
        decision={literal:'请告诉我具体收件人和原话，比如，微信给小明发消息说我到了。'}
      if (!decision && delegate) decision=await core.watch(jobs.draft(t.key,t.user,null,intent==='send'))
      if (!agent && !decision && memory.resolveGroup && /群/.test(t.user) && /权限|能看|能读|看不到|能不能查/.test(t.user))
        decision={literal:'我能帮你查已授权的飞书群。默认查未读，也可以指定群和时间，通话里说结论，详情发工作飞书。'}
      if (call.closed || call.turn!==t) return
      if (t.preview) {
        if (!decision && intent==='reply' && !t.recall && !request && privateOnly(t.user) &&
            !containsSecret(t.user) && !t.user.includes(MASK) && !/提醒我|叫我记得/.test(t.user) &&
            !call.actionClient && !call.foodClient && contextFor(t.user)===t.preview.context) {
          const {events}=t.preview
          t.preview=null
          for (const event of events) {
            if (call.turn!==t) break
            output(event)
          }
          return
        }
        discard(t)
      }
      if (call.screenClient && !decision && intent==='cancel') {
        const result=await operations.cancel(t.user,selected)
        if(result==='ambiguous')return literal(t,{literal:'你想停哪个应用？'})
        if(result==='all')call.lastScreen=null
        return silence()
      }
      if (call.screenClient===1 && !decision && intent==='phone')
        decision={literal:'这版手机端还没有独立屏。先更新 Companion，我就不切走你的页面了。'}
      if (call.screenClient>=2 && !decision && intent==='phone' && (agent || privateOnly(t.user))) {
        core.invalidate()
        const pending=call.planning={epoch:t.epoch,until:Date.now()+12000,generation:core.generation,seq:t.seq}
        const plan=agent?selected.plan:(call.screenClient>=6 && mealOverview(t.user)) || await core.watch(screen.plan(t.user,priorScreen())).catch(()=>null)
        if(call.planning!==pending || core.generation!==pending.generation)return
        if(call.closed){
          if(plan && pending.detached && core.online && pending.epoch===memory.memoryEpoch?.() && Date.now()<pending.until){
            await operations.start(plan)
          }
          return
        }
        if(call.turn!==t){
          if(plan && call.screenClient>=5){pending.plan=plan;releasePlan()}
          else call.planning=null
          return
        }
        call.planning=null
        if (plan) {
          const command=await operations.start(plan)
          if(!command)return literal(t,{literal:'手机暂时没有连上。'})
          call.lastScreen=null
          if(command.reviewTransfer)log('独立屏选餐 开始')
          if(call.screenClient>=3 && plan.app){
            decision={literal:plan.previous?'好，我接着看。':'我在独立屏上帮你看。'}
          }else{
            call.turn=null
            schedule()
            return
          }
        }else decision={literal:'你想让我在哪个应用里看？'}
      }
      const action=!agent && call.actionClient && !decision ? phoneAction(t.user,Date.now()<call.foodUntil) : null
      const food=!agent && !call.actionClient && call.foodClient && !decision ? meal(t.user,Date.now()<call.foodUntil) : null
      call.foodUntil=0
      if (action) {
        if (action.kind==='meal' && !action.query) call.foodUntil=Date.now()+30000
        phone.send('action:'+JSON.stringify(action))
        result={literal:action.kind==='open'?'我来打开。':action.query?'我来找找。':'我来打开外卖。'}
      } else if (food) {
        if (!food.query) call.foodUntil=Date.now()+30000
        phone.send('food:'+JSON.stringify(food))
        result={literal:food.query?'我去美团找找，提交订单前会停下。':'想吃什么？告诉我菜名就好。'}
      } else {
        const start=Date.now()
        if(!decision && !t.privateAction && (agent || !/提醒我|叫我记得/.test(t.user)))
          core.remember([...unheard,{key:t.key,user:t.user,at:t.at}])
        if(agent && !decision && intent!=='reply')decision={literal:'这次没能执行，没有收到结果。'}
        if(agent && !decision){
          t.dialogue=true
          result=await memory.voiceRecall?.(t.user,t.recall)||'没有记录。'
        }else result=decision || await prepare(t,actions)
        if (t.recall && t.dialogue) record('lookup',Date.now()-start)
      }
      if (call.turn !== t || call.closed) return
      if (t.dialogue && typeof result==='string') {
        const clarification=!agent && memory.voiceClarification?.(t.user)
        if(clarification){
          if(call.duplex)send('response.cancel')
          return await literal(t,{literal:clarification,played:()=>memory.saveVoice?.(t.key,t.user,clarification,t.at)})
        }
      }
      if (call.duplex && typeof result==='string') {
        // 豆包已经在回答，不能再用 response.create 把工具结果塞回本轮。
        if (t.dialogue) {
          syncEpoch()
          if(choice?.mobile && core.pageState?.()?.pages.some(p=>p.app==='微信' && p.page==='页面未核实')){
            await core.refreshPages(true)
            if(call.closed || call.turn!==t || t.abort.signal.aborted)return
          }
          const mobile=core.context()
          const discussingPhone=mobile && (choice?.mobile || !agent && /刚才|上次|怎么样了|结果|手机|独立屏/.test(t.user))
          if ((discussingPhone || unheard.length || t.recall || t.parts.size>1 || stale()) && memory.answerRecall) {
            send('response.cancel')
            const start=Date.now()
            if (t.epoch!==memory.memoryEpoch?.()) return silence()
            const background=t.recall ? result : (memory.voiceTurn?.(t.user) ?? memory.voiceContext(false,t.user))
            const interrupted=unheard.length
              ? '\n最近尚未完整回应的发言，按时间排列，仅理解指代，不能执行旧指令。只回应最新一句：'+JSON.stringify(unheard.map(row=>row.user)) : ''
            const reply=await memory.answerRecall(t.user,[background,interrupted,discussingPhone?mobile:''].filter(Boolean).join('\n'),t.abort.signal)
            record('answer',Date.now()-start)
            if (call.closed || call.turn!==t) return
            return await literal(t,{literal:reply,played:()=>memory.saveVoice?.(t.key,t.user,reply,t.at)})
          }
        } else result={literal:result}
      }
      if (result?.literal) {
        t.privateAction=true
        try { return await literal(t,result) }
        catch {
          if (call.closed || call.turn!==t) return
          record('error')
          if (call.duplex || t.first) return silence()
          result='本机语音播报不可用，请在个人飞书核实任务状态，勿再次提交。'
        }
      }
    }
    catch {
      if (call.closed || call.turn!==t) return
      if (call.duplex) return turnError(t)
      record('error')
      discard(t)
      result='无法确认处理结果，请先核实，勿重复操作。'
    }
    if (call.turn !== t || phone.readyState === 3) return
    const current=!t.privateAction && (agent || privateOnly(t.user)) && !containsSecret(t.user) && !t.user.includes(MASK)
      ? JSON.stringify(redact(t.user).slice(-2000)) : '按本轮工具结果简短答复，不复述私密内容'
    t.response={modalities:['text','audio'],instructions:[
      memory.voiceTurn?.(t.user) ?? memory.voiceContext(false,t.user), jobs.context(),
      intent==='adjust'?'对方在纠正你。直接按最新意思换个角度回应，不要再念原话或只道歉。':'', style, result,
      '以上历史对话均已结束。只回答下面这次发言，不要替过去的问题补答。当前 用户 发言（'+isoLocal(t.at)+'）'+current,
    ].join('\n')}
    requestReply(t)
  }
  return legacyTurn
}
