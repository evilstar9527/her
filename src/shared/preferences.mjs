import fs from 'node:fs'
import path from 'node:path'
import {grams} from '../memory/store.mjs'
import {privateOnly} from '../mind/privacy.mjs'
import {containsSecret} from '../infrastructure/util.mjs'

export function taskPreferences(root,query=''){
    const terms=grams(query)
    try{
      return fs.readFileSync(path.join(root,'preferences/general.md'),'utf8').split('\n')
        .filter(line=>line.includes('<!-- pref:')&&!containsSecret(line))
        .map(line=>line.split('<!--')[0].trim().slice(0,180)).reverse()
        .map(text=>({text,score:[...grams(text)].filter(t=>terms.has(t)).length}))
        .filter(x=>x.score>0 && privateOnly(x.text))
        .sort((a,b)=>b.score-a.score).slice(0,6).map(x=>x.text)
    }catch{return []}
  }
