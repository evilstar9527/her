// 测试隔离：在任何 src 模块（config 在 import 时读环境变量）之前 import。HER_HOME / HER_BRAIN 指到临时目录（日志、状态、token 缓存
// 不写进真实的 ~/.her、~/brain），HER_OFFLINE=1 不读真实钥匙串。用法：测试文件第一行 import './test-env.mjs'
// （放在 scripts/ 而不是 test/：node --test 会把 test/ 下所有 .mjs 当测试文件跑）
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

if (!process.env.HER_HOME) process.env.HER_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'her-test-home-'))
if (!process.env.HER_BRAIN) process.env.HER_BRAIN = fs.mkdtempSync(path.join(os.tmpdir(), 'her-test-brain-'))
process.env.HER_QUIET = '1'
process.env.HER_NET_CHECK = '0' // llm.ask 不做 DNS 检查（net 的测试自己注入 lookup）
process.env.HER_OFFLINE = '1' // 钥匙串一律读不到：测试里漏注入的发送函数也换不到真实 token，不会真的发飞书/邮件
// brain_prefer 会自动同步全局指令。即使启动测试的终端已设置 CODEX_HOME，也绝不继承它。
process.env.CODEX_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'her-test-codex-'))
