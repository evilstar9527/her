import {larkRead} from './lark-read.mjs'
import {lark} from '../tools/feishu/feishu.mjs'
import {MAIN_ACCOUNT,extraAccounts,isSensitive} from '../tools/feishu/history.mjs'

// Resolve in the requested tenant only. Neither profile nor chat ID is supplied
// by the model. Bind approval to the principal, destination and exact text.
export function feishuTransport({cli=lark,accounts=()=>[MAIN_ACCOUNT,...extraAccounts()]}={}){
  async function identity(space,write=true){
    if(process.env.HER_OFFLINE==='1' && cli===lark)throw Error('offline')
    const all=accounts()
    const account=space==='alpha'?all[0]:space==='studio'?all.find(a=>a.name==='studio'):null
    if(!account?.me || space==='studio'&&!account.profile)throw Error('profile')
    const flags=account.profile?['--profile',account.profile]:[]
    const user=(await cli([...flags,'auth','status','--json'],{timeout:3500})).identities?.user
    if(user?.openId!==account.me)throw Error('identity')
    const scopes=new Set(user.scope?.split(/[ ,]+/))
    if(write && (!scopes.has('im:chat:read')||!scopes.has('im:message.send_as_user')))throw Error('scope')
    return {flags,owner:user.openId}
  }
  async function resolve({workSpace:[space],to,body,reply}){
    if((!reply && !to?.trim())||!body.trim()||isSensitive(body)||/[\p{C}<>]/u.test((to??'')+body))throw Error('content')
    const {flags,owner}=await identity(space)
    if(reply){
      if(reply.owner!==owner || !/^om_[\w-]+$/.test(reply.id))throw Error('identity')
      const {data}=await cli([...flags,'im','+messages-mget','--message-ids',reply.id,'--no-reactions','--as','user'],{timeout:5000})
      const m=data.messages.find(x=>x.message_id===reply.id && !x.deleted && x.chat_id===reply.chat)
      if(!m?.sender?.name || isSensitive(m.content))throw Error('recipient')
      return {space,owner,chat:reply.chat,reply:reply.id,to:'回复 '+(m.chat_name||reply.chat)+' 中 '+m.sender.name+' '+m.create_time+' 的消息',body}
    }
    const response=await cli([...flags,'im','+chat-list','--types=p2p,group','--as','user',
      '--page-size','100','--page-all','--page-limit','10'],{timeout:8000})
    const hits=response.data.chats.filter(x=>x.name===to)
    if(response.data.has_more || hits.length!==1 || !/^oc_[\w-]+$/.test(hits[0].chat_id))throw Error('recipient')
    return {space,owner,chat:hits[0].chat_id,to,body}
  }
  async function send(draft,key){
    const {flags,owner}=await identity(draft.space)
    if(owner!==draft.owner)throw Error('changed')
    const target=draft.reply?['+messages-reply','--message-id',draft.reply]:['+messages-send','--chat-id',draft.chat]
    const result=await cli([...flags,'im',...target,'--as','user',
      '--msg-type','text','--content',JSON.stringify({text:draft.body}),'--idempotency-key',key.slice(0,48)],{timeout:12000})
    if(result.ok!==true || !result.data?.message_id)throw Error('unverified')
    return result.data.message_id
  }
  return {resolve,send,read:(r,env)=>larkRead(r,env,{identity,cli})}
}
