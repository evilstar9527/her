import { config } from '../../infrastructure/config.mjs'
import { careCheck, sentToday } from './rules.mjs'
import { loadGateState } from './state.mjs'
import { deliver } from './deliver.mjs'
import { localDate } from '../../infrastructure/util.mjs'

const H = 3600000
export function personalCheckIn({ db, persist, life, pending, turns, interests, gateFile, companionState }) {
  return async function checkIn(now, send) {
    const expired = db.notes.filter(x => x.care && now - x.care.due >= 24*H)
    for (const x of expired) delete x.care
    if (expired.length) persist()
    if (!config.companion.proactive.enabled || life.quiet(now) || pending().length || now - (turns.at(-1)?.at || 0) < H) return
    const m = db.notes.find(x => x.care && x.care.due <= now)
    if (m?.care.retry > now) return
    // 有私人跟进就先留出今天的名额。
    const discovery = !db.notes.some(x => x.care && localDate(x.care.due) <= localDate(now)) && interests.next(now)
    if (!m && !discovery) return
    const st = loadGateState(gateFile)
    if (!careCheck(st, { now, paused: companionState().paused, ignoreInterval: true }).ok ||
      sentToday(st, now).some(x => x.channel === 'personal')) return
    const id = m ? 'private-care-' + m.id : discovery.id
    const reply = m ? m.care.question : discovery.reply
    // 共享引擎只处理限额与占位文字。真正的问题只走个人版，不进工作日志、日记或语音。
    let receipt
    const result = await deliver({
      kind: 'care', ev: { mode: 'normal' },
      d: { channel: 'personal', text: '私人关心', reason: '个人版跟进' },
    }, {
      now: new Date(now), t: now, cfg: config.gate, companionCfg: config.companion, stateFile: gateFile, companionState,
      deps: { sendFeishu: async () => (receipt = await send(id, reply)), note: async () => {} },
    })
    if (result.blocked) return
    if (result.error) {
      const target = m ? m.care : discovery.x
      target.retry = now + 15*60000
      persist()
      return
    }
    if (m) { delete m.care; m.asked = now }
    else {
      discovery.x.sent = now
      discovery.x.receipt = receipt?.message_id
    }
    persist()
    return { id, at: now, user: '', reply, discovery: discovery?.x?.id }
  }
}
