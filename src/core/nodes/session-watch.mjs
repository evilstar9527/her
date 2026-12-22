// Runs in the SSH process, only while a paired reader is connected.
// All window matching is local. No input, focus change or screen capture.
export function desktopReply(tree,anchor){
  const rows=tree.split('\n').map(l=>l.trim())
  const user=rows.findLastIndex(l=>/AXHeading "(你说：|You said:|You:)"/.test(l))
  const reply=rows.findLastIndex(l=>/AXHeading "(ChatGPT 说：|Codex 说：|ChatGPT said:|Codex said:)"/.test(l))
  if(user<0||reply<=user||!anchor||!rows.slice(user,reply).some(l=>l.includes('AXStaticText = '+JSON.stringify(anchor))))return ''
  const end=rows.findIndex((l,i)=>i>reply&&/AXHeading "(最新一条回复|Latest reply|Latest response)"|AXTextArea /.test(l))
  if(end<0||!rows.slice(end).some(l=>/AXButton "(停止|Stop)"/.test(l)))return ''
  const parts=[]
  for(const line of rows.slice(reply+1,end)){
    const match=line.match(/AXStaticText = ("(?:[^"\\]|\\.)*")$/)
    if(!match)return ''
    parts.push(JSON.parse(match[1]))
  }
  return parts.join('\n\n')
}

export async function watchTranscript({kind,sid,file,title,after,screen}){
  const wait=ms=>new Promise(r=>setTimeout(r,ms))
  const emit=x=>process.stdout.write(JSON.stringify(x)+'\n')
  const call=(tool,args)=>JSON.parse(execFileSync('cua-driver',['call',tool],{
    input:JSON.stringify(args),encoding:'utf8',timeout:1500,maxBuffer:6<<20,stdio:['pipe','pipe','ignore']}))
  function visible(anchor){
    const apps=call('list_apps',{}).apps.filter(x=>x.running&&x.bundle_id==='com.openai.codex')
    if(apps.length!==1)return ''
    const pid=apps[0].pid
    const windows=call('list_windows',{}).windows.filter(w=>w.pid===pid&&w.layer===0&&w.title===title&&w.is_on_screen)
    if(windows.length!==1)return ''
    const s=call('get_window_state',{pid,window_id:windows[0].window_id,include_screenshot:false,max_elements:12000})
    return !s.truncated&&s.window_title===title?desktopReply(s.tree_markdown,anchor):''
  }
  let screenAt=0
  let cursor,last,stamp,workerActive,draft='',busy=false,heartbeat=0,peek=0
  const sock=path.join(process.env.HOME,'.her-ssh',(kind==='claude'?'a-':'c-')+sid)
  process.stdout.on('error',()=>process.exit(0))
  const expires=Date.now()+600000
  while(Date.now()<expires){
    if(typeof screen==='boolean'&&process.platform==='darwin'&&Date.now()>=screenAt){
      screenAt=Date.now()+3000
      let locked
      try{locked=execFileSync('/usr/sbin/ioreg',['-n','Root','-d1'],{encoding:'utf8',timeout:1200,maxBuffer:8<<20}).includes('"CGSSessionScreenIsLocked"=Yes')}catch{}
      // Rebind only through a new read. Never transfer an old GUI command.
      if(locked!==screen){emit({changed:true});return}
    }
    const stat=file&&fs.statSync(file)
    const version=stat&&[stat.ino,stat.size,stat.mtimeMs].join(':')
    if(!cursor||version!==stamp||!file&&Date.now()>peek){
      const page=readSession({kind,sid,file,cursor,window:{limit:1}})
      if(page.missing)return
      const first=!cursor
      stamp=version
      cursor=page.cursor
      if(page.reset)last=undefined
      last=page.events.at(-1)??last
      if(page.lifecycle)busy=page.lifecycle.type==='task_started'
      if(first?last?.uid!==after:page.reset||page.events.length||page.lifecycle)emit({changed:true})
      if(page.events.length||page.lifecycle)draft=''
      if(!file)peek=Date.now()+700
    }
    let text=''
    try{
      const active=fs.existsSync(sock)
      if(workerActive!==undefined&&workerActive!==active)emit({changed:true})
      workerActive=active
      if(active){
        const p=await remoteTask({op:'preview',id:sid,engine:kind,thread:true})
        text=p?.text??''
      }else if(title&&busy&&last?.role==='user'&&Date.now()>=peek){
        peek=Date.now()+650
        text=visible(last.text)
      }else if(title&&busy)text=draft
    }catch{}
    text=text.slice(0,24000)
    if(last&&draft!==text){
      draft=text
      emit({after:last.uid,text})
    }
    if(Date.now()>heartbeat){emit({ping:true});heartbeat=Date.now()+4000}
    await wait(210)
  }
}
