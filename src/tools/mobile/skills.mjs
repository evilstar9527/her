// A skill narrows which learned navigation edges can be proposed. It never
// adds an action to the current page. Inputs and content choices stay live.
const skills=[
  ['deliverySearch',/外卖/,['外卖','搜索入口','美食']],
  ['music',/听歌|音乐收藏夹|听音乐|播放音乐/,['我的','首页','个人列表入口','音乐列表入口']],
  ['news',/新闻|资讯|热点/,['首页','发现','推荐']],
  ['library',/书架|书城/,['首页','阅读','书架','书城']],
  ['search',/搜索|搜|找/,['首页','搜索入口','查找']],
  ['delivery',/外卖|选餐/,['外卖','美食']],
]
export function navigationSkill(goal,semantic){
  if(semantic){
    const kind=new Map([['food','deliverySearch'],['near','delivery'],['music','music'],['feed','news']]).get(semantic.routine)
    const entry=skills.find(([name])=>name===(kind || (semantic.search?'search':null)))
    if(!entry)return
    const [name,,labels]=entry
    return {key:name+'/',allows:label=>labels.includes(label)}
  }
  if(/不|别|已有|当前|取消|如果|发送|回复|支付|提交|加购|结算|下单|转账|关注|点赞|删除|登录|授权|设置|私信|消息/.test(goal))return
  const search=/搜索|搜|找/.test(goal)
  const skill=skills.find(([name,pattern])=>pattern.test(goal) &&
    (name==='deliverySearch'?search:!search || name==='search'))
  if(!skill)return
  const [name,,labels]=skill
  const target=labels.filter(label=>goal.includes(label)).join(',')
  return {key:name+'/'+target,allows:label=>labels.includes(label) &&
    (!['书城','书架'].includes(label)||goal.includes(label))}
}
