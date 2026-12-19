import {recordRequest} from '../storage/state.mjs'

// Never forward credentials on redirects or retry without provider policy.
export async function modelRequest(url, body, {key, signal, fetchFn = globalThis.fetch}) {
  if (!key) throw Error('missing model credentials')
  const start=performance.now()
  let response
  try{
    response=await fetchFn(url, {
      method:'POST',redirect:'error',signal,
      headers:{authorization:'Bearer '+key,'content-type':'application/json'},
      body:JSON.stringify(body)
    })
    return response
  }finally{recordRequest(body.model,response?.ok,performance.now()-start)}
}
