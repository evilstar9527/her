// Serialized into the SSH worker. Only public, read-only catalog discovery
// happens before the thread starts. Errors leave the regular tools intact.
export async function workerCatalog(req,cwd,home,groups,goal){
  if(!Array.isArray(groups)||!groups.length||!goal)return
  const hints=goal.toLowerCase()
  const lazy=groups.filter(g=>/^[a-z][a-z0-9-]*-$/.test(g.prefix)&&Array.isArray(g.terms)&&
    g.terms.length&&!g.terms.some(term=>hints.includes(term.toLowerCase())))
  if(!lazy.length)return
  const [settings,index]=await Promise.all([req('config/read',{cwd}),req('skills/list',{cwds:[cwd]})])
  // Per-thread overrides must never replace a user or an administrator's
  // explicit skill selection. Never hide an unlisted/disabled skill group.
  if(settings.config?.skills?.config?.length)return
  const data=index.data?.find(x=>x.cwd===cwd)
  if(!data||data.errors?.length)return
  const root=home+'/.agents/skills/'
  const config=[],labels=[]
  for(const {prefix} of lazy){
    const members=data.skills.filter(s=>s.name.startsWith(prefix))
    if(!members.length||!members.every(s=>s.enabled&&s.scope==='user'&&!s.pluginId&&
      /^[a-z0-9-]+$/.test(s.name)&&s.path===root+s.name+'/SKILL.md'))continue
    for(const {path} of members)config.push({path,enabled:false})
    labels.push(prefix+'*')
  }
  if(!config.length)return
  return {skills:{config},guide:'按需技能目录 ~/.agents/skills/（'+labels.join('、')+'）。涉及相应能力时先列出匹配目录，读取对应 SKILL.md 并遵循其要求，工具仍可用。\n'}
}
