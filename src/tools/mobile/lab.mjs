// Counterfactual evaluation only. No device adapter or storage. Upstream
// MobiMind prompts are used as-is with model-native bbox coordinates.
import {readFileSync} from 'node:fs'
const prompt=role=>readFileSync(new URL('./vendor/MobiAgent/e2e_qwen3_'+role+'.md',import.meta.url),'utf8')
export function mobiMindPrompt(goal,history=[]){
  return {system:prompt('system'),user:prompt('user').replace(/\{(task|history)\}/g,
    (_,key)=>key==='task'?goal:JSON.stringify(history))}
}
export async function compareFrame({goal,nodes,image,expected},models,now=Date.now){
  const results=[]
  for(const [name,infer] of Object.entries(models)){
    const start=now()
    try{
      const {id}=await infer({goal,choices:structuredClone(nodes)},image)
      const valid=Number.isInteger(id)&&nodes.some(n=>n.id===id)
      results.push({name,ms:now()-start,valid,match:valid&&expected.includes(id)})
    }catch{results.push({name,ms:now()-start,valid:false,match:false})}
  }
  return results
}
