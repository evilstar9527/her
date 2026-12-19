// 代码库日报：Example-Org 在时间窗内合入的 PR + 直推提交 → sonnet 逐 PR 一句话 → opus 汇总"按人"和"需要我注意的"。
import { config } from '../../infrastructure/config.mjs'
import { repoActivity, myRecentFiles, attentionCandidates } from '../../tools/work/github.mjs'
import { ask, askJSON } from '../../infrastructure/models/gateway.mjs'
import { preference, generalPreferences, prefsBlock } from '../../memory/brain.mjs'
import { DEFAULT_PREFS } from '../../memory/preferences.mjs'
import { noteSpec, splitNoteLine } from '../../mind/persona.mjs'
import { dayStart, addDays, isoLocal, localStamp, clip, chunk, mapLimit, log } from '../../infrastructure/util.mjs'

// 默认窗口：昨天 00:00 → 今天 00:00；有水位线就从水位线开始（周一自然覆盖周末），最多回看 7 天
export function window({ date, explicitDate, jobState }) {
  if (explicitDate) return { from: dayStart(date), to: dayStart(addDays(date, 1)) }
  const to = dayStart(date)
  const floor = to.getTime() - 7 * 86400000
  const from = jobState?.watermark ? Math.max(Date.parse(jobState.watermark), floor) : dayStart(addDays(date, -1)).getTime()
  return { from: new Date(from), to }
}

const key = (p) => `${p.repo}#${p.number}`

async function oneLiners(prs) {
  const out = new Map()
  await mapLimit(chunk(prs, 20), config.llm.concurrency, async (batch) => {
    const input = batch.map((p) => ({
      key: key(p), title: p.title, author: p.author, size: `+${p.additions}/-${p.deletions}，${p.changedFiles} 个文件`,
      files: p.files.slice(0, 25), body: clip(p.body, 600),
    }))
    try {
      const res = await askJSON(`为每个 PR 写一句中文总结（≤50 字）：改了什么、为了什么。不要复述作者名。\n输出 JSON 对象 {"<key>": "<一句话>"}。\n\n${JSON.stringify(input, null, 1)}`, { model: config.llm.small })
      for (const p of batch) out.set(key(p), res[key(p)] || p.title)
    } catch (e) {
      log(`PR 一句话总结失败，退回用标题：${e.message}`)
      for (const p of batch) out.set(key(p), p.title)
    }
  })
  return out
}

export function statsLine(repos) {
  const prs = repos.flatMap((r) => r.prs)
  const commits = repos.flatMap((r) => r.commits)
  const add = prs.reduce((s, p) => s + p.additions, 0)
  const del = prs.reduce((s, p) => s + p.deletions, 0)
  const people = new Set([...prs.map((p) => p.author), ...commits.map((c) => c.author)])
  return `${repos.length} 个仓库 · ${prs.length} 个 PR 合入（+${add}/-${del}）· ${commits.length} 个直推提交 · ${people.size} 人`
}

// 格式/风格规则都在 brain/preferences/repo-digest.md；代码里只留数据说明和章节骨架
export function digestPrompt({ label, me, prefs, general = '', stats, material, attention }) {
  return `下面是 Example-Org（Alpha 产品）代码库在 ${label} 的变化。给 用户（GitHub ${me}，材料里的"（我）"）写一份代码库日报，markdown，只有两个章节：

### 谁做了什么
（按人；"变化（按人）"里我的 PR 附了标题和描述摘录，用来把我自己的部分写准）

### 需要我注意的
（只从"需要我注意的候选"里挑）

${prefsBlock('偏好', 'repo-digest.md', prefs, general)}
## 统计
${stats}

## 变化（按人）
${material}

## 需要我注意的候选
${attention.join('\n') || '（无）'}`
}

// 代码层面的保险：偏好明确要求"不写链接"时，剔除模型漏写的 github 链接；偏好改成要链接后自动失效。
// 只认明确的否定句式（"不写任何链接"、"别放链接"、"链接一律不要"），"附链接，不要只写编号"、"不要漏掉链接"这类不算
const NO_LINK_RES = [
  /(?:不|别|禁止|勿|无需|不用)(?:要|需要)?(?:写|放|附|带|给|加|贴|含|包含|出现)?(?:任何)?(?:(?!漏|忘|少|缺|丢|只)[^，。；,;\n]){0,6}?(?:链接|url|网址)/i,
  /(?:链接|url|网址)[^，。；,;\n]{0,6}?(?:一律|都|也|均)?(?:不|别|禁止)(?:要|需要)?(?:写|放|附|带|给|加|贴|出现)/i,
  /\b(?:no|don'?t (?:include|add|write|put)(?: any)?) (?:links?|urls?)\b/i,
]
export const wantsNoLinks = (prefs) => String(prefs).split('\n').some((l) => NO_LINK_RES.some((re) => re.test(l)))
export const stripGithubLinks = (s) => String(s).replace(/[（(]?\s*https?:\/\/github\.com\/\S+?\s*[)）]?(?=[\s，。、；]|$)/g, '')

export async function run(ctx) {
  const { from, to } = window(ctx)
  const label = `${localStamp(from)} → ${localStamp(to)}`
  if (from >= to) return { summary: 'repo-digest：窗口为空（已覆盖）', journal: null }
  const repos = await repoActivity(from, to)
  const prs = repos.flatMap((r) => r.prs)
  const commits = repos.flatMap((r) => r.commits)
  if (!prs.length && !commits.length) {
    const md = `${label}：Example-Org 没有合入 PR，也没有直推提交。`
    return {
      summary: 'repo-digest：无变化',
      journal: { date: ctx.date, heading: '代码库变化', body: md },
      card: config.repoDigest.sendWhenEmpty ? { title: `代码库日报 · ${ctx.date.slice(5)}`, markdown: md } : null,
      watermark: isoLocal(to),
    }
  }

  const myFiles = await myRecentFiles(to)
  const lines = await oneLiners(prs)
  const me = config.github.login
  const attention = attentionCandidates(prs, myFiles, { me, max: config.repoDigest.maxAttention })
    .map(({ p, same, near, risk }) => {
      const why = [
        same.length && `改了我近 ${config.github.myFilesDays} 天改过的 ${same.length} 个文件：${same.slice(0, 6).join(', ')}${same.length > 6 ? ' 等' : ''}`,
        near.length && `另有 ${near.length} 个文件与我改过的文件同目录`,
        risk.length && `风险类别：${risk.join('、')}`,
        p.filesIncomplete && '（文件列表不完整）',
      ].filter(Boolean).join('；')
      return `- ${p.repo} ${p.author}：${lines.get(key(p))}\n  ${why}`
    })
  const byAuthor = new Map()
  for (const p of prs) (byAuthor.get(p.author) || byAuthor.set(p.author, []).get(p.author)).push(`- [${p.repo}] ${lines.get(key(p))}（+${p.additions}/-${p.deletions}）${p.author === me ? `\n  标题：${p.title}\n  描述：${clip(p.body, 500).replace(/\s+/g, ' ')}` : ''}`)
  for (const c of commits) (byAuthor.get(c.author) || byAuthor.set(c.author, []).get(c.author)).push(`- [直推 ${c.repo}] ${c.headline}（+${c.additions}/-${c.deletions}）`)
  const material = [...byAuthor].sort((a, b) => (b[0] === me) - (a[0] === me) || b[1].length - a[1].length).map(([a, ls]) => `#### ${a}${a === me ? '（我）' : ''}\n${ls.join('\n')}`).join('\n\n')

  const prefs = preference('repo-digest.md', DEFAULT_PREFS['repo-digest'], { write: !ctx.dryRun })
  const raw = await ask(digestPrompt({ label, me, prefs, general: generalPreferences(), stats: statsLine(repos), material, attention }) + noteSpec('line'), { model: config.llm.big })
  const { body, note } = splitNoteLine(raw) // Companion 的一句话只进卡片首行，不进 journal

  const clean = (wantsNoLinks(prefs) ? stripGithubLinks(body) : body).trim().replace(/[ \t]+$/gm, '')
  const md = `**${label}** · ${statsLine(repos)}${repos.truncated ? '（PR 搜索结果不全）' : ''}\n\n${clean}`
  return {
    summary: `repo-digest：${statsLine(repos)}`,
    journal: { date: ctx.date, heading: '代码库变化', body: md },
    card: { title: `Example-Org 代码库日报 · ${ctx.date.slice(5)}`, markdown: md, template: 'turquoise', note },
    watermark: isoLocal(to),
  }
}
