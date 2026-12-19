// her run companion [--dry-run]：主动引擎（src/life/initiative/）只跑 activity 来源一轮——立即评估一次主动关心（不等 30 分钟一次的检查），
// 限流（暂停 / 每天 3 条 / 间隔 / 安静时段 / 睡觉提醒）照样全部生效。--dry-run 照样调模型看决策，不发、不改任何状态；被限流挡住也给出决策和原因。
// 原来 her tick 里的 companionTick 已并进常驻 her chat 的主动引擎（和事件提醒同一条流水线、同一套限流），tick 不再跑它。
import { clip, oneLine } from '../../infrastructure/util.mjs'
import { runCycle, runCycleLocked } from './index.mjs'
import { CARE_LABEL } from './rules.mjs'

export function describe(r) {
  if (r.skipped) return `companion：不评估（${r.skipped === 'locked' ? '主动引擎正在别的进程里跑一轮' : r.skipped === 'no-sources' || r.skipped === 'config-off' ? '主动消息已在配置里关闭' : r.skipped}）`
  const c = r.care
  if (!c) return 'companion：这次没有生成主动关心评估'
  const d = c.decision
  if (c.sent) return `companion：已发（${d.channel}${c.mode === 'sleep' ? '，睡觉提醒' : ''}）「${clip(oneLine(d.text), 60)}」——${d.reason}`
  if (!d) return `companion：不评估（${CARE_LABEL[c.blocked] || c.blocked || c.error}）`
  const head = c.blocked && !c.recheck ? `（硬规则：${CARE_LABEL[c.blocked] || c.blocked}，dry-run 照样看决策）` : ''
  return `companion：${d.send ? `会发 ${d.channel}${d.subject ? `「${d.subject}」` : ''}` : '不发'}${c.recheck ? `（发送前复核未通过：${CARE_LABEL[c.blocked] || c.blocked}）` : ''}${c.error ? `（${c.error}）` : ''}${head}\n${d.text ? `内容：${d.text}\n` : ''}依据：${d.reason || '（无）'}`
}

export async function run(ctx) {
  const opts = { now: ctx.now, noSend: !!ctx.dryRun, only: ['activity'], force: true }
  const r = ctx.dryRun ? await runCycle(opts) : await runCycleLocked(opts)
  return { summary: describe(r) }
}
