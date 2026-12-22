import {parentPort} from 'node:worker_threads'
import {recordRequest,recordResponse,saveSample} from './state.mjs'
import {exportFile} from '../util.mjs'
import {STATE_DIR} from '../config.mjs'
import {join} from 'node:path'
function quality(name,samples){
  if(!['quality.json','mobile-steps.json'].includes(name))return
  exportFile(join(STATE_DIR,'voice',name),JSON.stringify(samples),0o600)
}
const write={quality,request:recordRequest,response:recordResponse,sample:saveSample}
parentPort.on('message',({type,args})=>{
  write[type](...args)
  parentPort.postMessage(true)
})
