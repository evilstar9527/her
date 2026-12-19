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
const adb=(...args)=>run(path.join(sdk,'platform-tools/adb'),...args)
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
  if(!ports.size && cfg.serial.startsWith(peer+':'))ports.add(Number(cfg.serial.split(':')[1]))
  return [...ports].filter(p=>Number.isInteger(p)&&p>=1024&&p<=65535).slice(0,2).map(p=>peer+':'+p)
}
function find(cfg){
  const matches=s=>{
    if(cfg.serial.startsWith('emulator-')!==s.startsWith('emulator-'))return false
    try{return identity(s)===cfg.identity}catch{return false}
  }
  const online=devices(), current=online.find(matches)
  if(current?.startsWith('emulator-') || current?.includes(':'))return current
  let peer,hint,services=''
  try{peer=JSON.parse(fs.readFileSync(path.join(dir,'config.json'))).peer}catch{return current}
  try{hint=JSON.parse(fs.readFileSync(path.join(dir,'android-port.json')))}catch{}
  if(!current || hint?.port){
    try{services=adb('mdns','services')}catch{}
    const targets=wirelessTargets(cfg,peer,hint,services)
    // Some macOS adb versions miss the new service after changing Wi-Fi.
    // Resolve the device's GUID locally, never connect to an advertised IP.
    if(!current && !wirelessTargets(cfg,peer,{port:0},services).length && fs.existsSync(path.join(dir,'mdns','zeroconf'))){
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
          if(matches(target))return current||target
          adb('disconnect',target)
        }
      }catch{}
    }
  }
  return current
}
export function decide(flags,crashed,state,now,automation=false){
  if(!Number.isInteger(flags)||flags<16||flags>31)return 'unavailable'
  if(flags&8)return 'busy'
  if((flags&7)===7)return 'healthy'
  if(automation && (flags&3)!==3)return 'ui-automation-active'
  const lost=crashed&~flags&3
  if(lost && (state.attempts||0)<2 && state.lost===lost && now-state.since>=12000 && now-state.since<120000 &&
    now-(state.repaired||0)>300000)return 'rebind'
  if(!(flags&4) && now-(state.displayAttempt||0)>90000)return 'display'
  return lost?'checking':'needs-attention'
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
  if(shell(serial,'getprop sys.boot_completed')!=='1')return 'booting'
  const account=shell(serial,'dumpsys package org.example.companion | grep "User 0:" | head -1')
  if(!account.includes('installed=true') || !account.includes('stopped=false') || !/ enabled=[01]( |$)/.test(account))return 'disabled'
  const boot=shell(serial,'settings get global boot_count')
  if(cfg.boot!==boot){
    cfg.boot=boot
    cfg.displayAttempt=cfg.lost=cfg.repaired=cfg.attempts=0
  }
  const flags=probe(serial)
  const crashes=(flags&3)===3?'':shell(serial,"dumpsys accessibility | grep -E 'Crashed services:|Ui Automation[[]' | head -2")
  const crashed=(crashes.includes('org.example.companion.PowerBridge')?1:0)|(crashes.includes('org.example.companion.Food')?2:0)
  const now=Date.now(), action=decide(flags,crashed,cfg,now,crashes.includes('Ui Automation['))
  if(!repair)return action
  const lost=crashed&~flags&3
  if(cfg.lost!==lost || now-cfg.since>=120000){cfg.lost=lost;cfg.since=now}
  if(action==='healthy')cfg.attempts=0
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
    // Do not tear down an existing workspace just because its screen is asleep.
    if(shell(serial,'pidof companion.workspace || true')){
      const line=shell(serial,`dumpsys display | grep 'DisplayDeviceInfo{"Companion-' || true`)
      if(line){
        if(!line.includes('state ON'))return 'display-sleeping'
        const name=line.match(/"((?:Companion-)[a-f0-9]{16})"/)?.[1]
        const id=shell(serial,'cat /data/local/tmp/companion-workspace/status').match(/^display=([1-9][0-9]*)$/)?.[1]
        if(!name || !id)return 'needs-attention'
        shell(serial,`am broadcast -n 'org.example.companion/.PhoneActions$BindDisplay' --ei display ${id} --es name ${name}`)
        return probe(serial)&4?'display':'needs-attention'
      }
    }
    cfg.displayAttempt=now
    save(cfg)
    run('/bin/bash',path.join(here,'workspace.sh'),'start',serial)
    if(!(probe(serial)&4))return 'display-unavailable'
  }
  return action
}
function main(){
  const [cmd,serial]=process.argv.slice(2)
  if(cmd==='enroll'){
    if(!devices().includes(serial) || !(probe(serial)&16))throw Error('unsupported')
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
