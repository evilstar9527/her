import {normalize,isSensitive} from '../tools/feishu/history.mjs'
import {clip,redact,containsSecret} from '../infrastructure/util.mjs'

const clean=(s,max=120)=>typeof s==='string'&&!containsSecret(s)&&!isSensitive(s)?clip(redact(s),max):undefined
export async function larkRead(r,{trace,signal},{identity,cli}){
  const {flags,owner}=await identity(r.workSpace[0],false)
  const bind=(kind,id,extra)=>trace.bind(kind,id,{owner,...extra})
  function lookup(ref,kind){
    const hit=trace.resolve(ref,kind)
    if(hit.owner!==owner)throw Error('identity')
    return hit.id
  }
  async function run(...args){
    signal?.throwIfAborted()
    const res=await cli([...flags,...args,'--as','user'],{timeout:8500,signal})
    if(!res?.data)throw Error('invalid_result')
    return res.data
  }
  const limit=r.limit??8
  const page=['--page-size',String(limit)]
  let route
  if(r.cursor){
    page.push('--page-token',lookup(r.cursor,'cursor'))
    route=trace.resolve(r.cursor,'cursor').route
  }
  function list(d,rows,extra={}){
    if(!Array.isArray(rows))throw Error('invalid_result')
    const cursor=d.has_more && d.page_token?bind('cursor',d.page_token,{route}):undefined
    return {data:{items:rows.slice(0,limit),total:d.total},meta:{hasMore:!!d.has_more,cursor,
      partial:!!d.has_more&&!cursor||rows.length>limit,...extra}}
  }
  switch(r.operation){
    case 'contacts.search':{
      const d=await run('contact','+search-user','--query',r.query,...page)
      return list(d,d.users.map(x=>({id:x.open_id||x.user_id,name:clean(x.name)})))
    }
    case 'chats.list':{
      const d=await run('im','+chat-list','--types=p2p,group',...page)
      return list(d,d.chats.map(x=>({id:x.chat_id,ref:bind('chat',x.chat_id),name:clean(x.name),type:x.chat_type})))
    }
    case 'messages.list':
    case 'messages.search':
    case 'unread.list':{
      const unread=r.operation==='unread.list'
      const chat=r.target&&lookup(r.target,'chat')
      const args=chat?['+chat-messages-list','--chat-id',chat]:['+messages-search',
        ...unread?['--sender-type','user']:['--query',r.query]]
      // Page tokens only work on the API which issued them. A fallback
      // search is restricted to the same chat and may have a shorter history.
      const fetch=async(name,command)=>{
        const d=await run('im',...command,'--no-reactions',...page)
        if(!Array.isArray(d.messages))throw Error('invalid_result')
        route=name
        return d
      }
      const paths={
        list:()=>fetch('list',args),
        search:()=>fetch('search',['+messages-search','--chat-id',chat])
      }
      const d=!chat?await fetch('search',args):r.cursor?await paths[route||'list']():
        await trace.choose({['lark.list.'+r.workSpace[0]]:paths.list,['lark.search.'+r.workSpace[0]]:paths.search})
      let rows=d.messages.filter(x=>!x.deleted&&(!chat||x.chat_id===chat)&&/^om_[\w-]+$/.test(x.message_id)&&/^oc_[\w-]+$/.test(x.chat_id))
        .map(x=>normalize(x,'tool',{me:owner})).filter(x=>!x.sensitive && !x.isOwnBot && (!unread||!x.isMe))
      const scanned=rows.length
      let unknown=0
      if(unread && scanned){
        const checks=await run('im','+messages-read-status','--message-ids',rows.map(x=>x.id).join(','))
        const read=new Map(checks.items.map(x=>[x.message_id,x.is_read]))
        unknown=rows.filter(x=>typeof read.get(x.id)!=='boolean').length
        rows=rows.filter(x=>read.get(x.id)===false)
      }
      const items=rows.map(x=>({id:x.id,ref:bind('message',x.id,{chat:x.chatId}),chatRef:bind('chat',x.chatId),
        sender:clean(x.sender),time:x.time,type:x.msgType,text:clean(x.text,400),mine:x.isMe,replyTo:x.replyTo?.message_id}))
      return list(unread?{...d,total:undefined}:d,items,{scanned,unknown,...(chat&&route==='search'?{partial:true,route}:{}),scope:unread?'checked_page':'page'})
    }
    case 'documents.read':{
      if(!/^(?:https:\/\/[\w.-]+\.(?:feishu\.cn|larksuite\.com)\/(?:docx|wiki|docs)\/)?[\w-]+$/.test(r.query))throw Error('invalid_document')
      const d=await run('docs','+fetch','--doc',r.query)
      const content=clean(d.markdown||d.content||d.document?.content,5000)
      if(!content)throw Error('invalid_result')
      return {data:{title:clean(d.title),content},meta:{partial:content.length>=4999}}
    }
    case 'calendar.list':{
      const d=await run('calendar','+agenda')
      return list(d,(d.events||d.items).map(x=>({id:x.event_id,title:clean(x.summary),start:x.start_time,end:x.end_time,status:x.status})))
    }
    case 'tasks.list':{
      const d=await run('task','tasks','list',...page)
      return list(d,d.items.map(x=>({id:x.guid,title:clean(x.summary),due:x.due,completedAt:x.completed_at})))
    }
    default:throw Error('unsupported')
  }
}
