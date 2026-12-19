#!/bin/bash
# 安装 her：生成 launchd plist 并加载（tick、chat 常驻、caffeinate）、把 her 链到 ~/.local/bin、注册 brain MCP、
# 合并 Claude Code hooks（SessionStart 注入情境 / SessionEnd 会话写回 brain）、首次同步 brain 到 ~/.codex/AGENTS.md。
# 用法：scripts/install.sh              全部执行
#       scripts/install.sh --no-load    只生成 plist、不 bootstrap（先检查再手动加载）
#       scripts/install.sh --no-mcp     不注册 MCP
#       scripts/install.sh --no-hooks   不改 ~/.claude/settings.json
#       scripts/install.sh --no-codex   不写 ~/.codex/AGENTS.md
#       scripts/install.sh --no-status  不在干净环境里跑 her status（her deploy 用：它刚跑过测试）
# 线上应跑 ~/.her/app（her deploy 管理的 worktree），HER_DIR 取本脚本所在的仓库：在 ~/her 里直接跑会把线上指回开发目录，日常请用 her deploy。
set -euo pipefail

HER_DIR="$(cd "$(dirname "$0")/.." && pwd)"
LABEL="org.example.her"
CHAT_LABEL="$LABEL.chat"
CAFF_LABEL="$LABEL.caffeinate"
NODE="$(command -v node)"
CLAUDE="$(command -v claude || echo "$HOME/.local/bin/claude")"
PATH_FOR_LAUNCHD="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$(dirname "$NODE"):$(dirname "$CLAUDE"):/usr/bin:/bin:/usr/sbin:/sbin"
LOAD=1; MCP=1; HOOKS=1; CODEX=1; STATUS=1
for a in "$@"; do
  case "$a" in
    --no-load) LOAD=0 ;;
    --no-mcp) MCP=0 ;;
    --no-hooks) HOOKS=0 ;;
    --no-codex) CODEX=0 ;;
    --no-status) STATUS=0 ;;
    *) echo "未知参数：$a" >&2; exit 2 ;;
  esac
done

mkdir -p "$HOME/.her/logs" "$HOME/.her/run" "$HOME/Library/LaunchAgents" "$HOME/.local/bin"

# 1. her 命令：shell wrapper 里 exec 绝对路径的 node（bin/her 的 #!/usr/bin/env node 在 PATH 很短的环境里找不到 node）
rm -f "$HOME/.local/bin/her" # 可能是旧的软链接，直接写会写穿到 bin/her
printf '#!/bin/sh\nexec "%s" "%s" "$@"\n' "$NODE" "$HER_DIR/bin/her" > "$HOME/.local/bin/her"
chmod +x "$HOME/.local/bin/her"
echo "✓ her → $HOME/.local/bin/her（exec ${NODE}）"
# 改名过渡：已打开的 Claude Code 会话的 SessionEnd hook 还指向旧的 pa；保留一个提示改名后转给 her 的 wrapper
rm -f "$HOME/.local/bin/pa"
printf '#!/bin/sh\necho "pa 已改名为 her，请改用 her" >&2\nexec "%s" "$@"\n' "$HOME/.local/bin/her" > "$HOME/.local/bin/pa"
chmod +x "$HOME/.local/bin/pa"
echo "✓ pa（旧名）→ 提示改名后 exec her"

# 2. 前置检查（缺了只提醒，不中断）
security find-generic-password -s local-assistant.feishu -a cli_0000000000000002 >/dev/null 2>&1 \
  && echo "✓ 钥匙串里有飞书 secret" || echo "! 钥匙串缺飞书 secret：her secret set feishu"
lark-cli auth status >/dev/null 2>&1 && echo "✓ lark-cli 已登录" || echo "! lark-cli 未登录：lark-cli auth login"
gh auth status >/dev/null 2>&1 && echo "✓ gh 已登录" || echo "! gh 未登录：gh auth login"
lark-cli event consume im.message.receive_v1 --as bot --dry-run 2>/dev/null | grep -q '"status": "ready"' \
  && echo "✓ 飞书事件 im.message.receive_v1 前置条件就绪" || echo "! 飞书事件前置条件不满足：lark-cli event consume im.message.receive_v1 --as bot --dry-run 看详情"

# 3. launchd：tick（每 30 分钟）、chat（飞书私聊常驻）、caffeinate（接电时不空闲休眠）
render() { # render <label>：模板 → ~/Library/LaunchAgents/<label>.plist
  local out="$HOME/Library/LaunchAgents/$1.plist"
  sed -e "s#__NODE__#$NODE#g" -e "s#__HER_DIR__#$HER_DIR#g" -e "s#__HOME__#$HOME#g" -e "s#__PATH__#$PATH_FOR_LAUNCHD#g" \
    "$HER_DIR/launchd/$1.plist.template" > "$out"
  plutil -lint "$out" >/dev/null
  echo "✓ 已生成 ${out}"
}
render "$LABEL"
render "$CHAT_LABEL"
render "$CAFF_LABEL"

# 用和 launchd 一样的干净环境跑一次 her status：会真实调一次 claude，确认认证变量在 launchd 下也能加载（不发私信）
if [ "$STATUS" = 0 ]; then
  :
elif env -i HOME="$HOME" PATH="$PATH_FOR_LAUNCHD" LANG=en_US.UTF-8 "$NODE" "$HER_DIR/bin/her" status; then
  echo "✓ launchd 环境下 her status 正常"
else
  echo "! launchd 环境下 her status 有异常（见上面输出）；修好再加载，否则任务会每天失败 3 次并发失败私信" >&2
  [ "$LOAD" = 1 ] && { echo "  已跳过加载 launchd；修好后重跑本脚本" >&2; LOAD=0; }
fi

if [ "$LOAD" = 1 ]; then
  for L in "$LABEL" "$CHAT_LABEL" "$CAFF_LABEL"; do
    launchctl bootout "gui/$(id -u)/$L" 2>/dev/null || true
    # bootout 是异步的（chat 收 SIGTERM 后要先关 lark-cli），立刻 bootstrap 会报 5: Input/output error，重试几次
    for i in 1 2 3 4 5; do
      launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/$L.plist" 2>/dev/null && break
      [ "$i" = 5 ] && { echo "! $L 加载失败" >&2; exit 1; }
      sleep 2
    done
  done
  echo "✓ launchd 已加载：tick（每 30 分钟）、chat（飞书私聊常驻）、caffeinate（接电时阻止空闲休眠）。立即触发一次并看日志："
  echo "    launchctl kickstart gui/$(id -u)/$LABEL && tail -f ~/.her/logs/her-\$(date +%F).log"
  echo "  飞书私聊：给机器人 demo 发 /status；日志 ~/.her/logs/chat.err.log"
fi

# 4. brain MCP（用户级，所有项目可用）
if [ "$MCP" = 1 ]; then
  "$CLAUDE" mcp remove --scope user brain >/dev/null 2>&1 || true
  "$CLAUDE" mcp add --scope user brain -- "$NODE" "$HER_DIR/bin/her" mcp
  echo "✓ 已注册 MCP：brain（brain_search / brain_read / brain_remember / brain_prefer / brain_forget）"
fi

# 5. Claude Code hooks：SessionStart → her hook session-start（注入 her context，<1 秒）；SessionEnd → her hook session-end（后台 her handoff）
#    幂等：同一命令已存在不重复加；有改动时先备份 settings.json.bak-<时间>；保留已有 hooks 和其他字段
if [ "$HOOKS" = 1 ]; then
  mkdir -p "$HOME/.claude"
  "$NODE" "$HER_DIR/scripts/merge-hooks.mjs" "$HOME/.claude/settings.json" "$HOME/.local/bin/her" || echo "! hooks 未合并（见上一行），其余步骤继续；修好 ~/.claude/settings.json 后重跑本脚本" >&2
fi

# 6. Codex：把 brain/CORE.md + preferences/general.md 写进 ~/.codex/AGENTS.md 的标记块（首次写入前备份）；之后 her tick 和 brain_prefer/forget 自动更新
if [ "$CODEX" = 1 ]; then
  mkdir -p "${CODEX_HOME:-$HOME/.codex}"
  "$NODE" "$HER_DIR/bin/her" sync-codex || echo "! Codex 同步没完成（见上一行）" >&2
fi

echo "完成。检查状态：her status"
