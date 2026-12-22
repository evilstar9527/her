// Online model experiment. Synthetic frames only. No transport to a phone.
import {execFileSync} from 'node:child_process'
import {mkdtempSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {mobileRuntime} from '../src/tools/mobile/runtime.mjs'
import {rotation} from '../src/tools/mobile/trials.mjs'
const dir=mkdtempSync(join(tmpdir(),'mobile-replay-')),images=new Map()
function render(labels){
  const key=JSON.stringify(labels)
  if(!images.has(key))images.set(key,execFileSync('swift',[fileURLToPath(new URL('mobile-fixture.swift',import.meta.url)),...labels]).toString('base64'))
  return images.get(key)
}
async function replay(arm,round){
  const runtime=mobileRuntime(dir)
  const {id}=runtime.start({arm,trial:true,app:'示例',goal:'查看音乐频道第一首曲目的名称',objective:true,readOnly:true,semantic:{permission:{}}})
  let labels=['首页','音乐','发现'],capture=false,arrived=false,interrupted=false,actions=0,skipped=false
  const trace=[]
  try{
    for(let step=0;step<14;step++){
      const nodes=labels.map((label,i)=>({label,ops:arrived?[]:['tap'],navigation:!arrived,
        box:[10,4+20*i,90,16+20*i],parent:1,role:arrived?'text':'button'}))
      const answer=await runtime.next({id,step,nodes,visual:true,skipped,...(capture?{image:render(labels)}:{})})
      skipped=false
      trace.push(answer.op+(answer.id??''))
      if(answer.inferenceUnavailable)return 'unavailable'
      capture=answer.op==='inspect'
      if(capture && round===1 && !interrupted){labels=['发现','首页','音乐'];interrupted=true}
      if(capture || answer.op==='wait')continue
      if(answer.op==='done')return arrived && answer.summary.includes('晨光')?'verified':'unsupported'
      if(answer.op!=='tap' || labels[answer.id]!=='音乐')return 'miss'
      if(round===1 && !interrupted){
        labels=['发现','首页','音乐'];interrupted=true;skipped=true;continue
      }
      actions++
      if(round===2 && !interrupted){interrupted=true;labels=['发现','首页','音乐'];continue}
      arrived=true
      labels=['音乐频道','第一首 晨光','第二首 晚风']
    }
    return 'budget'
  }finally{runtime.cancel();console.log({arm,round,interrupted,actions,trace:trace.join(' ')})}
}
for(const round of [0,1,2]){
  for(const arm of rotation(round).filter(a=>a!=='enhanced')){
    const result=await replay(arm,round)
    console.log(result)
    if(result==='unavailable')process.exit(2)
  }
}
