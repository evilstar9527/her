export function creatorRequest(goal){
  const s=goal.replace(/[，,。！!？?\s]/g,'').replace(/^(?:companion|助手)/i,'')
  const m=/^(?:请|麻烦)?(?:帮我|给我)?(?:去|在|用)?(?:B站|哔哩哔哩|bilibili)?(?:看看|看一下|看下|查一下|查查)(?:B站|哔哩哔哩|bilibili)?(?:UP主)?([\p{L}\d_-]{2,24}?)(?:有没有更新(?:了)?(?:视频)?|有没有新视频|更新视频了吗|有新视频吗)(.*)$/iu.exec(s)
  if(!m || /不要|不用|别|取消|停止|发给|如果|比如|提醒|然后|顺便|美团|小红书|微信|抖音|快手|微博|视频号|YouTube/.test(m[1]))return
  if(!/B站|哔哩哔哩|bilibili|UP主|有没有更新视频|有没有新视频/i.test(s))return
  const tail=m[2]
  const show=/^(?:如果)?(?:有(?:最新视频|新视频|更新|新的|新投稿)?(?:的话)?|更新了(?:的话)?)?(?:就)?(?:帮我|给我)?(?:跳转到最新视频(?:并且|然后|并)?)?(?:在主屏(?:幕)?(?:上)?打开(?:最新视频|它)?|打开最新视频并切到主屏(?:幕)?)$/.test(tail)
  if(tail && !show)return
  return {goal,app:'哔哩哔哩',creator:m[1],show}
}

const update=/^(?:有新投稿|有新视频|有更新|新投稿|视频更新|更新了视频|\d+条视频更新)$/
const navigation=/^(动态|首页|视频|投稿|最新发布|最新投稿|全部动态|我的关注|搜索入口|搜索|用户|UP主)$/
const player=/^(?:简介|弹幕|发弹幕|倍速|全屏|暂停播放|播放进度)$/
export function creatorStep(task,view,history){
  const author=task.creator
  const matches=view.filter(n=>n.label===author && !n.ops.includes('type'))
  const unique=matches.length===1
  const authorBadge=n=>n.label.startsWith(author) && update.test(n.label.slice(author.length).replace(/^[，, ·]+/,''))
  const marked=view.filter(authorBadge).length===1
  const profile=history.some(h=>h.creatorPage)
  const playing=history.find(h=>h.video)
  if(playing){
    const title=view.find(n=>n.label===playing.label)
    if(title && unique && view.some(n=>player.test(n.label))){
      task.playerReady(playing.label)
      return {op:'done',id:title.id,summary:'已打开新视频《'+title.label+'》。'}
    }
    return {op:'wait'}
  }
  // An isolated red dot, date or unwatched flag cannot establish an update.
  const adjacent=unique && update.test(view[matches[0].id+1]?.label)
  const badge=marked || adjacent
  const fresh=badge || history.some(h=>h.fresh)
  const latest=view.find(n=>/^(最新投稿|最新发布|最新视频|最新上传)$/.test(n.label))
  const linked=unique && profile && latest
  const selectable=task.openUpdate && fresh && linked
  for(const n of view){
    n.ops=n.ops.filter(op=>op==='scroll' || op==='dismiss' || (op==='type' && n.label==='搜索框') ||
      (op==='search' && n.label==='已填搜索框') || (op==='tap' && (navigation.test(n.label) ||
        (unique && n.label===author) || (marked && authorBadge(n)))))
    if(selectable && n.id>latest.id && !n.ops.length && n.canSelect && n.label.length>=3 && !navigation.test(n.label) && !update.test(n.label) &&
       !n.label.includes(author) && !/推广|广告|置顶|直播|购物|商品|搜索|私信|举报|设置|转发|下载|评论/.test(n.label))n.ops.push('video')
  }
  task.badge=badge
  task.fresh=fresh
  const first=label=>view.find(n=>n.label===label && n.ops.includes('tap'))
  const entry=first('动态')
  if(entry && !history.length && !marked && !unique)return {op:'tap',id:entry.id}
  const account=view.filter(n=>n.ops.includes('tap') && (n.label===author || (marked && n.label.startsWith(author))))
  if(account.length===1 && !profile)return {op:'tap',id:account[0].id}
  if(profile && fresh && !latest && first('投稿') && !history.some(h=>h.label==='投稿'))
    return {op:'tap',id:first('投稿').id}
}
