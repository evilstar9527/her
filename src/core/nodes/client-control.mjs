// Serialized with the SSH worker. Only explicit writes may focus a desktop
// conversation. Snapshots and process identifiers stay on the session host.
export async function desktopControl({call,sid,title,request,anchor,check}){
  if(request.busy&&!['pause','redirect'].includes(request.action))
    return {delivery:'rejected',receipt:'当前桌面会话不支持即时补充，未中断、未发送。'}
  const bundle_id='com.openai.codex'
  const wait=()=>new Promise(r=>setTimeout(r,150))
  const fail=()=>{throw Error('desktop changed')}
  const apps=call('list_apps',{}).apps.filter(a=>a.bundle_id===bundle_id&&a.running)
  if(apps.length!==1||!title||!anchor)return fail()
  const {pid}=apps[0]
  const focused=()=>call('list_apps',{}).apps.some(a=>a.pid===pid&&a.active&&a.bundle_id===bundle_id)
  if(!apps[0].active){
    const windows=call('list_windows',{}).windows.filter(w=>w.pid===pid&&w.layer===0)
    if(windows.length!==1)fail()
    check()
    if(!call('bring_to_front',{pid,window_id:windows[0].window_id}).activated)fail()
    await wait()
  }
  function inspect(){
    const matches=call('list_windows',{}).windows.filter(w=>w.pid===pid&&w.layer===0&&w.title===title)
    if(matches.length!==1||matches[0].on_current_space===false||!focused())return
    const target={pid,window_id:matches[0].window_id}
    const s=call('get_window_state',{...target,include_screenshot:false,max_elements:12000})
    if(s.window_title!==title||s.truncated||!s.snapshot_id)return
    const rows=s.tree_markdown.split('\n').map(line=>line.trim())
    const composer=rows.filter(l=>/^[-] \[\d+\] AXTextArea "(和 Codex 一起工作|Work with Codex|Message Codex)"/.test(l))
    if(composer.length!==1||!rows.some(x=>x.includes('AXStaticText = '+JSON.stringify(anchor))))return
    const field=composer[0],footer=rows.slice(rows.indexOf(field)+1)
    const button=re=>footer.find(l=>re.test(l)&&!l.includes('enabled=false'))
    const stop=button(/AXButton "(停止|Stop)"/),submit=button(/AXButton "(发送|Send)"/)
    function act(row,tool='click',args={}){
      check()
      if(!focused())fail()
      const element_token=s.snapshot_id+':'+row.match(/^[-] \[(\d+)\]/)[1]
      const res=call('run_steps',{steps:[{tool,args:{...target,element_token,...args}}],observe:{include_screenshot:false}})
      if(res.executed!==1||res.failed_step!=null)fail()
    }
    return {field,stop,submit,act}
  }
  async function until(predicate){
    for(let i=0;i<14;i++){
      const view=inspect()
      if(view&&predicate(view))return view
      await wait()
    }
    fail()
  }
  let view=inspect()
  if(!view){
    check()
    call('launch_app',{bundle_id,urls:['codex://threads/'+sid]})
    view=await until(()=>true)
  }
  await wait()
  view=inspect()
  if(!view||!!view.stop!==request.busy||view.field.includes(' = '))fail()
  if(request.busy){
    if(!view.stop)fail()
    view.act(view.stop)
    view=await until(v=>!v.stop&&!v.field.includes(' = '))
    if(request.action==='pause')return {receipt:'桌面端已停止当前轮次。'}
  }
  view.act(view.field,'type_text',{text:request.text})
  view=await until(v=>v.field.includes(' = '+JSON.stringify(request.text)+' ['))
  // The desktop shortcut depends on the user's queue settings. Never invoke
  // a keyboard submit or a Queue button, even if a new turn just started.
  if(!view.submit||view.stop)fail()
  view.act(view.submit)
  return {receipt:'已向桌面会话提交，等待原会话回显。'}
}

// Attach only to an exact, registered background job or an existing tmux
// pane whose foreground process is the registered Claude process itself.
export async function terminalControl({run,job,pane,request,identity,previous,send}){
  if(request.busy&&!['pause','redirect'].includes(request.action))
    return {delivery:'rejected',receipt:'终端正在执行，未中断、未发送。'}
  const wait=()=>new Promise(r=>setTimeout(r,120))
  const fail=()=>{throw Error('terminal changed')}
  const text=request.text.trim()
  if(!send&&request.action!=='pause'&&(!text||/^[!/#?]|[\x00-\x1f\x7f]/.test(text)))fail()
  const privateArgs=job?['-L','her-'+crypto.randomUUID(),'new-session','-d','-x','150','-y','40','-s','control','claude','attach',job]:null
  const tm=(...args)=>run('tmux',[...(job?privateArgs.slice(0,2):[]),...args])
  const target=job?'control':pane
  if(job)run('tmux',privateArgs)
  try{
    const prompt=()=>tm('capture-pane','-p','-t',target).split('\n').filter(x=>x.startsWith('❯')).at(-1)?.trim()
    const ready=async (busy,interrupted=false)=>{
      for(let i=0;i<26;i++){
        const s=identity()
        if(s.busy===busy){
          const line=prompt()
          if(line==='❯')return
          // Escape may restore the just-interrupted prompt. Never clear a
          // pre-existing draft, or any other text typed during the handoff.
          if(interrupted&&previous&&line?.slice(1).trim()===previous&&prompt()===line){
            tm('send-keys','-t',target,'C-u')
            interrupted=false
          }
        }
        await wait()
      }
      fail()
    }
    await ready(request.busy)
    if(request.busy){
      identity()
      tm('send-keys','-t',target,'Escape')
      await ready(false,true)
      if(request.action==='pause')return {receipt:'Claude 已停止当前轮次。'}
    }
    if(send)return send()
    if(identity().busy||prompt()!=='❯')fail()
    tm('send-keys','-t',target,'-l','--',text)
    await wait()
    if(identity().busy||prompt()?.slice(1).trim()!==text)fail()
    tm('send-keys','-t',target,'Enter')
    await wait()
    return {receipt:'已提交至 Claude 原终端，等待会话回显。'}
  }finally{
    if(job)try{tm('kill-session','-t',target)}catch{}
  }
}
