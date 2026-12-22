// 命令行入口：解析参数，分发到各模块。
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { HER_BIN, config, STATE_DIR, BRAIN, TZ, LOG_DIR } from './infrastructure/config.mjs'
import * as state from './infrastructure/scheduler/state.mjs'
import * as secrets from './infrastructure/secrets.mjs'
import { runJob, tick, dueJobs, retryNote, JOBS } from './infrastructure/scheduler/scheduler.mjs'
import { sendCard, cardsFor, tokenStatus } from './tools/feishu/feishu.mjs'
import { localDate, localStamp, redact, readJSON, log } from './infrastructure/util.mjs'

const pidAlive = (pid) => { try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' } }

const USAGE = `用法：
  her brain init "<伙伴名字>"                               在空目录中初始化私人记忆库
  her tick                                                 派一个 worker 跑到点的任务后立即退出（launchd 用；HER_TICK_INLINE=1 在前台跑）
  her run <${Object.keys(JOBS).join('|')}> [--dry-run] [--date YYYY-MM-DD]
  her status
  her tasks [ID] [--scope alpha|studio|personal] [--sessions] [--tools] [--runtime] [--stats]     --stats 任务可靠性，--runtime 执行步骤，--tools 查看工具调用记录，按任务或执行 ID 查看记录，工作范围可多选，--sessions 包含外部会话
  her eval                                                查看对话理解准确率和延迟对比
  her deploy [--wait <分钟>] | her deploy status            ~/her 的 HEAD 跑离线测试 → 部署到 ~/.her/app（线上 launchd / hooks / MCP 都跑它）；chat 空闲才重启
  her secret set <name> [account]     从 stdin 读值（终端里不回显）
  her secret get <name> [account]     只显示是否存在和长度
  her secret list
  her send-test
  her mcp
  her mcp-mail [--http <端口>]                             邮箱 MCP 服务器（stdio；--http 给 mcp-bridge 用，要令牌；搜索/读信/会话/建草稿/改草稿，没有发送）
  her chat [--stdin] [--no-send] [--fake-claude <path>]   飞书私聊机器人让本机 claude 干活（常驻）
  her chat stats [--days 7]                                飞书私聊运行耗时按 effort 汇总（中位总耗时 / 首字 / 轮数 / 花费）
  her attach <path> [--name <显示名>]                      在飞书私聊会话里把文件发到当前话题（读 HER_CHAT_REPLY_TO）
  her context [--for chat|terminal|codex] [--max <字符数>]  当前情境（时间、待办、今天推送过什么、最近会话）
  her handoff --transcript <jsonl> --session <id> [--cwd <cwd>] [--source terminal|feishu|codex] [--tool claude|codex]
  her handoff sweep [--dry-run]                            增量交接：闲置 ≥20 分钟、有新内容的 Claude Code / Codex 会话写交接（tick 每 30 分钟自动跑）
  her hook session-start|session-end                       Claude Code hooks 入口（从 stdin 读 hook JSON）
  her sync-codex [--file <AGENTS.md>]                      把 brain/CORE.md + preferences/general.md 同步进 ~/.codex/AGENTS.md
  her companion [status|pause|resume]                           Companion 的主动消息状态 / 暂停 / 恢复（her run companion --dry-run 看一次主动性决策）
  her companion preview [feishu|mail] [--dry-run]               发一张 [测试] 示例推送卡片（带头像）/ 一封 [测试] 示例邮件；--dry-run 只打印
  her companion preview draft <草稿 id> [--dry-run]              发一张 [测试] 草稿预览卡片（只读草稿，回复「发」不会发送）
  her companion voice [on|off]                                  Companion 的语音开关（运行时，存 Companion 状态）与今日用量
  her gate [status|on|off]                                 事件驱动的 Companion（飞书消息 / Gmail / 日程 → 百炼分诊 → Companion 决定发不发）状态与开关
  her gate run [--since 2h] [--no-send]                    手动跑一轮；--no-send 只打印会发什么，不发、不改水位线和任何状态
  her gate log [-n 20]                                     最近的分诊记录（~/.her/gate/decisions.jsonl）
  her voice say "<文字>" [--dry|--dry-run]                 用 Companion 的声音发一条语音到私聊；--dry 只合成到 ~/.her/tmp/voice-test.opus（照样计费）
  her follow [list|history|add <watch|promise|mine> YYYY-MM-DD HH:mm <事项>|done|cancel <编号>|snooze <编号> YYYY-MM-DD HH:mm]
  her cron [list]                                          定时任务（自定义 + 内置）
  her cron add --title <标题> --cron "<分 时 日 月 周>" --prompt <指令> [--catch-up-hours 6]
  her cron pause|resume|rm|run <编号>                      run：交给常驻的 her chat 立即跑一次（新话题）
  her cron set <内置任务|中文名> HH:MM | weekends on|off     改内置任务时间（写 ~/.her/config.json，下次 tick 生效）`

// --key value / --key=value → { key: value }（her handoff 等用）
export function parseFlags(argv, allowed) {
  const o = {}
  for (let i = 0; i < argv.length; i++) {
    const m = argv[i].match(/^--([a-z-]+)(?:=(.*))?$/)
    if (!m || !allowed.includes(m[1])) throw new Error(`未知参数：${argv[i]}（可用 ${allowed.map((a) => `--${a}`).join(' ')}）`)
    const v = m[2] ?? argv[++i]
    if (v == null || v === '') throw new Error(`--${m[1]} 需要一个值`)
    o[m[1]] = v
  }
  return o
}

export function parseArgs(argv) {
  const out = { _: [], dryRun: false, date: null }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--dry-run') out.dryRun = true
    else if (a === '--worker') out._.push(a) // her tick --worker（内部用）
    else if (a === '--date') out.date = argv[++i]
    else if (a.startsWith('--date=')) out.date = a.slice(7)
    else if (a === '-h' || a === '--help') out.help = true
    else out._.push(a)
  }
  if (out.date && !/^\d{4}-\d{2}-\d{2}$/.test(out.date)) throw new Error(`--date 需要 YYYY-MM-DD，收到 ${out.date}`)
  return out
}

async function readSecretFromStdin() {
  if (!process.stdin.isTTY) {
    let s = ''
    for await (const c of process.stdin) s += c
    return s.replace(/\r?\n$/, '')
  }
  process.stderr.write('输入值（不回显），回车结束：')
  process.stdin.setRawMode(true)
  return new Promise((resolve) => {
    let s = ''
    const onData = (buf) => {
      for (const ch of buf.toString('utf8')) {
        if (ch === '\r' || ch === '\n') { process.stdin.setRawMode(false); process.stdin.off('data', onData); process.stdin.pause(); process.stderr.write('\n'); return resolve(s) }
        if (ch === '\u0003') process.exit(130)
        if (ch === '\u007f') s = s.slice(0, -1)
        else s += ch
      }
    }
    process.stdin.on('data', onData)
  })
}

async function secretCmd([sub, name, account]) {
  const acct = account || (name === 'feishu' ? config.feishu.appId : 'default')
  if (sub === 'list') {
    const items = await secrets.list()
    console.log(items.length ? items.map((i) => `${secrets.PREFIX}${i.service}\t${i.account}`).join('\n') : '（钥匙串里没有 local-assistant.* 条目）')
    return 0
  }
  if (!name) throw new Error(USAGE)
  if (sub === 'set') { await secrets.set(name, acct, await readSecretFromStdin()); console.log(`已保存 ${secrets.PREFIX}${name} / ${acct}`); return 0 }
  if (sub === 'get') {
    const v = await secrets.get(name, acct)
    console.log(v == null ? `不存在：${secrets.PREFIX}${name} / ${acct}` : `存在：${secrets.PREFIX}${name} / ${acct}（${v.length} 个字符）`)
    return v == null ? 1 : 0
  }
  throw new Error(USAGE)
}

async function status() {
  const st = state.load()
  const now = new Date()
  const due = dueJobs(now, st)
  const dueNote = (name) => due.filter((d) => d.name === name).map((d) => (d.catchUp ? `  ← 待补跑 ${d.date}` : '  ← 到点待跑')).join('')
  console.log(`现在 ${localStamp(now)}（${TZ}）  brain: ${BRAIN}${fs.existsSync(BRAIN) ? '' : '（不存在）'}  state: ${STATE_DIR}`)
  console.log('\n任务：')
  for (const [name, c] of Object.entries(config.jobs)) {
    const j = st.jobs[name] || {}
    const held = readJSON(state.jobLockFile(name), null)
    const runningNote = held?.pid && pidAlive(held.pid) ? `  ← 运行中（pid ${held.pid}，${localStamp(new Date(held.at))} 开始）` : ''
    console.log(`  ${name.padEnd(13)} 每天 ${c.at}${c.weekends === false ? '（周末跳过）' : ''}  上次成功 ${j.lastSuccessAt || '—'}${j.watermark ? `  水位线 ${j.watermark}` : ''}${retryNote(st, name, localDate(now))}${runningNote || dueNote(name)}`)
    if (j.lastError) console.log(`  ${''.padEnd(13)} 最近错误（${j.lastError.at}）：${redact(j.lastError.message).slice(0, 200)}`)
  }
  const { gatherFacts, health, healthLines, CRITICAL } = await import('./infrastructure/health.mjs')
  const f = await gatherFacts({ probe: true }) // 会真调一次 claude：认证变量没加载时这里会报"未登录"
  if (f.configError) console.log(`\n⚠️ 配置：${f.configError}`)
  const { lark } = f
  console.log(`\n飞书用户身份（lark-cli）：${lark.ok ? `正常 ${lark.user}，access ${lark.tokenStatus}，refresh 到期 ${lark.refreshExpiresAt}` : `异常 —— 运行 lark-cli auth login（${lark.error || lark.tokenStatus}）`}`)
  for (const { name, profile, st } of f.extraLark) {
    console.log(`飞书 ${name}（lark-cli --profile ${profile}，todo 用）：${st.ok ? `正常 ${st.user}，refresh 到期 ${st.refreshExpiresAt}` : `异常 —— 运行 lark-cli --profile ${profile} auth login（${st.error || st.tokenStatus}）`}`)
  }
  console.log(`飞书机器人：app ${config.feishu.appId}，钥匙串 secret ${f.feishuSecret ? '存在' : '缺失（her secret set feishu）'}，tenant token ${tokenStatus()}`)
  const chat = readJSON(path.join(STATE_DIR, 'chat', 'state.json'), null)
  const chatLock = readJSON(path.join(STATE_DIR, 'chat', 'daemon.lock'), null)
  const threads = Object.values(chat?.threads || {})
  console.log(`飞书私聊（her chat）：${chatLock?.pid && pidAlive(chatLock.pid) ? `运行中 pid ${chatLock.pid}` : '未运行'}${chat ? `，进行中话题 ${threads.filter((t) => t.status === 'open').length}，待交接 ${threads.filter((t) => t.status === 'closed' && !t.handoffDone).length}，排队 ${chat.queue?.length || 0}，上次补收 ${chat.lastCatchUpAt ? localStamp(chat.lastCatchUpAt) : '—'}` : ''}${chat?.health?.at ? `，上次健康检查 ${localStamp(chat.health.at)}` : ''}`)
  {
    const { readRuns, summarize, statsLine } = await import('./infrastructure/observability/stats.mjs')
    console.log(`飞书私聊近 7 天按 effort（默认 ${config.chat.effort || 'claude 默认'}，详情 her chat stats）：${statsLine(summarize(readRuns()))}`)
  }
  {
    const { statusLine } = await import('./infrastructure/scheduler/schedules.mjs')
    console.log(statusLine())
  }
  if (config.companion?.enabled) {
    const { loadCompanionState, companionStatusLine } = await import('./core/settings.mjs')
    const { loadGateState } = await import('./life/initiative/state.mjs')
    const { careStatus } = await import('./life/initiative/rules.mjs')
    const lst = loadCompanionState()
    console.log(companionStatusLine(lst, { cfg: config.companion, care: careStatus(loadGateState(), { paused: lst.paused }) }))
    if (config.companion.voice) {
      const { voiceStatusLine } = await import('./tools/feishu/voice.mjs')
      console.log(voiceStatusLine({ keyOk: f.voiceKey ?? null }))
    }
    if (config.gate?.enabled) {
      const { gateStatusLine } = await import('./life/initiative/index.mjs')
      console.log(`${gateStatusLine({ st: f.gate.st })}；百炼 key ${f.gate.keyOk ? '存在' : `缺失（钥匙串 ${config.gate.bailian.keychainService} / ${config.gate.bailian.keychainAccount}）`}`)
    } else console.log('Companion 事件提醒：配置里关闭（config.gate.enabled=false）')
    if (config.companion.mail.enabled) console.log(`Companion 邮箱：${config.companion.mail.endpoint}，钥匙串 ${config.companion.mail.keychainService} ${f.companionMailToken ? '存在' : '缺失'}`)
  }
  if (!config.mail?.enabled) console.log('邮箱：未启用（config.mail.enabled=false）')
  else if (!f.mail.length) console.log('邮箱：没有配置账号')
  for (const r of f.mail || []) console.log(`邮箱 ${r.id}（${r.address}）：${r.ok ? '正常' : '异常'} —— ${r.detail}`)
  const { fallbackStatusLine } = await import('./infrastructure/models/gateway.mjs')
  const login = f.fallback.login || null
  const fbNote = !f.fallback.enabled ? '；GPT 兜底未启用' : login?.ok ? '；失败时由 GPT（codex）兜底' : `；⚠️ GPT 兜底不可用（${login?.text || '?'}）`
  console.log(f.claude.ok ? `claude：${f.claude.bin}（小模型 ${config.llm.small}，大模型 ${config.llm.big}）认证 正常（${(f.claude.ms / 1000).toFixed(1)}s）${fbNote}` : `claude：异常 —— ${f.claude.error}${fbNote}`)
  console.log(fallbackStatusLine({ st: f.fallback.st, login, secretLines: f.fallback.secretLines }))
  {
    const { deployStatus, deployStatusLine } = await import('./infrastructure/deploy.mjs')
    console.log(deployStatusLine(await deployStatus()))
  }
  const list = health(f)
  console.log(`\n${healthLines(list).join('\n')}`)
  return list.every((x) => x.ok || !CRITICAL.includes(x.key)) ? 0 : 1
}

// her companion preview：用真实的发送链路（sendCard + 头像 / trySendMail + HTML 模板）发一条示例，内容以 [测试] 开头；不碰主动消息的状态和名额
async function companionPreview(args) {
  const dry = args.includes('--dry-run')
  const channel = args.find((a) => !a.startsWith('--')) || 'feishu'
  const { signTitle } = await import('./mind/persona.mjs')
  const stamp = localStamp()
  if (channel === 'mail') {
    const { trySendMail, renderMailHtml } = await import('./tools/mail/outbound.mjs')
    const subject = '[测试] Companion 邮件模板'
    const text = `[测试] 这是一封示例邮件（${stamp}），用来看 Companion 邮件模板的排版和署名头像。\n\n第二段：收到就说明 her → Worker → Gmail 的发信链路是通的，不用回。`
    if (dry) { console.log(`主题：${subject}\n\n${renderMailHtml(text)}`); return 0 }
    const r = await trySendMail({ subject, text })
    if (r.error) { console.log(`没发出去${r.ambiguous ? '（不确定是否已发出）' : ''}：${r.error}`); return 1 }
    console.log(`已发送（message_id ${r.messageId}）`)
    return 0
  }
  if (channel === 'draft') return draftPreviewTest(args.filter((a) => !a.startsWith('--') && a !== 'draft'), dry)
  if (channel !== 'feishu') throw new Error('用法：her companion preview [feishu|mail|draft <草稿 id>] [--dry-run]')
  const { portraitKey } = await import('./tools/feishu/portrait.mjs')
  const title = signTitle('[测试] 推送卡片预览')
  const md = `[测试] 这是一张示例推送卡片（${stamp}），用来看头部的 Companion 头像和署名。\n\n- todo / 代码库日报 / 日报草稿 / 主动消息都用同样的头部\n- 收到说明头像上传和卡片发送都是通的`
  const note = '[测试] 这一行是 companion_note 的灰字位置'
  if (dry) { console.log(JSON.stringify(cardsFor(title, md, 'carmine', { icon: '<image_key>', note }), null, 2)); return 0 }
  const icon = await portraitKey()
  const ids = await sendCard(title, md, { template: 'carmine', icon, note, uuidSalt: stamp })
  console.log(`已发送（message_id ${ids.join(', ')}，${icon ? `头像 ${icon}` : '没取到头像'}）`)
  return 0
}

// her companion preview draft <草稿 id>：按守护进程同样的渲染发一张 [测试] 草稿预览卡片到私聊（顶层消息），看排版用。
// 不登记进 her chat 的状态：对这张卡片回复「发」不会发送（页脚写明）；只读草稿，不改不发
async function draftPreviewTest([draftId, account], dry) {
  if (!draftId) throw new Error('用法：her companion preview draft <草稿 id> [账号] [--dry-run]')
  const { mailbox, sendBlocker } = await import('./tools/mail/index.mjs')
  const { draftPreviewContent } = await import('./tasks/thread-state.mjs')
  const d = await mailbox().getDraft({ draftId, account })
  if (!d) throw new Error(`草稿 ${draftId} 不存在`)
  const blocked = sendBlocker(d)
  const c = draftPreviewContent(d, { blocked, chars: config.mail?.previewChars || 400, title: `[测试] 草稿预览 · 未发送${blocked ? '（请在 Gmail 发）' : ''}`, footer: `[测试] 这是排版测试卡片，没有登记：回复「发」不会发送。${blocked ? `正式卡片会注明：her 不代发（${blocked}）。` : '正式的预览卡片在这里写"对这张卡片回复「发」由 her 发出"。'}` })
  if (dry) { console.log(`${c.title}\n\n${c.md}`); return 0 }
  const { portraitKey } = await import('./tools/feishu/portrait.mjs')
  const { signTitle } = await import('./mind/persona.mjs')
  const icon = await portraitKey().catch(() => null)
  const ids = await sendCard(redact(signTitle(c.title)), redact(c.md), { template: c.template, icon, uuidSalt: `draft-preview-${draftId}-${localStamp()}` })
  console.log(`已发送（message_id ${ids.join(', ')}，草稿 ${d.draftId}${blocked ? `，不能代发：${blocked}` : ''}）`)
  return 0
}

// her cron：和飞书里的 /cron 共用 schedules.cronAction；add 走 createSchedule；run 只做标记，由常驻的 her chat 守护进程接手（约 30 秒内）
export async function cronCommand(args) {
  const sched = await import('./infrastructure/scheduler/schedules.mjs')
  if (args[0] === 'add') {
    const o = parseFlags(args.slice(1), ['title', 'cron', 'prompt', 'catch-up-hours'])
    for (const k of ['title', 'cron', 'prompt']) if (!o[k]) throw new Error(`her cron add 需要 --${k}`)
    const it = sched.createSchedule({ title: o.title, schedule: o.cron, prompt: o.prompt, catchUpHours: o['catch-up-hours'] }, { createdVia: 'cli' })
    console.log(`已建 #${it.id}：${sched.confirmTitle(it)}（cron ${it.cron}，补跑窗口 ${it.catchUpHours} 小时）`)
    return 0
  }
  const res = sched.cronAction(args)
  if (res.runId) {
    sched.updateSchedule(res.runId, (x) => { x.runNow = true })
    const lock = readJSON(path.join(STATE_DIR, 'chat', 'daemon.lock'), null)
    console.log(lock?.pid && pidAlive(lock.pid) ? `已请求 her chat 立即跑 #${res.runId}（约 30 秒内开始，结果是飞书里新的「⏰」卡片）。` : `已标记 #${res.runId} 立即运行，但 her chat 没在运行：它启动后才会跑。`)
    return 0
  }
  console.log(res.text.replace(/\*\*/g, '').replace(/`/g, '').replace(/\/cron/g, 'her cron'))
  return 0
}

// 派一个 her tick --worker：独立进程组（launchd 不会在 tick 退出时连带杀掉它），输出追加到 ~/.her/logs/tick-worker.log
export function spawnTickWorker({ spawnFn = spawn, bin = HER_BIN } = {}) {
  fs.mkdirSync(LOG_DIR, { recursive: true })
  const fd = fs.openSync(path.join(LOG_DIR, 'tick-worker.log'), 'a')
  try {
    const child = spawnFn(process.execPath, [bin, 'tick', '--worker'], { detached: true, stdio: ['ignore', fd, fd], env: process.env, cwd: STATE_DIR })
    child.unref()
    log(`tick：已派 worker pid ${child.pid}`)
    return child.pid
  } finally { fs.closeSync(fd) }
}

export async function main(argv) {
  // 这些命令自己解析参数（有 --name / --for 之类的选项）
  const [first, ...more] = argv
  if(first==='eval'){
    const {report}=await import('./core/evaluation.mjs')
    console.log(report())
    return 0
  }
  if (first === 'brain' && !more.includes('--help') && !more.includes('-h')) {
    if (more[0] !== 'init' || more.length !== 2) throw Error('用法：her brain init "<伙伴名字>"')
    const { initBrain } = await import('./memory/init.mjs')
    console.log(`已创建本地记忆库 ${initBrain(more[1])}`)
    return 0
  }
  if (first === 'hook') { process.env.HER_QUIET = '1'; const { hookCommand } = await import('./infrastructure/terminal/hooks.mjs'); return hookCommand(more) }
  if (first === 'attach') { const { attachCommand } = await import('./tools/work/attach.mjs'); return attachCommand(more) }
  if (first === 'context') {
    const { buildContext, parseContextArgs, LIMITS } = await import('./infrastructure/terminal/context.mjs')
    const o = parseContextArgs(more)
    console.log(buildContext({ kind: o.kind, max: o.max || LIMITS[o.kind] }))
    return 0
  }
  if (first === 'handoff') {
    if (more[0] === 'sweep') { // 手动跑一遍增量交接（tick 每 30 分钟自动跑）；--dry-run 只数候选
      const { sweepHandoffs } = await import('./infrastructure/terminal/handoff.mjs')
      const r = await sweepHandoffs({ dryRun: more.includes('--dry-run') })
      console.log(`增量交接：候选 ${r.candidates}${more.includes('--dry-run') ? '（--dry-run 只数候选）' : `，写了 ${r.done}，跳过 ${r.skipped}，失败 ${r.failed}，留到下次 ${r.deferred}${r.network ? '（网络不可用）' : ''}`}`)
      return 0
    }
    const { handoffSession } = await import('./infrastructure/terminal/handoff.mjs')
    const o = parseFlags(more, ['transcript', 'session', 'cwd', 'source', 'tool'])
    const r = await handoffSession({ transcript: o.transcript, session: o.session, cwd: o.cwd || null, source: o.source || 'terminal', tool: o.tool || 'claude' })
    console.log(r.status === 'done' ? `已写入 journal/${r.date}.md：${r.title}` : `跳过（${r.status}${r.reason ? `：${r.reason}` : ''}）`)
    return 0
  }
  if (first === 'companion') {
    const sub = more[0] || 'status'
    if (sub === 'pause' || sub === 'resume') {
      const { setPaused } = await import('./core/control.mjs')
      console.log(await setPaused(sub === 'pause', { said: `her companion ${sub}` }))
      return 0
    }
    if (sub === 'preview') return companionPreview(more.slice(1))
    if (sub === 'voice') {
      const v = more[1]
      if (v === 'on' || v === 'off') { const { setVoice } = await import('./core/control.mjs'); console.log(setVoice(v === 'on')); return 0 }
      if (v) throw new Error('用法：her companion voice [on|off]')
      const { voiceStatusLine, voiceKey } = await import('./tools/feishu/voice.mjs')
      console.log(voiceStatusLine({ keyOk: !!(await voiceKey().catch(() => null)) }))
      return 0
    }
    if (sub !== 'status') throw new Error('用法：her companion [status|pause|resume|preview|voice]')
    const { loadCompanionState, companionStatusLine } = await import('./core/settings.mjs')
    const { loadGateState } = await import('./life/initiative/state.mjs')
    const { careStatus, isCare } = await import('./life/initiative/rules.mjs')
    const st = loadCompanionState()
    const gst = loadGateState()
    console.log(companionStatusLine(st, { cfg: config.companion, care: careStatus(gst, { paused: st.paused }) }))
    for (const x of (gst.sent || []).filter(isCare).slice(-5)) console.log(`  ${localStamp(new Date(x.at))} ${x.channel}${x.mode === 'sleep' ? '（睡觉提醒）' : ''}：${x.text.replace(/\s+/g, ' ').slice(0, 60)}`)
    return 0
  }
  if (first === 'follow') { console.log((await import('./life/follow.mjs')).followCommand(more, { source:'cli' })); return 0 }
  if (first === 'cron') return cronCommand(more)
  if (first === 'voice') { const { voiceCommand } = await import('./tools/feishu/voice.mjs'); return voiceCommand(more) }
  if (first === 'gate') { const { gateCommand } = await import('./life/initiative/index.mjs'); return gateCommand(more) }
  if (first === 'sync-codex') {
    const { syncCodex, AGENTS_FILE } = await import('./infrastructure/terminal/codex-sync.mjs')
    const o = parseFlags(more, ['file'])
    const file = o.file || AGENTS_FILE
    const r = syncCodex({ file })
    console.log(`${file}：${{ written: '已写入', unchanged: '无变化', 'no-brain': 'brain 里没有 CORE.md / preferences/general.md，未写', broken: '标记不成对（需要恰好一对 <!-- her:brain:start --> … <!-- her:brain:end -->），未写；请手动修好或删掉残留的标记再重试' }[r]}`)
    return r === 'broken' ? 1 : 0
  }
  const args = parseArgs(argv)
  const [cmd, ...rest] = args._
  if (args.help || !cmd) { console.log(USAGE); return cmd ? 0 : 1 }
  try {
    switch (cmd) {
      case 'tick': {
        // launchd 同一个 label 同一时间只跑一个实例：tick 进程不退出，下一次 :00/:30 根本不会启动（2026-12-14 事故里 22:33 的 tick
        // 挂到第二天 10:14，期间一次 tick 都没起）。所以 launchd 起的 tick 只派一个脱离进程组的 worker 就退出，任务在 worker 里按任务锁跑
        if (!rest.includes('--worker') && process.env.HER_TICK_INLINE !== '1') { spawnTickWorker(); return 0 }
        await tick()
        try { const { syncCodex } = await import('./infrastructure/terminal/codex-sync.mjs'); const r = syncCodex({ onlyIfMarked: true }); if (r === 'written') log('sync-codex：~/.codex/AGENTS.md 已更新'); else if (r === 'broken') log('⚠️ sync-codex：~/.codex/AGENTS.md 的 her:brain 标记不成对，没有更新（手动修好后再跑 her sync-codex）') } catch (e) { log(`sync-codex 失败：${e.message}`) }
        return 0
      }
      case 'run': {
        const name = rest[0]
        if (!JOBS[name]) throw new Error(`需要任务名：${Object.keys(JOBS).join(' | ')}`)
        if (args.dryRun) process.env.HER_NO_SEND = '1' // dry-run 不发私信：ask() 兜底时的故障/恢复卡片也不发
        await runJob(name, { date: args.date || undefined, explicitDate: !!args.date, dryRun: args.dryRun }) // 非 dry-run 会拿这个任务的锁（~/.her/locks/<任务>.lock）
        return 0
      }
      case 'status': return await status()
      case 'deploy': { const { deployCommand } = await import('./infrastructure/deploy.mjs'); return await deployCommand(rest) }
      case 'secret': return await secretCmd(rest)
      case 'send-test': {
        const ids = await sendCard('her 测试', `这是一条测试私信（${localStamp()}）。\n\n- 机器人身份发送正常\n- 收到说明 \`her\` 的推送链路是通的`, { template: 'grey' })
        console.log(`已发送（message_id ${ids.join(', ')}）`)
        return 0
      }
      case 'tasks': {
        const {listTasks}=await import('./tasks/list.mjs')
        console.log(JSON.stringify(await listTasks(rest),null,2))
        return 0
      }
      case 'chat': {
        if (rest[0] === 'stats') { const { chatStats } = await import('./infrastructure/observability/stats.mjs'); console.log(chatStats(rest.slice(1))); return 0 }
        const { runChat } = await import('./core/daemon.mjs')
        return await runChat(rest)
      }
      case 'mcp-mail': {
        process.env.HER_QUIET = '1'
        // --http <端口>：给 mcp-bridge 节点 mcp/mail 用的 HTTP 版（只听 127.0.0.1，必须带钥匙串 her.mail-mcp / bridge 里的令牌）；默认 stdio
        const i = rest.indexOf('--http')
        if (i >= 0) {
          const port = Number(rest[i + 1])
          if (!(port > 0 && port < 65536)) throw new Error('用法：her mcp-mail --http <端口>')
          const token = await secrets.getService('her.mail-mcp', 'bridge')
          if (!token) throw new Error('钥匙串没有 her.mail-mcp / bridge（mcp-bridge 节点 mcp/mail 的访问令牌），见 README「邮箱 · mcp-bridge 节点」')
          const { handle } = await import('./channels/mcp/mail-server.mjs')
          const { serveHttp } = await import('./channels/mcp/rpc.mjs')
          await serveHttp(handle, { port, token })
          process.stderr.write(`her mcp-mail：HTTP 127.0.0.1:${port}/mcp（需要令牌）\n`)
          return new Promise(() => {}) // 常驻
        }
        const { serve } = await import('./channels/mcp/mail-server.mjs')
        await serve()
        return 0
      }
      case 'mcp': {
        process.env.HER_QUIET = '1' // stdout 只能有 JSON-RPC
        const { serve } = await import('./channels/mcp/brain-server.mjs')
        await serve()
        return 0
      }
      default: throw new Error(`未知命令：${cmd}\n${USAGE}`)
    }
  } catch (e) {
    e.message = redact(e.message)
    throw e
  }
}
