// MIT, Copyright (c) 2025 Niels Schmidt. Port of _visible and legacy_elements
// from droidrun/mobilerun@4b9a333891656b9b23c36953ae10c890ed53e710,
// mobilerun/core/screen/filters.py. Flat Android nodes, percent viewport.
// Preserve nodes without bounds and disambiguate click groups/capabilities.
export function visible([left,top,right,bottom],width=100,height=100,minimum=0.1){
  if(right<=left || bottom<=top)return false
  if(left<=0 && top<=0 && right>=width && bottom>=height)return true
  const area=(right-left)*(bottom-top)
  const overlap=Math.max(0,Math.min(right,width)-Math.max(left,0))*
    Math.max(0,Math.min(bottom,height)-Math.max(top,0))
  return overlap/area>=minimum
}
export function filterElements(nodes,positions){
  const bounds=new Map(positions.map(([id,...box])=>[id,box]))
  const seen=new Set()
  return nodes.filter(({id,label,ops})=>{
    const box=bounds.get(id)
    if(!box)return true
    if(!visible(box))return false
    const signature=JSON.stringify([label,box,ops])
    if(seen.has(signature))return false
    seen.add(signature)
    return true
  })
}
