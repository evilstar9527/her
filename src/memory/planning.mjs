import {taskPreferences} from '../shared/preferences.mjs'
import path from 'node:path'
import {privateMemory} from './store.mjs'
import {voiceProjection} from './voice-evidence.mjs'
import {activeFollow} from '../life/follow.mjs'
import {contextEngine,liveRecall} from '../core/context.mjs'
import {objectives} from '../tasks/goals.mjs'
import {privateOnly} from '../mind/privacy.mjs'
import {containsSecret} from '../infrastructure/util.mjs'
import {historyTail,memoryVersion} from '../infrastructure/storage/state.mjs'
import {BRAIN} from '../infrastructure/config.mjs'

// Do not return notes, phone state or personal evidence across work scopes.
export async function planContext(dir,input,tasks,parse){
  const revision=memoryVersion().context
  const personal=input.workSpace?.length===1&&input.workSpace[0]==='personal'
  if(!personal)throw Error('denied')
  const project=voiceProjection(dir)
  const turns=historyTail(path.join(dir,'conversation.jsonl'),1000).map(x=>project(JSON.parse(x)))
  const memory=privateMemory({dir,root:BRAIN,turns,parse,background:true})
  const get=contextEngine({clock:Date.now,memory,preferences:q=>taskPreferences(BRAIN,q),
    objectives:(spaces,exclude)=>objectives({tasks,plans:memory.reflection.planRows(),
      reminders:activeFollow(path.join(dir,'follow.json')),notes:memory.reflection.goals()},spaces,exclude)})
  const recall=liveRecall({version:()=>memoryVersion().context,lookup:memory.reflection.recall,clock:Date.now})
  const related=input.query&&privateOnly(input.query)&&!containsSecret(input.query)?await recall(input.query):undefined
  if(memoryVersion().context!==revision)throw Error('stale')
  return {...get(input),semantic:related?.()||undefined}
}
