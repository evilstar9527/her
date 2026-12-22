import {sharedTool} from '../../tasks/contract.mjs'
import {appKey} from '../../tools/mobile/index.mjs'
import {currentWechatEnabled} from '../../tools/mobile/messages.mjs'
import {randomUUID} from 'node:crypto'

// A submitted operation outlives its opportunity to speak on this connection.
export function delegation({think,call,discard,dispatchInBackground,camera,memory,literal,plans,dispatch,record,operations,
    syncEpoch,schedule}){
  async function delegateTurn(t,selected,execute){
    if(think && selected?.camera){
      call.quiet=call.listening=false
      discard(t)
      const receipt=await dispatchInBackground(t,camera.look(selected.camera,t.user,t.epoch,selected.seconds),selected.camera==='save'?'正在保存。':'我看看。',{waitMs:0})
      if(call.closed || call.turn!==t || t.abort.signal.aborted || t.epoch!==memory.memoryEpoch?.())return
      return literal(t,receipt)
    }
    if(selected?.executions){
      const batch=selected
      if(batch.executions.some(x=>x.tool==='selfCheck')){
        if(!call.selfCheckClient||call.screenClient<6)return literal(t,{literal:'手机还不支持并行自检，暂未派发。'})
        batch.adapters.selfCheck=()=>{
          if([...plans.values()].some(p=>p.app==='手机自检'&&!p.orphan&&p.until>Date.now()))
            return {status:'blocked',literal:'已有自检在进行。'}
          const id=randomUUID(),taskId='mobile:'+id
          if(!dispatch({id,selfCheck:true},{app:'手机自检',goal:'检查锁屏状态与电量',selfCheck:true,taskId}))
            return {status:'blocked',literal:'手机目前未连接。'}
          return {pending:true,taskId,runId:id,deadline:plans.get(id)?.until,literal:'已启动，等待手机回执。'}
        }
      }
      t.parallel=true
      if(t.finalAt)record('parallelPlan',Date.now()-t.finalAt)
      const apps=batch.executions.filter(x=>x.tool==='mobile'||x.tool==='compose')
      if(apps.length>1&&call.screenClient<5 || batch.adapters.compose&&!call.inboxClient)
        return literal(t,{literal:'手机还不能接收这组操作，暂未派发。'})
      t.privateAction=true
      call.quiet=call.listening=false
      call.planning=null
      discard(t)
      const operation=execute.parallel(batch.executions,{adapters:batch.adapters,onPrepared:async message=>{
        if([...plans.values()].some(p=>p.until>Date.now() && appKey(p.app)==='微信'))
          return {literal:'微信正在执行另一件事，未发送。'}
        const dispatched=await operations.wechat(message,{allowCurrent:!message.background&&currentWechatEnabled()})
        return {literal:dispatched?'已交给手机，等待发送回执。':'没有派发到手机。'}
      }})
      const receipt=await dispatchInBackground(t,operation,'我分开处理。')
      if(!call.closed&&call.turn===t&&!t.abort.signal.aborted&&t.epoch===memory.memoryEpoch?.())return literal(t,receipt)
      return
    }
    if(selected?.execution){
      const {execution,adapter}=selected
      const direct=sharedTool(execution.tool)||execution.tool==='confirm'
      if(direct){
        t.privateAction=true
        call.quiet=call.listening=false
        call.planning=null
        discard(t)
      }
      try{
        const operation=execute(execution,{adapters:{[execution.tool]:adapter}})
        const delegated=operation?.then && direct && execution.tool!=='memory'
        selected=delegated?await dispatchInBackground(t,operation,'我来处理。'):await operation
        if(execution.tool==='memory' && selected?.changed){syncEpoch();t.epoch=call.epoch}
      }catch{
        record('error')
        selected={literal:'没能核实任务状态，请先查进度。'}
      }
      if(call.closed || call.turn!==t || t.abort.signal.aborted || t.epoch!==memory.memoryEpoch?.())return
      if(direct || !selected?.choice && selected?.literal && !selected?.stage){
        if(selected?.pending){
          if(execution.tool==='plan'&&selected.literal)return literal(t,selected)
          call.turn=null;schedule();return
        }
        return literal(t,selected||{literal:'没有收到任务回执。'})
      }
    }
    return {selected}
  }
  return delegateTurn
}
