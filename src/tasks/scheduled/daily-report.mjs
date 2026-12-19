// 我的日报草稿：窗口内会话活动 + 我创建/合入/评审的 PR + 我在飞书里参与的讨论 → 按 Alex 风格成稿。
// 窗口 = 上次成功覆盖到的时刻（水位线）→ 这次运行；所以 18:30 之后、周末的工作会并进下一份日报，不会漏。
// 前一个工作日没跑成（合盖）时，scheduler 会以 catchUp 补生成那一天的（窗口截到那天 24:00）。
import { config } from '../../infrastructure/config.mjs'
import { sessionActivity } from '../../infrastructure/terminal/sessions.mjs'
import { myPRsOn, prsByUrl } from '../../tools/work/github.mjs'
import { fetchRelevant } from '../../tools/feishu/history.mjs'
import { ask } from '../../infrastructure/models/gateway.mjs'
import { readBrain, preference, generalPreferences, prefsBlock } from '../../memory/brain.mjs'
import { DEFAULT_PREFS } from '../../memory/preferences.mjs'
import { noteSpec, splitNoteLine } from '../../mind/persona.mjs'
import { dayStart, addDays, localHM, localStamp, localDate, isoLocal, clip, mapLimit, log } from '../../infrastructure/util.mjs'

// 风格在 brain/preferences/daily-report.md（兼容旧的 rubric/daily-report-style.md）；默认内容见 preferences.mjs
export const DEFAULT_STYLE = DEFAULT_PREFS['daily-report']

// 纯函数：--date 是那一天整天；否则 水位线（最多回看 7 天，没有则当天 00:00）→ min(那天 24:00, 现在)
export function window({ date, explicitDate, now, jobState }) {
  const end = Math.min(dayStart(addDays(date, 1)).getTime(), now.getTime())
  if (explicitDate) return { from: dayStart(date), to: new Date(end) }
  const floor = dayStart(addDays(date, -7)).getTime()
  const from = jobState?.watermark ? Math.max(Date.parse(jobState.watermark), floor) : dayStart(date).getTime()
  return { from: new Date(Math.min(from, end)), to: new Date(end) }
}

const SKIP = 'SKIP'
const fmtSpan = (s) => (localDate(s.start) === localDate(s.end) ? `${localStamp(s.start).slice(5)}–${localHM(s.end)}` : `${localStamp(s.start).slice(5)}–${localStamp(s.end).slice(5)}`)

async function summarizeSession(s) {
  const material = [
    `工具：${s.tool} · 项目：${s.project}${s.branch ? ` · 分支 ${s.branch}` : ''} · ${fmtSpan(s)} · 我发了 ${s.userMessages} 条消息`,
    s.title ? `会话标题：${s.title}` : '',
    s.prs.length ? `会话里创建/关联的 PR：${s.prs.join(' ')}` : '',
    `## 我的消息（按时间）\n${s.user.map((t) => `- ${t}`).join('\n')}`,
    `## 助手的阶段性结论（按时间，截断）\n${s.finals.map((t) => `- ${t}`).join('\n')}`,
  ].filter(Boolean).join('\n')
  try {
    return await ask(`下面是我（用户）的一个 AI 编程会话的摘录。
如果这个会话做的事与 Example-Org / Alpha 产品（demo_* 仓库、Alpha 的基础设施/CI/增长/测试等）无关——例如 legacyapp、studio 等个人项目，或者是在搭建我自己的个人工具——只输出 ${SKIP}。
否则用 3-6 条中文要点总结：做了什么事、结论/当前状态（已合并/已上线/本地未提交/未解决…）、关键数字、做出的决定及原因、关联 PR 完整链接。只写材料里有的，不要推测。\n\n${material}`, { model: config.llm.small })
  } catch (e) {
    log(`会话 ${s.id} 总结失败：${e.message}`)
    return s.byContent ? SKIP : s.user.slice(0, 5).map((t) => `- ${t}`).join('\n') // 家目录会话总结失败就不收，宁缺毋滥
  }
}

// 纯函数：把 "demo_backend #172" / "demo-i18n#172" / 编号在素材里唯一的 "PR #182"、"#182" 换成完整链接；已在 URL 里的不动
export function linkifyPRs(md, knownPRs = [], org = config.github.org) {
  const byNum = new Map()
  for (const p of knownPRs) (byNum.get(p.number) || byNum.set(p.number, new Set()).get(p.number)).add(p.repo)
  const repos = new Set(knownPRs.map((p) => p.repo))
  const url = (repo, n) => `https://github.com/${org}/${repo}/pull/${n}`
  const tail = String.raw`\b(?!\]\(|\s*[（(]?\s*https?://)`
  const repoRe = new RegExp(String.raw`(?<![\w/.-])([\w-]+)\s?(?:PR\s?)?#(\d+)` + tail, 'g')
  let out = md.replace(repoRe, (m, repo, n) => {
    if (!repos.has(repo) && !/^(demo[-_]|sample_harness)/.test(repo)) return m
    return `${repo}#${n}（${url(repo, n)}）`
  })
  out = out.replace(new RegExp(String.raw`(?<![\w/#-])(?:PR\s?)?#(\d+)` + tail, 'g'), (m, n) => {
    const rs = byNum.get(Number(n))
    return rs?.size === 1 ? `${[...rs][0]}#${n}（${url([...rs][0], n)}）` : m
  })
  return out
}

const prLine = (p) => `- ${p.url} 「${p.title}」角色：${p.roles.join('/')} · 状态：${p.mergedAt ? '已合并' : p.state === 'OPEN' ? (p.isDraft ? '草稿' : '待合并') : p.state} · +${p.additions}/-${p.deletions}，${p.changedFiles} 个文件${p.body ? `\n  描述：${clip(p.body.replace(/\s+/g, ' '), 300)}` : ''}`

export async function run(ctx) {
  const { date } = ctx
  const { from, to } = window(ctx)
  const label = `${localStamp(from)} → ${localStamp(to)}`
  if (from >= to) return { summary: 'daily-report：窗口为空（已覆盖）', journal: null }
  const warnings = []
  const [allSessions, prs, feishu] = await Promise.all([
    sessionActivity({ from, to }),
    myPRsOn(from, to).catch((e) => { warnings.push(`GitHub 读取失败：${e.message}`); return [] }),
    fetchRelevant(from, to, { include: ['mine'] }).catch((e) => { warnings.push(`飞书读取失败：${e.message}`); return { mine: [] } }),
  ])
  const notes = await mapLimit(allSessions, config.llm.concurrency, summarizeSession)
  const kept = allSessions.map((s, i) => ({ s, note: notes[i].trim() })).filter(({ note }) => note && note !== SKIP && !/^SKIP\b/.test(note))
  const sessions = kept.map((k) => k.s)
  if (allSessions.length !== sessions.length) log(`daily-report：${allSessions.length - sessions.length} 个会话判定为非 Alpha 工作，已跳过`)
  if (!sessions.length && !prs.length && !feishu.mine.length) {
    return { summary: 'daily-report：没有素材', journal: { date, heading: '日报草稿', body: `${label} 没有找到 Example-Org 相关的会话、PR 或飞书讨论。` }, card: null, watermark: isoLocal(to) }
  }

  // 会话里关联到、但不在"我的 PR"里的，补拉标题/状态，免得正文只能写"没有它的信息"
  const known = new Set(prs.map((p) => p.url))
  const extra = await prsByUrl(sessions.flatMap((s) => s.prs).filter((u) => /\/pull\/\d+$/.test(u) && !known.has(u)))
  const sessionText = kept.map(({ s, note }) => `#### ${s.project} · ${s.tool} · ${fmtSpan(s)}${s.title ? ` · ${s.title}` : ''}\n${note}`).join('\n\n')
  const feishuText = feishu.mine.map((m) => `- ${m.time.slice(5)} ${m.parent ? `（回复 ${m.parent.sender}：${clip(m.parent.text, 120)}）` : ''}${clip(m.text, 300)}`).join('\n')

  const raw = await ask(`根据下面的素材，写我（用户）${date} 的日报草稿，markdown。素材覆盖 ${label}（上一份日报之后到现在，可能包含前一天晚上或周末的工作）。

${prefsBlock('写法', 'daily-report.md', preference('daily-report.md', DEFAULT_STYLE, { write: !ctx.dryRun }), generalPreferences())}
## 关于我
${clip(readBrain('me.md'), 1500) || '（brain/me.md 缺失）'}

## 素材 1：AI 编程会话（每个会话已提炼成要点）
${sessionText || '（无）'}

## 素材 2：我创建/合入/评审的 PR
${prs.map(prLine).join('\n') || '（无）'}

## 素材 3：会话里关联到的其他 PR（当前状态）
${extra.map((p) => prLine({ ...p, roles: ['会话关联'] })).join('\n') || '（无）'}

## 素材 4：我在飞书里发的消息
${feishuText || '（无）'}

## 输出要求
- 直接输出日报正文，用 ### 作为事项小标题，不要再写一级/二级标题和开场白
- 只写 Alpha（Example-Org）工作；legacyapp、studio、个人工具等内容一律不写
- 同一件事在多个素材里出现要合并；状态以 PR 实际状态为准
- 提到 PR 一律写完整链接（https://github.com/Example-Org/<repo>/pull/<n>），不能只写 #编号
- 素材不足以判断状态的写"待确认"，不要编造数字和链接
- 最后一节是"### 明日跟进"${noteSpec('line')}`, { model: config.llm.big })
  const { body, note } = splitNoteLine(raw) // Companion 的一句话只进卡片首行，不进 journal

  const md = `${warnings.length ? `> ⚠️ ${warnings.join('；')}\n\n` : ''}${linkifyPRs(body.trim(), [...prs, ...extra])}\n\n*素材（${label}）：${sessions.length} 个会话 · ${prs.length} 个 PR · ${feishu.mine.length} 条飞书消息*`
  return {
    summary: `daily-report ${label}：${sessions.length} 个会话 / ${prs.length} 个 PR / ${feishu.mine.length} 条飞书消息`,
    journal: { date, heading: '日报草稿', body: md },
    card: { title: `日报草稿 · ${date}`, markdown: md, template: 'green', note },
    watermark: isoLocal(to),
  }
}
