import path from 'node:path'
import {readJSON,writeFileAtomic} from '../util.mjs'

// No message IDs, audio, free text or tool output.
export function quality(dir,name='quality.json',delay=0) {
  const file=path.join(dir,name)
  const samples=readJSON(file,[])
  let timer
  function flush(){
    clearTimeout(timer)
    timer=undefined
    try{writeFileAtomic(file,JSON.stringify(samples),0o600)}catch{}
  }
  function record(kind,ms) {
    try {
      samples.push({at:Date.now(),kind,...(Number.isFinite(ms)?{ms:Math.max(0,Math.round(ms))}:{})})
      if (samples.length>500) samples.splice(0,samples.length-500)
      if(!delay)flush()
      else timer??=setTimeout(flush,delay).unref()
    } catch {} // Telemetry must never terminate a call.
  }
  function summary(mobile=false) {
    const recent=samples.filter(x=>Date.now()-x.at<86400000)
    const count=k=>recent.filter(x=>x.kind===k).length
    const stats=k=>{
      const xs=recent.filter(x=>x.kind===k).map(x=>x.ms).sort((a,b)=>a-b)
      const pct=q=>xs[Math.ceil(q*xs.length)-1]
      return xs.length ? xs.length+' 次，P50 '+pct(.5)+' ms，P95 '+pct(.95)+' ms' : '暂无样本'
    }
    if(mobile)return '手机决策（近 24 小时，最多 500 步）'+
      '\n手机控件 '+stats('device')+' · 本地 '+stats('local')+' · 经验复用 '+stats('replay')+' · 手机缓存命中 '+count('deviceHit')+' 次 · Mac 核验命中 '+count('hit')+' 次 / 导航 '+(count('nav')+count('device'))+' 步\n模型 '+stats('model')+' · 视觉 '+stats('vision')
    return '近 24 小时（最多 500 条事件）\n转写完成到首包下发 '+stats('first')+'\n到手机起播回执 '+stats('audible')+
      '\n并行委派规划 '+stats('parallelPlan')+' · 起播 '+stats('parallelAudible')+' · 后台结果起播 '+stats('resultAudible')+
      '\n转写到记忆或上下文回答首包 '+stats('grounded')+'\n转写后等分诊 '+stats('intent')+
      '\n预生成命中 '+count('speechPrefetchHit')+' / '+count('speechPrefetch')+' · 转写变化 '+count('speechPrefetchTextChanged')+' · 上下文变化 '+count('speechPrefetchContextChanged')+' · 无结果 '+count('speechPrefetchEmpty')+' · 动作重判 '+count('speechPrefetchUnsafe')+
      '\n记忆检索 '+stats('lookup')+'\n回答生成 '+stats('answer')+'\n合成首段 '+stats('synthesis')+
      '\n记忆播音 · 豆包 '+count('nativeRecall')+' · 本机备用 '+count('fallbackRecall')+
      '\n检测到插话至下发停播 '+stats('clearSent')+
      '\n播完 '+count('played')+' · 打断 '+count('interrupt')+'（耳机提前停播 '+count('headsetCut')+'） · 重连 '+count('reconnect')+
      '\n空转写 '+count('empty')+' · 超时 '+count('timeout')+' · 错误 '+count('error')+' · 异常断开 '+count('drop')
  }
  return {record,flush,summary:()=>summary(),mobileSummary:()=>summary(true)}
}
