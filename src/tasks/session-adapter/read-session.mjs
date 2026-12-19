// Runs next to the transcript on the Mac or Ubuntu. All parameters originate
// from the owner-only registry. No raw JSONL, shell screen or reasoning is sent.
export function readSession({kind,pid,sid,file,cursor}){
  delete process.env.SESSION_MIRROR
  const home=process.env.HOME
  if(pid){
    const record=JSON.parse(fs.readFileSync(path.join(home,'.claude','sessions',pid+'.json'),'utf8'))
    if(record.pid!==pid)throw Error('stale pane')
    sid=record.sessionId
  }
  if(!/^[a-f0-9-]{32,40}$/i.test(sid))throw Error('invalid session')
  const claude=kind==='claude'
  if(claude)file=findClaudeTranscript(sid)
  else if(!file){
    const sql="SELECT rollout_path FROM threads WHERE id='"+sid+"'"
    file=execFileSync('/usr/bin/sqlite3',['-readonly',path.join(home,'.codex/state_5.sqlite'),sql],{encoding:'utf8'}).trim()
  }
  if(!file)return {sid,events:[],missing:true}
  if(!fs.existsSync(file)&&fs.existsSync(file+'.zst'))file+='.zst'
  const root=path.join(home,claude?'.claude/projects':'.codex/sessions')+'/'
  if(!fs.realpathSync(file).startsWith(root)||!file.includes('.jsonl'))throw Error('unbound transcript')
  if(!claude){
    const fd=openPlain(file)
    let header
    try{
      const b=Buffer.alloc(1<<20)
      header=file.endsWith('.zst')?readZst(file,1<<20):b.subarray(0,fs.readSync(fd,b,0,b.length,0))
    }finally{fs.closeSync(fd)}
    const meta=JSON.parse(header.toString('utf8',0,header.indexOf(10)))
    if(meta.type!=='session_meta'||meta.payload.id!==sid)throw Error('wrong thread')
  }
  const t=new Tail(file)
  if(cursor?.sid===sid)t.seek(cursor.off,cursor.fp)
  const reset=!t.off
  const {evts}=readTail(t,e=>{
    try{return claude?claudeEvents(e):codexEvents(e,()=>false)}catch{return []}
  })
  if(t.error)throw Error('transcript unavailable')
  return {sid,reset,cursor:{sid,...t.at()},events:evts.filter(e=>e.role==='user'||e.role==='assistant').map(({uid,role,ts,text,off})=>({
    uid:uid||String(off),role,ts,text
  }))}
}
