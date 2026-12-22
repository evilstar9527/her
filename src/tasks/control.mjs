// Controls are chosen from the inspected run's capabilities. An unavailable
// append never escalates to an interrupt, including on legacy transports.
export function workControl(operation,actions,{busy=false,desktop=false}={}){
  if(!Array.isArray(actions))return
  const queue=desktop&&actions.includes('queue')
  const action=operation==='update'?queue?'queue':'add':
    operation==='resume'&&!busy?queue?'queue':'resume':
    operation==='pause'||operation==='stop'?actions.includes('pause')?'pause':'stop':
    operation==='redirect'&&busy?'redirect':undefined
  return action&&actions.includes(action)?action:undefined
}
export function followupControl(intent){
  if(!intent||!['progress','runtime','redirect','add','stop'].includes(intent.choice))return null
  const score=intent.probabilities?.[intent.choice]
  if(['stop','redirect'].includes(intent.choice)&&(!Number.isFinite(score)||score<0.97))return 'clarify'
  return intent.choice
}
