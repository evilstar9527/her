// 健康检查：her status 判 ✗/⚠️ 的那套逻辑抽出来。gatherFacts() 现查各项原始事实（lark-cli、钥匙串、codex 登录、邮箱 token、各状态文件），
// health(facts) 纯函数 → [{ key, ok, label, detail, own? }]。her status 打印它；her chat 每小时查一次，失败的集合变了才推一张卡片（healthChange / healthCard）。
// own=true：有自己的即时提醒（claude 中转故障卡片见 fallback.mjs，定时任务失败卡片见 scheduler），健康卡片不重复报，只在 her status 里列出。
import { config, readOverrides } from './config.mjs'
import * as state from './scheduler/state.mjs'
import * as secrets from './secrets.mjs'
import { larkAuthStatus } from '../tools/feishu/feishu.mjs'
import { clip, localStamp, redact } from './util.mjs'
import { exhausted } from './retry.mjs'
import { JOB_RETRY } from './scheduler/scheduler.mjs'

// her status 的退出码只看这几项（install.sh 据此决定加不加载 launchd）
export const CRITICAL = ['config', 'lark', 'feishu-bot', 'claude']

const settle = (p, fallback) => Promise.resolve().then(() => p).catch((e) => fallback(e))

// probe=true：真调一次 claude（her status）；否则 claude 的状态取兜底故障记录（守护进程每小时查，不花钱）
export async function gatherFacts({ probe = false, cfg = config } = {}) {
  const f = { configError: readOverrides().error, jobsCfg: cfg.jobs, jobs: state.load(), now: Date.now() }
  f.lark = await larkAuthStatus()
  f.extraLark = await Promise.all((cfg.feishu.extraAccounts || []).map(async (a) => ({ name: a.name, profile: a.profile, st: await larkAuthStatus(a.profile) })))
  f.feishuSecret = (await settle(secrets.get('feishu', cfg.feishu.appId), () => null)) != null
  const fb = await import('./models/gateway.mjs')
  if(process.env.HER_EDGE_DIR){
    f.cloud=true
    f.claude=await settle((async()=>{
      if(!await fb.deepseekKey())return {ok:false,error:'缺少云端凭据'}
      return {ok:!probe||/^ok$/i.test(await fb.cloudText('只回复 ok',{timeoutMs:12000,fallback:false}))}
    })(),()=>({ok:false,error:'云端模型不可用'}))
  }else{
    f.fallback = { enabled: !!cfg.llm.fallback?.enabled, st: fb.loadFallbackState(), secretLines: fb.codexInstructionSecrets() }
    if (f.fallback.enabled) f.fallback.login = await fb.codexLoginStatus()
    if (probe) {
      const llm = await import('./models/gateway.mjs')
      f.claude = await settle((async () => { const bin = llm.resolveClaude(); const p = await llm.probe(); return { ok: p.ok, ms: p.ms, bin, error: p.ok ? null : '返回内容不对' } })(), (e) => ({ ok: false, error: redact(e.message) }))
    }
  }
  if (cfg.mail?.enabled) {
    const { mailbox } = await import('../tools/mail/index.mjs')
    f.mail = await settle(mailbox().status(), (e) => [{ id: '?', address: '?', ok: false, detail: `状态检查失败：${redact(e.message)}` }])
  }
  if (cfg.companion?.enabled) {
    if (cfg.companion.voice?.enabled) f.voiceKey = !!(await settle((await import('../tools/feishu/voice.mjs')).voiceKey(), () => null))
    if (cfg.companion.mail?.enabled) f.companionMailToken = !!(await settle(secrets.getService(cfg.companion.mail.keychainService, cfg.companion.mail.keychainAccount), () => null))
    if (cfg.gate?.enabled) {
      const { loadGateState } = await import('../life/initiative/state.mjs')
      f.gate = { st: loadGateState(), keyOk: !!(await settle((await import('./models/gateway.mjs')).bailianKey(), () => null)) }
    }
  }
  return f
}

const SOURCE_NAME = { feishu: '飞书', gmail: 'Gmail', calendar: '日历' }

// 纯函数：事实 → 检查项。没查的（事实为 undefined）不出现
export function health(f) {
  const out = []
  const add = (key, ok, label, detail = '', own = false) => out.push({ key, ok: !!ok, label, detail: ok ? '' : detail, ...(own ? { own: true } : {}) })
  add('config', !f.configError, '配置文件', `~/.her/config.json 读不出来，正在用默认值跑：${f.configError}`)
  if (f.lark) add('lark', f.lark.ok, '飞书用户登录', `运行 lark-cli auth login（${f.lark.error || f.lark.tokenStatus || '?'}）`)
  for (const a of f.extraLark || []) add(`lark:${a.profile}`, a.st.ok, `飞书 ${a.name} 账号登录`, `运行 lark-cli --profile ${a.profile} auth login（${a.st.error || a.st.tokenStatus || '?'}）`)
  if (f.feishuSecret != null) add('feishu-bot', f.feishuSecret, '飞书机器人密钥', '钥匙串缺飞书机器人 secret：her secret set feishu')
  const outage = f.fallback?.st?.outage
  if (f.claude) add('claude', f.claude.ok, f.cloud?'DeepSeek':'Claude', clip(f.claude.error || '', 200), true)
  else if (f.fallback) add('claude', !outage, 'Claude', `中转故障中（${outage ? localStamp(new Date(f.fallback.st.since)) : ''} 起），由 GPT 兜底`, true)
  if (f.fallback?.enabled && f.fallback.login) add('gpt-fallback', f.fallback.login.ok, 'GPT 兜底', `codex 不可用：${clip(f.fallback.login.text || '', 120)}`)
  if (f.fallback?.secretLines) add('codex-agents', !f.fallback.secretLines.length, 'Codex 全局说明', `~/.codex/AGENTS.md 第 ${f.fallback.secretLines.join('、')} 行像密钥：每次 GPT 兜底都会发给模型，删掉并吊销`)
  for (const name of Object.keys(f.jobsCfg || {})) {
    const j = f.jobs?.jobs?.[name] || {}
    const a = j.attempts
    const failing = !!a?.date && !(j.lastSuccessDate >= a.date)
    add(`job:${name}`, !failing, `任务 ${name}`, failing ? `${a.date} 那次连续失败 ${a.count} 次${exhausted(a, JOB_RETRY) ? '，已放弃自动重试' : ''}：${clip(redact(j.lastError?.message || ''), 160)}` : '', true)
  }
  for (const r of f.mail || []) add(`mail:${r.id}`, r.ok, `邮箱 ${r.address}`, clip(redact(r.detail || ''), 200))
  if (f.gate) {
    for (const [k, v] of Object.entries(f.gate.st.unauthorized || {})) add(`gate:${k}`, false, `事件提醒的${SOURCE_NAME[k] || k}`, `未授权，已停止拉取：${v.error}`)
    add('bailian', f.gate.keyOk, '百炼 key', `钥匙串缺 ${config.gate.bailian.keychainService} / ${config.gate.bailian.keychainAccount}（事件提醒没法分诊）`)
  }
  if (f.voiceKey != null) add('voice', f.voiceKey, '语音 key', '缺少语音合成服务凭据')
  if (f.companionMailToken != null) add('companion-mail', f.companionMailToken, 'Companion 邮箱', `钥匙串缺 ${config.companion.mail.keychainService}（Companion 收发不了信）`)
  return out
}

// 纯函数：上次已通知过的失败 { key: label } + 这次的结果 → 这次失败的集合、新坏的、好了的（own 的不算）
export function healthChange(prev = {}, list) {
  const bad = list.filter((x) => !x.ok && !x.own)
  const failing = Object.fromEntries(bad.map((x) => [x.key, x.label]))
  const degraded = bad.filter((x) => !(x.key in prev))
  const recovered = Object.entries(prev).filter(([k]) => !(k in failing)).map(([key, label]) => ({ key, label }))
  return { failing, degraded, recovered, changed: degraded.length + recovered.length > 0 }
}

// 一张卡片：变差 / 恢复。maid：Companion 伙伴口吻（有 Companion 时），否则中性；都尽量短
export function healthCard({ failing, degraded, recovered }, { maid = true } = {}) {
  const lines = [...degraded.map((x) => `- ✗ **${x.label}**：${x.detail}`), ...recovered.map((x) => `- ✓ **${x.label}** 恢复了`)]
  const still = Object.keys(failing).length - degraded.length
  if (degraded.length) {
    return {
      title: maid ? `有 ${degraded.length} 处出了点状况` : `her：${degraded.length} 项异常`,
      md: `${lines.join('\n')}\n\n${still > 0 ? `（另外还有 ${still} 项之前就没好。）` : ''}${maid ? '修好之后我会再告诉您。' : '恢复后会再通知。'}`,
      template: 'orange',
    }
  }
  const left = Object.values(failing)
  return {
    title: maid ? '都恢复正常了' : 'her：已恢复',
    md: `${lines.join('\n')}${left.length ? `\n\n还没好：${left.join('、')}` : ''}`,
    template: left.length ? 'orange' : 'green',
  }
}

// her status 的一段
export function healthLines(list) {
  const bad = list.filter((x) => !x.ok)
  return bad.length ? [`健康检查：${bad.length} 项异常`, ...bad.map((x) => `  ✗ ${x.label}：${x.detail}`)] : [`健康检查：${list.length} 项全部正常`]
}
