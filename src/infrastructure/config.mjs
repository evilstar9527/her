// 所有可调的东西都在这里；~/.her/config.json 里的同名字段会深合并覆盖默认值。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const HER_BIN = fileURLToPath(new URL('../../bin/her', import.meta.url))
export const HOME = os.homedir()
export const STATE_DIR = process.env.HER_HOME || path.join(HOME, '.her')
export const BRAIN = process.env.HER_BRAIN || path.join(HOME, 'brain')
export const RUN_DIR = path.join(STATE_DIR, 'run') // claude -p 的 cwd：用来识别、排除自己产生的会话
export const LOG_DIR = path.join(STATE_DIR, 'logs')
export const CLAUDE_PROJECTS = path.join(HOME, '.claude', 'projects')
export const CODEX_HOME = process.env.CODEX_HOME || path.join(HOME, '.codex')
export const CODEX_SESSIONS = path.join(CODEX_HOME, 'sessions')

// Asia/Shanghai 没有夏令时，固定 +08:00 足够，也让时间计算变成纯函数
export const TZ = 'Asia/Shanghai'
export const TZ_OFFSET = '+08:00'
export const TZ_OFFSET_MS = 8 * 3600 * 1000

const DEFAULTS = {
  feishu: {
    base: 'https://open.feishu.cn',
    appId: 'cli_0000000000000002', // 机器人 demo；secret 在钥匙串 local-assistant.feishu / <appId>（service 名是改名为 her 之前的历史名字，为免搬运密钥保持不变，见 secrets.PREFIX）
    userOpenId: 'ou_00000000000000000000000000000001', // 用户在这个应用下的 open_id
    larkCli: 'lark-cli',
    // 额外飞书账号：todo 一起拉（日报只写 Alpha，不用）。profile = lark-cli --profile；userOpenId = 我在该应用下的 open_id
    extraAccounts: [{ name: 'studio', profile: 'studio', userOpenId: 'ou_00000000000000000000000000000009' }],
    cardMaxBytes: 20000, // 卡片上限约 30KB，留足余量给 JSON 转义和头部
  },
  github: {
    org: 'Example-Org',
    login: 'demo-user',
    myFilesDays: 14, // "我最近改过的文件" = 近 N 天我合入 PR 的文件
  },
  llm: {
    claudeBin: '', // 留空则自动在 PATH / ~/.local/bin 里找
    // 用完整模型 id：用户设置里的 ANTHROPIC_DEFAULT_SONNET_MODEL 会把 sonnet 别名映射到 opus
    small: 'claude-sonnet-5-5', // 分条小总结
    big: 'claude-opus-5-5', // 汇总、排序
    timeoutMs: 10 * 60 * 1000,
    concurrency: 3,
    // claude（中转站）不可用时的兜底：Codex CLI，用 用户 的 ChatGPT 订阅登录（~/.codex/auth.json）。见 src/infrastructure/models/fallback.mjs。
    // big / small 对应上面的 big / small；模型 slug 见 ~/.codex/models_cache.json。chatModel：飞书私聊兜底用的模型（空 = big）
    // timeoutMs：codex 单次调用上限（0 = 和这次 claude 调用一样）；alertEveryHours：故障提醒卡片最多这么久一张
    fallback: {
      enabled: true,
      provider: 'codex',
      bin: '', // 空 = 在 PATH / extraPath 里找（/opt/homebrew/bin/codex）
      big: 'gpt-6.3-astra',
      small: 'gpt-6.2-sol',
      chatModel: '',
      effort: 'medium',
      timeoutMs: 0,
      alertEveryHours: 6,
      historyChars: 8000, // 私聊兜底时带上的话题历史（claude 会话记录 + 之前 GPT 兜底的几轮）上限
    },
  },
  sessions: {
    claudeDirPattern: 'Example-Org|editor-worktrees-demo', // ~/.claude/projects 下的目录名（编码后的 cwd）
    codexCwdPattern: '/Example-Org/|/\\.editor/worktrees/demo', // Codex 会话的 cwd
    // 家目录（~）下起的会话按内容判断：人类消息/助手文字/工具调用参数里的关键词计数
    workPattern: 'demo[_-]|alpha|example-org|sample_harness',
    privatePattern: 'legacyapp|studio|local-assistant|[~/.]her/|\\bher (chat|tick|run|status|attach|handoff|context|sync-codex)\\b|session-adapter|~/brain', // her 原名 local-assistant，旧会话里还是旧名字；her 是常见英文词，只认路径和命令
    minWorkHits: 5,
  },
  // at：本地时间 HH:MM；weekends=false 表示周六日不跑（下一次运行会从上次成功的水位线补齐）
  // catchUp：前一个工作日没跑成（笔记本合盖）时，下次 tick 立即补生成那一天的
  jobs: {
    'repo-digest': { at: '09:00', weekends: false },
    todo: { at: '09:30', weekends: false },
    'daily-report': { at: '18:30', weekends: false, catchUp: true },
    distill: { at: '22:00', weekends: true, catchUp: true }, // catchUp：22:00 后合盖/断网错过当晚的，下次 tick 补跑（之前错过就没了）
    inbox: { at: '09:30', weekends: true }, // brain/inbox 待合入条目的编号卡片（排在同一时刻的 todo 之后）；回复「合 1 3」/「丢 2」由 her chat 处理
  },
  repoDigest: {
    sendWhenEmpty: false,
    maxAttention: 5, // "需要我注意的"候选最多几个（按与我文件的精确重合数排序）
    // 人人都会改的公共/生成文件：不参与"碰到我的文件"和风险判定
    ignoreFiles: '(^|/)(schema\\.sql|test_budget\\.txt|__init__\\.py|CHANGELOG\\.md)$|(^|/)openapi/[^/]*\\.json$|(^|/)(package-lock\\.json|pnpm-lock\\.yaml|yarn\\.lock|poetry\\.lock|uv\\.lock|Podfile\\.lock|Cargo\\.lock|go\\.sum)$|(^|/)(generated|__generated__)/|\\.(snap|g\\.dart|pb\\.go)$',
  },
  distill: {
    claudeDirPattern: '.*', // 扫描哪些 ~/.claude/projects/<目录>/memory：brain 覆盖所有项目 + 个人事项，默认全部
  },
  todo: {
    // 机器人/邮件通知默认不进 todo（放卡片末尾"通知"小节）；发送人匹配这个的才交给模型排优先级
    alertSenderPattern: '告警|报警|alert|alarm|sentry|monitor|监控|pagerduty|grafana|cloudwatch|uptime|incident|故障',
    recentJournalDays: 3, // 给模型看最近几天日报草稿，避免把已处理的事再列一遍
  },
  // her chat：在飞书里私聊机器人，让本机 claude 干活（完全放开权限，只认 ownerOpenId 的单聊）
  chat: {
    ownerOpenId: 'ou_00000000000000000000000000000001', // 唯一允许的发送人
    chatId: 'oc_00000000000000000000000000000010', // 机器人与用户的单聊（补收时读历史用；收到事件后以事件里的为准）
    cwd: HOME, // 本机工作目录
    workMachine: {
      target: 'ubuntu@192.0.2.10', cwd: '/home/ubuntu/Example-Org',
      socket: path.join(HOME, '.local/state/herdr-core/default/ssh-000000000000'),
    },
    claudeBin: '', // 留空则同 llm.claudeBin / 自动查找
    eventKey: 'im.message.receive_v1',
    maxRunMin: 180, // 单次运行上限，超时终止
    maxCatchUpAgeHours: 24, // 补收时更早的消息不执行，只列出来
    catchUpEveryMin: 10, // 兜底：定期对一次历史，防止事件丢失（0 关闭）
    handoffTimeoutSec: 90, // 交接摘要的小模型调用超时
    handoffWaitSec: 30, // 重开已关闭话题时，最多等它的交接摘要这么久（等到了就放进上下文）
    recentHandoffWaitSec: 15, // 开新会话时，刚关闭话题的交接摘要还在写就最多等这么久（放进"最近会话摘要"）
    // 话题（线程）模型：每个话题一个 claude 会话；同一话题串行，全局最多 maxConcurrent 个同时跑
    maxConcurrent: 3,
    closeIdleHours: 4, // 话题闲置超过这么久自动关闭（写交接摘要），之后在话题里回复 = 带摘要开新会话
    closeContextTokens: 100000, // 最近一次运行的上下文超过约这么多 token，回复完就关闭话题（0 关闭）
    cleanupDays: 7, // 已关闭且交接完成超过这么多天：删掉会话 jsonl、话题记录、outbox
    cardUpdateSec: 10, // 会话卡片原地更新的最小间隔
    mcpServers: ['brain'], // chat 起的 claude 只加载这些 MCP（定义取自 ~/.claude.json 的 mcpServers）
    // 推理强度（claude --effort low|medium|high）。2026-12-13 起飞书私聊默认 medium 试一周（之前不传 --effort，用 claude 自己的默认），
    // 到 2026-12-20 用 `her chat stats` 按 effort 比较中位耗时/首字时间，再决定是否保留。话题里 /effort low|medium|high 只改那个话题
    effort: 'medium',
    // 试用期对照组（审查发现：之前全是 medium，没有不传 --effort 的数据可比）：到 until 为止按话题 key 的哈希一半 medium、一半 claude 默认，
    // 之后回到上面的 effort。到期后 `her chat stats` 比两组的中位耗时 / 首字时间 / 花费，再决定 effort 留不留
    effortTrial: { arms: ['medium', 'default'], until: '2026-12-20' },
    streamIntervalMs: 1500, // 运行中卡片边生成边显示：两次 PATCH 至少间隔这么久（飞书单条消息更新有频率限制，PATCH 仍串行、终态优先）
    streamTailChars: 1200, // 运行中卡片只显示已生成正文的最后这么多字
    statusIntervalMs: 4000, // 只改状态（思考中 / 在查 brain…）的更新至少隔这么久；第一段正文不受限制、立刻显示
    // false = 给 claude 设 ENABLE_TOOL_SEARCH=false：MCP 工具（brain、tb 共十来个）一开始就加载，不用先 ToolSearch 取 schema。
    // 实测（2026-12-14）"小何是谁"：开 ToolSearch 时 3 轮 ~10.5s（ToolSearch → brain_search → 回答），关掉 2 轮 ~7.8s
    toolSearch: false,
    // 本机 mcp-bridge（~/.mcp-bridge-local）：私聊会话多挂一个 MCP 服务器 tb（http /~mcp），headersHelper 现取 agent SK（不写进 mcp.json）；
    // 系统提示注入"工具目录"（节点路径 + 工具名，缓存 ~/.her/tb-catalog.json）。邮件会话不接。mcp-bridge 里的 mcp/brain 不用（直连 brain 更快）
    mcpBridge: {
      enabled: true,
      url: 'http://127.0.0.1:8787/~mcp',
      headersHelper: path.join(HOME, '.mcp-bridge-local', 'bin', 'mcp-headers'),
      catalogMax: 1500, // 工具目录上限（字）
      catalogTtlMin: 60, // 目录缓存多久刷新一次；拉取失败 5 分钟后再试
      exclude: ['system', 'mcp/brain', 'mcp/mail'], // 不进目录的节点（前缀匹配）；brain、mail 私聊会话直连
      // 大节点只列这些常用工具（带参数签名），其余只给个数；没列的节点按"读操作在前"取前几个
      pinned: {
        github: ['list_pull_requests', 'get_pull_request', 'search_issues_and_pull_requests', 'list_pull_request_files', 'list_commits', 'get_commit', 'get_file_contents', 'list_workflow_runs', 'list_check_runs_for_ref', 'list_repository_issues', 'get_issue', 'list_releases'],
      },
    },
  },
  // 邮箱（src/tools/mail）：按多账号设计，目前只有 Gmail。凭据在钥匙串 keychainService：account oauth-client = OAuth 客户端 JSON，account <地址> = refresh token。
  // 规则：只存草稿。飞书私聊会话挂 MCP 服务器 mail（her mcp-mail：搜索/读/会话/建草稿/改草稿，没有发送）；草稿建好后守护进程在话题里发预览卡片，
  // 用户 对卡片回复「发」/「发送」/「send」（整句）时由守护进程（不是模型）发出，发前核对草稿内容没变。邮件会话（companion@example.org 来信）不接
  mail: {
    enabled: true,
    accounts: [{ id: 'gmail', provider: 'gmail', address: 'demoowner@example.com', keychainService: 'her.gmail', webIndex: 0 }], // webIndex：网页链接 /mail/u/<n>/
    readMaxChars: 20000, // mail_read 正文上限（字）
    previewChars: 400, // mail_draft_create / update 返回给模型的预览只带正文前 N 字；不能代发的草稿，预览卡片也只显示前 N 字
    cardMaxChars: 3000, // 正文不超过这么多字的草稿，预览卡片显示全文、可以回复「发」由 her 发出；更长的卡片放不下全文，只能在 Gmail 里自己发
    todo: { enabled: true, query: '(is:unread OR is:important) -category:promotions -category:social', max: 30 }, // todo 的 [Gmail] 材料：只取发件人、主题、摘要
    importantQuery: 'is:unread is:important newer_than:3d -category:promotions -category:social', // Companion 主动性信号"重要未读邮件数"（只计数）
    // mail_ask 的受限阅读器（tools/mail/reader.mjs）：model 空 = llm.small；先预取 prefetchLimit 封的列表 + 前 prefetchBodies 封正文（每封 bodyChars 字）
    reader: { model: null, timeoutMin: 5, prefetchLimit: 10, prefetchBodies: 3, bodyChars: 4000, answerChars: 6000 },
  },
  // her handoff（终端会话写回 brain）：只收交互式会话。claude -p、Agent SDK、其他工具/agent 起的会话（entrypoint 为 sdk-cli / sdk-ts 等）不写，
  // 免得 journal 被机器会话淹没、白花模型调用。entrypoint 取自 hook 环境的 CLAUDE_CODE_ENTRYPOINT，或会话记录里的 entrypoint 字段
  handoff: {
    entrypoints: ['cli', 'claude-vscode', 'claude-desktop'],
    excludeCwdPattern: '^(/private)?/(tmp|var/folders)/', // 临时目录里的会话（测试、一次性脚本）不写；'' 关闭
    // 增量交接（tick 每 30 分钟，handoff.sweepHandoffs）：闲置 ≥ idleMin 分钟、有新内容的 Claude Code / Codex 会话写交接（续写只总结新增部分）；
    // 飞书话题由 her chat 巡检做同样的事。每次最多写 sweepMax 个、墙钟 sweepBudgetMin 分钟；最后活动超过 48 小时的不再补
    idleMin: 20,
    sweepMax: 6,
    sweepBudgetMin: 10,
    chatMaxPerSweep: 2, // her chat 每次巡检（10 分钟）最多给几个进行中的话题写增量交接
  },
  // Companion：her 的人格（飞书私聊、推送卡片、邮件；终端 Claude Code 保持中性）。卡片、肖像运行时从 brain 读，改了立即生效
  companion: {
    enabled: true,
    cardPath: 'companion/card.json', // 相对 brain（也可写绝对路径）
    portrait: 'companion/portrait.png',
    avatar: { x: 0.21, y: 0.042, size: 0.64, px: 256 }, // 卡片头像：从肖像裁正方形（左上角与边长按原图宽/高的比例）再缩到 px
    proactive: {
      enabled: true,
      maxPerDay: 3, // 每天最多几条主动关心（飞书 + 邮件合计；回信、事件提醒不算），09:00 切日
      minIntervalHours: 2, // 两次评估（一次 LLM 调用）至少间隔
      checkMin: 30, // 主动引擎多久看一次活跃信号（her chat 里，水位线记在 gate/state.json）
      // 安静时段 / 切日 / 和事件提醒的间隔都用 gate.quietHours、gate.minGapMin（同一套限流）；安静时段里只有睡觉提醒（每晚最多一条）
      sleepReminderHours: '23:00-04:00', // 睡觉提醒只在这段时间里评估（早上开工不算熬夜）
      activeWindowMin: 30, // "仍在活跃"：最近这么多分钟 用户 在交互式终端/Codex 会话里发过消息，或在飞书私聊发过消息（文件写入、git 提交不算）
      gitRoots: [path.join(HOME, 'Example-Org'), path.join(HOME, 'work'), path.join(HOME, 'studio'), path.join(HOME, 'her'), path.join(HOME, 'session-adapter')], // 这些目录本身和下一级子目录里的 git 仓库（看 .git/logs/HEAD 的 mtime）；只作为给模型的上下文，不参与"是否活跃"
    },
    mail: {
      enabled: true,
      endpoint: 'https://companion-mail.example.org', // workers/companion-mail
      keychainService: 'her.companion-mail', // 完整 service 名（不加 local-assistant. 前缀）
      keychainAccount: 'companion@example.org',
      allowFrom: ['demoowner@example.com'],
      pollMin: 5, // her chat 每隔几分钟拉一次 /inbox（另外启动、唤醒时各拉一次）
    },
    // 手机任务的规划、控件和视觉判断共用百炼工作空间，独立于语音和消息分诊。
    voiceModels: ['deepseek-flash','gpt-6.3-astra'],
    mobile: {
      model: 'deepseek-flash', fallback: 'qwen3.5-flash', timeoutMs: 6500,
      defaultApps: { delivery: '美团', video: '哔哩哔哩' },
      preferenceDomains: { 美团:'food', 京东:'food', 哔哩哔哩:'music', QQ音乐:'music', 小红书:'reading' },
    },
    // 语音（src/tools/feishu/voice.mjs）：百炼合成 → ffmpeg 转 opus → 飞书语音消息。实时通话另用豆包。
    // 主动消息（飞书）发完卡片再配一条语音；私聊里 Companion 用 companion_speak 工具选择开口（守护进程合成并发到话题，会话本身拿不到 key）。
    // 运行时开关 /companion voice on|off（存 Companion 状态，不改这里）。按服务端返回的字符数结算
    voice: {
      enabled: true,
      provider: 'bailian',
      realtime: 'doubao',
      model: 'qwen3-tts-flash',
      voiceId: 'Cherry',
      speed: 1,
      ffmpeg: process.platform==='darwin'?'/opt/homebrew/bin/ffmpeg':'ffmpeg',
      maxChars: 300, // 单条最多这么多字，超了截到句末
      dailyBillableBudget: 2000, // 合成计费字符 / 天；超了当天不再合成
      proactive: true, // 主动消息（飞书）配语音
    },
  },
  // 事件驱动的 Companion（src/life/initiative）：常驻的 her chat 每 pollSec 秒拉一次新事件（飞书发给我的消息、Gmail 收件箱新邮件、飞书日历即将开始的日程），
  // 规则（零成本）先筛 → 百炼 decision-model 一级分诊（组合分 = avg(P(reach_out), 1−P(kind=none)) ≥ threshold 放行）→ Companion（llm.ask，无工具）
  // 决定发不发、说什么 → 主动消息卡片（+ 语音）。和主动关心（companion.proactive，activity 来源）同一个引擎、同一套限流，名额分开计。运行时开关 /companion gate on|off（存 ~/.her/gate/state.json）。
  // 消息正文会发到阿里云百炼（2026-12-14 用户 明确接受）；key 在钥匙串 her.bailian / api-key（兜底环境变量 BAILIAN_API_KEY）。
  gate: {
    enabled: true,
    follow: true, // 一次性关注和承诺，共用 gate 的投递限制
    followReplies: true, // 从本人明确引用回复中提取跟进
    pollSec: 180,
    maxCatchUpHours: 6, // 合盖/断网后补拉最多往回看这么久；更早的事件不再打扰
    firstRunMin: 15, // 没有水位线（第一次跑）时往回看多久
    threshold: 0.5, // 组合分阈值（评测：recall 1.00，放行率约 75%）
    suppressedThreshold: 0.8, // 同一发件人 suppressDays 天内被 用户 回过 ≥ suppressAfterNegatives 次"没必要"：非紧急事件要这么高才放行
    suppressAfterNegatives: 2,
    suppressDays: 14,
    maxPerDay: 8, // 事件驱动消息每天上限（09:00 切日，不含紧急规则事件）；和 companion.proactive.maxPerDay 分开
    urgentMaxPerDay: 12, // 告警 / 上级紧急事件每天上限，防告警风暴
    calendarMaxPerDay: 12, // 日程提醒每天上限（和告警分开算，开会多的日子不占告警名额）
    minGapMin: 20, // 两条非紧急消息至少间隔；没到间隔的先攒着（holdMaxMin 内），到点和新事件合成一条
    holdMaxMin: 120,
    quietHours: '23:00-09:00', // 只放行紧急规则事件和睡觉提醒；每日名额按它的结束时刻（09:00）切日
    queueMax: 100, // 百炼调不通时排队重试的事件上限，超出丢最旧的（记日志）
    maxEventsPerCycle: 40,
    bodyChars: 2000, // 送百炼 / Companion 的正文上限（脱敏后）
    activeChatMin: 30, // 用户 这么多分钟内在同一个会话里说过话 = 他正在聊，不打扰
    remindMin: 15, // 日程开始前这么多分钟内提醒（每个日程一次）
    sources: { feishu: true, gmail: true, calendar: true },
    unauthorizedRecheckHours: 6, // lark-cli 报 missing_scope 的来源停止拉取，隔这么久悄悄再试一次（补了授权自动恢复）
    alertChats: [], // 告警群 chat_id：另搜这些群里机器人发的消息（没 @ 他的告警），只走紧急规则；空 = 只看单聊 / @他 的告警
    gmailSkipLabels: ['CATEGORY_PROMOTIONS', 'CATEGORY_SOCIAL', 'CATEGORY_FORUMS', 'SPAM', 'TRASH', 'DRAFT', 'SENT'],
    // 紧急规则（跳过分诊、不受间隔/安静时段限制）。只看消息自己的话（去掉父消息引用和链接），区分大小写：
    // 告警机器人（机器人身份 + 名字匹配 alertSenderPattern）匹配 pattern；上级（senderIds）要匹配更严的 bossPattern（"需求排 P0"这类优先级说法不算）
    urgent: {
      pattern: '(?<![A-Za-z0-9])P0(?![A-Za-z0-9])|线上故障|生产故障|线上事故|宕机|服务不可用|全站不可用',
      bossPattern: '线上故障|生产故障|线上事故|宕机|服务不可用|全站不可用|线上\\s*P0(?![A-Za-z0-9])|(?<![A-Za-z0-9])P0\\s*(?:级)?(?:故障|事故|告警)',
      alertSenderPattern: '告警|报警|alert|alarm|sentry|monitor|监控|pagerduty|grafana|cloudwatch|uptime|incident',
      senderIds: ['ou_00000000000000000000000000000011'], // 张三（her 应用下的 open_id，见 brain/people.md）
    },
    // 给分诊模型和 Companion 的固定画像（评测里的 ctxprof 版本）
    profile: '',
    linkAllow: ['feishu.cn', 'larksuite.com', 'larkoffice.com', 'github.com', 'product.example.org', 'example.org', 'mail.google.com'], // Companion 正文里允许出现的链接域名；其他链接一律去掉
    feedbackExamples: 20,
    logMaxBytes: 5 * 1024 * 1024, // decisions.jsonl 超过就轮转到 decisions.1.jsonl
    bailian: {
      base: 'https://your-workspace.example.org/compatible-mode/v1', // workspace 端点（通用 dashscope 域名会 AccessDenied.Unpurchased）
      path: '/systemone',
      model: 'decision-model',
      keychainService: 'her.bailian',
      keychainAccount: 'api-key',
      env: 'BAILIAN_API_KEY',
      timeoutMs: 15000,
      tries: 3,
    },
  },
  // 用户自定义定时任务（~/.her/schedules.json）：飞书私聊里让 Companion 用 schedule_create 建，或 her cron add。由常驻的 her chat 守护进程每 30 秒检查，
  // 到点开一个新话题会话执行（不依赖 tick）。合盖/断线错过：醒来时最近一次错过的在 catchUpHours 内就补跑一次（多次错过只补一次），否则跳过并发一张简短卡片
  schedules: {
    catchUpHours: 6, // 默认补跑窗口（每个任务可单独设）
    minIntervalMin: 30, // 相邻两次运行至少隔这么久（挡住"每分钟跑一次"这类烧钱的表达式）
    maxPromptChars: 4000,
  },
  extraPath: ['/opt/homebrew/bin', '/usr/local/bin', path.join(HOME, '.local', 'bin'), '/usr/bin', '/bin', '/usr/sbin', '/sbin'],
}

export function deepMerge(base, over) {
  if (!over || typeof over !== 'object' || Array.isArray(over)) return over === undefined ? base : over
  const out = { ...base }
  for (const [k, v] of Object.entries(over)) {
    out[k] = base && typeof base[k] === 'object' && !Array.isArray(base[k]) ? deepMerge(base[k], v) : v
  }
  return out
}

export const CONFIG_FILE = path.join(STATE_DIR, 'config.json')
// 读覆盖设置：{ over, error }。文件不存在 = 没有覆盖（正常）；读不出来 / 不是 JSON 对象 = error（用默认值跑，但不能悄悄地：
// configError：util.mjs 加载时写一行日志（每个进程一次），her status 和健康检查（her chat 推卡片）也会报出来）
export function readOverrides(file = CONFIG_FILE) {
  let raw
  try { raw = fs.readFileSync(file, 'utf8') } catch (e) { return e.code === 'ENOENT' ? { over: {}, error: null } : { over: {}, error: `${file} 读不出来：${e.message}` } }
  try {
    const over = JSON.parse(raw)
    if (!over || typeof over !== 'object' || Array.isArray(over)) return { over: {}, error: `${file} 不是 JSON 对象` }
    return { over, error: null }
  } catch (e) { return { over: {}, error: `${file} 不是合法 JSON（${e.message}），整份覆盖设置都没生效，正在用默认值` } }
}

const boot = readOverrides()
export const config = deepMerge(DEFAULTS, boot.over)
export const configError = boot.error // 本进程启动时读 config.json 的错误（null = 正常）
// 现读一次（常驻的 her chat 列内置任务时用：/cron set 改了 config.json 之后不用重启）
export const loadConfig = (file = CONFIG_FILE) => deepMerge(DEFAULTS, readOverrides(file).over)
