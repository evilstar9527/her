// Run on demand only. No shell dispatch, transcript reads or terminal input.
import {execFileSync} from 'node:child_process'
import {lstatSync,readFileSync,readdirSync} from 'node:fs'
import {join} from 'node:path'
const home=process.env.HOME
const core=join(home,'.local/bin/herdr-core')
const run=(bin,...args)=>execFileSync(bin,args,{encoding:'utf8',timeout:5000,stdio:['ignore','pipe','ignore'],maxBuffer:8<<20})
const check=(bin)=>{
  try{return run(bin,'--version').match(/\b\d+\.\d+\.\d+\b/)?.[0]??null}catch{return null}
}
const version=check('claude'),herdr=check(core)
let terminals,live=0,registered=0
try{
  const list=JSON.parse(run(core,'ls','--json')).terminals
  if(Array.isArray(list))terminals=list.length
}catch{}
const registry=join(home,'.claude/sessions'),dir=join(home,'.her-claude')
try{
  for(const name of readdirSync(registry)){
    if(!/^\d+\.json$/.test(name))continue
    try{
      const data=JSON.parse(readFileSync(join(registry,name),'utf8'))
      if(data.pid!==parseInt(name)||!data.startedAt||!['idle','busy','working'].includes(data.status))continue
      process.kill(data.pid,0)
      live++
      const folder=lstatSync(dir),socket=lstatSync(join(dir,data.pid+'.sock'))
      if(folder.isDirectory()&&!(folder.mode&0o077)&&folder.uid===process.getuid()&&socket.uid===folder.uid&&socket.isSocket())registered++
    }catch{}
  }
}catch{}
const launcher=(()=>{try{return readFileSync(join(home,'.local/bin/her-claude'),'utf8').includes('server:her-companion')}catch{return false}})()
console.log(JSON.stringify({version,herdr,terminals,launcher,live,registered,
  compatibility:!version||!herdr||terminals==null||!launcher?'unavailable':
    ['2.1.354','2.1.348','2.1.353'].includes(version)&&herdr==='0.1.23'?'tested':'recheck'}))
