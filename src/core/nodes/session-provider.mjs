export function bounded(page){
  if(!page?.events?.length)return page
  let available=600000
  const events=[]
  for(const row of page.events.slice().reverse()){
    const event={...row,text:row.text.slice(0,24000)}
    available-=Buffer.byteLength(JSON.stringify(event))
    if(available<0)break
    events.unshift(event)
  }
  return {...page,events,before:page.before+page.events.length-events.length}
}

// Transport acknowledgement only. A receipt never proves goal completion.
export function deliveryOutcome(value){
  if(value?.delivery==='rejected'||value?.delivery==='cancelled')return 'rejected'
  if(value?.delivery!=null)return ['queued','sent','consumed'].includes(value.delivery)?'ok':'unknown'
  const text=typeof value==='string'?value:value?.receipt
  return value?.accepted===true||typeof text==='string'&&text.trim()?'ok':'unknown'
}

export function submission(value){
  const outcome=deliveryOutcome(value)
  if(outcome==='unknown')return {...value,delivery:'unknown',
    receipt:value?.delivery==='unknown'&&value.receipt||'送达待核实，请先查看原会话，不要重复发送。'}
  return typeof value==='string'?{delivery:'sent',receipt:value}:{...value,delivery:value.delivery??'sent'}
}

// One control contract for live streams. Never manufacture permissions.
export function sessionCapabilities(stream){
  const actions=new Set(stream?.stale||stream?.unavailable||stream?.missing?[]:stream?.controls)
  const queue=actions.has('queue')&&(!stream?.consumer||stream.consumer==='present')
  const readable=!!stream&&!stream.stale&&!stream.unavailable&&!stream.missing
  const add=actions.has('add')&&!stream.consumer&&!queue&&!(stream.channel==='claude-channel'&&stream.claudeConsumer==='missing')
  const execution=!readable?'offline':queue?stream.busy?'queued':'ready':add?
    stream.access==='resume'?'resume':'ready':stream.activatable?'activate':'readOnly'
  return {readable,execution,append:queue?'queue':add?'add':null,
    interrupt:actions.has('redirect'),stop:actions.has('pause'),
    native:queue||stream?.channel==='claude-channel',consumer:stream?.consumer}
}
