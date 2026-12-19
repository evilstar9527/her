// The same allowlist drives model schemas, dispatch, and post-read isolation.
export const reads={
  web:['news.search','web.search','repositories.search'],
  folo:['subscriptions.list','timeline.list','entries.get','entries.search','unread.count'],
  feishu:['contacts.search','chats.list','messages.list','messages.search','unread.list','documents.read','calendar.list','tasks.list']
}
export const isQuery=(tool,op)=>Object.hasOwn(reads,tool)&&reads[tool].includes(op)
export const fields={
  'news.search':['topic'],'web.search':['query','limit'],'repositories.search':['query','limit'],
  'subscriptions.list':[], 'timeline.list':['unread','cursor','limit','target'],
  'entries.get':['target'], 'entries.search':['query','unread','cursor','limit'], 'unread.count':[],
  'entries.markRead':['target','authorization'], 'contacts.search':['query','limit'],
  'chats.list':['cursor','limit'], 'messages.list':['target','cursor','limit'],
  'messages.search':['query','cursor','limit'],'unread.list':['cursor','limit'],
  'documents.read':['query'],'calendar.list':[], 'tasks.list':['cursor','limit'],
  'messages.reply':['target','body'],'messages.send':['to','body']
}
export function validateOperation(r){
  const allowed=fields[r.operation]
  if(!allowed){
    if(['target','query','cursor','limit','authorization'].some(k=>r[k]!==undefined))throw Error('unexpected parameter')
    return
  }
  const common=['tool','operation','goal','context','workSpace']
  if(r.workSpace?.length!==1 || Object.keys(r).some(k=>!common.includes(k)&&!allowed.includes(k)) ||
    allowed.some(k=>!['cursor','limit','unread','topic'].includes(k) && !(k==='target' && r.operation==='timeline.list') && !r[k]?.trim()) ||
    r.limit>20 || r.cursor==='' || r.query?.startsWith('-') || r.query?.startsWith('@'))throw Error('invalid operation parameters')
}
