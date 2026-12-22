// Allowlist only connection information. A cached report never authorizes an action.
export function capabilities(packet,at){
  const {display,actions,power,inbox,protocol,displayState,binder,valid}=packet
  if(![display,actions,power,inbox].every(v=>typeof v==='boolean'))return
  const known=protocol===2&&['ready','sleeping','detached','missing','reboot','unconfigured'].includes(displayState)&&display===(displayState==='ready')
  return {at,display,actions,power,inbox,
    ...(Number.isSafeInteger(packet.backlog)&&packet.backlog>=0?{backlog:packet.backlog}:{}),...(known?{protocol,displayState}:{}),
    ...(known&&typeof binder==='boolean'&&typeof valid==='boolean'?{binder,valid}:{})}
}
export function androidStatus(clock=Date.now){
  let seen,latest
  return {
    observe(packet){
      if(typeof packet?.online!=='boolean')return
      seen=clock()
      const valid=packet.online&&Number.isFinite(packet.at)&&packet.at<=seen&&seen-packet.at<=135000
      latest={online:packet.online,...(valid?capabilities(packet,packet.at):{})}
    },
    snapshot(){
      const now=clock()
      if(!latest||now-seen>11000)return {state:'unknown'}
      if(!latest.online)return {state:'offline'}
      if(!latest.at||now-latest.at>135000)return {state:'connected'}
      return {...latest,state:latest.displayState??(latest.display?'ready':'connected')}
    }
  }
}
