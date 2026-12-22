// 仅投影工具种类和真实返回状态，不把命令、模型输出或路径带到私人入口。
function category(name,command='') {
  const s=(name+' '+command).slice(0,500).toLowerCase()
  if (/\b(test|pytest|vitest|jest|check|gradlew test)\b/.test(s)) return '测试'
  if (/logs?|journalctl|sls/.test(s)) return '日志查询'
  if (/deploy|部署/.test(s)) return '部署工具'
  if (/build|compile/.test(s)) return '构建'
  if (/edit|write|file_change|apply_patch/.test(s)) return '文件修改'
  if (/grep|glob|search|\brg\b/.test(s)) return '搜索'
  if (/read|\b(cat|sed|head|tail)\b/.test(s)) return '文件读取'
  if (/git\b/.test(s)) return '版本检查'
  return '工具调用'
}
export function observe(cur,e) {
  if (!e || e.parent_tool_use_id) return
  const p=cur.steps??={pending:new Map(),ok:0,failed:0}
  function finish(id,error) {
    if (!p.pending.has(id)) return
    const label=p.pending.get(id)
    p.pending.delete(id)
    const evidence=p.outcomes??={}
    const group=evidence[label]??={ok:0,failed:0}
    group[error?'failed':'ok']++
    group.last=error?'failed':'ok'
    const trail=cur.taskTrail??=[]
    const last=trail.at(-1)
    if(last && last.label===label && last.failed===!!error)last.count++
    else trail.push({at:Date.now(),label,failed:!!error,count:1})
    if(trail.length>60)trail.shift()
    if (error) { p.failed++; p.error=label }
    else { p.ok++; p.last=label }
  }
  if (['assistant','user'].includes(e.type) && Array.isArray(e.message?.content)) {
    for (const c of e.message.content) {
      if (c.type==='tool_use' && c.id) p.pending.set(c.id,category(c.name,c.input?.command))
      if (c.type==='tool_result') finish(c.tool_use_id,c.is_error)
    }
  }
  const i=e.item
  if (!i?.id || !['command_execution','file_change','mcp_tool_call','web_search'].includes(i.type)) return
  if (e.type==='item.started') p.pending.set(i.id,category(i.tool||i.type,i.command))
  if (e.type==='item.completed') {
    if (!p.pending.has(i.id)) p.pending.set(i.id,category(i.tool||i.type,i.command))
    const failed=i.error || ['failed','cancelled','interrupted'].includes(i.status) || i.result?.isError ||
      Number.isInteger(i.exit_code)&&i.exit_code!==0
    if (failed || i.status==='completed' || i.exit_code===0) finish(i.id,failed)
    else p.pending.delete(i.id)
  }
}
export function progress(cur,final=false) {
  const p=cur?.steps
  if (!p) return ''
  return [p.ok && '工具正常返回 '+p.ok+' 次，最近是'+p.last,
    p.failed && '有 '+p.failed+' 次异常返回，最近是'+p.error,
    !final && p.pending.size && '正在等'+[...new Set(p.pending.values())].slice(-2).join('和')+'返回'].filter(Boolean).join('；')
}
