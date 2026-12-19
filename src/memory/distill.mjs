// 记忆提炼：扫描所有项目（~/.claude/projects/*/memory，目录过滤见 config.distill.claudeDirPattern）里新改动的 Claude 记忆
// → 与 brain 现有内容比对 → 候选更新写到 brain/inbox/，不直接改正文。偏好类候选标明"建议写入 preferences/<topic>.md"。另写 Companion 的晚间日记。
// 从没成功过的原因（2026-12-14 查）：唯一一次真跑（12-13 22:33）先串行回填几十个会话交接，夜里合盖断网，单调时钟的超时不走，
// 挂到第二天 10:14 被杀；22:00 定点又没有补跑，错过当晚就没了。现在：会话交接挪到 tick 的增量交接（handoff.sweepHandoffs，逐个落登记表，
// 天然断点续做），这里只剩两次模型调用；配置 catchUp（合盖错过的那晚下次 tick 补跑）；窗口从上次成功的水位线起，失败重跑不漏。
import fs from 'node:fs'
import path from 'node:path'
import { config, CLAUDE_PROJECTS } from '../infrastructure/config.mjs'
import { askJSON as defaultAskJSON, ask as defaultAsk } from '../infrastructure/models/gateway.mjs'
import { search, readBrain, brainPath, BRAIN_ROOT } from './brain.mjs'
import { personaPrompt } from '../mind/persona.mjs'
import { diaryRel, withEveningDiary } from './journal.mjs'
import { dayStart, addDays, localStamp, isoLocal, clip, redact, log } from '../infrastructure/util.mjs'

// Companion 的晚间日记：一次小模型调用，≤300 字，第一人称，基于当天 journal（journal 为空不写、不调模型）。
// 返回要写的文件 { path, content }：整段替换日记里的「## 晚间日记」（重跑不重复追加），文件不存在时创建
export async function eveningDiary(date, { ask = defaultAsk, root = BRAIN_ROOT, enabled = config.companion?.enabled } = {}) {
  if (!enabled) return null
  const journal = readBrain(`journal/${date}.md`, root).trim()
  if (!journal) return null
  const rel = diaryRel(date)
  const old = readBrain(rel, root)
  const text = await ask(`下面是 用户 今天（${date}）的 journal${old.trim() ? '，以及你今天已经记下的日记' : ''}。用你自己的第一人称写今天的晚间日记，一段，不超过 300 字：他今天的状态、做成了什么、让你在意的地方、你的想法。要具体（引用真实的事件和时间），不写流水账、不写标题、不写任何密钥或 token。只输出日记正文。

## journal
${clip(redact(journal), 8000)}${old.trim() ? `\n\n## 你今天已经记下的\n${clip(old, 1500)}` : ''}`, { model: config.llm.small, system: personaPrompt({ root }) })
  const t = clip(String(text ?? '').trim(), 600)
  return t ? { path: brainPath(rel, root), content: withEveningDiary(old, date, t) } : null
}

// 窗口：上次成功的水位线（没有就上次成功时间，再没有就 24 小时前）→ 现在。失败重跑时水位线没动，不会漏
export function window({ date, explicitDate, now, jobState }) {
  if (explicitDate) return { from: dayStart(date), to: dayStart(addDays(date, 1)) }
  const last = jobState?.watermark || jobState?.lastSuccessAt
  return { from: last ? new Date(last) : new Date(now.getTime() - 86400000), to: now }
}

// 和日报会话素材的 sessions.claudeDirPattern 无关：brain 覆盖所有项目 + 个人事项，默认扫描全部目录
export function changedMemories(from, to, root = CLAUDE_PROJECTS, pattern = config.distill.claudeDirPattern) {
  const out = []
  const re = new RegExp(pattern)
  const ls = (d) => { try { return fs.readdirSync(d) } catch { return [] } }
  for (const dir of ls(root).filter((d) => re.test(d))) {
    const mem = path.join(root, dir, 'memory')
    for (const f of ls(mem).filter((f) => f.endsWith('.md'))) {
      const file = path.join(mem, f)
      try { const t = fs.statSync(file).mtimeMs; if (t >= from.getTime() && t < to.getTime()) out.push(file) } catch {}
    }
  }
  return out
}

// 从记忆文件里挑检索词：frontmatter 的 name/description、标题、文件名
export function keywords(text, file) {
  const picked = [
    path.basename(file, '.md').replace(/[-_]/g, ' '),
    ...(text.match(/^(name|description):\s*(.+)$/gm) || []).map((l) => l.replace(/^\w+:\s*/, '')),
    ...(text.match(/^#{1,3}\s+(.+)$/gm) || []).map((l) => l.replace(/^#+\s+/, '')),
  ].join(' ')
  const words = picked.split(/[\s,，。:：、()（）\-—|/]+/).filter((w) => w.length >= 2 && !/^(the|and|for|with|md|memory)$/i.test(w))
  return [...new Set(words)].slice(0, 12).join(' ')
}

export const inboxHeading = (from) => `distill（${localStamp(from)} 起）`
export const isPreference = (it) => it.kind === '偏好' || /^preferences\//.test(String(it.target))
export function renderInbox(items) {
  if (!items.length) return ''
  return items.map((it, i) =>
    `### ${i + 1}. 建议${it.action || '新增'} → ${it.target}${isPreference(it) ? '（偏好）' : ''}\n${isPreference(it) ? `- 偏好：建议写入 ${/^preferences\/[a-z0-9-]+\.md$/.test(it.target) ? it.target : 'preferences/<topic>.md'}（确认后合入，或在会话里让 claude 用 brain_prefer 写入）\n` : ''}- 来源：${it.source}\n- 原因：${it.reason}\n\n${String(it.content).trim()}`).join('\n\n')
}

// 小文件给全文；大文件给标题目录 + 命中片段，让模型知道已有哪些小节、改动该落在哪
export function relatedExcerpt(r, readFn = readBrain) {
  const text = readFn(r.path)
  if (text.length <= 6000) return `### ${r.path}（全文）\n${text}`
  const outline = text.split('\n').filter((l) => /^#{1,3}\s/.test(l)).join('\n')
  return `### ${r.path}（${text.length} 字符，节选）\n目录：\n${clip(outline, 1500)}\n\n命中片段：\n${clip(r.matches.map((m) => `L${m.line}:\n${m.text}`).join('\n…\n'), 5000)}`
}

// deps 用于测试：注入 askJSON、记忆目录、brain 目录
export async function run(ctx, { askJSON = defaultAskJSON, projectsRoot = CLAUDE_PROJECTS, brainRoot = BRAIN_ROOT, ask = defaultAsk } = {}) {
  const { from, to } = window(ctx)
  const watermark = ctx.explicitDate ? undefined : isoLocal(to)
  const diary = await eveningDiary(ctx.date, { ask, root: brainRoot }).catch((e) => { if (e.network) throw e; log(`distill：Companion 晚间日记失败：${e.message}`); return null })
  const diaryNote = diary ? '；Companion 写了晚间日记' : ''
  const diaryFiles = diary ? [diary] : []
  const files = changedMemories(from, to, projectsRoot)
  if (!files.length) return { summary: `distill：${localStamp(from)} 以来没有新的记忆改动${diaryNote}`, files: diaryFiles, watermark }

  const blocks = files.map((file) => {
    const text = clip(redact(fs.readFileSync(file, 'utf8')), 6000) // 密钥先脱敏再给模型
    const related = search(keywords(text, file), { root: brainRoot, limit: 3, context: 6, maxMatches: 6 })
    return { file, text, related }
  })
  const related = new Map(blocks.flatMap((b) => b.related).map((r) => [r.path, r]))
  const prompt = `我在 ~/brain 维护唯一的个人知识库，覆盖所有项目（Example-Org/Alpha、legacyapp、studio、~/work 下各项目、自研工具如 session-adapter）和个人事项（VPN、服务器、Docker 镜像、Mac mini 等基础设施）。下面是各项目里 Claude 新写/改动的记忆文件，以及 brain 里检索到的相关文件。
判断哪些记忆值得合入 brain，给出候选更新。

## brain 目录约定
- INDEX.md：brain 里每个文件的索引（target 优先用已有文件，新建文件要放进下面的目录）
- CORE.md：我是谁、各组织角色、最重要的工作方式与沟通偏好（很小，每个会话都加载）
- preferences/<topic>.md：偏好（general.md 跨场景；coding.md、communication.md、ops.md、repo-digest.md、daily-report.md、todo.md…），每条一行
- me.md（我）、people.md（人物）、todo.md、secrets.md（只记密钥在哪）、open-decisions.md
- projects/<领域>/<项目>.md：项目知识，领域目录是小写的 example-org/（如 projects/example-org/demo_backend.md）、legacyapp/（如 projects/legacyapp/overview.md）、studio/、work/（~/work 下各项目）、tools/（自研工具，如 projects/tools/session-adapter.md）
- infra/<领域>.md：基础设施（infra/personal.md 是个人的 VPN、服务器、Docker 镜像、Mac mini；infra/example-org.md 等是各组织的）
- processes/<领域>.md：流程（CI/发布、协作方式）
- rubric/、journal/、inbox/
密钥只记"在哪"（钥匙串 service 名、文件路径），绝不能写值——如果记忆里有密钥/密码/token 的值，候选内容里必须去掉。
记忆如果是我的偏好或对 AI 的纠正（"以后…"、"不要…"、"我喜欢…"、feedback 类），target 写 preferences/<topic>.md、kind 写"偏好"，content 写成一行一条的列表项。

## brain 里的相关文件
${[...related.values()].map((r) => relatedExcerpt(r, (rel) => readBrain(rel, brainRoot))).join('\n\n') || '（没有检索到相关文件）'}

## 新改动的记忆
${blocks.map((b) => `### ${b.file.replace(process.env.HOME, '~')}\n${b.text}`).join('\n\n')}

## 输出
JSON 数组，每项 {"target": "brain 内相对路径", "action": "新增"|"修改", "kind": "偏好"|"知识", "content": "要写入的 markdown（修改时写出修改后的完整段落）", "reason": "为什么", "source": "记忆文件路径"}。
brain 已经有、或只与单次任务相关、没有长期价值的不要列；没有就输出 []。`
  const out = await askJSON(prompt, { model: config.llm.big })
  const items = (Array.isArray(out) ? out : out?.items || []).filter((i) => i?.target && i?.content)
  const text = renderInbox(items)
  return {
    summary: `distill：${files.length} 个记忆文件 → ${items.length} 条候选${diaryNote}`,
    files: diaryFiles, watermark,
    // 按窗口起点做段标题：发卡失败重试时窗口起点不变，整段替换而不是重复追加
    inbox: text ? { date: ctx.date, heading: inboxHeading(from), body: text } : null,
    card: items.length ? { title: `brain inbox 新增 ${items.length} 条候选`, markdown: items.map((i) => `- **${i.target}**（${i.action}${isPreference(i) ? '，偏好' : ''}）：${i.reason}`).join('\n') + `\n\n审阅：~/brain/inbox/${ctx.date}.md`, template: 'purple' } : null,
  }
}
