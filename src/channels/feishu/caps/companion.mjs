// Companion 控制：头像（启动时最多等 5 秒，之后每 10 分钟刷新）、顶层整句的"别来烦我""恢复主动"、/companion [pause|resume|voice on|off|gate on|off]、/status 里的 Companion 状态。
// 人格提示、署名在 d.companion（core/control.mjs 的 chatCompanion()）里；没有 Companion（测试默认）时这里什么都不做，/companion 回复"没有启用"
import { parseCompanionControl } from '../../../core/settings.mjs'
import { parseCommand } from '../../../tasks/thread-state.mjs'

const ICON_MS = 10 * 60 * 1000

export function companionCap(d) {
  let lastIcon = 0
  const refreshIcon = async () => {
    if (!d.companion) return
    try { d.icon = (await d.companion.iconKey()) || null } catch { d.icon = null }
  }
  return {
    name: 'companion',
    refreshIcon,
    async onStart() { lastIcon = d.now(); await Promise.race([refreshIcon(), new Promise((r) => setTimeout(r, 5000).unref?.())]) }, // 上传卡住不拖慢启动；没取到的卡片先不带头像
    onHeartbeat(t) { if (t - lastIcon >= ICON_MS) { lastIcon = t; refreshIcon() } },
    // 顶层发的、整句就是"别来烦我""恢复主动"的短消息：直接处理，不交给 claude。话题里的回复是在跟正在干活的会话说话，一律交给 claude
    async onMessage(msg, { plain, catchUp }) {
      if (!plain || !d.companion || msg.threadId || msg.rootId || msg.replyTo || parseCommand(msg.text)) return null
      const a = parseCompanionControl(msg.text)
      if (!a) return null
      d.save()
      d.logReceived(msg, catchUp)
      await d.command({ cmd: 'companion', rest: a, said: msg.text }, msg)
      return 'command'
    },
    onCommand({ cmd, rest, said = '' }, msg, r) { if (cmd === 'companion') return companionCommand(d, rest, said, r) },
    statusLines: () => (d.companion ? d.companion.statusLine().split('\n').map((l) => `- ${l}`) : []),
  }
}

async function companionCommand(d, rest, said, r) {
  const companion = d.companion
  if (!companion) return r(d.label('/companion'), 'Companion 没有启用（config.companion.enabled=false）。')
  const a = rest.toLowerCase().replace(/\s+/g, ' ')
  const toggle = (v, set) => { try { return set(v === 'on') } catch (e) { return `没改成：${e.message}` } }
  if (/^voice( |$)/.test(a)) {
    const v = a.slice(6).trim()
    if (!companion.voice) return r('语音', '语音没有配置（config.companion.voice）。')
    if (v === 'on' || v === 'off') return r(v === 'on' ? '语音已打开' : '语音已关闭', toggle(v, (on) => companion.voice.set(on)))
    return r('语音', `${companion.statusLine().split('\n').filter((l) => l.startsWith('Companion 语音')).join('\n')}\n\n\`/companion voice on\` / \`/companion voice off\` 打开 / 关闭。`)
  }
  if (/^gate( |$)/.test(a)) {
    const v = a.slice(5).trim()
    const gate = d.cap.gate
    if (!gate) return r('事件提醒', '事件提醒没有在这个进程里运行（--stdin / --no-send，或 Companion 未启用）。')
    if (v === 'on' || v === 'off') {
      const md = toggle(v, (on) => gate.set(on))
      if (v === 'on') gate.poll('gate-on')
      return r(v === 'on' ? '事件提醒已打开' : '事件提醒已关闭', md)
    }
    let line
    try { line = gate.statusLine() } catch (e) { line = `读取失败：${e.message}` }
    return r('事件提醒', `${line}\n\n\`/companion gate on\` / \`/companion gate off\` 打开 / 关闭；对提醒卡片回复「有用」或「没必要」，我会记住。`)
  }
  if (a === 'pause' || a === 'resume') {
    let md
    try { md = await companion.control(a, { said: said || `/companion ${a}` }) } catch (e) { md = `没改成：${e.message}` }
    return r(a === 'pause' ? '已暂停主动消息' : '已恢复主动消息', md)
  }
  return r('状态', `${companion.statusLine()}\n\n\`/companion pause\` 暂停主动消息，\`/companion resume\` 恢复（也可以直接说"别来烦我""恢复主动"）；\`/companion voice on|off\` 打开 / 关闭语音；\`/companion gate on|off\` 打开 / 关闭事件提醒（有人找您、日程要开始时看情况禀报您）。`)
}
