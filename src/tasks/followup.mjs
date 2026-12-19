// 只把新消息交给分诊模型。会话、工具输出和运行位置留在本机。
import { decisionAnswers } from '../infrastructure/models/gateway.mjs'
import { clip, containsSecret } from '../infrastructure/util.mjs'
import { fmtDuration } from './thread-state.mjs'

const intent = {
  type: 'choice',
  instructions: '用户 在一个任务仍在执行时发来新消息。只判断他本人对当前任务的意图，引用、假设、讨论、要求停止某个外部服务都不是取消本次任务。优先识别暂停和纠正。暂停并给出下一步或限制条件选 redirect。',
  criteria: {
    runtime: '只在问当前助手运行在哪台机器、用哪个模型或执行器。',
    progress: '只在问当前任务做到哪里、在做什么、是否还在跑。',
    stop: '仅仅要求助手暂停或取消当前任务，没有指定停止对象、后续要求或其他动作。',
    redirect: '立即打断并调整当前任务：改变方向、限制操作、撤回授权、要求先回答或先做另一件事。',
    add: '操作具体对象（如停止某个服务）、普通追问、顺便补充、附加任务、闲聊，或其他情况。',
  },
}

export async function classifyFollowup(text) {
  if (!text || text.length > 1000 || containsSecret(text)) return 'add'
  const answers = await decisionAnswers({message:text}, {intent}, {timeoutMs:1200})
  const a = answers?.intent
  if (!Object.hasOwn(intent.criteria, a?.choice)) return null
  // 只有明确的纯停止才丢弃本轮。混合请求中断后仍把完整原文交给当前会话。
  const score = a.probabilities?.[a.choice] || 0
  if (a.choice === 'stop' && score < 0.97) return score >= 0.7 ? 'redirect' : 'add'
  if (a.choice === 'redirect' && score < 0.7) return 'add'
  return a.choice
}

export function liveStatus(cur, now) {
  const s = cur.info
  const host = cur.host || (process.platform === 'darwin' ? '本机 Mac' : '本机 ' + process.platform)
  const engine = cur.engine || '正在启动'
  const model = cur.model ? '模型 ' + cur.model : '模型尚未确认'
  const progress = s?.liveText || s?.lastText
  return [
    '这个话题的主会话在' + host + '，' + engine + '，' + model + '。',
    '已运行 ' + fmtDuration(now - cur.startedAt) + (s?.lastTool ? '，最近使用了 ' + s.lastTool : '') + '。',
    progress && '最近的输出\n' + clip(progress, 500),
  ].filter(Boolean).join('\n\n')
}
