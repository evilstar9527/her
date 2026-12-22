import {stateText} from '../infrastructure/storage/state.mjs'
// 一次性跟进。只保存描述和检查条件，不保存可执行指令。gate 负责检查和交付。
import fs from 'node:fs'
import path from 'node:path'
import { STATE_DIR } from '../infrastructure/config.mjs'
import { withLockSync } from '../infrastructure/scheduler/state.mjs'
import { containsSecret, localStamp, parseLocalStamp, oneLine, writeFileAtomic } from '../infrastructure/util.mjs'

export const FOLLOW_FILE = path.join(STATE_DIR, 'follow.json')
const stamp = t => localStamp(new Date(t))
const open = x => ['open', 'waiting'].includes(x.status)
const labels = { open: '待跟进', waiting: '已询问，等反馈', done: '已完成', cancel: '已取消' }
const kinds = { watch: '关注', promise: 'Companion 承诺', mine: '我的承诺' }
export function readFollow(file = FOLLOW_FILE) {
  const raw=stateText(file)
  if(raw==null)return {next:1,items:[]}
  const db=JSON.parse(raw)
  if(!Array.isArray(db.items)||!Number.isSafeInteger(db.next))throw Error('跟进记录格式异常')
  return db
}

export function changeFollow(fn, file = FOLLOW_FILE) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  return withLockSync(file + '.lock', () => {
    const db = readFollow(file)
    const result = fn(db)
    writeFileAtomic(file, JSON.stringify(db, null, 2) + '\n', 0o600)
    return result
  })
}
export const activeFollow = file => readFollow(file).items.filter(open).sort((a,b) => a.at - b.at)
export function describeFollow(x) {
  const when = x.status === 'open' ? ' · ' + stamp(x.at) : ''
  return '#' + x.id + ' ' + kinds[x.kind] + ' · ' + labels[x.status] + when + ' · ' + x.title +
    (x.pr ? ' · ' + x.pr : '') + (x.check ? ' · ' + x.check : '') + (x.result ? ' · ' + x.result : '')
}
const clean = (s, max) => {
  const v = oneLine(s)
  if (v.length > max || containsSecret(v)) throw Error('内容过长或疑似含密钥')
  return v
}
export function validateFollow(a, now) {
  if (!['add','done','cancel','snooze'].includes(a.action)) throw Error('需要 add / done / cancel / snooze')
  if (a.action !== 'add' && !/^[1-9]\d*$/.test(String(a.id))) throw Error('需要跟进编号')
  if (a.action === 'done' || a.action === 'cancel') return { result: clean(a.result, 240) }
  const at = parseLocalStamp(String(a.at)).getTime()
  if (!Number.isFinite(at) || stamp(at) !== a.at || at <= now) throw Error('请给出未来的北京时间 YYYY-MM-DD HH:mm')
  if (a.action === 'snooze') return { at }
  const title = clean(a.title, 160), check = clean(a.check, 160), pr = clean(a.pr, 140)
  if (!title || !Object.hasOwn(kinds, a.kind)) throw Error('需要事项和类型')
  if (pr && !/^[a-zA-Z0-9][\w-]*\/[\w.-]+#[1-9]\d*$/.test(pr)) throw Error('PR 格式 owner/repo#123')
  return { at, title, check, pr, kind: a.kind }
}
export function follow(a, { file = FOLLOW_FILE, now = Date.now(), source = 'chat' } = {}) {
  if (a.action === 'list') return activeFollow(file).map(describeFollow).join('\n') || '当前没有待跟进的事'
  const data = validateFollow(a, now)
  return changeFollow(db => {
    if (a.action === 'add') {
      const prior = db.items.find(x => (source.startsWith('mine:') && source === x.source) ||
        (open(x) && x.kind === data.kind && x.title === data.title && x.pr === data.pr))
      if (prior) return '已有记录，未重复创建：' + describeFollow(prior)
      if (db.items.filter(open).length >= 60) throw Error('待跟进已达 60 项，请先整理')
      const x = { ...data, id: db.next++, source, created: now, status: 'open', rev: 1 }
      db.items.push(x)
      return describeFollow(x)
    }
    const x = db.items.find(x => x.id === Number(a.id))
    if (a.rev!=null && x?.rev!==a.rev) throw Error('提醒已变化')
    if (a.cardId && x?.cardId !== a.cardId) throw Error('卡片已过期')
    if (!x || !open(x)) throw Error('没有这个待跟进事项')
    Object.assign(x, data, { status: a.action === 'snooze' ? 'open' : a.action, rev: x.rev + 1, updated: now })
    if (a.action === 'snooze') { delete x.cardId; delete x.retryAt; delete x.result; x.sent = 0 }
    return describeFollow(x)
  }, file)
}

export function followCommand(args, opts = {}) {
  const [action = 'list', id, ...rest] = args
  if (action === 'history') return readFollow(opts.file).items.filter(x => !open(x)).slice(-15).map(describeFollow).join('\n') || '还没有已结束的事项'
  if (action === 'add') {
    const [date, time, ...title] = rest
    return follow({ action, kind: id, at: date + ' ' + time, title: title.join(' ') }, opts)
  }
  return follow({ action, id, at: rest.join(' '), result: rest.join(' ') }, opts)
}
