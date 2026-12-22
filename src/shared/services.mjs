// Unique ownership of each command. A missing method is a startup error.
export const contracts=Object.freeze({
  execution:'phoneWatch phoneAction claim received command change folo lark decide authorize review interpret classify',
  devices:'phoneLink deviceStatus deviceTrend deviceReport deviceProbe displayMetric directory prepare session run claudeInput astra github',
  memory:'planContext summary reflect embed handoff'
})
export const siblings=Object.freeze(Object.keys(contracts))
export function validateService(role,methods){
  const expected=['status',...contracts[role].split(' ')]
  if(expected.length!==Object.keys(methods).length||expected.some(k=>typeof methods[k]!=='function'))
    throw Error('invalid RPC contract for '+role)
  return Object.fromEntries(expected.map(key=>[key,checked(key,methods[key])]))
}

// Validate at the receiving boundary, before any adapter can mutate state.
// Keep provider-specific payloads opaque. Their adapters validate the schema.
const object=x=>!!x&&typeof x==='object'&&!Array.isArray(x)
const text=x=>typeof x==='string'&&x.length>0
const version=x=>Number.isSafeInteger(x)&&x>=0
const fence=x=>x==null||version(x)
const list=Array.isArray
const bool=x=>typeof x==='boolean'
const any=()=>true
const inputs={
  phoneLink:[],phoneWatch:[],phoneAction:[fence,text,list,object],
  status:[],claim:[fence,bool],received:[fence,text,text,version,any],
  command:[fence,object,object],change:[fence,text,version,text,any],
  folo:[list],lark:[list,version],
  decide:[object,list],authorize:[object],review:[object],interpret:[object,text],classify:[any],
  deviceStatus:[x=>x==null||object(x)],deviceTrend:[],deviceReport:[],deviceProbe:[text],displayMetric:[bool],
  directory:[version,text,list],prepare:[text,x=>x==null||text(x)],session:[text,object],run:[object],
  claudeInput:[text,any],astra:[object],github:[list,version],
  planContext:[x=>object(x)&&x.purpose==='plan'&&list(x.workSpace),list],
  summary:[any,object],reflect:[any,object],embed:[list],handoff:[any]
}
const outputs={
  phoneAction:x=>object(x)&&object(x.view),
  status:x=>object(x)&&x.protocol===1&&version(x.pid)&&object(x.workers),
  claim:x=>x==null||object(x)&&text(x.id)&&text(x.key)&&version(x.version),
  received:bool,command:object,change:text,
  deviceReport:x=>object(x)&&list(x.devices),deviceStatus:list,deviceProbe:bool,
  planContext:x=>object(x)&&list(x.goals),embed:xs=>list(xs)&&xs.every(text)
}
function checked(key,fn){
  const schema=inputs[key]
  if(!schema)throw Error('missing RPC definition')
  function verify(value){
    if(outputs[key]&&!outputs[key](value))throw Error('invalid-response')
    return value
  }
  return (args=[],io)=>{
    if(!list(args)||args.length!==schema.length&&!(key==='deviceStatus'&&!args.length)||
      !args.every((value,i)=>schema[i](value)))throw Error('denied')
    const result=fn(args,io)
    return result?.then?result.then(verify):verify(result)
  }
}
