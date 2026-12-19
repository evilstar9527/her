import fs from 'node:fs'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {localDate,log} from '../../infrastructure/util.mjs'

// In addition to the Tailscale peer check, pin the first Android installation.
export async function serveHistory(req,res,memory,dir){
  const send=(code,body={})=>res.writeHead(code,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'}).end(JSON.stringify(body))
  const key=req.headers['x-companion-history']
  if(req.headers.origin || req.headers['x-companion-client']!=='android' || !/^[a-f0-9]{64}$/.test(key||''))return send(403)
  const day=req.url.match(/^\/history\?day=(\d{4}-\d\d-\d\d)$/)?.[1]
  const detail=req.url.startsWith('/tasks?id=') && req.url.length<=512?new URLSearchParams(req.url.slice(7)).get('id'):null
  const tasks=req.url==='/tasks'||!!detail
  if(tasks && req.method!=='GET' && !(detail&&req.method==='POST'))return send(405)
  const speech=req.url==='/tasks/speech'&&req.method==='POST'
  const life=req.url==='/life'
  if(!speech && !life && !tasks && (!day || !Number.isFinite(Date.parse(day)) || localDate(day)!==day))return send(400)
  try{
    const hash=createHash('sha256').update(key).digest('hex')
    const file=path.join(dir,'history-client.sha256')
    if(req.method==='POST' && !fs.existsSync(file))return send(403)
    if(!fs.existsSync(file))fs.writeFileSync(file,hash,{flag:'wx',mode:0o600})
    if(fs.readFileSync(file,'utf8')!==hash)return send(403)
    if(speech){
      if(req.headers['content-type']!=='audio/wav')return send(415)
      const parts=[]
      let n=0
      for await(const chunk of req){
        n+=chunk.length
        if(n>2000000)return send(413)
        parts.push(chunk)
      }
      return send(200,{text:await memory.transcribe(Buffer.concat(parts))})
    }
    if(req.method==='POST'){
      if(!/^application\/json(?:;|$)/i.test(req.headers['content-type']||''))return send(415)
      const chunks=[]
      let size=0
      for await(const chunk of req){
        size+=chunk.length
        if(size>4096)return send(413)
        chunks.push(chunk)
      }
      let body
      try{body=JSON.parse(Buffer.concat(chunks).toString())}catch{return send(400)}
      if(detail){
        const result=await memory.taskSend(detail,body)
        return send(result.code,result.data)
      }
      if(!life)return send(405)
      if(body?.action==='localSearch'){
        const q=body.query
        if(typeof q!=='string'||!q.trim()||q.length>200)return send(400)
        return send(200,{search:true,rows:await memory.localRecall(q.trim())})
      }
      const code=memory.editNote(body)
      if(code!==200)return send(code)
    }
    if(detail){
      const data=await memory.taskDetail(detail,Number(new URLSearchParams(req.url.slice(7)).get("before")))
      return data?.task?send(200,data):send(data?.unavailable?503:404)
    }
    if(tasks){
      const board=await memory.taskOverview()
      log('任务中心 '+JSON.stringify({tasks:board.tasks.counts,sessions:board.sessions?.counts,unavailable:board.unavailable}))
      return send(200,board)
    }
    if(!life)return send(200,await memory.history(day))
    const data=memory.lifeView()
    if(req.headers['x-companion-view']==='home')return send(200,{home:data.home})
    if(memory.quality)data.rows.push({group:'通话质量',text:memory.quality()})
    send(200,data)
  }catch{send(500)}
}
