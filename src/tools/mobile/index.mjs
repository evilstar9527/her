import {readMac} from './mac.mjs'
export {readRequest} from './mac.mjs'
export {launchApp} from './app-pages.mjs'
import {randomUUID} from 'node:crypto'
import {appKey,pageRequest,selectedPages,supports} from './app-pages.mjs'
export {screens} from './screen.mjs'
export {routes} from './routes.mjs'
export {appKey,pageRequest,selectedPages}

// The task channel lives beyond the current call. Only old clients need a
// caller-provided transport. No dialogue, audio or microphone state lives here.
export function mobileOpration(core,screen,{version=()=>6,fallback,clock=Date.now,reader=readMac}={}){
  const {plans}=core
  function send(text){
    if(version()>=6 && core.send(text))return true
    return fallback?.(text)===true
  }
  function reserve(id,plan){
    plan.runId=id
    core.invalidate()
    for(const [id,old] of plans){
      if(version()<5 || appKey(old.app)===appKey(plan.app) || old.until<clock()){
        screen.cancel(old.job?.attempt||id)
        core.untrack(id)
      }
    }
    return core.track(id,plan)
  }
  function dispatch(command,plan){
    if(reserve(command.id,plan)===false && plan.objective){
      core.untrack(command.id,'not-dispatched')
      screen.cancel(command.id)
      return false
    }
    if(plan.objective && core.pageState?.()?.locked===true && core.pause?.(command.id,'locked'))return true
    const ready=screen.navigationReady?.(command.id)
    if(ready){
      const owner=plans.get(command.id)
      ready.then(()=>{
        if(!owner || plans.get(command.id)!==owner || owner.forgotten || owner.job?.paused ||
            (owner.job && owner.job.attempt!==command.id) || owner.until<=clock())return
        if(core.pageState?.()?.locked===true){core.pause?.(command.id,'locked');return}
        transmit(command)
      })
      return true
    }
    return transmit(command)
  }
  function transmit(command){
    if(!send('screen:'+JSON.stringify(command))){
      if(core.pause?.(command.id,'offline'))return true
      screen.cancel(command.id)
      core.untrack(command.id,'not-dispatched')
      core.save()
      return false
    }
    return true
  }
  function start(plan){
    const command=screen.navigationReady?screen.start(plan,()=>core.taskHistory?.()||[]):screen.start(plan)
    return dispatch(command,{...plan,reviewTransfer:!!command.reviewTransfer || (!!command.checkout && !!command.showResult)})?command:null
  }
  function cancel(text,selection){
    core.invalidate()
    const matches=selection?[...plans].filter(([id,p])=>(!selection.runId||selection.runId===id) && selection.app && appKey(p.app)===selection.app):
      version()>=5?selectedPages(plans,text):[]
    if(selection?.app && !matches.length)return 'ambiguous'
    if(matches.length){
      for(const [id] of matches){
        const wire=plans.get(id)?.job?.attempt||id
        core.untrack(id,'stop-requested')
        screen.cancel(wire)
        send('screen:stop:'+wire)
      }
      core.save()
      return 'selected'
    }
    if(version()>=5 && plans.size>1 && !(selection?selection.all:/都|全部|所有/.test(text)))return 'ambiguous'
    for(const id of plans.keys())core.untrack(id)
    screen.cancel()
    core.save()
    send('screen:stop')
    return 'all'
  }
  // Background reads belong to the persistent core. Cancelling a call does
  // not cancel them. Replacing a task cancels both the read and its fallback.
  function lookup(req,{silent=false,diagnostic=false,onDispatch}={}){
    const {app,goal}=req
    if(req.creator){
      if(!core.online || version()<6){
        const message='需要从手机应用内核对更新，手机暂时没有连接。'
        const id=randomUUID()
        reserve(id,{app,goal,silent})
        core.event('screen-result:'+id+':'+message)
        return Promise.resolve(message)
      }
      // Handoff is a second command, issued only after the phone verifies the player.
      let player
      const plan={app,goal,semantic:req.semantic,creator:req.creator,openUpdate:req.show,
        playerReady:title=>{player=title},
        afterVerified:()=>!!player && req.show && dispatch({id:randomUUID(),app,handoff:true},
          {app,goal,uploadTitle:player})}
      return Promise.resolve(start(plan)?'我在手机应用里核对更新。':'手机暂时没有连上。')
    }
    // Offline reads must never send a private query to a public adapter.
    const phoneOnly=req.phoneOnly || !supports(app,'publicRead') ||
      req.semantic && (req.semantic.routine==='music' || /收藏|私信|联系人|消息|订单|历史记录/.test(goal))
    if(phoneOnly){
      if(!core.online || version()<6 || !start({...req,query:req.topic??req.query,readOnly:true,silent,diagnostic}))
        return Promise.resolve('需要手机连接后才能读取。')
      onDispatch?.()
      return Promise.resolve('我在手机独立屏上查。')
    }
    function onMac(failure){
      const id=randomUUID(),abort=new AbortController()
      reserve(id,{app,goal,abort,silent:!failure && silent,diagnostic})
      const task=plans.get(id)
      return core.watch((async()=>{
        const value=await reader(req,{signal:abort.signal}).catch(()=>null)
        if(plans.get(id)!==task || abort.signal.aborted)return '查询已停止。'
        if(task.forgotten){core.untrack(id);core.save();return '已停止。'}
        if(value)task.publicRead={source:value.source,ids:value.items.map(x=>x.id||null)}
        const summary=value?.summary || failure || (app+'暂时没读到公开结果。')
        core.event('screen-result:'+id+':'+summary)
        return summary
      })())
    }
    if(core.online && version()>=6){
      const plan={...req,readOnly:true,query:req.topic??req.query,diagnostic}
      const cmd=screen.start(plan)
      // Only an explicit unavailable receipt can trigger a read on the Mac.
      // Never race the phone or retry a cancelled action on another device.
      if(dispatch(cmd,{...plan,onUnavailable:onMac})){
        onDispatch?.()
        return Promise.resolve('我在手机独立屏上查。')
      }
    }
    return onMac()
  }
  function handoff(named,previous,index,show=true,diagnostic=false){
    const apps=new Set([...plans.values()].filter(p=>!p.orphan && p.until>clock() && p.app!=='手机自检').map(p=>p.app))
    if(!named && apps.size>1)return '想接管哪个应用？'
    const app=named || [...apps][0] || previous?.app || core.recent?.()?.app || ''
    if(app && appKey(app)==='微信' && !diagnostic){
      const pending=[...plans.values()].find(p=>p.app==='微信' && !p.orphan && p.until>clock() && p.wechatTarget)
      if(pending){
        if(pending.wechatTarget.viewOnly)return '正在核对聊天页面。'
        if(!pending.wechatTarget.lookup){
          pending.requestedAt=clock()
          pending.afterSent=()=>viewTransfer(pending.wechatTarget.body,false,pending.wechatTarget.to,pending.taskId,false,false,pending.runId)
          return '发送完成后我会打开对应聊天。'
        }
      }
      const target=core.chatTarget?.()
      if(target)return viewTransfer(target.body,false,target.to)?undefined:'手机暂时没有连上。'
      if(previous?.sent || core.pageState?.()?.pages.some(p=>p.app==='微信' && p.page==='分享页'))
        return '未能核对刚才的聊天，保留当前页面。'
    }
    if(core.pageState?.()?.pages.some(p=>p.app===app && p.display==='主屏'))return app+'已经在主屏。'
    if(previous?.publicRead && appKey(previous.app)===appKey(app) && !apps.has(app)){
      const ids=previous.publicRead.ids
      if(index==null && ids.length>1)return '想在主屏打开第几条？'
      const itemId=ids[index??0]
      if(!itemId)return '这条没有可直接打开的链接。'
      if(!core.online || !dispatch({id:randomUUID(),app,itemId,showResult:show,openOnly:true},{app,goal:'打开已选内容并接管'}))return '手机暂时没有连上。'
      return
    }
    if(version()<5)screen.cancel()
    if(!dispatch({id:randomUUID(),handoff:true,app},{app,goal:'接管独立屏',handoff:true,diagnostic}))return '手机暂时没有连上。'
  }
  function viewTransfer(body,diagnostic=false,to='文件传输助手',taskId,verifyOnly=false,recover=false,previousRun){
    if(!core.online || typeof body!=='string' || !body.trim() || body.length>100)return false
    const app='微信',viewChat={to,body,...(verifyOnly?{verifyOnly:true}:{})}
    const command={id:randomUUID(),app,viewChat,operation:'chat.open'}
    return dispatch(command,
      {app,taskId,previousRun,sentPreviously:!!previousRun,goal:'查看刚发出的消息',handoff:!verifyOnly,diagnostic,
       resumeRead:recover && verifyOnly?()=>viewTransfer(body,false,to,taskId,true,false,command.id):undefined,
       wechatTarget:{...viewChat,viewOnly:true}})
  }
  function wechat(message,{diagnostic=false,trial=false,testBody,allowCurrent=false}={}){
    const app='微信',target=message.send || message.lookup
    const plan={app,taskId:message.taskId,wechatTarget:target,goal:message.lookup?'查找微信联系人':'按语音指令发送微信',
      diagnostic,...(trial?{trial}:{}),check:diagnostic}
    if(diagnostic && testBody && target.to==='文件传输助手' && target.body===testBody){
      plan.wechatTarget=undefined
      plan.testBody=testBody
    }
    if(message.send && message.show===true){
      // A receipt can outlive the voice call. Never send the body again.
      plan.afterSent=()=>viewTransfer(target.body,diagnostic,target.to,plan.taskId,false,false,plan.runId)
    }
    if(message.send && !diagnostic && !plan.afterSent){
      // A confirmed share may leave a picker on top. Resolve the chat on
      // that same display, without replaying the original write.
      plan.afterShare=main=>viewTransfer(target.body,false,target.to,plan.taskId,!main,true,plan.runId)
    }
    const command={id:randomUUID(),app,wechat:target,operation:message.lookup?'contacts.search':'messages.send'}
    if(message.main===true && !message.background && (!diagnostic || message.lookup && !message.send))
      command.mainWeChat=true
    if(allowCurrent && message.send && !diagnostic && !message.background)command.allowCurrentWeChat=true
    plan.callbackId=message.callbackId
    plan.onReceipt=message.onReceipt
    const sent=dispatch(command,plan)
    if(sent)message.dispatched?.()
    return sent
  }
  return {dispatch,start,cancel,handoff,lookup,wechat,viewTransfer,directory:screen.index}
}

export function choiceIndex(text){
  if(!/主屏|接管|切过来|打开/.test(text))return
  const m=/^(?:(?:帮我|请|把|打开|我要|看|接管|切到|选|刚才|的|在主屏|主屏上|让我)+)?第([一二三123])(?:个|条|篇|个视频|个笔记)(?:切到主屏|让我接管|切过来|打开|吧)?[。！! ]*$/.exec(text)
  if(m)return '一二三123'.indexOf(m[1])%3
}
