import {AsyncLocalStorage} from 'node:async_hooks'

// Only mobile requests inherit this budget. Shared cache refreshes may finish
// for other readers. Never interrupt a command after handing it to its writer.
const scope=new AsyncLocalStorage()
export const withPhoneBudget=(signal,run)=>scope.run({signal,started:Date.now()},run)
export function readOptions(ms){
  const phone=scope.getStore()
  return phone?{ms:Math.max(1,Math.min(ms,18000-(Date.now()-phone.started))),signal:phone.signal}:{ms}
}
export function writeOptions(){
  return scope.getStore()?{ms:56000}:{ms:85000}
}
