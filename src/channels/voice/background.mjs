// Submitted operations belong to the daemon. A call owns only its opportunity
// to announce a receipt. Closing the call never aborts the underlying I/O.
export function backgroundChannel({watch,record,current,canNotify,notify,version}){
  const pending=new Set()
  async function dispatch(turn,operation,ack,{waitMs=40}={}){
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
