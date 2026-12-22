// One private, disposable offset index per rollout. No message bodies on disk.
// A writer may append during a read. Publish only complete lines from our snapshot.
import {tmpdir as indexTemp} from 'node:os'
function indexedPage(file,sid,view,normalize,state){
  const fd=openPlain(file)
  try{
    const stat=fs.fstatSync(fd)
    if(!stat.isFile()||stat.nlink!==1)throw Error('unbound transcript')
    const bytes=(at,size)=>{
      const b=Buffer.allocUnsafe(size)
      if(fs.readSync(fd,b,0,size,at)!==size)throw Error('transcript changed')
      return b
    }
    const hash=b=>crypto.createHash('sha256').update(b).digest('hex')
    const fp=headFp(bytes(0,Math.min(4096,stat.size)))
    const tail=off=>hash(bytes(Math.max(0,off-4096),Math.min(4096,off)))
    const key=[stat.dev,stat.ino,sid,fp,...(state.claude?['claude2']:[])].join('/')
    const dir=path.join(indexTemp(),'her-offsets-v4-'+process.getuid())
    let cache,prior
    try{
      fs.mkdirSync(dir,{recursive:true,mode:0o700})
      const d=fs.lstatSync(dir)
      if(d.isDirectory()&&d.uid===process.getuid()&&!(d.mode&0o077)){
        cache=path.join(dir,hash(file))
        const f=fs.lstatSync(cache)
        if(f.isFile()&&f.size<8<<20){
          const p=JSON.parse(fs.readFileSync(cache,'utf8'))
          if(p.key===key&&p.size<=stat.size&&p.off<=p.size&&
            (stat.size>p.size||p.ctime===stat.ctimeMs)&&p.tail===tail(p.off))prior=p
        }
      }
    }catch{}
    const rows=prior?.rows??[]
    if(prior)state.restore(prior)
    let off=prior?.off??0
    const chunk=Buffer.allocUnsafe(256<<10)
    // Skip Codex tool payloads by prefix. Claude content may mix tools and text.
    function line(end,pos){
      const size=end-off
      if(!size)return
      const prefix=off>=pos?chunk.toString('utf8',off-pos,off-pos+Math.min(512,size)):bytes(off,Math.min(512,size)).toString()
      if(state.claude&&/^\s*\{\s*"type"\s*:\s*"(?:api-request-blob|api-request-shape|file-history-snapshot)"/.test(prefix))return
      if(!state.claude){
        if(/"item"\s*:\s*\{\s*"type"\s*:\s*"(?:Extension|CommandExecution|FileChange|Reasoning|McpToolCall|WebSearch|Plan|ContextCompaction)"/.test(prefix))return
        if(/^\s*\{\s*(?:"timestamp"\s*:\s*"[^"]*"\s*,\s*)?(?:"ordinal"\s*:\s*\d+\s*,\s*)?"type"\s*:\s*"(?!event_msg")/.test(prefix))return
        if(/"payload"\s*:\s*\{\s*"type"\s*:\s*"(?!task_started"|task_complete"|turn_aborted"|task_failed"|item_completed")/.test(prefix))return
      }
      if(size>16<<20)throw Error('oversized transcript event')
      let event
      try{event=JSON.parse(size<=512?prefix:off>=pos?chunk.toString('utf8',off-pos,end-pos):bytes(off,size).toString())}catch{return}
      if(!state.claude&&event?.type!=='event_msg')return
      for(const [ordinal,row] of normalize(event).entries()){
        if(['user','assistant','status'].includes(row.role))
          rows.push([off,size,row.role,row.phaseId,row.clientId,...(state.claude?[ordinal]:[])])
      }
    }
    for(let pos=off;pos<stat.size;){
      const n=fs.readSync(fd,chunk,0,Math.min(chunk.length,stat.size-pos),pos)
      if(!n)throw Error('transcript shortened')
      for(let i=0;i<n;){
        const nl=chunk.subarray(0,n).indexOf(10,i)
        if(nl<0)break
        line(pos+nl,pos)
        i=nl+1;off=pos+i
      }
      pos+=n
    }
    const snapshot=state.get()
    const total=rows.length,end=view.before>0?Math.min(total,view.before):total
    const before=Math.max(0,end-(view.limit||35))
    const read=([at,n,role,phaseId,clientId,ordinal])=>{
      if(at<0||n<0||at+n>=off||n>16<<20)throw Error('invalid offset')
      const event=JSON.parse(bytes(at,n).toString())
      state.reset()
      const decoded=normalize(event)
      const row=state.claude?decoded[ordinal]:decoded.find(x=>x.role===role)
      if(!row||row.role!==role)throw Error('stale transcript index')
      const phase=phaseId&&snapshot.phases[phaseId]
      return {uid:row.uid||String(at+n+1),role,text:row.text,ts:row.ts,...(clientId?{clientId}:{}),...(phaseId?{round:hash(sid+'/'+phaseId).slice(0,24)}:{}),...(phase?{phase}:{})}
    }
    const events=[]
    let budget=600000
    for(let i=end-1;i>=before;i--){
      const row=read(rows[i])
      row.text=row.text.slice(0,24000)
      budget-=Buffer.byteLength(JSON.stringify(row))
      if(budget<0)break
      events.unshift(row)
    }
    // A busy Claude turn may scroll the user's echo off the newest page.
    // Backfill only correlated identifiers and phases on background reads.
    const receipts=[]
    if(state.claude&&view.receipts){
      for(let index=end-events.length-1;index>=0&&receipts.length<64;index--){
        const [, ,role,phaseId,clientId]=rows[index]
        if(role!=='user'||!clientId||phaseId!=='channel:'+clientId)continue
        receipts.push({index,clientId,uid:phaseId,phase:snapshot.phases[phaseId],round:hash(sid+'/'+phaseId).slice(0,24)})
      }
    }
    const last=rows.findLast(x=>x[2]==='user')
    const lastUser=last&&read(last)
    const matches=view.clientId&&rows.filter(x=>x[2]==='user'&&x[4]===view.clientId)
    const receipt=matches?.length===1&&matches[0]
    const echo=receipt&&read(receipt)
    const after=fs.fstatSync(fd)
    if(after.size<stat.size||after.size===stat.size&&after.ctimeMs!==stat.ctimeMs)throw Error('transcript changed')
    if(cache&&prior?.off!==off)try{
      const tmp=cache+'.'+crypto.randomUUID()
      fs.writeFileSync(tmp,JSON.stringify({key,rows,off,tail:tail(off),size:stat.size,ctime:stat.ctimeMs,...snapshot}),{mode:0o600,flag:'wx'})
      fs.renameSync(tmp,cache)
    }catch{}
    return {sid,total,before:end-events.length,...(receipts.length?{receipts}:{}),lastUser,echo,events,lifecycle:snapshot.lifecycle,reset:true,
      cursor:{sid,fp,off,lastReply:snapshot.lastReply,src:srcName(file)}}
  }finally{fs.closeSync(fd)}
}

// Archived rollouts have no seekable offsets. Stream on demand, retaining only
// the requested window. Never write a decompressed transcript to disk.
async function archivedPage(file,sid,view,normalize,phases){
  const fd=openPlain(file)
  const input=fs.createReadStream(file,{fd,autoClose:true})
  const decoder=zlib.createZstdDecompress()
  input.on('error',e=>decoder.destroy(e))
  const events=[]
  let total=0,end=0,bytes=0,start=0,lastUser,echo,matches=0,header=false,budget=0
  let parts=[]
  const limit=Math.min(view.limit||35,100)
  function line(n){
    if(n-start>16<<20)throw Error('oversized transcript event')
    const data=parts.length===1?parts[0]:Buffer.concat(parts)
    parts=[]
    start=n+1
    if(!data.length)return
    if(!header){
      const meta=JSON.parse(data.toString())
      if(meta.type!=='session_meta'||meta.payload.id!==sid)throw Error('wrong thread')
      header=true
      return
    }
    if(!data.subarray(0,512).includes('event_msg'))return
    const event=JSON.parse(data.toString())
    if(event.type!=='event_msg')return
    for(const row of normalize(event)){
      if(!['user','assistant','status'].includes(row.role))continue
      const {role,text,ts,phaseId,clientId}=row
      const item={role,text:text.slice(0,24000),ts,uid:row.uid||String(start),phaseId,clientId}
      if(role==='user'){
        lastUser=item
        if(view.clientId&&clientId===view.clientId){echo=item;matches++}
      }
      total++
      if(view.before>0&&total>view.before)continue
      end=total
      budget+=item.text.length
      events.push(item)
      while(events.length>limit||budget>600000)budget-=events.shift().text.length
    }
  }
  try{
    for await(const chunk of input.pipe(decoder)){
      if(bytes+chunk.length>ZST_MAX)throw Error('oversized transcript')
      let i=0
      while(i<chunk.length){
        const nl=chunk.indexOf(10,i)
        if(nl<0){parts.push(chunk.subarray(i));break}
        parts.push(chunk.subarray(i,nl))
        line(bytes+nl)
        i=nl+1
      }
      bytes+=chunk.length
      if(bytes-start>16<<20)throw Error('oversized transcript event')
    }
    if(!header)throw Error('missing header')
    function decorate(row){
      if(!row)return
      const {phaseId,...data}=row
      if(phaseId){
        data.round=crypto.createHash('sha256').update(sid+'/'+phaseId).digest('hex').slice(0,24)
        data.phase=phases.get(phaseId)
      }
      return data
    }
    return {sid,total,before:end-events.length,events:events.map(decorate),lastUser:decorate(lastUser),echo:matches===1?decorate(echo):undefined}
  }finally{input.destroy();decoder.destroy()}
}
