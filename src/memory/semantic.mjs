import {split,request} from '../infrastructure/wire.mjs'
import {existsSync} from 'node:fs'
import {join} from 'node:path'
import {STATE_DIR} from '../infrastructure/config.mjs'
import {spawn} from 'node:child_process'
import {createInterface} from 'node:readline'
import {fileURLToPath} from 'node:url'

// One local model. Only send private text over stdin, never via argv or files.
const root=join(STATE_DIR,'semantic')
const python=join(root,'env/bin/python')
const bge=[python,join(root,'tokenizer.json'),join(root,'model_quantized.onnx')].every(x=>existsSync(x))
const script=file=>fileURLToPath(new URL(file,import.meta.url))
let worker
export function embed(texts){
  if(split)return request('memory','embed',[texts],{ms:13000})
    .then(rows=>rows.map(row=>new Float32Array(Uint8Array.from(Buffer.from(row,'base64')).buffer))).catch(()=>[])
  if(!bge&&process.platform!=='darwin')return Promise.resolve([])
  if(!worker){
    const p=spawn(bge?python:'/usr/bin/swift',bge?['-I',script('./embedding.py'),root]:[script('./embedding.swift')],{stdio:['pipe','pipe','ignore']})
    const queue=[]
    const reset=()=>{
      if(worker===submit)worker=null
      for(const resolve of queue.splice(0))resolve([])
      p.kill()
    }
    const submit=input=>new Promise(resolve=>{
      const timer=setTimeout(reset,12000)
      queue.push(rows=>{clearTimeout(timer);resolve(rows)})
      p.stdin.write(JSON.stringify(input)+'\n')
    })
    worker=submit
    createInterface({input:p.stdout}).on('line',line=>{
      try{
        const rows=JSON.parse(line).map(s=>new Float32Array(Uint8Array.from(Buffer.from(s,'base64')).buffer))
        queue.shift()?.(rows)
      }catch{reset()}
    })
    p.stdin.on('error',reset)
    p.on('error',reset)
    p.on('exit',reset)
    for(const stream of [p,p.stdin,p.stdout])stream.unref()
  }
  return worker(texts)
}

export function cosine(a,b){
  if(!a?.length || a.length!==b?.length)return 0
  let dot=0,x=0,y=0
  for(let i=0;i<a.length;i++){dot+=a[i]*b[i];x+=a[i]**2;y+=b[i]**2}
  return dot/Math.sqrt(x*y)||0
}

// Complement the local sentence model with shared concepts. These features
// influence rank only and never change the original quote.
const concepts=[/一生|终身|一辈子|到老|余生|一辈|毕生/,/陪伴|伙伴|伴侣|陪我|陪着|相伴/,
  /助手|助理|人工智能|智能体|\bagent\b|\bai\b/i,/吃饭|外卖|用餐|点餐|餐馆|餐厅/,
  /听歌|音乐|歌曲|曲子|歌单/,/通勤|上班路|下班路/,/健身|锻炼|运动/,
  /发版|上线|发布|部署/,/职业|工作|上班/,/读书|书籍|阅读|看书/,/旅游|旅行|出游|度假/]
const topics=text=>concepts.filter(pattern=>pattern.test(text))

// The caller supplies live rows again after async work. A corrected or
// forgotten source cannot be returned by an in-flight query.
const neutral=['今天有什么事','我昨天说了什么','这个事情以后怎么办','我们最近在聊什么','我在工作','你知道我喜欢什么吗','我以前的一个想法','我今天去外面吃饭了','我打算周末出去玩']
function normalized(row){
  const length=Math.hypot(...row)||1
  return row.map(x=>x/length)
}
let center
async function centered(texts){
  if(!center){
    const base=(await embed(neutral)).map(normalized)
    if(!base.length)return []
    center=base[0].map((_,i)=>base.reduce((s,v)=>s+v[i],0)/base.length)
  }
  return (await embed(texts)).map(normalized).map(row=>row.map((x,i)=>x-center[i]))
}
export function semantic(rows,encode=centered){
  const vectors=new Map()
  const neural=bge && encode===centered
  let loading,dirty
  async function warm(){
    if(loading){dirty=true;return loading}
    loading=Promise.resolve().then(populate).finally(()=>{loading=null})
    return loading
  }
  async function populate(){
    do{
      dirty=false
      const live=new Set(rows().map(x=>x.text))
      for(const k of vectors.keys())if(!live.has(k))vectors.delete(k)
      const missing=[...live].filter(k=>!vectors.has(k))
      for(let i=0;i<missing.length;i+=12){
        const batch=missing.slice(i,i+12)
        const result=await encode(batch.map(k=>k.slice(0,250)))
        if(result.length!==batch.length)return
        // A concurrent write requested another pass. Re-read before caching.
        const current=dirty?new Set(rows().map(x=>x.text)):live
        batch.forEach((k,j)=>{if(current.has(k)&&result[j])vectors.set(k,result[j])})
        if(dirty)break
      }
      const valid=new Set(rows().map(x=>x.text))
      for(const k of vectors.keys())if(!valid.has(k))vectors.delete(k)
    }while(dirty)
  }
  async function search(query,now,accept=()=>true){
    if(!vectors.size)return []
    const [v]=await encode([query.slice(0,250)])
    if(!v?.length)return []
    const tags=neural?[]:topics(query)
    const seen=new Set()
    return rows().filter(x=>x.at<=now && vectors.has(x.text) && accept(x)).map(x=>{
      const common=tags.filter(pattern=>pattern.test(x.text)).length
      const score=cosine(v,vectors.get(x.text))+Math.min(common,2)*0.18-
        (tags.length>=2 && !common?0.22:0)
      return {...x,score,rank:score+(x.important?0.06:0.04/(1+(now-x.at)/2592000000))}
    }).filter(x=>x.score>=(neural?0.34:0.45)).sort((a,b)=>b.rank-a.rank)
      .filter(x=>!seen.has(x.text) && seen.add(x.text)).slice(0,3)
  }
  return {warm,search}
}
