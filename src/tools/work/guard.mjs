// her chat 会话的 PreToolUse 守卫（her hook guard）：claude 经 --settings、GPT 兜底（codex）经 -c hooks.PreToolUse 挂，只挂给 her chat 起的会话。
// 安全主要靠结构（trust.mjs：不可信内容不直接进全权限会话、读过不可信内容后长期写操作要确认）；这里只剩一组常开的小规则，管 her 自己的密钥：
// - Bash 里读 her 的钥匙串条目（her.gmail / her.minimax / her.mail-mcp / her.companion-mail / her.bailian、local-assistant.*、tb-mcp-bridge）
//   或 ~/.her/feishu-token.json；
// - 绕过 her 直接用这些密钥的路子：Gmail 发信 / OAuth 接口、一行脚本调 her 的邮箱模块、MiniMax 接口、her voice（语音只走 companion_speak，开关和额度在守护进程里）；
// - 经 mcp-bridge 调 mcp/mail（读信会绕过 mail_ask 把邮件原文带进会话，写草稿会绕过预览卡片）。
// 这是同一用户下的模式匹配：挡得住"顺手"用错路子，挡不住刻意构造的绕法；所以它不是边界，边界见 README「信任模型」。出错一律放行。
const MAIL_HINT = '邮件只能存草稿：用户 对草稿预览卡片回复「发」由守护进程发出。'
const VOICE_HINT = '想说话就用 companion_speak 工具（守护进程合成、发送）。'
const KEYCHAIN = /\bsecurity\b|keychain/i
const HER_SECRETS = /\bher\.(gmail|minimax|doubao|mail-mcp|companion-mail|bailian)\b|\blocal-assistant\.[\w-]+|tb-mcp-bridge/i
const kc = (re) => (c) => KEYCHAIN.test(c) && re.test(c)
export const ALWAYS_BASH = [
  [kc(/her\.gmail/i), '读 Gmail 凭据（钥匙串 her.gmail）'],
  [kc(/her\.minimax/i), '读 MiniMax key（钥匙串 her.minimax）', VOICE_HINT],
  [kc(HER_SECRETS), '读 her 的钥匙串条目（百炼 / Companion 邮箱 / 本机 MCP 令牌等）', ''],
  [/feishu-token(?:-cli_[a-z0-9]+)?\.json/i, '读 her 的飞书 token 文件', ''],
  [/\.her\/(private(?:\/|\b)|personal\.json)|lark-cli\s+--profile(?:=|\s+)['"]?companion\b/i, '访问个人版 Companion 的数据或账号', ''],
  [/(gmail|oauth2)\.googleapis\.com|accounts\.google\.com\/o\/oauth2/i, '直接调 Gmail / Google OAuth 接口'],
  [/\blark-cli\b[^\n]*?\bim\s+(?:\+messages?-(?:send|reply|forward)|messages?\s+(?:create|reply|forward|merge_forward))\b/i, '直接向他人发飞书消息', '只准备草稿，交由 用户 核对。'],
  [/drafts\/send|messages\/send|\bsendDraft\b/i, '发送邮件'],
  [/\b(node|bun|deno)\b[\s\S]*?(\s-[ep]\b|--eval|--print|--input-type|<<)[\s\S]*mail\/(index|gmail|reader)\.mjs/i, '用一行脚本直接调 her 的邮箱模块'],
  [/(BAILIAN|DOUBAO|DASHSCOPE)_API_KEY/, '读语音服务 key', VOICE_HINT],
  [/MINIMAX_API_KEY/, '读 MiniMax key', VOICE_HINT],
  [/t2a_v2|api\.minimaxi?\.(com|chat)/i, '直接调 MiniMax 接口', VOICE_HINT],
  [/\bher\s+voice\b|\bbin\/her\s+voice\b/, '跑 her voice（会花钱、直接发语音）', VOICE_HINT],
]
const TB_MAIL = /^\/?mcp\/mail(\/|$)/

const deny = (reason) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: `her 守卫：${reason}` } })
const hit = (rule, cmd) => (typeof rule === 'function' ? rule(cmd) : rule.test(cmd))

// hook 输入（{ tool_name, tool_input }）→ 拒绝时返回要输出的 JSON，放行返回 null
export function guardDecision(input) {
  const name = String(input?.tool_name || '')
  const ti = input?.tool_input || {}
  if (name === 'Bash') {
    const cmd = String(ti.command || '')
    for (const [rule, what, hint = MAIL_HINT] of ALWAYS_BASH) if (hit(rule, cmd)) return deny(`飞书私聊会话不允许${what}。${hint}`.trim())
    return null
  }
  if (/tb_call$/.test(name) && /^\/*mcp\/+brain(?:\/|$)/i.test(String(ti.path || '').trim())) return deny('请使用直连 brain MCP，保留话题确认流程。')
  if (/tb_call$/.test(name) && TB_MAIL.test(String(ti.path || ''))) return deny('私聊会话不经 mcp-bridge 调 mcp/mail：读邮件用 mail_ask，写草稿用直连的 mcp__mail__mail_draft_*（会发预览卡片）。')
  return null
}

// claude --settings 的内容：只挂 PreToolUse 守卫（和用户自己的 hooks 合并）
export const guardSettings = (command) => ({ hooks: { PreToolUse: [{ matcher: 'Bash|mcp__tb__tb_call', hooks: [{ type: 'command', command, timeout: 10 }] }] } })
// codex 的 hooks.PreToolUse（经 -c 传入，配 --dangerously-bypass-hook-trust：--ignore-user-config 下没有 hook 信任记录，不 bypass 就不跑）：
// matcher 是正则；codex 的 shell 工具名就是 Bash，MCP 工具是 mcp__<服务器>__<工具>（实测 0.177.4）
export const codexGuardHooks = (command) => [{ matcher: '^(Bash|mcp__tb__tb_call)$', hooks: [{ type: 'command', command, timeout: 10 }] }]
