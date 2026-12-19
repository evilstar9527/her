import fs from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {BRAIN} from '../infrastructure/config.mjs'

const template=fileURLToPath(new URL('../../brain/',import.meta.url))

export function initBrain(value,root=BRAIN){
  const name=value?.trim()
  if(!name || /[\p{Cc}\p{Cf}<>\u2028\u2029]/u.test(name) || [...name].length>40)
    throw Error('请给伙伴取一个 1 到 40 字的单行名字')
  const target=path.resolve(root)
  if(fs.existsSync(target) && fs.readdirSync(target).length)
    throw Error('记忆库目录非空，未改动已有资料。请编辑现有人格卡，或用 HER_BRAIN 指定空目录。')
  fs.mkdirSync(target,{recursive:true,mode:0o700})
  for(const entry of fs.readdirSync(template,{recursive:true,withFileTypes:true})){
    if(!entry.isFile() || !/\.(md|json)$|^\.gitkeep$/.test(entry.name))continue
    const src=path.join(entry.parentPath,entry.name)
    const rel=path.relative(template,src)
    const file=path.join(target,rel)
    fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700})
    let text=fs.readFileSync(src,'utf8')
    if(rel==='companion/card.json')text=JSON.stringify({...JSON.parse(text),name},null,2)+'\n'
    fs.writeFileSync(file,text,{flag:'wx',mode:0o600})
  }
  return target
}
