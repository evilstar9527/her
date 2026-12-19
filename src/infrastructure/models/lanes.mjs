// A live response never takes a background permit. A long conversation
// only defers admission briefly, without preempting an accepted operation.
export function modelLanes({limit=2,grace=180}={}){
  const queue=new Set()
  let talking=0,running=0
  function drain(){
    for(const job of queue){
      if(running>=limit||talking&&!job.due)return
      queue.delete(job)
      job.cleanup()
      running++
      Promise.resolve().then(()=>{
        job.signal?.throwIfAborted()
        return job.run()
      }).finally(()=>{running--;drain()}).then(job.resolve,job.reject)
    }
  }
  async function foreground(run){
    talking++
    try{return await run()}finally{talking--;drain()}
  }
  function background(run,signal){
    return new Promise((resolve,reject)=>{
      signal?.throwIfAborted()
      const abort=()=>{
        queue.delete(job)
        job.cleanup()
        reject(signal.reason)
        drain()
      }
      const job={run,resolve,reject,signal,cleanup(){
        clearTimeout(timer)
        signal?.removeEventListener('abort',abort)
      }}
      const timer=setTimeout(()=>{job.due=true;drain()},grace)
      signal?.addEventListener('abort',abort,{once:true})
      queue.add(job)
      drain()
    })
  }
  return {foreground,background}
}
export const lanes=modelLanes()
