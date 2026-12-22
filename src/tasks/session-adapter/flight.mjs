// Vendored from session-adapter/client/adapter.mjs 3518328. Storage belongs to the task journal.
import crypto from 'node:crypto'
export function queueMessageId(key){
  const h=crypto.createHash('sha256').update('her:queue:'+key).digest('hex')
  return [h.slice(0,8),h.slice(8,12),'8'+h.slice(13,16),'a'+h.slice(17,20),h.slice(20,32)].join('-')
}
const flat = (s) => String(s || '').replace(/\s+/g, ' ').trim()
const RECENT_MS = 7 * 86400e3
const textHash = (t) => crypto.createHash('sha1').update(flat(t)).digest('hex').slice(0, 16)
class Flight {
  constructor(map, persist) {
    this.map = map || {}
    this.persist = persist
  }
  #save() {
    const old = Date.now() - RECENT_MS
    const es = Object.entries(this.map).filter(([, x]) => x.at > old).slice(-500)
    this.map = Object.fromEntries(es)
    this.persist(this.map)
  }
  add(id, text, after, historyId, queue=false) { this.map[id] = { clientId:queueMessageId(id), after, historyId, h: textHash(text), state: 'sent', at: Date.now() }; this.#save() }
  drop(id) { if (this.map[id]) { delete this.map[id]; this.#save() } }
  state(id) { return this.map[id]?.state || null }
  // A matching string is not proof of origin. Legacy attempts without an
  // identity stay unconfirmed, even if only one identical message is visible.
  match(text,uid,ts,index,historyId,clientId){
    const hits=Object.entries(this.map).filter(([,x])=>
      (!x.historyId||x.historyId===historyId) &&
      (x.uid?x.uid===uid&&(!clientId||!x.clientId||x.clientId===clientId):clientId&&x.clientId===clientId&&(x.after==null||index>=x.after)))
    const hit=hits.length===1?hits[0]:null
    if (!hit) return null
    if (!hit[1].uid) { Object.assign(hit[1], { uid, state: 'consumed' }); this.#save() }
    return hit[0]
  }
}
export {Flight}
