import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {BRAIN} from '../../infrastructure/config.mjs'
import {appKey} from './app-pages.mjs'

const habits=new Map([
  ['美团',{kind:'near',hint:'进入外卖，优先按距离从近到远看。无排序入口就比较可见距离。优先有复购或喜欢证据的餐品，不能假设用户吃过。'}],
  ['哔哩哔哩',{kind:'music',hint:'个人列表入口代表我的收藏或收藏夹，优先从我的进入音乐收藏夹。只有明确要求播放才播放，优先已有后台播放模式，不修改设置，不臆测是否已在后台播放。'}],
  ['小红书',{kind:'feed',hint:'直接浏览首页推荐中的新闻，已有内容就读取，不进搜索或详情。没有相关新闻就如实说明。'}],
])
export function routineFor(app,kind){
  const habit=habits.get(appKey(app))
  if(habit && habit.kind===kind)return habit
}

// Read once per task. Only send the relevant short hint, never the preference file.
export function routine(app,goal,root=BRAIN){
  const key=appKey(app)
  if(!['美团','哔哩哔哩','小红书'].includes(key))return
  let prefs
  try{prefs=readFileSync(join(root,'preferences/general.md'),'utf8')}catch{return}
  if(key==='美团' && /外卖|选餐|吃什么/.test(goal) && /美团选餐.*从近到远/.test(prefs) &&
      !/最远|远到近|按销量|按评分|最快|最便宜|换口味|换一家|不要排序|不按|别按|不用排序|尝鲜/.test(goal))
    return routineFor(key,'near')
  if(key==='哔哩哔哩' && /听歌|听音乐|放歌|放.*音乐|音乐收藏夹/.test(goal) &&
      /B 站听音乐.*音乐收藏夹/.test(prefs) && !/别|不要|不用|搜索|搜一下|暂停|停止|关闭/.test(goal))
    return routineFor(key,'music')
  if(key==='小红书' && /新闻|资讯|热点/.test(goal) && /小红书看新闻.*首页/.test(prefs) && !/搜|查找|不要|别去/.test(goal))
    return routineFor(key,'feed')
}

export function shortcut(kind,view,history){
  const once=pattern=>{
    const hits=view.filter(n=>pattern.test(n.label) && n.ops.includes('tap'))
    if(hits.length===1 && !history.some(h=>h.label===hits[0].label))return {op:'tap',id:hits[0].id}
  }
  if(kind==='near' && !history.some(h=>/距离最近|距离优先|由近到远|从近到远/.test(h.label)))
    return once(/^(距离最近|距离优先|由近到远|从近到远)$/) || once(/^综合排序$/)
  if(kind==='music')return once(/^音乐列表入口$/) || once(/^个人列表入口$/)
}

// A request to start ordering without a selection only grants browsing.
// Do not intercept named dishes, checkout, negation or a handoff.
export function mealOverview(text){
  const s=text.replace(/^(?:助手|Companion)[，, ]*/i,'').replace(/[，,。！!\s]/g,'')
  const base=s.replace(/^(?:我)?(?:有点|好|太)?饿了/,'')
  if(!/^(?:请|麻烦)?(?:你)?(?:给我|帮我|替我)?(?:打开|用|在|去)?(?:美团上?)?(?:我)?(?:准备|想要|想|要)?(?:点|叫|订)(?:一下|个|一个|份|一份)?外卖(?:了|吧|啊)?(?:(?:给我|帮我)?打开美团)?$/.test(base))return
  return {app:'美团',goal:text,readOnly:true}
}
