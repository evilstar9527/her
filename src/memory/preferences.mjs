// 偏好：brain/preferences/<topic>.md。用户在任何会话里说的偏好/纠正由 brain_prefer 当场写入、当场生效（可撤销），
// 定时任务从这里读格式/风格规则。条目格式：- <偏好> <!-- pref:<id> <YYYY-MM-DD> <原因> -->，靠后的条目优先于前面冲突的。
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { BRAIN } from '../infrastructure/config.mjs'
import { brainPath, writeBrain, commitBrain, withBrainLock, LEGACY_PREFS } from './brain.mjs'
import { readText, localDate, oneLine, clip, containsSecret } from '../infrastructure/util.mjs'

const NOTE = '> her 生成时严格遵守这份偏好。直接改这个文件即可生效；私聊里说"以后…"也会当场追加到这里（行尾注释是 id/日期/原因，回复"撤销"可删除）。靠后的条目优先于前面冲突的条目。'

// 各场景偏好的默认内容：文件不存在时，任务首次（非 dry-run）运行写入；brain_prefer 新建该 topic 文件时也以它打底
export const DEFAULT_PREFS = {
  'repo-digest': `# 代码库日报偏好

${NOTE}

- 精简：其他人的部分手机上 30 秒能读完
- 全文用第一人称"我"指代我（用户），不要用"你"
- 不要标题行、开场白和总结，直接从第一个章节开始
- 不写任何链接、URL 或 PR 编号
- 「谁做了什么」先写我自己（显示为"**我**"，我没有改动就省略），写详细一点：按事项分组列 3-8 条子要点（同一事项的多个 PR 合成一条），每条一行（不超过 60 字），说清改了什么、为了什么，必要时带关键数字或影响范围（如"删约 22 万行测试"、"默认关闭"）
- 其他人每人一行：\`**名字**：主攻方向，1-3 个最重要的改动\`，整行不超过 60 字；只写做了什么，不写细节和数字，按改动量排序
- 机器人账号或纯依赖升级的合并成一行
- 「需要我注意的」只从候选里挑真正可能影响我的，最多 3 条，每条一行（不超过 50 字）：哪个仓库的什么改动 + 为什么要看；没有就写"无"
`,
  'daily-report': `# 日报写法

${NOTE}

- 只写 Alpha（Example-Org）相关工作，不写个人项目（legacyapp、studio、her等）
- 按事项分组，不写流水账；每个事项一个小标题
- 每条标状态：已合并 / 已上线 / 默认关闭 / 本地未提交 / 进行中 / 未修
- 带量化数字（改了多少文件、测试数、耗时/内存/成本变化、影响用户数等，材料里有才写）
- 写决策和原因：为什么这么做、放弃了什么方案
- 附完整 PR / 文档链接（完整 URL，不能只写 #编号）
- 未解决的问题如实写，不粉饰
- 结尾列「明日跟进」
`,
  todo: `# Todo 输出偏好

${NOTE}
> 优先级评分标准在 rubric/todo-priority.md。

- 简洁：每项一行，依次是标题、原因、建议、原消息链接（链接由程序从真实消息补上，不要编造）
- 标题是要做的事，动词开头，不超过 30 字
- 原因一句话（不超过 50 字），说明为什么是这个优先级，不写打分算式
- 建议是具体的下一步，不超过 60 字
`,
}

export const TOPIC_RE = /^[a-z0-9-]{1,40}$/
export const ID_RE = /^[0-9a-f]{6}$/
const entryRe = (id) => new RegExp(String.raw`<!--\s*pref:${id}\b`)

// 纯函数：一条偏好条目
export function formatEntry({ id, preference, date, reason = '' }) {
  const text = clip(oneLine(String(preference).replace(/<!--|-->/g, ' ')), 500)
  const why = clip(oneLine(String(reason).replace(/--+>?/g, '—')), 120)
  return `- ${text} <!-- pref:${id} ${date}${why ? ` ${why}` : ''} -->`
}

// 纯函数：把条目追加到文件末尾（前一行不是列表项时空一行）
export function appendEntry(md, entry) {
  const body = String(md).trimEnd()
  const last = body.split('\n').at(-1) || ''
  return `${body}${/^\s*- /.test(last) ? '\n' : '\n\n'}${entry}\n`
}

// 纯函数：删掉 id 对应的条目；返回 { md, removed }（removed 为被删的那行，没找到为 null）
export function removeEntry(md, id) {
  const lines = String(md).split('\n')
  const i = lines.findIndex((l) => entryRe(id).test(l))
  if (i < 0) return { md, removed: null }
  const removed = lines[i]
  lines.splice(i, 1)
  return { md: lines.join('\n'), removed }
}

export function prefFiles(root = BRAIN) {
  const dir = brainPath('preferences', root)
  try { return fs.readdirSync(dir).filter((f) => f.endsWith('.md')).map((f) => path.join(dir, f)) } catch { return [] }
}
const findEntry = (id, root) => prefFiles(root).find((f) => entryRe(id).test(readText(f)))
// id 对应的整行（确认卡片上给 用户 看要撤销的是哪条）；没有返回 null
export const prefLine = (id, root = BRAIN) => { const f = ID_RE.test(String(id)) && findEntry(id, root); return f ? readText(f).split('\n').find((l) => entryRe(id).test(l)) || null : null }

// 新建 topic 文件时的底稿：旧路径的内容 > 默认偏好 > 只有标题和说明
function seed(topic, root) {
  const legacy = LEGACY_PREFS[`${topic}.md`] && readText(brainPath(LEGACY_PREFS[`${topic}.md`], root))
  if (legacy?.trim()) return legacy
  return DEFAULT_PREFS[topic] || `# ${topic === 'general' ? '通用偏好' : `偏好：${topic}`}\n\n${NOTE}\n`
}

const rel = (file, root) => path.relative(root, file)

// 文件已写入、只是 git 提交失败：偏好照样生效，调用方据此告诉用户"已生效、未提交"，而不是"失败"
const commitNote = (e) => `偏好已生效（文件已写入），只是 git 提交失败，下次提交会一并带上：${e.message}`

// brain_prefer：追加一条偏好（replaces 给出旧 id 时删除旧条目），写完 git commit。
// 整个"读-改-写-提交"在 brain 锁里串行，并发的工具调用不会互相踩 git index，提交内容和提交信息一一对应
export async function prefer({ topic, preference, reason = '', replaces = null }, { root = BRAIN, now = new Date() } = {}) {
  topic = String(topic ?? '').trim().toLowerCase().replace(/\.md$/, '')
  if (!TOPIC_RE.test(topic)) throw new Error('topic 必须是 1-40 位的小写字母/数字/连字符，如 general、coding、repo-digest')
  if (!oneLine(preference)) throw new Error('preference 不能为空')
  if (containsSecret(`${preference}\n${reason}`)) throw new Error('内容里疑似有密钥/token 的值；偏好里不能写密钥')
  if (replaces != null && replaces !== '' && !ID_RE.test(String(replaces))) throw new Error('replaces 必须是 6 位 id（brain_prefer 返回的那个）')
  return withBrainLock(async () => {
    const file = brainPath(`preferences/${topic}.md`, root)
    const touched = new Set([file])
    let replaced = null
    if (replaces) {
      const old = findEntry(replaces, root)
      if (old) {
        const r = removeEntry(readText(old), replaces)
        writeBrain(old, r.md)
        touched.add(old)
        replaced = r.removed
      }
    }
    let id
    do { id = crypto.createHash('sha1').update(`${topic}\n${preference}\n${now.toISOString()}\n${crypto.randomBytes(4).toString('hex')}`).digest('hex').slice(0, 6) } while (findEntry(id, root))
    const entry = formatEntry({ id, preference, date: localDate(now), reason })
    const base = readText(file).trim() ? readText(file) : seed(topic, root)
    writeBrain(file, appendEntry(base, entry))
    const committed = await commitBrain([...touched], `pref(${topic}): ${clip(oneLine(preference), 60)}`, root).catch(commitNote)
    return { id, file: rel(file, root), entry, replaced, replacesMissing: !!replaces && !replaced, committed }
  }, root)
}

// brain_forget：删除 id 对应的条目并 git commit；返回被删的整行，调用方核对是不是要撤销的那条
export async function forget(id, { root = BRAIN } = {}) {
  id = String(id ?? '').trim()
  if (!ID_RE.test(id)) throw new Error('id 必须是 6 位十六进制（brain_prefer 返回的那个）')
  return withBrainLock(async () => {
    const file = findEntry(id, root)
    if (!file) throw new Error(`preferences/ 下没有 id 为 ${id} 的偏好`)
    const { md, removed } = removeEntry(readText(file), id)
    writeBrain(file, md)
    const committed = await commitBrain([file], `pref: 撤销 ${id}`, root).catch((e) => `已删除（文件已写入），只是 git 提交失败，下次提交会一并带上：${e.message}`)
    return { id, file: rel(file, root), removed, committed }
  }, root)
}
