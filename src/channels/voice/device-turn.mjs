import path from 'node:path'
import {STATE_DIR} from '../../infrastructure/config.mjs'
import {readFolo,wantsFolo} from '../../tools/reading/folo.mjs'
import {claimCheck} from '../../tools/mobile/parallel-check.mjs'
import {appKey,pageRequest,readRequest,choiceIndex} from '../../tools/mobile/index.mjs'
import {currentWechatEnabled,notificationFilter,privateMessageRequest,contactLookup} from '../../tools/mobile/messages.mjs'
import {privateOnly} from '../../mind/privacy.mjs'
import {randomUUID} from 'node:crypto'
import {log,containsSecret} from '../../infrastructure/util.mjs'

const dir=path.join(STATE_DIR,'voice')
export function wantsHandoff(text,active=false){
  if(active && /^(?:现在|好了|行了|可以了)?[，, ]*(?:我来(?:吧|接管|操作)|让我接管|交给我吧|切到主屏|把页面切过来)[吧。！! ]*$/i.test(text.trim()))return true
  return /^(?:(?:companion|助手)[，, ]*)?(?:请|帮我|请帮我)?(?:把|将)?(?:独立屏|副屏)(?:上的页面|的页面|上的应用)?(?:切(?:换)?到主屏|移到主屏|切过来|交给我)(?:吧|一下)?[。！!]*$|^(?:让我|我要)接管(?:独立屏|副屏)[。！!]*$/i.test(text.trim())
}

// Translate device capabilities and compatibility requests into executor calls.
export function deviceActions({agent,call,discard,jobs,wechat,plans,dispatch,literal,screen,silence,schedule,
    send,operations,record,priorScreen,legacy,memory,phone,think,legacyTurn}){
  async function deviceTurn(t,selected,phrase,page){
    if(agent && !['reply','listen','hold'].includes(selected.choice)){
      t.privateAction=true
      call.quiet=call.listening=false
    }
    if(call.selfCheckClient && (agent?selected.choice==='selfCheck':/^(?:助手|companion)?(?:请|帮我)?(?:开始|启动)(?:手机|后台)(?:自检|自测|自我检查)(?:吧)?$/.test(phrase))){
      t.privateAction=true
      discard(t)
      jobs.consume('')
      wechat.clear()
      call.listening=call.quiet=false
      const already=[...plans.values()].some(p=>p.app==='手机自检' && !p.orphan && p.until>Date.now())
      if(!already)await dispatch({id:randomUUID(),selfCheck:true},{app:'手机自检',goal:'后台检查锁屏状态与电量'})
      return literal(t,{literal:already?'已经在自检了。':'已开始自检，至少需要四十五秒。可以挂断了。'})
    }
    const check=!operations.remote && !agent && call.screenClient>=5 && call.inboxClient && !plans.size && claimCheck(dir,phrase)
    if(check){
      call.planning=null
      t.privateAction=true
      discard(t)
      jobs.consume('')
      wechat.clear()
      call.listening=call.quiet=false
      call.lastScreen=null
      const command=screen.start(check.meal)
      if(!command.reviewTransfer || !command.cart || !command.checkout){
        screen.cancel(command.id)
        return silence()
      }
      log('独立屏并行测试 开始')
      dispatch(command,{...check.meal,reviewTransfer:true,check:true})
      dispatch({id:randomUUID(),app:'微信',wechat:check.wechat},{app:'微信',goal:'文件传输助手测试',check:true})
      call.turn=null
      schedule()
      return
    }
    if(selected?.handoff && call.screenClient<4)return literal(t,{literal:'手机独立屏没有连接。'})
    if(selected?.handoff || (!agent && call.screenClient>=4 && !call.listening && privateOnly(t.user) && !containsSecret(t.user) && !privateMessageRequest(t.user))){
      const index=agent?selected.handoff.index:page?.publicRead?choiceIndex(t.user):undefined
      const named=!agent && call.screenClient>=5 && pageRequest(t.user)
      const target=selected?.handoff || (named || wantsHandoff(t.user,!!(plans.size||page)) || index!=null ? {app:named||''}:null)
      if(target){
        call.planning=null
        t.privateAction=true
        discard(t)
        jobs.consume('')
        wechat.clear()
        if(call.duplex)send('response.cancel')
        const question=target.question || await operations.handoff(target.app,page,index,!!agent || index==null || /主屏|接管|切过来/.test(t.user))
        record(question?'handoffBlocked':'handoffDispatched')
        if(question)return literal(t,{literal:question})
        call.lastScreen=null
        call.turn=null
        schedule()
        return
      }
    }
    const filter=agent?selected.filter??null:call.inboxClient?notificationFilter(t.user):null
    if(agent && !call.inboxClient && (filter!==null || selected.send || selected.lookup))
      return literal(t,{literal:'手机消息通道没有连接，没有执行。'})
    const lookupContact=!agent && call.inboxClient && !call.listening && contactLookup(t.user,priorScreen())
    const wechatMessage=agent ? (!selected.choice && filter===null?selected:null) : call.inboxClient && !lookupContact ? legacy.consume(t.user):null
    const personalMessage=!agent && privateMessageRequest(t.user)
    if(agent?selected.choice==='folo':!personalMessage && !wechatMessage && !lookupContact && wantsFolo(t.user) && privateOnly(t.user) && !containsSecret(t.user)){
      t.privateAction=true
      discard(t)
      jobs.consume('')
      if(call.duplex)send('response.cancel')
      const reply=await readFolo(t.user,t.abort.signal,undefined,selected?.feed)
      if(call.closed || call.turn!==t || t.epoch!==memory.memoryEpoch?.())return
      return literal(t,{literal:reply,played:()=>memory.saveVoice?.(t.key,t.user,reply,t.at)})
    }
    if(lookupContact || filter!==null)wechat.clear()
    const message=wechatMessage || (lookupContact?{lookup:lookupContact,stage:'wechatLookup'}:
      personalMessage && filter===null ? {stage:'wechatUnresolved',literal:
        /为啥|为什么|怎么.*飞书/.test(t.user)?'微信消息不该转去飞书。这句话没有派给工作任务。':
        '没有发送。请说一下微信联系人和要发的内容。'}:null)
    if(message || filter!==null){
      call.planning=null
      t.privateAction=true
      discard(t)
      jobs.consume('')
      call.listening=call.quiet=false
      if(message)record(message.stage||(message.send?'wechatConfirmed':'wechatNoSend'))
      if(message && ((!message.send && !message.lookup) || (call.screenClient<5 && plans.size) || [...plans.values()].some(p=>p.until>Date.now() && appKey(p.app)==='微信'))){
        try{
          return await literal(t,(message.send||message.lookup)?{literal:'手机上还有任务进行中，这条微信没有发。'}:{...message,privatePreview:true})
        }catch{
          if(!call.closed && call.turn===t)silence()
          return
        }
      }
      if(message?.send || message?.lookup){
        call.lastScreen=null
        if(!await operations.wechat(message,{allowCurrent:!!agent && !!message.send && !message.background && currentWechatEnabled()}))
          return literal(t,{literal:'手机任务通道没有连上，这条微信没有发。'})
        record(message.lookup?'wechatLookupDispatched':'wechatDispatched')
      }else{
        call.inboxId=randomUUID()
        phone.send('inbox:'+call.inboxId+':'+filter)
      }
      if(think && (message?.send || message?.lookup))return literal(t,{literal:'好。'})
      call.turn=null
      schedule()
      return
    }
    const query=agent?(selected.plan?.creator || selected.plan?.readOnly && !selected.plan.semantic?.permission?.showResult
      ?{...selected.plan,topic:selected.plan.query}:null):!call.listening && call.screenClient>=6 && privateOnly(t.user) && readRequest(t.user)
    if(query){
      call.planning=null
      t.privateAction=true
      discard(t)
      jobs.consume('')
      if(call.duplex)send('response.cancel')
      call.lastScreen=null
      let dispatched=false
      const lookup=operations.lookup(query,{onDispatch:()=>{dispatched=true;record('phoneReadDispatched')}}).catch(()=>record('error'))
      if(operations.remote)await lookup
      if(think && dispatched)return literal(t,{literal:query.topic?'已把搜索任务发给手机了。':'我让手机去查了。'})
      call.turn=null
      schedule()
      return
    }
    return legacyTurn(t,selected,phrase)
  }
  return deviceTurn
}
