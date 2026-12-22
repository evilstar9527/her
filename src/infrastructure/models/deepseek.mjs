import {cloudSecret} from '../secrets.mjs'
import { modelRequest } from './request.mjs'
import {readFile} from 'node:fs/promises'
import {join} from 'node:path'
import {HOME} from '../config.mjs'
import {registerSecret} from '../util.mjs'

// launchd and isolated mobile workers do not start interactive shells.
// Read only a literal assignment. Never source startup scripts or expand variables.
export async function deepseekKey(env=process.env,home=HOME){
  if(env.HER_OFFLINE==='1')return null
  if(env.HER_EDGE_DIR)return cloudSecret('deepseek')
  let key=env.DEEPSEEK_API_KEY?.trim()
  if(!key){
    const rc=await readFile(join(home,'.zshrc'),'utf8').catch(()=>'')
    const assignment=/^\s*(?:export\s+)?DEEPSEEK_API_KEY=(['"]?)([\w.-]+)\1\s*(?:#.*)?$/
    key=rc.split('\n').reverse().map(line=>line.match(assignment)).find(Boolean)?.[2]
  }
  if(!key)return null
  registerSecret(key)
  return key
}

export function deepseekChat(request,token,signal,options){
  if(!token || !options.model.startsWith('deepseek-'))throw Error('invalid DeepSeek configuration')
  return modelRequest('https://api.deepseek.com/chat/completions',
    {...options, thinking: {type:'disabled'}}, {key:token, signal, fetchFn:request})
}
