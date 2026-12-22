export function validate(schema,args){
  if(!schema || !args || typeof args!=='object'||Array.isArray(args) ||
    schema.required.some(k=>!Object.hasOwn(args,k)) || Object.entries(args).some(([k,v])=>{
      const p=schema.properties[k]
      return !Object.hasOwn(schema.properties,k) ||
        (p.type==='array'?!Array.isArray(v)||v.some(x=>typeof x!==p.items.type || (p.items.enum && !p.items.enum.includes(x))):p.type==='integer'?(!Number.isSafeInteger(v)||v<p.minimum):typeof v!==p.type) ||
        (p.enum && !p.enum.includes(v))
    }))throw Error('invalid voice tool')
}
