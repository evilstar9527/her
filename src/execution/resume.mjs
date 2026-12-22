import {phoneCheckpoint} from '../infrastructure/storage/state.mjs'
import {continuation,remaining,budget} from '../tools/mobile/lifetime.mjs'
import {validId} from '../tasks/recovery.mjs'
// Reconstruct from the last committed permissions, never from client input.
export function mobileResume([fence,id,attempt]){
  if(!validId(id)||!validId(attempt))throw Error('denied')
  const p=phoneCheckpoint(fence,id,attempt),j=p?.job,now=Date.now()
  if(!j?.paused||!Array.isArray(j.issued)||!(j.steps<budget.steps)||!(remaining(j,now)>0))return
  return continuation(p,now)
}
