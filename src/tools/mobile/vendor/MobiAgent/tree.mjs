// Apache-2.0. Port of ActionTreeNode.add_child and get_cached_action,
// IPADS-SAI/MobiAgent@4ee794021bb34a8de4d00c52ca8fa6f0065a45ff,
// agent_rr/action_cache/tree.py. Modified to use opaque task keys and
// canonical action tokens. No model dependencies, frames or parent pointers.
export class ActionTreeNode {
  edges=new Map()
  addChild(action,task){
    if(!this.edges.has(action))this.edges.set(action,{tasks:new Set(),to:new ActionTreeNode()})
    const edge=this.edges.get(action)
    edge.tasks.add(task)
    return edge.to
  }
  getCachedAction(task){
    return [...this.edges].filter(([,e])=>e.tasks.has(task)).map(([action,e])=>[action,e.to])
  }
}
