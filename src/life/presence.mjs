import {macLabel} from './activity.mjs'
import path from 'node:path'
import {STATE_DIR} from '../infrastructure/config.mjs'
import {readJSON,writeFileAtomic} from '../infrastructure/util.mjs'
import {execFile} from 'node:child_process'
import {loadGateState} from './initiative/state.mjs'

const file=path.join(STATE_DIR,'private','quiet.json')
export const deferCare=now=>readJSON(file,{}).until>now
export function presence(gateFile,active,publish=false,activity) {
  function update() {
    if (!publish) return
    try {
      const now=Date.now()
      writeFileAtomic(file,JSON.stringify({until:view(now).quiet?now+160000:0}),0o600)
    } catch {}
  }
  let route,macUntil=0,calendar,next=0
  function sample(now) {
    if (now<next) return
    next=now+90000
    calendar=loadGateState(gateFile).watermarks?.calendar
    update()
    const busy=calendar && now>=calendar.at && now-calendar.at<1200000 &&
      calendar.busy?.some(([start,end])=>start<=now && now<end)
    if(busy)activity?.record('日历','日程时段',now)
    if (process.platform!=='darwin') return
    execFile('/usr/sbin/ioreg',['-r','-c','IOHIDSystem','-d','1'],{timeout:1500},(err,out)=>{
      if (err) return
      const idle=Number(out.match(/"HIDIdleTime"\s*=\s*(\d+)/)?.[1])/1e6
      if (Number.isFinite(idle)) macUntil=now+150000-idle
      update()
      if(publish && activity?.enabled() && idle>=0 && idle<90000){
        execFile('/usr/bin/osascript',['-l','JavaScript','-e',
          'ObjC.import("AppKit"); $.NSWorkspace.sharedWorkspace.frontmostApplication.bundleIdentifier.js'],
          {timeout:1800},(err,id)=>{
            if(!err)try{activity.record('Mac',macLabel(id.trim()),now)}catch{}
          })
      }
    })
  }
  function view(now) {
    const meeting=calendar && now>=calendar.at && now-calendar.at<1200000 &&
      calendar.busy?.some(([start,end])=>start-120000<=now && now<end)
    const working=active()
    const mac=now<macUntil
    const signals=[route && (route==='headset'?'手机通话中，使用耳机':'手机通话中'),
      mac && 'Mac 近期有操作',meeting && '日历有临近日程或正在日程时段',working && '后台有任务运行'].filter(Boolean)
    return {signals,quiet:!!(route || meeting || (mac && working))}
  }
  return {sample,view,route:value=>{route=value;update()}}
}
