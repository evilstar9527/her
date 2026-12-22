// Android sends 20 ms mono PCM16 at 16 kHz. A local hint may only cut
// playback. Transcript, turn ownership and permission still come from the relay.
export function bargeDetector() {
  const samples=new Int16Array(320)
  let noise=100,window=[]
  return (pcm,playing)=>{
    if (!playing) window=[]
    if (pcm.length!==640) return false
    let power=0,crossings=0
    for (let i=0;i<320;i++) {
      const x=samples[i]=pcm.readInt16LE(i*2)
      power+=x*x
      if (i && (x>=0)!==(samples[i-1]>=0)) crossings++
    }
    const rms=Math.sqrt(power/320)
    if (!playing) {
      noise+= (Math.min(1200,rms)-noise)*(rms<noise ? .18 : .01)
      return false
    }
    // Require periodic energy across several frames. Reject clicks, steady
    // tones, DC offsets and loud broadband noise before cancelling a reply.
    let voiced=false
    if (rms>Math.max(450,noise*3) && crossings>=3 && crossings<110) {
      for (let lag=40;lag<=200;lag+=2) {
        let dot=0,a=0,b=0
        for (let i=lag;i<320;i+=2) {
          const x=samples[i], y=samples[i-lag]
          a+=x*x; b+=y*y; dot+=x*y
        }
        if (dot>0 && dot*dot>.42*a*b) { voiced=true; break }
      }
    }
    window.push(voiced?rms:0)
    if (window.length>6) window.shift()
    const levels=window.filter(Boolean)
    return levels.length>=4 && Math.max(...levels)>1.18*Math.min(...levels)
  }
}

// A pause can trigger inference only. The ASR final still owns the turn.
export function speechPause(threshold=220){
  let peak=0,quietMs=0
  return pcm=>{
    if(!pcm.length || pcm.length%2)return false
    let energy=0
    for(let i=0;i<pcm.length;i+=2)energy+=pcm.readInt16LE(i)**2
    const level=Math.sqrt(2*energy/pcm.length)
    peak=Math.max(peak*.985,level)
    quietMs=level<Math.max(160,peak*.12)?quietMs+pcm.length/32:0
    return quietMs>=threshold
  }
}
