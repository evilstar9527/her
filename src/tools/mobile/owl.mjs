import {localInference} from '../../infrastructure/models/gateway.mjs'
// On-demand local GUI-Owl. A private Unix socket avoids shared TCP ports.
// The parent owns the helper over IPC; loss of the worker ends inference.
import {fork,spawn} from 'node:child_process'
import {existsSync,mkdtempSync} from 'node:fs'
import {join} from 'node:path'
import {homedir} from 'node:os'
import http from 'node:http'
import {setTimeout as sleep} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'

export function localVision({ground=false}={}){
  let helper,socket
  return (prompt,data,image)=>localInference(ground,async signal=>{
    if(!helper?.connected){
      const dir=join(homedir(),'.cache/companion-gui')
      const weights=join(dir,ground?'AutoGLM-Phone-9B-Q4_K_M.gguf':'GUI-Owl-1.5-4B-Instruct.Q4_K_M.gguf')
      const projector=join(dir,ground?'mmproj-AutoGLM-Phone-9B-Q8_0.gguf':'GUI-Owl-1.5-4B-Instruct.mmproj-Q8_0.gguf')
      if(process.env.HER_OFFLINE==='1'||!existsSync(weights)||!existsSync(projector))return
      socket=join(mkdtempSync('/tmp/companion-owl-'),'model.sock')
      helper=fork(new URL(import.meta.url),[socket,weights,projector],{
        stdio:['ignore','ignore','ignore','ipc'],env:{PATH:process.env.PATH,HOME:homedir()}})
      helper.on('error',()=>{})
    }
    const request=(path,body)=>new Promise((resolve,reject)=>{
      const req=http.request({socketPath:socket,path,method:body?'POST':'GET',signal,
        headers:{'Content-Type':'application/json'}},res=>{
        let buf=''
        res.setEncoding('utf8')
        res.on('error',reject)
        res.on('data',chunk=>{buf+=chunk})
        res.on('end',()=>res.statusCode===200?resolve(buf):reject(Error('owl unavailable')))
      })
      req.on('error',reject)
      req.end(body)
    })
    while(helper.connected && !signal.aborted){
      if(await request('/health').catch(()=>null))break
      await sleep(120)
    }
    if(signal.aborted || !helper.connected)return
    const body={model:ground?'local':'gui-owl',temperature:0,max_tokens:160,chat_template_kwargs:{enable_thinking:false},
      response_format:{type:'json_object'},messages:[{role:'system',content:prompt},
        {role:'user',content:[{type:'image_url',image_url:{url:'data:image/jpeg;base64,'+image}},
          {type:'text',text:ground?data:JSON.stringify(data)}]}]}
    const reply=JSON.parse(await request('/v1/chat/completions',JSON.stringify(body)))
    const out=JSON.parse(reply.choices[0].message.content)
    if(ground){
      if([out?.x,out?.y].every(v=>Number.isInteger(v) && v>0 && v<1000))return {x:out.x,y:out.y}
      return
    }
    if(['point','stop','done'].includes(out?.op))return out
  })
}
if(process.argv[1]===fileURLToPath(import.meta.url) && process.send){
  const [socket,model,projector]=process.argv.slice(2)
  const server=spawn(existsSync('/opt/homebrew/bin/llama-server')?'/opt/homebrew/bin/llama-server':'llama-server',
    ['-m',model,'--mmproj',projector,'--host',socket,'-c','8192','-np','1','--no-warmup','--no-webui','--log-disable'],{stdio:'ignore'})
  server.once('error',()=>process.exit(1))
  server.once('exit',()=>process.exit())
  process.once('disconnect',()=>server.kill())
}
