// Match app identity across localized launchers and spoken names. These are
// labels only. The device resolves the launch package and checks every window.
export const contactChannel='微信'
const names=[
  ['美团','Meituan','美团外卖'],[contactChannel,'WeChat'],['京东','JD'],['小红书','rednote'],
  ['哔哩哔哩','B站','bilibili'],['番茄小说','番茄免费小说'],['QQ音乐','QQ Music'],['飞书','Lark'],['Folo','Follow'],
]
export function appKey(name=''){
  const key=name.replace(/\s/g,'').toLowerCase()
  return names.find(row=>row.some(n=>n.toLowerCase()===key))?.[0]??key
}
export function pageRequest(text){
  const s=text.replace(/[，,。！!\s]/g,'')
  const m=/^(?:助手|companion)?(?:请|帮我)?(?:把|将)?(.{1,24}?)(?:的)?(?:独立屏|页面)?(?:切(?:换)?到主屏(?:幕)?|移到主屏|切过来|让我接管|交给我)(?:吧)?$/i.exec(s) ||
    /^(?:助手|companion)?(?:请|帮我)?(?:我要|让我|我来)?接管(.{1,24}?)$/i.exec(s)
  if(!m)return
  const key=appKey(m[1])
  if(names.some(([name])=>key===name))return key
}
export function selectedPages(plans,text){
  const s=text.toLowerCase()
  return [...plans].filter(([,plan])=>{
    const key=appKey(plan.app)
    return key && (names.find(([name])=>name===key)||[key]).some(n=>s.includes(n.toLowerCase()))
  })
}

// Recognize observed entry screens locally, before asking a model to navigate.
// A single "login" link on a guest home page is not a login wall.
export function entryBarrier(app,nodes){
  const labels=new Set(nodes.map(n=>n.label))
  if(nodes.some(n=>/滑动滑块验证|拖动滑块完成验证|完成安全验证/.test(n.label)))
    return '页面需要你完成验证，我保留了现场。'
  if(((labels.has('登录') && labels.has('注册')) ||
      (labels.has('Log In') && labels.has('Sign Up'))) && labels.has('语言'))
    return app+'还在登录页，暂时无法查看消息。'
  if(nodes.some(n=>/^(试用简单体验版本|进入基础模式|仅浏览|游客访问)$/.test(n.label)))return
  if((labels.has('不同意') && (labels.has('同意') || labels.has('同意并继续'))) ||
      (labels.has('Privacy Policy Agreement') && labels.has('Agree and Continue')) ||
      (labels.has('Important Notice') && (labels.has('Agree') || labels.has('Agree and Continue'))) ||
      (nodes.some(n=>n.label.startsWith('欢迎使用')) && labels.has('接受') && labels.has('拒绝')) ||
      (nodes.some(n=>n.label.startsWith('Welcome to ')) && labels.has('Accept') && labels.has('Decline')))
    return '应用首次使用需要你决定是否接受协议。'
}

// Exact launch requests can be resolved offline. Do not discard qualifiers,
// quoted commands, negation, follow-ups or shopping instructions.
export function launchApp(text){
  const match=/^(?:(?:助手|companion)[，, ]*)?(?:请|麻烦)?(?:帮我)?(?:在后台|在独立屏上?|后台)?(?:打开|启动)(.{1,22}?)(?:吧)?[。！!]*$/i.exec(text.trim())
  if(!match)return
  const key=appKey(match[1])
  return names.find(([name])=>name===key)?.[0]
}

// Binding an existing authorization to a package is separate from navigation.
// Adding a new app must never grant it another app's write permissions.
const capabilities=new Map([
  ['美团',new Set(['cart','checkout','freeOption','publicRead'])],
  ['哔哩哔哩',new Set(['publicRead'])],
  ['小红书',new Set(['publicRead'])],
])
export function supports(app,permission){
  return capabilities.get(appKey(app))?.has(permission)===true
}

// Resolve identity only. Long aliases consume the whole match.
const aliases=names.flat().sort((a,b)=>b.length-a.length).map(alias=>alias.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'))
export function namedApps(text){
  return text.match(new RegExp(aliases.join('|'),'gi')) || []
}
