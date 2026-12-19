#!/usr/bin/env node
// 幂等地把 her 的 SessionStart / SessionEnd hook 合并进 Claude Code 的 settings.json。
// 用法：node scripts/merge-hooks.mjs <settings.json> <her 命令的绝对路径>
// 保留已有 hooks 与其他字段；同一命令已存在就不重复添加；改名前的 …/pa hook 条目换成 her 的；文件有改动时先备份到 <settings.json>.bak-<时间>。
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { isoLocal } from '../src/infrastructure/util.mjs'

// 本地时间 YYYYMMDD-HHMMSS（和项目里其他时间一致用本地时间；秒级，同一分钟里多次安装也不互相覆盖）
const stamp = (d) => isoLocal(d).slice(0, 19).replace(/[-:]/g, '').replace('T', '-')

export const HOOKS = { SessionStart: 'session-start', SessionEnd: 'session-end' }
const TIMEOUT = { SessionStart: 5, SessionEnd: 10 } // 秒；session-start 本身 <1 秒，session-end 只是 detach 后台任务

// 改名前（local-assistant）装的命令 …/pa hook <sub>：原地换成 her 的（保留所在分组和 timeout），不追加重复；her 的已存在时直接删掉旧条目
const legacyRe = (sub) => new RegExp(`(^|/)pa hook ${sub}$`)

// 纯函数：返回 { settings, added: [事件名], replaced: [事件名] }
export function mergeHooks(settings, herCmd) {
  const out = structuredClone(settings && typeof settings === 'object' ? settings : {})
  out.hooks ||= {}
  const added = [], replaced = []
  for (const [event, sub] of Object.entries(HOOKS)) {
    const command = `${herCmd} hook ${sub}`
    const legacy = legacyRe(sub)
    const groups = out.hooks[event] || [], emptied = new Set()
    let has = groups.some((g) => (g.hooks || []).some((h) => h.type === 'command' && h.command === command))
    for (const g of groups) {
      if (!(g.hooks || []).some((h) => h.type === 'command' && legacy.test(h.command || ''))) continue
      g.hooks = g.hooks.flatMap((h) => {
        if (h.type !== 'command' || !legacy.test(h.command || '')) return [h]
        if (!replaced.includes(event)) replaced.push(event)
        if (has) return []
        has = true
        return [{ ...h, command }]
      })
      if (!g.hooks.length) emptied.add(g)
    }
    out.hooks[event] = groups.filter((g) => !emptied.has(g)) // 删掉旧条目后空掉的分组
    if (has) continue
    out.hooks[event].push({ hooks: [{ type: 'command', command, timeout: TIMEOUT[event] }] })
    added.push(event)
  }
  return { settings: out, added, replaced }
}

export function mergeFile(file, herCmd, { now = new Date() } = {}) {
  let raw = null
  try { raw = fs.readFileSync(file, 'utf8') } catch {}
  let current = {}
  if (raw) {
    try { current = JSON.parse(raw) } catch (e) { throw Object.assign(new Error(`${file} 不是合法的 JSON（${e.message}），未改动；修好后重跑`), { code: 'BAD_JSON' }) } // 不覆盖用户的文件
  }
  const { settings, added, replaced } = mergeHooks(current, herCmd)
  if (!added.length && !replaced.length) return { added, replaced, backup: null }
  let backup = null
  if (raw != null) { backup = `${file}.bak-${stamp(now)}`; if (!fs.existsSync(backup)) fs.copyFileSync(file, backup) }
  fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n')
  return { added, replaced, backup }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [file, herCmd] = process.argv.slice(2)
  if (!file || !herCmd) { console.error('用法：node scripts/merge-hooks.mjs <settings.json> <her 命令>'); process.exit(2) }
  let r
  try { r = mergeFile(file, herCmd) } catch (e) { console.error(`! hooks 未合并：${e.message}`); process.exit(1) }
  const done = [r.replaced.length && `把旧的 pa hooks 换成 her：${r.replaced.join('、')}`, r.added.length && `已添加 hooks：${r.added.join('、')}`].filter(Boolean)
  console.log(done.length ? `✓ ${done.join('；')}${r.backup ? `（原文件备份到 ${r.backup}）` : ''}` : '✓ hooks 已存在，未改动')
}
