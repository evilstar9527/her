import {createHash} from 'node:crypto'

// Only the generated view changes. Keep IDs for corrections; citations and
// dates remain in the canonical file. Unknown formats must round-trip intact.
export function compactPreference(line){
  return line.replace(/^(\s*- .+?)\s+<!-- pref:([a-f0-9]{6}) \d{4}-\d\d-\d\d(?: [^\n]*?)? -->\s*$/,'$1 [pref:$2]')
}

export const lineHash=line=>createHash('sha256').update(line).digest('hex')

export function codexPreferences(general,policy){
  const valid=policy?.version===1&&Array.isArray(policy.defer)&&policy.defer.every(x=>/^[a-f0-9]{64}$/.test(x))
  const defer=new Set(valid?policy.defer:[])
  const kept=[],lazy=[]
  for(const line of general.split('\n')){
    const short=compactPreference(line)
    if(short!==line&&defer.has(lineHash(line)))lazy.push(line)
    else kept.push(short)
  }
  if(lazy.length)kept.push('','<!-- her:lookup:v1 -->',
    '涉及 her 项目、Companion、手机操作、语音、应用偏好、工作区、任务中心或跨端会话时，先读取 ~/brain/preferences/general.md 全文，按原文顺序应用相关偏好。其他任务按需查该文件。[pref:编号] 对应原文，修改、撤销、来源及日期以原文为准。')
  return kept.join('\n')
}
