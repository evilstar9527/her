import {createRequire} from 'node:module'
import {join} from 'node:path'
import {STATE_DIR,config} from '../../infrastructure/config.mjs'
import {containsSecret,MASK} from '../../infrastructure/util.mjs'
import {workAreas} from '../../tasks/projects.mjs'

const valid=s=>typeof s==='string'&&s.length>=2&&s.length<=24&&
  /^[\p{Script=Han}a-zA-Z][\p{Script=Han}a-zA-Z0-9._-]+$/u.test(s)&&!containsSecret(s)&&!s.includes(MASK)&&!/[0-9]{5}/.test(s)
const projects=Object.values(workAreas).map(s=>s.split('（')[0]).filter(valid)
const productTerms=config.companion.voiceModels.map(s=>s.split('-')[0]).filter(valid)
const fold=s=>s.toLowerCase().replace(/[\s._-]/g,'')
const han=/^[\p{Script=Han}]{2,10}$/u
const segmenter=new Intl.Segmenter('zh',{granularity:'word'})
let pinyin,metaphone
for(const base of [import.meta.url,join(STATE_DIR,'voice/package.json')]){
  const require=createRequire(base)
  try{pinyin??=require('pinyin-pro').pinyin}catch{}
  try{metaphone??=require('double-metaphone').doubleMetaphone}catch{}
}
export const phoneticsAvailable=!!pinyin && !!metaphone
const labels=[...new Set([...projects,...productTerms])].filter(w=>/^[a-z]+$/i.test(w))
const knownSounds=metaphone?labels.map(word=>[word,metaphone(word)[0]]):[]
const sounds=s=>pinyin(s,{toneType:'none',type:'array'})

// Only explicit spelling corrections and workspace labels go into the provider
// vocabulary. Longer passages and directory entries stay local.
export function hotwords(memory){
  const words=[...(memory?.voiceVocabulary?.().corrected??[]),...projects,...productTerms]
  return [...new Set(words.filter(valid))].slice(0,32).map(word=>({word}))
}

export function alternatives(text,{corrected=[],written=[],names=[],messages=[]}={},pronounce=pinyin&&sounds,encode=metaphone){
  if(!text||text.length>400||containsSecret(text)||text.includes(MASK))return []
  const terms=new Map()
  function add(word,source){
    if(valid(word)&&!terms.has(word))terms.set(word,source)
  }
  for(const s of corrected)add(s,'用户更正')
  for(const s of names)add(s,'已核实称呼')
  for(const s of projects)add(s,'工作范围')
  for(const s of productTerms)add(s,'模型')
  for(const line of written){
    if(!line||containsSecret(line)||line.includes(MASK))continue
    for(const m of line.matchAll(/[「“《"]([^」”》"\s]{2,20})[」”》"]/gu))add(m[1],'书面原文')
    for(const m of line.matchAll(/[A-Za-z][A-Za-z0-9._-]{1,23}/g))add(m[0],'书面原文')
    for(const {segment} of segmenter.segment(line.slice(0,140)))if(han.test(segment))add(segment,'记忆片段')
    if(terms.size>160)break
  }
  // Cross-language candidates are limited to known product vocabulary.
  // Never apply approximate English sounds to people or message recipients.
  const targets=encode===metaphone?knownSounds:labels.map(word=>[word,encode(word)[0]])
  // A recently established term of the same kind provides independent
  // context for a cross-language hypothesis. Don't use assistant guesses.
  const recent=messages.filter(m=>m.role==='user').slice(-2).map(m=>m.content).join(' ')
  const english=new Map()
  function indexEnglish(heard,start,phonetic,approximate){
    if(!targets.length||phonetic.length<3||phonetic.length>22)return
    const code=encode(phonetic)[0]
    if(code.length<2)return
    for(const [word,target] of targets){
      if(code!==target&&(!approximate||Math.min(code.length,target.length)<2||
        Math.abs(target.length-code.length)>2||!(code.startsWith(target)||target.startsWith(code))))continue
      if(fold(heard)===fold(word)||text.indexOf(heard)!==text.lastIndexOf(heard))continue
      const peers=projects.includes(word)?projects:productTerms
      const anchor=peers.find(term=>term!==word&&recent.includes(term))
      english.set(start+'-'+word,{start,heard,word,source:projects.includes(word)?'已知工作范围的近音':'已知模型的近音',
        ...(anchor?{anchor}:{})})
    }
  }
  const spans=new Map()
  function index(key,start,heard){
    if(!spans.has(key))spans.set(key,[])
    spans.get(key).push({start,heard})
  }
  if(pronounce)for(const m of text.matchAll(/\p{Script=Han}{2,}/gu)){
    const parts=pronounce(m[0])
    for(let i=0;i<parts.length;i++)for(let n=2;n<=10&&i+n<=parts.length;n++){
      const heard=m[0].slice(i,i+n),sound=parts.slice(i,i+n)
      index(sound.join(' '),m.index+i,heard)
      if(targets.length&&n<=3)indexEnglish(heard,m.index+i,sound.map(x=>x.replace(/^x/,'sh').replace(/^q/,'ch')).join(''),false)
    }
  }
  const latin=[...terms.keys()].filter(w=>/^[A-Za-z]/.test(w))
  for(const m of text.matchAll(/[A-Za-z](?:[._-]?[A-Za-z0-9])*/g)){
    let phrase=m[0]
    indexEnglish(phrase,m.index,phrase,true)
    for(const next of text.slice(m.index+phrase.length).matchAll(/\s+[A-Za-z0-9._-]+/g)){
      if(next.index!==phrase.length-m[0].length||phrase.length+next[0].length>40)break
      phrase+=next[0]
      if(phrase.split(/\s+/).every(x=>x.length===1))indexEnglish(phrase,m.index,fold(phrase),false)
      if(latin.some(word=>fold(word)===fold(phrase)))index(fold(phrase),m.index,phrase)
    }
    index(fold(m[0]),m.index,m[0])
  }
  const matches=[]
  for(const [word,source] of terms){
    const key=han.test(word)&&pronounce?pronounce(word).join(' '):fold(word)
    for(const {start,heard} of spans.get(key)??[]){
      if(heard===word||terms.has(heard)||text.indexOf(heard)!==text.lastIndexOf(heard))continue
      if(source==='记忆片段'&&![...word].some((c,i)=>heard[i]===c))continue
      matches.push({start,heard,word,source})
    }
  }
  for(const candidate of english.values()){
    const end=candidate.start+candidate.heard.length
    if(!matches.some(m=>m.start<end&&candidate.start<m.start+m.heard.length))matches.push(candidate)
  }
  return matches.filter(m=>!matches.some(o=>o!==m&&m.start>=o.start&&
    m.start+m.heard.length<=o.start+o.heard.length)).slice(0,5)
}
