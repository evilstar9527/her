# Gateway 与 SSH 设备

手机通过 HTTPS 和 WebSocket 访问 Gateway。执行设备只需要 SSH、Node.js 22.15+ 和已登录的对应 CLI。无需安装 Her 服务。

将 direct.json 与 ssh/config 放在 HER_EDGE_DIR 内，仅允许服务账户读取。示例使用逻辑设备、工作区名和虚构路径。

```json
{
  "station": {
    "target":"private-station",
    "roots":{"personal":"/home/user/work","team":"/home/user/team"},
    "engines":["codex","claude"],
    "sessions":true
  },
  "build": {
    "target":"build-direct","alternates":["build-backup"],
    "cwd":"/srv/project","area":"team","preferred":true,"sessions":true
  }
}
```

每个 SSH 别名配置专用 IdentityFile、IdentitiesOnly、UserKnownHostsFile 和已核对的主机指纹。备用别名必须指向同一设备。HER_EDGE_DIR 同级的 .her 目录供服务账户短时复用连接。修改后重启 Gateway。

默认引擎为 Claude。设备选择受工作区和引擎限制，已绑定的会话沿用原设备。sessions 单独开放会话读取与续接。includeHome 包含用户主目录本身。迁移时保留原 namespace，包括空字符串。仅在原个人电脑需要兼容本机索引时开启 nativeIndex，它允许读取工作目录之外已登记的 Codex 线程及 Herdr 窗口。失效目录的历史仅供查看。

现有 Herdr Claude 窗口通过本机 herdr-core 控制。历史 Claude 会话由 SSH 按需启动流式执行器，支持追加、打断、改方向和恢复。Codex 优先连接已加载该线程的 app-server，可用 controlSocket 指定设备上的 Unix 套接字，默认使用 ~/.codex/app-server-control/app-server-control.sock，需要设备可解析 ws。空闲会话按需恢复。App 根据当前轮次显示可用操作，不用命令行队列兜底。

在个人 Mac 的 SSH 配置中同时开启 `nativeIndex` 和 `desktop`，并确保已授权的 `cua-driver` 可供 SSH 用户使用。仅在执行操作时切换到目标聊天，校验唯一标题、最近的用户消息、窗口和草稿。桌面端正在生成时，直发会先停止当前回复再在同一会话发送。窗口不可用、焦点变化或无法核实时不盲目重发。

Claude Code 的后台任务通过 `claude agents --json` 按完整会话 ID 绑定，在独立的临时 tmux 中执行 `claude attach`。退出时只释放临时连接。已经运行在默认 tmux 下的 Claude 进程必须与窗格 PID 一致。普通消息不会中断当前轮次。只有明确选择打断并发送才请求中断。对待授权、无法核实归属、无控制通道的活跃终端保留只读。

复用 session-adapter 的增量读取、RPC 和 Flight 回显核对。投递记录保存在现有任务日志中，按投递前的记录位置和消息标识核对，收到回显不代表任务完成。不会连接团队同步服务。

可选的 HER_EDGE_DIR/routing.json 按工作区名配置 description、engine 和旧会话归属 legacyDevice。设备和路径授权仍由 direct.json 限定。新任务可在派发前切换到相同工作区、相同引擎的健康设备，明确选定的设备和已有会话保持绑定。

执行进程使用私有 ~/.her-ssh Unix 套接字，无额外网络监听。SSH 断线后在执行期限内退避重连接回同一编号，按事件序号续读，不重新发送原请求。停止以原进程终态为准。连接长期不可用或机器重启后需要核对执行结果。

## 运行隔离与恢复

Gateway 的会话状态只有一个写入者。任务决策、工作区分类、记忆提取和自主阅读分别由容量受限的子进程池完成。主进程保留 HTTP、语音、权限校验、执行回执和事务提交。子进程退出只结束当前推理。后台整理从私人对话日志的游标恢复，按 2、4、8、16、32、60 分钟退避，下一次检查时间与连续失败次数见 `voice/life-health.json`。该文件不包含原话。检查成功也可能是没有新内容。

`her-vault.timer` 每小时启动一次 `her-vault.service`。用 SQLite 在线备份接口生成一致的全量快照，校验后用 Mac 的公钥证书加密。每个库保留 48 个小时槽和 30 个 UTC 日槽。云端的 `~/.her/vault/status.json` 记录最近生成时间、摘要和记录数。个人 Mac 在每小时第 7 分钟用 `org.example.her.vault` 拉取最新快照，并将 SQLite 恢复到内存做完整性检查。Mac 的 `~/.her/vault/verified.json` 记录最近验证成功的时间。休眠、断网期间云端继续保留快照，Mac 只取恢复联网后的最新一份。本机 brain 在 Mac 上单独加密，未向其他机器推送。

恢复时先在隔离环境使用 `vault.restore_check` 校验归档。解密依赖 Mac 的 `~/.her/vault/restore.key` 和同目录的证书，私钥应另有离线保管。不要把它放在服务器、代码库或日志中。恢复配置前再核查凭据、设备配对和访问策略。时间点恢复可能包含后来已遗忘的数据，重新启用前要核对遗忘和纠正记录。不要直接用旧快照覆盖活动数据库。

分行存储启用后，`state` 是兼容查询的视图。若需回退到旧的写入代码，先停止写入并保留一致快照，再用新版本 `src/infrastructure/storage/records.mjs` 的 `flattenState(db)` 在独占事务中重新物化。对比所有文档的 JSON 值和版本号，确认 `PRAGMA integrity_check` 通过后才提交并切回旧版。只切换程序目录无法完成存储降级。

### 云端能力与恢复验证

- Gateway 通过 DeepSeek 官方接口完成交接、群摘要和独立判断。只有已注册的收件箱及邮件工具可参加受限推理。交接成功才推进检查点。系统状态显示待恢复及停止重试数量。
- GPT 语音备用推理只允许 direct.json 中唯一带 desktop、sessions、codex 能力的个人设备，使用独立临时只读会话。GitHub 只读查询从 HER_EDGE_DIR/github-node.json 读取 device 字段，指向 direct.json 中已登录 gh 的工作节点。凭据留在工作节点。
- 主对话和事务提交由 Gateway 持有。任务判断、记忆、阅读、工作区分类和摘要各有独立进程池，空闲三分钟或处理百次后回收。子进程以 IPC 上报数字指标。异常退出只拒绝在途判断，不重放操作。
- 手机任务连接上报绑定状态，过期或换连接后显示待检测。独立屏恢复时间按两次状态变化的观测间隔统计。直发回执以任务、记忆代次和提交键的散列索引保存 30 天。回显只证明会话出现该消息。
- 主对话耗时从手机或个人飞书进入 chat 到回复落库。起播延迟从语音转写完成到手机回执。缓存命中率只以返回缓存字段的输入 token 为分母。每天按 UTC 聚合，首次上线以保留的原始样本回填。
- Mac 每小时拉取加密快照，在内存中读取完整归档并验证配置、SQLite、日志和事务回滚。演练不接入线上消息或派发任务。设备授权和外部账户凭据需独立保管。

## 四服务发布与恢复

网关主机的 her.service 负责主对话和渠道入口，通过 Wants 启动 her-execution.service、her-memory.service 和 her-devices.service。her-edge.service 独立监听 443，验证配对后将 /actions 与 /step 转发到 Device Hub，其他对话请求和 /call 转发到 Conversation。内部 HTTP 使用各自的私有 Unix socket。四个服务使用同一版本代码和同一 SQLite 数据库，通过 /run/her-*/rpc 通信。单独重启入口不会重启后台服务。更改设备注册表后同步重启设备服务和入口以刷新路由。

发布目录需包含 candidate、baseline.sha、candidate.sha 和五个 service 文件（四个业务服务和 her-edge）。以 root 运行 activate.sh 并传入该目录的绝对路径。脚本检查空闲状态，保留数据库快照、旧代码与旧单元，切换后检查四个 RPC、未配对访问和历史数据。失败时恢复旧代码和单元，保留实时数据库以保护切换后写入的数据。

重启设备服务前检查 jobs 和会话读写，重启执行服务前检查 pages、planning 和 workers，重启记忆服务前检查 active 和 workers。遇到回执不明先核对原任务，禁止重放用户请求。记忆整理的检查点在数据库中，最近成功时间和退避状态在 voice/memory-health.json。

服务私有模块单独变更时，activate.sh 自动识别 src/core/runtime.mjs 和 src/{execution,memory,devices}/service.mjs，以及脚本明确列出的服务私有文件组合，只重启所属服务，并核对另外三个进程的 PID、协议和源文件摘要，验证失败恢复旧入口。共享模块、协议或单元变更统一切换。发布前检查三个后台服务的在途工作，不在任务处理中热替换代码。

计划的 notify 与 withdraw 跟计划检查点一起写入 SQLite，收到对应版本的确认后清除。执行服务调度恢复与审计，入口保留实时会话和授权检查，将变更写入 task_inbox。执行服务独占主账本写入。全量发布先检查未归档变更和在途任务，切换代码后先迁移数据库再启动服务。对话指标异步写入，只有可丢弃的统计数据进入有界队列。

## Mac 常驻 Agent（0.139）

个人 Mac 的 mac-link 继续提供反向 SSH 和变更通知。mac-agent 在本地私有 Unix 套接字上接收请求，执行服务通过已校验主机密钥的 SSH 长连接访问。只有注册名为 mac、启用了 desktop、sessions 和 pulse 且工作区配置匹配时才使用。其他设备继续使用原 SSH 路径。

构建前使用权限 0700 的 ~/.her/mac-link/agent139 目录。把 direct.json 中单独的 mac 对象通过标准输入传给 node scripts/cloud/build-agent.mjs "$HOME/.her/mac-link/agent139"。工作区配置和会话代码改变时重新生成，保留 receipts.sqlite。将 launchd/org.example.her.mac-agent.plist.template 的 @NODE@ 与 @HOME@ 替换为实际绝对路径，安装到当前用户 LaunchAgents。mac-link 同目录的 mac-screen 由 swiftc -O scripts/cloud/mac-screen.swift 编译，接收锁屏、解锁与唤醒通知，仅提示重新读取状态。

更新前检查在途任务，保留旧程序及配置。通过设备服务 deviceStatus 查看 agent.ready 和 requests，依次验证目录、只读正文和取消订阅。长连接不可用时可以通过 SSH 读取。已发出的写入不能切换路径重试，先按编号核对设备回执和原会话。锁屏拒绝后保留草稿，由用户手动重试。撤回 Agent 时停用当前用户的 org.example.her.mac-agent，保留 mac-link 和回执库。

## Claude 原会话

her 托管的 Claude Code 恢复会话使用 stream-json。普通追加写入同一个进程，只有停止与打断并发送才请求 interrupt。

启用 scripts/cloud/claude-shell.sh 的交互式 Shell 中，运行 `claude`、`claude --resume` 或 `claude -c` 时自动加载当前进程专用的 her-companion 通道。保留已有权限参数和当前目录。启动时最多等待 60 秒，仅在核实本次前台 Claude 进程、启动参数和完整的单一 her-companion 开发通道确认页后按一次 Enter。目录信任、权限、混合通道或无法匹配的提示留给用户处理。仅关闭自动确认可用 `HER_CLAUDE_CONFIRM=0 claude`。临时关闭通道可用 `HER_CLAUDE_CHANNELS=0 claude`。脚本、管道、-p、管理命令、显式 MCP 和自定义 Channels 参数沿用原 CLI。

手机新建 Claude 会话走独立的非交互执行器。Claude Code 在 -p 下忽略开发通道标志，因此通过 stream-json 输入追加，使用 command_lifecycle 的消息 ID 核验。打断并发送先发 interrupt，原轮结束后再交付新消息。未确认时不重发。

默认走本机 Herdr Core。在普通终端中，启动器通过 hc connect 创建独立终端并自动 attach，在 Herdr 窗格中直接启动 Claude，避免嵌套。Ctrl+\ 可脱离但保持会话，使用 hc ls 和 hc attach 重新连接。启动结果未知时只检查现有终端，不重复创建。直接指定可执行文件的启动器不经过 Shell 别名，请将启动命令设为 `~/.local/bin/her-claude`。手机上的停止和打断只操作能验证归属的终端。

会话必须位于已配置的工作区。需要 Claude Code 支持并实际启用 Channels。只有能核实目标的 tmux 或 Herdr 终端才提供交互式打断。消息通过同一用户的本地 Unix socket 进入 MCP，再按原始会话记录的 inbox_id 对账。MCP 已连接并不保证 Claude 接收通知。看到送达待核实时先检查原会话，不自动重投。

### 会话回归与发布检查

- 在项目根目录运行 `npm ci --prefix src/channels/voice --ignore-scripts --no-audit --no-fund` 安装测试依赖，再运行 `bash scripts/cloud/check-continuity.sh`。离线测试使用临时 HOME，最多两个测试进程，涵盖投递回执、消费状态、原生队列、重连、分页、验收和记忆隔离。
- 在目标机器按需运行 `node scripts/cloud/check-sessions.mjs`。它只统计版本、终端和当前用户的注册情况。旧会话可能未加载 Channels。注册不代表已取用，仍以原会话内匹配的消息为准。
- 使用 `build-agent.mjs` 打包时保留同版本的 probe.mjs 和 queue-mode。安装器等到隔离探测结束才判定 Queue 可用。不要重启用户的 Claude、Codex 或 Herdr。
- 网关受理、执行器取用、原会话轮次结束与用户目标验收分别记录。验收器暂时不可用时只复核原结果，间隔 30 秒、2 分钟和 10 分钟。不会自动重投写请求。

### 0.154 连接恢复

安装脚本在旧 Agent 在线时运行新包的 `--verify-queue`。通过后才切换。兼容性证明保存在当前机器 Agent 私有目录的 queue-verified.json，绑定 CLI、桌面端、Node、协议、系统版本和当前 worker 与 probe。文件属性变化或缓存权限异常会重新验证。探测使用临时用户目录和本地模拟模型，不对工作会话发送命令。

Claude 以 channel ID 确认取用，沿同一 session 的 parentUuid 链核对结束、中断或失败。没有关联证据时不推断完成。后台只补查回执，不重发。轮次结束与实际目标通过验收分开展示。

备份拉取使用 SSH 别名 `her-gateway`，可通过 `HER_VAULT_HOST` 设置自己的主机别名。
