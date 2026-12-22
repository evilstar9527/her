// Submitted operations belong to the daemon. A call owns only its opportunity
// to announce a receipt. Closing the call never aborts the underlying I/O.
export function backgroundChannel({watch,record,current,canNotify,notify,version}){
  const pending=new Set()
  async function dispatch(turn,operation,ack,{waitMs=15}={}){
    const generation=version()
    turn.thinking=false
    turn.privateAction=true
    // Tool I/O already captured the original signal. Interrupts from now on
    // only cancel the response, even during the fast receipt window.
    turn.abort=new AbortController()
    const result=watch(Promise.resolve(operation).catch(()=>{
      record('error')
      return {literal:'没能核实任务状态，请先查进度。'}
    }))
    pending.add(result)
    result.then(()=>pending.delete(result))
    let timer
    const fast=await Promise.race([result,new Promise(resolve=>{
      timer=setTimeout(resolve,waitMs,null)
    })])
    clearTimeout(timer)
    if(fast&&current(turn)&&!turn.abort.signal.aborted)return fast
    record('voiceBackground')
    void result.then(receipt=>{
      if(generation!==version()||!canNotify(turn)||!receipt?.literal)return
      if(receipt.id&&receipt.status==='accepted'&&!receipt.played)return
      notify({replyTo:turn.seq,requestAt:turn.finalAt,literal:receipt.literal,played:receipt.played,
        privatePreview:true,epoch:turn.epoch,approvalTurn:receipt.status==='approval'&&receipt.played?turn.seq:undefined})
    }).catch(()=>record('error'))
    return {literal:ack}
  }
  return {dispatch,get size(){return pending.size}}
}

// A receipt can claim the floor only in a gap. Recheck admission after
// waiting, since microphone activity and memory edits race delivery.
export function feedbackQueue({call,phone,cloud,memory,play}){
  const notices=[]
  const idle=()=>phone.connected!==false&&call.ready&&!cloud.refreshing&&!call.closed&&
    !call.quiet&&!call.listening&&!call.muted&&!call.turn
  function enqueue(event){
    if(call.closed)return
    notices.push({epoch:memory.memoryEpoch?.(),...event})
    schedule()
  }
  function schedule(){
    if(!idle()||call.timer||!notices.length)return
    const next=notices[0]
    const gap=call.lastWasNotice?950:600
    const elapsed=Date.now()-(call.floorReleased||0)
    const delay=next.replyTo===call.seq?0:Math.max(0,gap-elapsed)
    const turn=call.seq
    call.timer=setTimeout(async()=>{
      call.timer=null
      if(!idle())return
      if(turn!==call.seq){schedule();return}
      while(notices.length&&notices[0].epoch!==memory.memoryEpoch?.())notices.shift()
      const next=notices[0]
      if(!next)return
      const stale=next.approvalTurn!=null&&(!call.headset||next.approvalTurn!==call.seq)
      const t=call.turn={seq:++call.seq,started:true,notice:true,requestAt:next.requestAt,epoch:next.epoch}
      try{await play(t,stale?{literal:'工作草稿需要确认，请在个人飞书核对。'}:next)}
      catch{
        if(call.turn===t){
          phone.send('clear')
          notices.shift()
          call.turn=null
          schedule()
        }
      }
    },delay)
  }
  return {notices,enqueue,schedule}
}
