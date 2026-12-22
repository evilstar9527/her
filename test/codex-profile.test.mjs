import '../scripts/test-env.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {join} from 'node:path'
import {STATE_DIR} from '../src/infrastructure/config.mjs'
import {compactPreference,lineHash,codexPreferences} from '../src/infrastructure/terminal/codex-profile.mjs'
import {brainBlock,replaceBlock,START,END} from '../src/infrastructure/terminal/codex-sync.mjs'
import {missingProfile} from '../src/core/nodes/task-worker.mjs'
import {workerCatalog} from '../src/core/nodes/codex-context.mjs'
const always='- 生产操作必须授权 <!-- pref:123abc 2026-12-20 原始来源 -->'
const detail='- 任务详情保持阅读位置 <!-- pref:456def 2026-12-20 用户要求 -->'
const general=[always,detail].join('\n')
const policy={version:1,defer:[lineHash(detail)]}
test('生成视图保留正文和编号，专项按完整原文匹配，未知、修改、格式异常一律保留',()=>{
  assert.equal(compactPreference(always),'- 生产操作必须授权 [pref:123abc]')
  assert.match(codexPreferences(general,policy),/生产操作必须授权.*123abc[\s\S]*preferences\/general.md/)
  assert.doesNotMatch(codexPreferences(general,policy),/阅读位置/)
  for(const p of [undefined,{}, {...policy,version:2},{version:1,defer:['bad']}]){
    assert.match(codexPreferences(general,p),/阅读位置/)
  }
  assert.match(codexPreferences(detail.replace('保持','重置'),policy),/重置阅读位置/)
  assert.equal(compactPreference('x <!-- pref:123abc -->'),'x <!-- pref:123abc -->')
})
test('映射仅在原始偏好仍可读取时生效，不重复注入；原文件与标记外内容不变',()=>{
  const root=fs.mkdtempSync(join(STATE_DIR,'scope-'))
  fs.mkdirSync(join(root,'preferences'))
  fs.writeFileSync(join(root,'CORE.md'),'用户与规则')
  const file=join(root,'preferences/general.md')
  fs.writeFileSync(file,general)
  const view=replaceBlock('front\n'+START+'\nold\n'+END+'\ntail',brainBlock(root,policy))
  assert.ok(view.startsWith('front\n')&&view.endsWith('\ntail'))
  assert.equal(missingProfile(general,view,general),'')
  assert.equal(missingProfile(general,view,''),detail)
  assert.equal(missingProfile(general,view,always),detail)
  assert.equal(missingProfile(general.replace('保持','改为'),view,general),detail.replace('保持','改为'))
  assert.equal(missingProfile(general,brainBlock(root,null)), '')
  assert.equal(fs.readFileSync(file,'utf8'),general)
})
const groups=[{prefix:'suite-',terms:['Suite','套件']},{prefix:'other-',terms:['other']}]
const home='/test',cwd='/work'
const one=name=>({scope:'user',name,enabled:true,path:home+'/.agents/skills/'+name+'/SKILL.md'})
const req=(skills,config={})=>async method=>method==='config/read'?{config}:{data:[{cwd,skills}]}
test('托管任务仅精简未点名的本机技能目录，指引可动态读取，不能修改原选择',async()=>{
  const skills=[one('suite-first'),one('other-check')]
  const result=await workerCatalog(req(skills),cwd,home,groups,'请使用 SUITE')
  assert.deepEqual(result.skills.config,[{path:skills[1].path,enabled:false}])
  assert.match(result.guide,/other-\*[\s\S]*SKILL.md/)
  assert.equal(skills[1].enabled,true)
  assert.equal(await workerCatalog(req(skills),cwd,home,groups,'套件 other'),undefined)
  assert.equal(await workerCatalog(req(skills),cwd,home,undefined,'task'),undefined)
})
test('尊重禁用、外部插件、异常路径和显式配置，目录不可用时保留完整模式',async()=>{
  const x=one('suite-a')
  for(const change of [{enabled:false},{scope:'system'},{pluginId:'plugin'},{path:'/tmp/wrong'}]){
    assert.equal(await workerCatalog(req([{...x,...change}]),cwd,home,groups,'查状态'),undefined)
  }
  assert.equal(await workerCatalog(req([x],{skills:{config:[{path:x.path,enabled:false}]}}),cwd,home,groups,'查状态'),undefined)
  assert.equal(await workerCatalog(async()=>({data:[]}),cwd,home,groups,'查状态'),undefined)
})
