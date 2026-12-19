// Stable navigation landmarks. Dynamic recommendations are never identifiers.
// Each pair must describe both ends of a transition before it can be learned.
export function landmark(app,skill,view){
  if(!skill || !view.length)return
  const count=name=>view.filter(n=>n.label===name).length
  const has=re=>view.some(n=>re.test(n.label))
  const unique=name=>count(name)===1 && view.find(n=>n.label===name && n.ops.includes('tap'))
  if(has(/^(登录|授权|付款|去结算|提交订单|确认|取消|关闭弹窗|搜索框|已填搜索框)$/))return
  if(app==='哔哩哔哩' && skill.key.startsWith('music/')){
    const node=unique('我的')
    if(node && has(/^(首页|推荐|动态|搜索入口)$/) && !has(/^(个人列表入口|音乐列表入口|音乐|收藏夹)$/))
      return {node,arrived:(next,path)=>path.includes('个人列表入口') ||
        next.some(n=>n.label==='个人列表入口' && n.ops.includes('tap'))}
  }
  if(app==='美团' && skill.key.startsWith('delivery/')){
    const node=unique('外卖')
    if(node && has(/^(首页|美食|团购)$/) && !has(/综合排序|距离最近|配送费|月售/))
      return {node,arrived:next=>next.some(n=>/^(综合排序|距离最近|距离优先)$/.test(n.label))}
  }
}

// The handset may collapse multiple verified transitions into one request.
// Ignore duplicate controls, unknown labels and reports for other intents.
export function deviceSteps(plan,path){
  if(!plan?.readOnly || !Array.isArray(path))return []
  const allowed=plan.musicFolders?['我的','个人列表入口','音乐列表入口']:
    plan.nearby?['外卖','美食','综合排序','距离最近']:[]
  let index=-1
  const result=[]
  for(const row of path.slice(0,allowed.length)){
    const next=allowed.indexOf(row?.label)
    if(next<=index || !Number.isInteger(row.ms) || row.ms<0 || row.ms>=5000)break
    result.push({label:row.label,ms:row.ms,cached:row.cached===true && !plan.baseline})
    index=next
  }
  return result
}
