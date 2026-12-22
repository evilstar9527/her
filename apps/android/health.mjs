// Owner-installed Mac companion. Only talk to the enrolled handset using
// an already authorized ADB transport. Never grant permissions or undo a stop.
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {fileURLToPath} from 'node:url'

const home=os.homedir(), here=path.dirname(fileURLToPath(import.meta.url))
const dir=path.join(process.env.HER_HOME||path.join(home,'.her'),'voice')
const apk=path.join(dir,'Companion.apk'), file=path.join(dir,'android-health.json')
const sdk=process.env.ANDROID_HOME||path.join(home,'Library/Android/sdk')
const hash=data=>createHash('sha256').update(data).digest('hex')
const run=(cmd,...args)=>execFileSync(cmd,args,{encoding:'utf8',timeout:30000,stdio:['ignore','pipe','pipe']}).trim()
const bin=path.join(sdk,'platform-tools/adb')
let port=5037
const adb=(...args)=>run(bin,'-P',String(port),...args)
// Only local, already-running ADB servers owned by this user. Do not start
// extra servers, kill an IDE's server or change the user's shell settings.
export function serverPorts(list){
  let adbProcess=false
  const ports=new Set()
  for(const field of list.split('\n')){
    if(field.startsWith('p'))adbProcess=false
    if(field.startsWith('c'))adbProcess=field==='cadb'
    const match=field.match(/^n127\.0\.0\.1:(\d+)$/)
    if(adbProcess&&match&&+match[1]>=1024&&+match[1]<=65535)ports.add(+match[1])
  }
  return [...ports]
}
function servers(){
  let ports=[]
  try{ports=serverPorts(run('/usr/sbin/lsof','-nP','-a','-c','adb','-u',String(process.getuid()),'-iTCP','-sTCP:LISTEN','-Fpcn'))}catch{}
  return ports.length?ports:[5037]
}
export function transport(ports,list,match){
  let wireless,success=false
  for(const p of ports){
    let online
    try{online=list(p);success=true}catch{continue}
    for(const s of online){
      if(!match(s,p))continue
      if(!s.includes(':')&&!s.includes('_adb-tls-connect'))return {port:p,serial:s}
      wireless??={port:p,serial:s}
    }
  }
  if(!success)throw Error('adb unavailable')
  return wireless
}
function connected(match){
  const ports=servers()
  const current=transport(ports,p=>{port=p;return devices()},match)
  port=current?.port??ports[0]
  return current?.serial
}
const shell=(serial,cmd)=>adb('-s',serial,'shell',cmd)
function identity(serial){
  const value=shell(serial,'getprop ro.serialno')
  if(!value || value==='unknown')throw Error('no hardware identity')
  return hash(value)
}
function devices(){
  return adb('devices').split('\n').flatMap(row=>row.match(/^(\S+)\s+device$/)?.slice(1)||[])
}
export function wirelessTargets(cfg,peer,hint,services,now=Date.now()){
  if(cfg.serial.startsWith('emulator-') || !/^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}$/.test(peer))return []
  const ports=new Set()
  for(const row of services.split('\n')){
    const match=row.trim().match(/^adb-(.+)-[a-zA-Z0-9]+(?: \(\d+\))?\s+_adb-tls-connect\._tcp\.?\s+\S+:(\d{4,5})$/)
    if(match && hash(match[1])===cfg.identity)ports.add(Number(match[2]))
  }
  if(hint?.port===0 && !ports.size)return []
  if(hint && Number.isInteger(hint.at) && hint.at<=now && now-hint.at<86400000)ports.add(hint.port)
  if(!ports.size && !hint && cfg.serial.startsWith(peer+':'))ports.add(Number(cfg.serial.split(':')[1]))
  return [...ports].filter(p=>Number.isInteger(p)&&p>=1024&&p<=65535).slice(0,2).map(p=>peer+':'+p)
}
function find(cfg){
  const matches=s=>{
    if(cfg.serial.startsWith('emulator-')!==s.startsWith('emulator-'))return false
    try{return identity(s)===cfg.identity}catch{return false}
  }
  const current=connected(matches)
  if(current)return current
  const online=devices()
  let peer,hint,services=''
  try{peer=JSON.parse(fs.readFileSync(path.join(dir,'config.json'))).peer}catch{return current}
  try{hint=JSON.parse(fs.readFileSync(path.join(dir,'android-port.json')))}catch{}
  try{services=adb('mdns','services')}catch{}
  const targets=wirelessTargets(cfg,peer,hint,services)
  // Some macOS adb versions miss the new service after changing Wi-Fi.
  // Resolve the device's GUID locally, never connect to an advertised IP.
  if(!wirelessTargets(cfg,peer,{port:0},services).length && fs.existsSync(path.join(dir,'mdns','zeroconf'))){
    try{
      const ports=execFileSync('/opt/homebrew/bin/python3',[path.join(here,'discover.py'),cfg.identity],
        {encoding:'utf8',timeout:6500,env:{...process.env,PYTHONPATH:path.join(dir,'mdns')}}).trim().split(/\s+/).map(Number)
      for(const port of ports.slice(-3)){
        if(port)targets.push(...wirelessTargets(cfg,peer,{port,at:Date.now()},''))
      }
    }catch{}
  }
  for(const target of new Set(targets)){
    if(online.includes(target))continue
    try{
      adb('connect',target)
      if(devices().includes(target)){
        if(matches(target))return target
        adb('disconnect',target)
      }
    }catch{}
  }
  return undefined
}
export function decide(flags,crashed,state,now,automation=false){
  if(!Number.isInteger(flags)||flags<16||flags>31)return 'unavailable'
  if(flags&8)return 'busy'
  if((flags&7)===7)return 'healthy'
  if(automation && (flags&3)!==3)return 'ui-automation-active'
  const lost=crashed&~flags&3
  if(lost && (state.attempts||0)<2 && state.lost===lost && now-state.since>=12000 && now-state.since<120000 &&
    now-(state.repaired||0)>300000)return 'rebind'
  if(!(flags&4)&&(flags&2)){
    const delay=Math.min(900000,30000*2**Math.min(5,state.displayFailures||0))
    return now-(state.displayAttempt||0)>=delay?'display':'display-cooldown'
  }
  return lost?'checking':'needs-attention'
}
// A stable PID and guard generation must survive two repair attempts.
// Never infer that a dark screen, a revoked permission or a busy page is dead.
export function hostRecovery(cfg,host,state,now){
  if(!['missing','detached'].includes(state)||!/^\d+:[a-f0-9]{16}$/.test(host)){
    delete cfg.stranded
    return 'wait'
  }
  if(cfg.stranded?.host!==host||now-cfg.stranded.last>150000)
    cfg.stranded={host,attempts:0,last:now}
  const h=cfg.stranded
  if(h.attempts&&now-h.last<45000)return 'wait'
  h.last=now
  if(h.attempts>=2&&now-(cfg.rebuiltAt??0)>600000)return 'rebuild'
  h.attempts++
  return 'bind'
}
function save(cfg){
  fs.writeFileSync(file+'.tmp',JSON.stringify(cfg,null,2),{mode:0o600})
  fs.renameSync(file+'.tmp',file)
}
function probe(serial){
  const report=shell(serial,"am broadcast -n 'org.example.companion/.Health$Probe'")
  return Number(report.match(/result=(\d+)/)?.[1])
}
function check(cfg,repair){
  const serial=find(cfg)
  if(!serial)return 'offline'
  cfg.serial=serial
  cfg.serverPort=port
  if(shell(serial,'getprop sys.boot_completed')!=='1')return 'booting'
  const account=shell(serial,'dumpsys package org.example.companion | grep "User 0:" | head -1')
  if(!account.includes('installed=true') || !account.includes('stopped=false') || !/ enabled=[01]( |$)/.test(account))return 'disabled'
  const boot=shell(serial,'settings get global boot_count')
  if(cfg.boot!==boot){
    cfg.boot=boot
    cfg.displayFailures=cfg.displayAttempt=cfg.lost=cfg.repaired=cfg.attempts=0
  }
  const flags=probe(serial)
  const crashes=(flags&3)===3?'':shell(serial,"dumpsys accessibility | grep -E 'Crashed services:|Ui Automation[[]' | head -2")
  const crashed=(crashes.includes('org.example.companion.PowerBridge')?1:0)|(crashes.includes('org.example.companion.Food')?2:0)
  const now=Date.now(), action=decide(flags,crashed,cfg,now,crashes.includes('Ui Automation['))
  if(!repair)return action
  const lost=crashed&~flags&3
  if(cfg.lost!==lost || now-cfg.since>=120000){cfg.lost=lost;cfg.since=now}
  if(action!=='display')delete cfg.stranded
  if(action==='healthy')cfg.attempts=cfg.displayAttempt=cfg.displayFailures=0
  if(action==='rebind'){
    // Package replacement asks Android to rebind its existing services. Only
    // reinstall the exact signed build already present, never update/downgrade.
    const digest=shell(serial,'pm path org.example.companion | cut -d: -f2 | head -1 | xargs sha256sum').split(/\s/)[0]
    if(digest!==hash(fs.readFileSync(apk)) || probe(serial)!==flags)return 'deferred'
    cfg.repaired=now
    cfg.attempts=(cfg.attempts||0)+1
    save(cfg)
    adb('-s',serial,'install','-r',apk)
  }else if(action==='display'){
    const root='/data/local/tmp/companion-workspace'
    if(shell(serial,'test ! -e '+root+'/paused || echo paused'))return 'display-paused'
    if(shell(serial,'pidof companion.workspace || true')){
      // A display ID alone cannot restore the app's Messenger. The host
      // re-advertises its binder after process death. Leave sleeping displays alone.
      const display=shell(serial,`dumpsys display | grep 'DisplayDeviceInfo{"Companion-' || true`)
      if(display&&!display.includes('state ON'))return 'display-sleeping'
      if(shell(serial,'pidof companion.page || true')||probe(serial)!==flags)return 'deferred'
      const inspect=()=>shell(serial,"am broadcast -n 'org.example.companion/.Health$Probe' --ez displayProbe true")
        .match(/result=2, data="(missing|detached)"/)?.[1]
      const host=shell(serial,'cd '+root+' && echo "$(pidof companion.workspace):$(cat generation)"')
      const step=hostRecovery(cfg,host,inspect(),now)
      if(step==='bind')shell(serial,'test -e '+root+'/paused || touch '+root+'/rebind')
      if(step==='rebuild'&&inspect()&&probe(serial)===flags){
        const [pid,generation]=host.split(':')
        const result=shell(serial,`cd ${root} && test ! -e paused && test "$(cat generation)" = "${generation}" &&
          test "$(pidof companion.workspace)" = "${pid}" && ! pidof companion.page >/dev/null &&
          kill -TERM ${pid} && echo restarting || echo deferred`)
        if(result==='restarting'){
          cfg.rebuiltAt=now
          delete cfg.stranded
          return 'display-recovering'
        }
      }
      return 'display-binding'
    }
    if(shell(serial,'pidof companion.page || true')||probe(serial)!==flags)return 'deferred'
    if(shell(serial,'test ! -e '+root+'/guard.lock || (flock -n 0 <'+root+'/guard.lock || echo active)'))return 'display-recovering'
    cfg.displayAttempt=now
    cfg.displayFailures=(cfg.displayFailures||0)+1
    save(cfg)
    try{
      const answer=run('/bin/bash',path.join(here,'workspace.sh'),'ensure',serial,String(port))
      if(answer.includes('deferred'))return 'deferred'
    }catch{return 'display-start-failed'}
    const after=probe(serial)
    if(!(after&4))return 'display-unavailable'
    cfg.restoredAt=Date.now()
    cfg.displayFailures=cfg.displayAttempt=0
    return (after&7)===7?'healthy':'needs-attention'
  }
  return action
}
function main(){
  const [cmd,serial]=process.argv.slice(2)
  if(cmd==='server'){
    if(!serial||!connected(s=>s===serial))throw Error('paired device not found')
    console.log(port)
    return
  }
  if(cmd==='enroll'){
    if(!connected(s=>s===serial) || !(probe(serial)&16))throw Error('unsupported')
    save({serial,identity:identity(serial)})
    return
  }
  const cfg=JSON.parse(fs.readFileSync(file))
  let status
  try{status=check(cfg,cmd==='check')}catch{status='check-failed'}
  if(cmd==='check'){
    if(status!==cfg.status)cfg.changedAt=Date.now()
    save({...cfg,status,checkedAt:Date.now()})
  }
  console.log(status)
}
// ~/.her/app is a symlink to the deployed worktree. Node resolves the module
// URL but preserves the launchd argument, so compare canonical paths.
if(process.argv[1] && fs.existsSync(process.argv[1]) &&
    fs.realpathSync(process.argv[1])===fileURLToPath(import.meta.url))main()
