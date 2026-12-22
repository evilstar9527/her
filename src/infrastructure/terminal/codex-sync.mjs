// her sync-codex：把 brain/CORE.md + preferences/general.md 写进 ~/.codex/AGENTS.md 的一对标记之间，标记外的内容原样保留。
// Codex 没有 @import，也没有 SessionStart hook，只能把 L0 记忆抄进它的全局 AGENTS.md。
// 自动触发（her tick、brain_prefer / brain_forget 成功后）只更新已有的标记块——标记由 install.sh 里的一次显式同步插入，
// 用户没装之前不会动 AGENTS.md；内容没变不写；第一次写入前备份。
import fs from 'node:fs'
import {codexPreferences} from './codex-profile.mjs'
import path from 'node:path'
import { BRAIN, CODEX_HOME } from '../config.mjs'
import { readBrain } from '../../memory/brain.mjs'
import { readText, writeFileAtomic, isoLocal } from '../util.mjs'

export const AGENTS_FILE = path.join(CODEX_HOME, 'AGENTS.md')
export const START = '<!-- her:brain:start -->'
export const END = '<!-- her:brain:end -->'
// 改名前（local-assistant / pa）的标记：读到时原地换成新标记再处理，一次性迁移，不会留下两个块
export const LEGACY = ['<!-- pa:brain:start -->', '<!-- pa:brain:end -->']

function localPolicy(root){
  if(!process.env.HOME||path.resolve(root)!==path.resolve(process.env.HOME,'brain'))return
  try{return JSON.parse(fs.readFileSync(path.join(CODEX_HOME,'her-context.json'),'utf8'))}catch{return}
}

export function brainBlock(root = BRAIN, policy = localPolicy(root)) {
  const core = readBrain('CORE.md', root).trim()
  const general = readBrain('preferences/general.md', root).trim()
  if (!core && !general) return null
  return [
    START,
    '<!-- her 自动生成（her sync-codex），来源 ~/brain/CORE.md 与 ~/brain/preferences/general.md；改 brain 里的原文，别改这里 -->',
    core, codexPreferences(general,policy), END,
  ].filter(Boolean).join('\n\n')
}

const count = (md, s) => md.split(s).length - 1
// 只有旧标记（没有新标记）时把第一对旧标记换成新的；新旧都有或旧标记重复时留下残余旧标记，markerState 判 broken
export const migrateLegacy = (md) => (count(md, START) || count(md, END) ? md : md.replace(LEGACY[0], START).replace(LEGACY[1], END))
// 'none'（没有标记）| 'ok'（恰好一对，START 在前）| 'broken'（只剩一个、重复、顺序反了、新旧标记并存——多半是手改坏的）
export function markerState(md) {
  md = migrateLegacy(md)
  if (LEGACY.some((m) => md.includes(m))) return 'broken'
  const ns = count(md, START), ne = count(md, END)
  if (!ns && !ne) return 'none'
  return ns === 1 && ne === 1 && md.indexOf(END) > md.indexOf(START) ? 'ok' : 'broken'
}
export const hasMarkers = (md) => markerState(md) === 'ok'

// 纯函数：把 block 放进 md 的标记之间（没有标记时追加到末尾）；标记外原样保留。标记坏了抛错（不猜，免得留下两份）
export function replaceBlock(md, block) {
  md = migrateLegacy(md)
  const st = markerState(md)
  if (st === 'broken') throw new Error(`标记不成对（需要恰好一对 ${START} … ${END}）`)
  if (st === 'ok') return md.slice(0, md.indexOf(START)) + block + md.slice(md.indexOf(END) + END.length)
  return md.trim() ? `${md.trimEnd()}\n\n${block}\n` : `${block}\n`
}

// 返回 'written' | 'unchanged' | 'unmarked'（onlyIfMarked 且还没有标记，没动）| 'broken'（标记不成对，没动，需要手动修）| 'no-brain'。
// AGENTS.md 是符号链接（dotfiles 仓库）时写到它指向的真实文件，链接保留
export function syncCodex({ file = AGENTS_FILE, root = BRAIN, onlyIfMarked = false, now = new Date() } = {}) {
  const block = brainBlock(root)
  if (!block) return 'no-brain'
  const exists = fs.existsSync(file)
  const target = exists ? fs.realpathSync(file) : file
  const old = exists ? readText(target) : ''
  const st = markerState(old)
  if (st === 'broken') return 'broken'
  if (onlyIfMarked && st !== 'ok') return 'unmarked'
  const next = replaceBlock(old, block)
  if (next === old) return 'unchanged'
  if (exists && st === 'none') { // 第一次写入前备份（秒级时间戳；同名备份已存在就不覆盖，保住最早的原文件）
    const bak = `${target}.bak-${isoLocal(now).slice(0, 19).replace(/\D/g, '')}`
    if (!fs.existsSync(bak)) fs.copyFileSync(target, bak)
  }
  writeFileAtomic(target, next)
  return 'written'
}
