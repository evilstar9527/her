import {addDays,localDate,localHM} from '../infrastructure/util.mjs'

const apps=new Map([
  ['dev.herdr.app','开发'],['com.apple.dt.Xcode','开发'],['com.microsoft.VSCode','开发'],['com.openai.codex','开发'],
  ['com.todesktop.230313mzl4w4u92','开发'],['com.apple.Terminal','终端'],['com.mitchellh.ghostty','终端'],
  ['com.googlecode.iterm2','终端'],['com.tencent.xinWeChat','微信'],['com.electron.lark','飞书'],
  ['com.apple.Safari','浏览器'],['com.google.Chrome','浏览器'],['com.apple.Music','音乐'],
  ['is.follow','阅读'],['com.apple.iCal','日历']
])
export const macLabel=id=>apps.get(id)||'操作'
const phoneLabels={chat:'微信',work:'飞书',music:'音乐',video:'B站',read:'小红书',feed:'阅读',food:'美团',shop:'京东',other:'亮屏'}
export const asksDay=q=>/我.{0,12}(在忙|忙了|做了|干了|在干|在做|用过|看了|活动|用手机|用电脑)|一天.{0,6}(回顾|怎么过)|日常活动|生活轨迹|手机.{0,6}(锁屏|充电|耳机)/.test(q)

// Store only minute ranges. Never bridge missing samples, midnight or a restart.
export function activity(db,persist){
  const log=db.activity??={rows:[]}
  const last=new Map()
  function record(source,label,at){
    if(log.paused || !label || !Number.isFinite(at))return
    const prev=last.get(source)
    if(prev && at-prev.end<30000)return
    if(prev && prev.label===label && at-prev.end<=180000 && localDate(at)===localDate(prev.at)){
      prev.end=at
    }else{
      const row={source,label,at,end:at}
      last.set(source,row)
      log.rows.push(row)
    }
    log.rows=log.rows.filter(x=>at-x.end<31*86400000).slice(-4000)
    persist()
  }
  function phone(x,now){
    if(!x || !Object.hasOwn(phoneLabels,x.app) || !['locked','off','open'].includes(x.screen) ||
        typeof x.charging!=='boolean'||typeof x.headset!=='boolean'||Math.abs(now-x.at)>180000||!Number.isSafeInteger(x.at))return
    record('手机',[x.screen==='locked'?'锁屏':x.screen==='off'?'息屏':phoneLabels[x.app],
      x.charging?'充电中':'未充电',x.headset?'耳机已连接':''].filter(Boolean).join('·'),now)
  }
  function day(now,date=localDate(now)){
    if(log.paused)return []
    return log.rows.filter(x=>localDate(x.at)===date && x.end<=now).sort((a,b)=>a.end-b.end)
      .map(x=>localHM(x.at)+(x.end-x.at>=60000?'–'+localHM(x.end):'')+' '+x.source+' '+x.label)
  }
  function context(q,now){
    if(!asksDay(q)||log.paused||/前几天|上周|上个月/.test(q))return ''
    const date=q.match(/\d{4}-\d\d-\d\d/)?.[0]||addDays(localDate(now),q.includes('前天')?-2:q.includes('昨天')?-1:0)
    const all=day(now,date)
    const samples=all.length<=24?all:all.filter((_,i)=>i<5||i>=all.length-10||i%Math.ceil(all.length/9)===0)
    return date+' 设备与日历抽样，仅代表观测时的前台类别或状态。不能推断具体内容、出席、睡眠、连续使用或情绪。'+(samples.join('；')||'没有样本。')
  }
  function control(text){
    const op=/^(暂停|恢复|清空)生活感知[。！!]?$/u.exec(text)?.[1]
    if(!op)return
    if(op==='清空')log.rows=[]
    else log.paused=op==='暂停'
    last.clear()
    persist()
    return '已'+op+'生活感知'+(op==='清空'?'记录':'')+'。'
  }
  function recent(now){
    if(log.paused)return []
    const sources=new Map()
    for(const {source,label,end} of log.rows){
      if(end<=now && now-end<=300000 && (!sources.has(source)||sources.get(source).at<end))
        sources.set(source,{source,label,at:end})
    }
    return [...sources.values()]
  }
  // Count distinct past dates, not polling frequency. Never use as a live signal.
  function rhythms(now){
    if(log.paused)return []
    const today=localDate(now),hour=localHM(now).slice(0,2),days=new Map()
    for(const {source,label,end} of log.rows){
      if(end>=now||now-end>30*86400000||localHM(end).slice(0,2)!==hour)continue
      const date=localDate(end)
      if(date===today)continue
      const key=source+' '+label.split('·')[0]
      if(!days.has(key))days.set(key,new Set())
      days.get(key).add(date)
    }
    return [...days].filter(([,dates])=>dates.size>=3)
      .map(([sample,dates])=>({hour,sample,days:dates.size})).sort((a,b)=>b.days-a.days).slice(0,3)
  }
  return {record,phone,day,context,control,recent,rhythms,enabled:()=>!log.paused}
}
