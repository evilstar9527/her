// One request per child at a time. Only the parent selects a registered route.
// No automatic retry, including on lost IPC after a remote write.
import {sshSession} from './ssh-sessions.mjs'
process.once('disconnect',()=>process.exit())
process.on('message',async({method,args,seq})=>{
  try{
    if(method!=='session'||!['discover','observe','execute'].includes(args?.[2]?.operation))throw Error('denied')
    const value=await sshSession(...args)
    if(process.connected)process.send({seq,value})
  }catch(e){
    const known=['worker-timeout','transport','worker-exit','invalid-response','stale','already submitted']
    if(process.connected)process.send({seq,error:known.includes(e.message)?e.message:'unavailable'})
  }
})
