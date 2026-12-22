import {config} from '../../infrastructure/config.mjs'
import {appKey,namedApps} from './app-pages.mjs'

// Legacy offline defaults are user preferences, not screen routes.
export const defaultApps=config.companion.mobile.defaultApps

// Preference hints are supplied by the task context. No application
// gets a built-in sequence or an implied grant of authority.
export function routine(_app,_goal,context){
  const hint=context?.navigationPreference
  if(typeof hint==='string' && hint.trim())return {hint:hint.trim().slice(0,180)}
}

// A request to start ordering without a selection only grants browsing.
// Do not intercept named dishes, checkout, negation or a handoff.
export function mealOverview(text){
  const s=text.replace(/^(?:助手|Companion)[，, ]*/i,'').replace(/[，,。！!\s]/g,'')
  const names=namedApps(s)
  if(names.length>1)return
  const app=names.length?appKey(names[0]):defaultApps.delivery
  const base=s.replace(names[0]??'', '').replace(/^(?:我)?(?:有点|好|太)?饿了/,'')
  if(!/^(?:请|麻烦)?(?:你)?(?:给我|帮我|替我)?(?:打开|用|在|去)?上?(?:我)?(?:准备|想要|想|要)?(?:点|叫|订)(?:一下|个|一个|份|一份)?外卖(?:了|吧|啊)?(?:(?:给我|帮我)?打开)?$/.test(base))return
  return {app,goal:text,readOnly:true}
}
