import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {join} from 'node:path'
import {HOME} from '../infrastructure/config.mjs'
import {log} from '../infrastructure/util.mjs'

const run=promisify(execFile)
const bin=join(HOME,'.local/bin/herdr-core')
async function read(args,timeout){
  const {stdout}=await run(bin,[...args,'--json'],{timeout,maxBuffer:8<<20})
  return JSON.parse(stdout)
}

// Share simultaneous reads. No writes, terminal contents or control credentials
// are cached. A stale list is for display only, never for resolving a command.
export function herdrRegistry({load=read,now=Date.now,warn=log}={}){
  const pending=new Map()
  let last,at
  function once(args,project){
    const key=args.join(' ')
    if(!pending.has(key)){
      const request=(async()=>{
        const start=now()
        for(const timeout of [4000,5500]){
          try{return project(await load(args,timeout))}
          catch(e){
            warn('Herdr '+args[0]+' '+(e.killed?'timeout':e.code||'invalid')+' '+(now()-start)+'ms')
            if(timeout===5500)throw e
          }
        }
      })().finally(()=>pending.delete(key))
      pending.set(key,request)
    }
    return pending.get(key)
  }
  function fresh(){
    return once(['ls'],result=>{
      if(!Array.isArray(result.terminals))throw Error('invalid list')
      last=result.terminals
      at=now()
      return last
    })
  }
  async function list(){
    if(last&&now()-at<2000)return last
    const next=fresh()
    if(!last||now()-at>90000)return next
    let timer
    try{
      return await Promise.race([next,new Promise(resolve=>{
        timer=setTimeout(()=>resolve(null),1200)
      })])||stale()
    }catch{return stale()}finally{clearTimeout(timer)}
  }
  function stale(){return last.map(x=>({...x,stale:true,status:'unknown'}))}
  function get(address){
    return once(['get',address],x=>{
      if(x.address!==address)throw Error('unbound pane')
      return {address,state:x.state,title:x.title,name:x.name,status:x.status,
        foreground:{pid:x.foreground?.pid},created_ms:x.created_ms,turn:x.turn}
    })
  }
  return {fresh,list,get}
}
export const registry=herdrRegistry()
