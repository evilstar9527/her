import {queueMessageId} from '../../tasks/session-adapter/flight.mjs'
// Runs on the session host. Never load a thread into another writer to
// inspect it. Only an already loaded owner may accept a live control.
export async function codexOwner(rpc,socket,threadId,change,events){
  return rpc(async({req,waitFor})=>{
    let cursor,found=false
    do{
      const page=await req('thread/loaded/list',{cursor,limit:100})
      found=page.data.includes(threadId)
      cursor=page.nextCursor
    }while(!found&&cursor)
    if(!found)return null
    const latest=async()=> (await req('thread/turns/list',{threadId,limit:1,sortDirection:'desc',itemsView:'notLoaded'})).data[0]
    const current=await latest()
    const turn=current?.status==='inProgress'?current.id:undefined
    if(!change){
      // Supplement only existing, verified local rows. Never guess the offset
      // of an item from a different page or expose native tool/analysis data.
      const missing=new Map(events?.slice(-35).filter(e=>e.role==='user'&&!e.clientId).map(e=>[e.uid,e]))
      if(missing.size){
        const page=await req('thread/items/list',{threadId,limit:35,sortDirection:'desc'}).catch(()=>null)
        for(const {item} of page?.data??[]){
          const id=item?.clientUserMessageId??item?.clientId
          if(item?.type==='userMessage'&&missing.has(item.id)&&/^[a-f0-9-]{36}$/.test(id))
            missing.get(item.id).clientId=id
        }
      }
      return {turn,latest:current?.id}
    }
    if(change.turn!==turn||change.latest!==current?.id)throw Error('stale')
    const clientUserMessageId=change.clientUserMessageId
    const input=[{type:'text',text:change.text}]
    if(turn){
      if(change.action==='add'){
        const ack=await req('turn/steer',{threadId,expectedTurnId:turn,input,clientUserMessageId})
        if(ack?.turnId!==turn)throw Error('uncertain')
        return {receipt:'原会话已收到补充。'}
      }
      if(!['pause','redirect'].includes(change.action))throw Error('stale')
      const stopped=waitFor(m=>m.method==='turn/completed'&&m.params?.threadId===threadId&&m.params.turn?.id===turn,5000)
      stopped.catch(()=>{})
      await req('turn/interrupt',{threadId,turnId:turn})
      if(change.action==='pause')return {receipt:'已向原会话请求中断。'}
      await Promise.race([stopped,new Promise(resolve=>setTimeout(resolve,700))])
      const end=await latest()
      if(end?.id!==turn||end.status!=='interrupted')return {delivery:'rejected',receipt:'未确认原轮次已中断，未发送新指令。'}
    }else if(!['resume','add'].includes(change.action))throw Error('stale')
    const started=await req('turn/start',{threadId,input,clientUserMessageId})
    if(!started?.turn?.id)throw Error('uncertain')
    return {receipt:'原会话已接收，等待执行结果。'}
  },change?10000:3000,()=>{},socket)
}

// Explicit activation is navigation only. Never resume through a second
// app-server, focus the window, type, or silently drain a parked submission.
export async function activateDesktop({sid,deadline,receiver,command,rpc,options}){
  const failed={state:'unconfirmed'}
  if(!/^[a-f0-9-]{36}$/.test(sid)||!Number.isSafeInteger(deadline)||Date.now()>=deadline)return failed
  try{
    if(receiver()==='present')return {state:'ready'}
    const app='/Applications/ChatGPT.app/Contents/MacOS/ChatGPT'
    if(!command('/bin/ps',['-axo','comm=']).split('\n').includes(app))return {state:'closed'}
    const page=await rpc(({req})=>req('thread/queue/list',{threadId:sid,limit:1}),2500,()=>{},undefined,{...options,experimental:true})
    if(!Array.isArray(page?.data)||page.data.length||page.nextCursor)return {state:'pending'}
    if(receiver()!=='missing'||Date.now()>=deadline-500)return failed
    command('/usr/bin/open',['-g','-b','com.openai.codex','codex://threads/'+sid])
    for(let i=0;i<9&&Date.now()<deadline;i++){
      await new Promise(resolve=>setTimeout(resolve,150+i*55))
      if(receiver()==='present')return {state:'ready'}
    }
  }catch{}
  return failed
}

// Queue is an explicit, separate user action. This stdio client never loads
// the target or starts a turn. The existing owner decides when to drain it.
export async function queueCodex(rpc,threadId,request,options){
  const clientUserMessageId=queueMessageId(request.key)
  return rpc(async({req})=>{
    if(Date.now()>=request.deadline)return {delivery:'rejected',reason:'timeout',receipt:'已过期，未排队。'}
    if(request.operation==='queueCheck'){
      let cursor,match
      const seen=new Set()
      do{
        const page=await req('thread/queue/list',{threadId,limit:50,cursor})
        for(const item of page.data){
          if(item.clientUserMessageId!==clientUserMessageId)continue
          if(match||!item.id||request.queueId&&item.id!==request.queueId)throw Error('ambiguous')
          match=item
        }
        cursor=page.nextCursor
        if(seen.has(cursor)||seen.size>=20)throw Error('incomplete')
        seen.add(cursor)
      }while(cursor)
      if(!match)return {state:'absent'}
      if(!request.cancel)return {state:'waiting',queueId:match.id}
      if(Date.now()>=request.deadline)throw Error('expired')
      const ack=await req('thread/queue/delete',{threadId,queuedSubmissionId:match.id})
      return {state:ack.deleted===true?'cancelled':'unknown'}
    }
    const {queuedSubmission:q}=await req('thread/queue/add',{threadId,clientUserMessageId,
      input:[{type:'text',text:request.text}]})
    if(!q?.id||q.clientUserMessageId!==clientUserMessageId)throw Error('uncertain')
    return {delivery:'queued',queueId:q.id,receipt:'已排队，等待原会话取用。'}
  },6000,()=>{},undefined,{...options,experimental:true}).catch(()=>({
    delivery:'unknown',receipt:'排队结果待核实，请查看原会话，不要重复提交。'
  }))
}
