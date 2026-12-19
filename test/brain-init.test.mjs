import '../scripts/test-env.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {initBrain} from '../src/memory/init.mjs'
import {cardFile,loadCard,personaPrompt} from '../src/mind/persona.mjs'

test('新用户自己命名，模板和已有记忆不被改写',()=>{
  const base=fs.mkdtempSync(path.join(os.tmpdir(),'her-setup-'))
  for(const name of ['星河','Blue Sky']){
    const root=initBrain(name,path.join(base,name))
    assert.equal(loadCard(cardFile(root)).card.name,name)
    assert.ok(personaPrompt({root}).includes(name))
    for(const f of ['CORE.md','preferences/general.md','journal','inbox','projects/example/overview.md'])
      assert.ok(fs.existsSync(path.join(root,f)))
    assert.throws(()=>initBrain('另一个名字',root),/非空/)
    assert.equal(loadCard(cardFile(root)).card.name,name)
  }
  for(const name of ['','  ','a\nb','名'.repeat(41)])assert.throws(()=>initBrain(name,base),/单行/)
})

test('不同记忆库的语音决策使用各自的人格卡',async()=>{
  const {voiceMind}=await import('../src/mind/dialogue.mjs')
  for(const name of ['星河','Blue Sky']){
    const root=initBrain(name,fs.mkdtempSync(path.join(os.tmpdir(),'her-identity-')))
    let prompt
    const think=voiceMind({root,key:async()=>'test',request:async(_,options)=>{
      prompt=JSON.parse(options.body).messages[0].content
      return Response.json({choices:[{message:{content:'你好。'}}]})
    }})
    await think({utterance:'你好'},{})
    assert.ok(prompt.includes(name))
    assert.ok(!prompt.includes(name==='星河'?'Blue Sky':'星河'))
  }
})
