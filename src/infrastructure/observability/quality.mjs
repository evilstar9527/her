import path from 'node:path'
import {queueQuality} from '../storage/state.mjs'
import {readJSON,writeFileAtomic} from '../util.mjs'

// No message IDs, audio, free text or tool output.
export function quality(dir,name='quality.json',delay=0) {
  const file=path.join(dir,name)
  const samples=readJSON(file,[])
  let timer
  function flush(){
    clearTimeout(timer)
    timer=undefined
    try{if(!queueQuality(file,samples))writeFileAtomic(file,JSON.stringify(samples),0o600)}catch{}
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
    return '近 24 小时（最多 500 条事件）\n转写完成到首包下发 '+stats('first')+
      '\n远端派发 '+stats('dispatchReady')+' · 执行结束 '+stats('remoteDone')+' · 待核实 '+count('remoteUnknown')+
      '\n停止确认 '+stats('stopConfirmed')+' · 停止未确认 '+count('stopUnconfirmed')+' · 接管 '+stats('attachReady')+' · 接管未核实 '+count('attachLost')+
      '\n远端断线 '+count('remoteDisconnected')+' · 重连恢复 '+stats('remoteReconnected')+
      '\n切换设备 '+count('rerouted')+' · 后台决策 '+stats('workerDone')+' · 决策失败 '+count('workerFailure')+
      '\n任务列表 '+stats('taskBoardReady')+' · 详情 '+stats('taskDetailReady')+' · 暂不可用 '+count('taskDetailUnavailable')+
      '\n提交响应 '+stats('taskSubmission')+' · 提交异常 '+count('taskSubmissionError')+' · 存储重试 '+count('dialogBusy')+
      '\n会话投递受理 '+stats('sessionAccepted')+' · 拒绝 '+count('sessionRejected')+'（锁屏 '+count('sessionLocked')+'） · 未核实 '+count('sessionUnknown')+' · 观察到回显 '+stats('sessionEcho')+
      '\n监听失败 '+count('listenerFailed')+' · 恢复 '+count('listenerRecovered')+'\n到手机起播回执 '+stats('audible')+
      '\n并行委派规划 '+stats('parallelPlan')+' · 起播 '+stats('parallelAudible')+' · 后台结果起播 '+stats('resultAudible')+
      '\n转写到记忆或上下文回答首包 '+stats('grounded')+'\n转写后等分诊 '+stats('intent')+
      '\n预生成提前量 '+stats('speechLead')+' · 更新 '+count('speechPrefetchRefresh')+' · 转写纠正 '+count('spellingCorrected')+
      '\n预生成命中 '+count('speechPrefetchHit')+' / '+count('speechPrefetch')+' · 转写变化 '+count('speechPrefetchTextChanged')+' · 上下文变化 '+count('speechPrefetchContextChanged')+' · 无结果 '+count('speechPrefetchEmpty')+' · 动作重判 '+count('speechPrefetchUnsafe')+
      '\n记忆检索 '+stats('lookup')+'\n回答生成 '+stats('answer')+'\n合成首段 '+stats('synthesis')+
      '\n记忆播音 · 豆包 '+count('nativeRecall')+' · 本机备用 '+count('fallbackRecall')+
      '\n检测到插话至下发停播 '+stats('clearSent')+
      '\n播完 '+count('played')+' · 打断 '+count('interrupt')+'（耳机提前停播 '+count('headsetCut')+'） · 重连 '+count('reconnect')+
      '\n空转写 '+count('empty')+' · 超时 '+count('timeout')+' · 错误 '+count('error')+' · 异常断开 '+count('drop')
  }
  // Last observed evidence only. Silence must not be reported as a successful check.
  function health(){
    const recent=samples.filter(x=>Date.now()-x.at<86400000)
    return [['通话','callReady','drop'],['转写','asrFinal','asrStalled'],['起播','audible','replyStalled'],
      ['记忆检索','lookup','recallUnavailable'],['记忆整理','reflectionOK','reflectionFailure']].map(([label,ok,error])=>{
      const sample=recent.findLast(x=>x.kind===ok||x.kind===error)
      return label+' '+(!sample?'无记录':sample.kind===ok?'正常':'异常')
    })
  }
  function latency(){
    const recent=samples.filter(x=>x.at>=Date.now()-86400000)
    const result={}
    for(const key of ['taskBoardReady','taskDetailReady','taskSubmission','sessionEcho','phoneEcho','phoneReply','first','answer','audible','lookup']){
      const rows=recent.filter(x=>x.kind===key&&Number.isFinite(x.ms))
      if(!rows.length)continue
      const ms=rows.map(x=>x.ms).sort((a,b)=>a-b)
      result[key]={n:ms.length,p50:ms[Math.ceil(ms.length*.5)-1],p95:ms[Math.ceil(ms.length*.95)-1],at:rows.at(-1).at}
    }
    return result
  }
  return {record,flush,health,latency,summary:()=>summary(),mobileSummary:()=>summary(true)}
}
