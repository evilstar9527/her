export function stepHandler(next){
  async function handle(req,res){
    const reply=(code,obj)=>res.writeHead(code,{'Content-Type':'application/json','Cache-Control':'no-store'}).end(JSON.stringify(obj))
    if(req.headers.origin || req.headers['x-companion-client']!=='android' || !req.headers['content-type']?.startsWith('application/json'))return reply(403,{})
    const data=[]
    let length=0
    try{
      for await(const chunk of req){
        if((length+=chunk.length)>600000)return reply(413,{})
        data.push(chunk)
      }
      const body=JSON.parse(Buffer.concat(data))
      if(length>196608 && !body.image)return reply(413,{})
      const result=await next(body)
      reply(200,result)
    }catch{reply(400,{})}
  }
  return handle
}
