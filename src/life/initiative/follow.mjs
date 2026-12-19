import { activeFollow, changeFollow, follow } from '../follow.mjs'
import { clip, containsSecret, localStamp, oneLine, parseLocalStamp, redact, run } from '../../infrastructure/util.mjs'
import { mdEscape } from '../../tasks/thread-state.mjs'
import { decideDelivery } from './rules.mjs'
import { loadGateState } from './state.mjs'
import { deliver } from './deliver.mjs'
import { recentState } from '../../infrastructure/terminal/context.mjs'

const HOUR = 3600000

// 只从本人明确的回复提取，原消息、附件、转发不作为执行指令。重叠拉取按原消息 id 去重。
export function captureReplies(messages, { now, file, botChatId }) {
  for (const m of messages) {
    if (!m.id || !m.isMe || m.sensitive || m.chatId === botChatId || !m.replyTo || !m.parent) continue
    const text = oneLine(m.text)
    if (!/^我(?:来|会|再|先|稍后|等会儿?|晚点|一会儿?)?(?:看看|查一下|确认一下|处理一下|跟进一下|排查一下|帮你看一下)[。！!，,~～]?$/.test(text)) continue
    const subject = oneLine(m.parent.text)
    if (!subject || containsSecret(subject) || /https?:|验证码|密码|口令/i.test(subject)) continue
    const at = parseLocalStamp(m.time).getTime() + 2 * HOUR
    if (!Number.isFinite(at)) continue
    follow({ action:'add', kind:'mine', title: clip(subject, 100), at: localStamp(new Date(Math.max(at, now + 60000))) }, { file, now, source:'mine:' + m.id })
  }
}

// GitHub 只接受结构化仓库和 PR 编号。不执行用户文本或模型生成的命令。
async function checkPR(ref) {
  const [repo, number] = ref.split('#')
  const { stdout } = await run('gh', ['pr','view',number,'--repo',repo,'--json','state'], { timeout: 20000 })
  return JSON.parse(stdout).state
}

export async function checkProgress(x, ctx) {
  if (x.pr) {
    try {
      const state = await (ctx.deps.checkPR || checkPR)(x.pr)
      if (state === 'MERGED') return { text: x.pr + ' 已合并。', done: true }
      if (state === 'CLOSED') return { text: x.pr + ' 已关闭，未合并。', done: true }
      if (state === 'OPEN') return { text: x.pr + ' 仍在等待合并。', again: true }
    } catch {}
    return { text: '暂时没能读到 PR 状态。', again: true }
  }
  const recent = (ctx.deps.recent || recentState)({ root: ctx.root, now: ctx.now, rich: true, history: [] })
  const match = recent.split('\n').find(s => s.includes(x.check || x.title) && !containsSecret(s))
  return { text: match ? '最近的记录提到「' + clip(redact(oneLine(match)), 140) + '」。现在有结果了吗？' : '最近的待办和交接里没找到确切结果。现在有进展了吗？' }
}

export async function runFollow(ctx) {
  const { t, deps, cfg, stateFile } = ctx
  const file = deps.followFile
  const x = activeFollow(file).find(x => x.status === 'open' && Math.max(x.at, x.retryAt || 0) <= t)
  if (!x) return
  const ev = { id: 'follow:' + x.id + ':' + x.rev, source: 'follow', from: 'Companion', subject: '#' + x.id }
  const allowed = () => decideDelivery([ev], { st: loadGateState(stateFile), now: ctx.sendAt(), cfg, paused: ctx.companionState().paused }).send.length
  // 卡片已发而 follow 状态尚未提交就退出：从 gate 的交付记录恢复，绝不重发。
  const receipt = loadGateState(stateFile).sent.find(s => s.eventIds?.includes(ev.id))
  if (receipt) {
    if (!receipt.pending || t - receipt.at > 15 * 60000) changeFollow(db => {
      const y = db.items.find(y => y.id === x.id && y.rev === x.rev)
      if (y) Object.assign(y, { status:'waiting', rev:y.rev + 1, cardId:receipt.cardId, updated:t,
        result:receipt.pending ? '上次投递结果未知，等待核实' : '已投递，等待反馈' })
    }, file)
    return
  }
  if (!allowed()) return
  const progress = await checkProgress(x, ctx)
  if (!allowed() || !activeFollow(file).some(y => y.id === x.id && y.rev === x.rev)) return
  const again = x.pr ? progress.again && (x.sent || 0) < 2 : x.kind !== 'mine' && !x.sent
  const hours = x.pr ? 6 : 24
  const intro = x.kind === 'promise' ? '答应您跟进的' : x.kind === 'mine' ? '您说要回头看的' : '您让我留意的'
  const text = intro + '「' + mdEscape(x.title) + '」\n\n' + mdEscape(progress.text) +
    (again ? ' 我会在 ' + hours + ' 小时后再查。' : '') + '\n\n跟进 #' + x.id +
    (progress.done ? ' · 已报告结果' : ' · 回复「已完成」「取消跟进」「稍后提醒」（延后两小时）')
  const result = await deliver({ kind:'event', events:[ev], d:{ text, eventIds:[ev.id] } }, { ...ctx, sendAt:ctx.sendAt() })
  if (result.blocked) return
  changeFollow(db => {
    const y = db.items.find(y => y.id === x.id && y.rev === x.rev)
    if (!y) return
    if (!result.sent) { y.retryAt = t + 15 * 60000; return }
    y.rev++
    y.sent = (y.sent || 0) + 1
    y.updated = t
    y.cardId = result.cardId
    y.result = progress.text
    y.status = progress.done ? 'done' : again ? 'open' : 'waiting'
    if (again) y.at = t + hours * HOUR
  }, file)
  return result
}
