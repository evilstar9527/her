import '../scripts/test-env.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {deepseekKey} from '../src/infrastructure/models/deepseek.mjs'
import {chatEnv} from '../src/tools/work/runner.mjs'

test('isolated workers read only literal assignments and never evaluate shell code',async()=>{
  const home=await mkdtemp(join(tmpdir(),'her-ds-'))
  const rc=join(home,'.zshrc')
  await writeFile(rc,'export DEEPSEEK_API_KEY=$(echo ignored)\n')
  assert.equal(await deepseekKey({},home),null)
  await writeFile(rc,'export DEEPSEEK_API_KEY="fake-literal" # local\n')
  assert.equal(await deepseekKey({},home),'fake-literal')
  const env={DEEPSEEK_API_KEY:'fake-env'}
  assert.equal(await deepseekKey(env,home),'fake-env')
  assert.equal(await deepseekKey({...env,HER_OFFLINE:'1'},home),null)
  assert.equal(chatEnv(env).DEEPSEEK_API_KEY,undefined)
})
