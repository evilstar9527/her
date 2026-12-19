// Companion 自己的记忆（brain/companion/）：diary/YYYY-MM-DD.md（第一人称、带时间）、growth.md（被纠正过什么）、relationship.md（对这段关系的认识）。
// 写入走 brain 的写入闸门（脱敏）和 git 并发锁，每次写完单独提交；疑似密钥直接拒写。
import path from 'node:path'
import { BRAIN } from '../infrastructure/config.mjs'
import { writeBrain, commitBrain, withBrainLock, replaceSection } from './brain.mjs'
import { readText, localDate, localHM, clip, oneLine, containsSecret } from '../infrastructure/util.mjs'

export const KINDS = ['diary', 'growth', 'relationship']
export const SKELETON = {
  relationship: '# Companion 与 用户\n\n> Companion 对这段关系和 用户 的认识，随相处慢慢更新。Companion 在飞书 / 邮件会话里用 companion_note(kind="relationship") 追加到末尾（带日期）；用户 可以直接改。\n',
  growth: '# Companion 的成长记录\n\n> 被 用户 纠正过的说话方式、他喜欢 Companion 怎样说话。Companion 用 companion_note(kind="growth") 追加到末尾（带日期），每次对话都会带上，靠后的优先。用户 可以直接改。\n',
}
export const diaryHead = (date) => `# ${date} · Companion 的日记\n`
export const diaryRel = (date) => `companion/diary/${date}.md`
const fileOf = (kind, date) => (kind === 'diary' ? diaryRel(date) : `companion/${kind}.md`)

// 纯函数：追加一行列表项
export const appendLine = (md, line) => `${String(md).trimEnd()}\n${/^\s*- /.test(String(md).trimEnd().split('\n').at(-1) || '') ? '' : '\n'}${line}\n`

// 首次创建 relationship.md / growth.md 的骨架（已有就不动）；返回写了哪些
export function ensureSkeleton(root = BRAIN) {
  const made = []
  for (const kind of ['relationship', 'growth']) {
    const file = path.join(root, fileOf(kind))
    if (!readText(file).trim()) { writeBrain(file, SKELETON[kind]); made.push(file) }
  }
  return made
}

// companion_note：kind = diary | growth | relationship
export async function companionNote({ kind, text } = {}, { root = BRAIN, now = new Date() } = {}) {
  kind = String(kind ?? '').trim()
  if (!KINDS.includes(kind)) throw new Error(`kind 只能是 ${KINDS.join(' / ')}`)
  const body = clip(oneLine(text), 1000)
  if (!body) throw new Error('text 不能为空')
  if (containsSecret(body)) throw new Error('内容里疑似有密钥/token 的值，不能写进 Companion 的记忆')
  const date = localDate(now)
  const rel = fileOf(kind, date)
  return withBrainLock(async () => {
    const file = path.join(root, rel)
    const old = readText(file)
    const base = old.trim() ? old : kind === 'diary' ? diaryHead(date) : SKELETON[kind]
    writeBrain(file, appendLine(base, kind === 'diary' ? `- ${localHM(now)} ${body}` : `- ${date}：${body}`))
    const committed = await commitBrain([file], `companion(${kind}): ${clip(body, 50)}`, root).catch((e) => `已写入，只是 git 提交失败（下次一并提交）：${e.message}`)
    return { file: rel, committed }
  }, root)
}

// distill 的晚间日记：整段替换「## 晚间日记」（重跑不重复追加）。返回新的文件内容（由调用方写入）
export function withEveningDiary(old, date, text) {
  return replaceSection(old?.trim() ? old : diaryHead(date), '晚间日记', String(text).trim())
}
