// 这里只解析目标和请求。不能从模型输出获取编号或新指令。
function decimal(s) {
  if (!s) return null
  const v = s.replaceAll('两','二').replace(/[零一二三四五六七八九]/g,c=>'零一二三四五六七八九'.indexOf(c))
  const m = v.match(/^(\d?)十(\d?)$/)
  return m ? Number(m[1] || 1)*10 + Number(m[2] || 0) : Number(v)
}
export function taskRequest(text, hint) {
  const s=text.trim().replace(/^(?:Companion|助手|伙伴)[，,。\s]*/i,'').replace(/^(?:请你|请|帮我|麻烦你)/,'')
  const m=s.match(/^(?:(?:把|将)?(?:刚才|刚刚|那个|正在跑的|刚才的|当前的)?)(进度|查询|看看|查一下|停止|取消|打断|调整|修改|补充|继续|接着)?(?:一下)?(?:刚才的|刚才那个|当前的)?(?:工作任务|任务|工作)\s*(?:编号|第|#)?\s*([\d一二两三四五六七八九十零]+)?(?:号)?[，,：:。\s]*(.*)$/u)
  if (m) {
    const [,verb,n,rest]=m, id=decimal(n)
    if ((verb && /停止|取消|打断|调整|修改|补充|继续|接着/.test(verb)) && /[?？]|吗[。！]?$/.test(s)) return
    const body=rest.replace(/[。！!？?]+$/,'').trim()
    if (/^(?:停止|取消|打断)$/.test(verb) && !body) return {kind:'stop',id}
    if (!verb && !/[?？]/.test(s) && /^(?:停掉|停止|停一下|取消|别做了)$/.test(body)) return {kind:'stop',id}
    if (/^(调整|修改|补充|继续|接着)$/.test(verb) && (body || /继续|接着/.test(verb)))
      return {kind:verb==='补充'?'add':/继续|接着/.test(verb)?'resume':'redirect',id,text:body || '请从上次进度继续，先核对已完成的操作，不要重复执行。'}
    if (!verb && /^(?:改成|改为|调整为|换成|先别)/.test(body)) return {kind:'redirect',id,text:body}
    if ((!verb || /进度|查询|看看|查一下/.test(verb)) && /^(?:的)?(?:进度|状态|进展|怎么样了?|到哪了|做完了吗|还在跑吗|列表|进度怎么样了?)?$/.test(body) && (verb || body || n)) return {kind:'progress',id}
  }
  if (/^(?:刚才|刚刚|之前)(?:那个|的)?(?:任务|工作|交代的事)(?:现在)?(?:怎么样了|有进展吗|做完了吗|到哪了|进展如何)[？?。]?$/.test(s)) return {kind:'progress'}
  if (hint==='progress') return {kind:'progress'}
  if (['stop','redirect','add'].includes(hint) && !/[\d一二三四五六七八九十零]+号|#/.test(s)) return {kind:hint,text:s,implicit:true}
}
