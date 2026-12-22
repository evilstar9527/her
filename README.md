# her

给自己的 AI 伙伴取个名字，用语音或文字交谈，把事情交给它。挂断后，任务可以继续；下次见面，还能接着聊。

- **对话**　Android 实时语音、飞书和任务会话共享上下文。
- **记忆**　偏好、共同经历和项目知识保存在本机，可直接查看和修改。
- **执行**　后台任务支持并行、暂停、恢复和结果核验。

## 快速开始

在 macOS 上安装 Git 和 Node.js 22.13 或更高版本。克隆仓库后，在项目根目录执行以下命令，把引号内的内容换成你取的名字。

```sh
node bin/her brain init "你取的名字"
node bin/her --help
```

名字保存在 `~/brain/companion/card.json`。Android 首页在构建时读取名字，可选头像放在同目录的 `portrait.png`。

初始化只创建本地记忆库，默认在 `~/brain`。已有内容会保留。接入模型、飞书或手机前，先按[使用手册](docs/guide.md#安装)配置自己的账号、服务地址和凭据。

[记忆结构](brain/README.md) · [运行架构](ARCHITECTURE.md) · [实时语音](src/channels/voice/README.md) · [手机操作](src/tools/mobile/README.md) · [任务系统](src/tasks/README.md)

## 可选的多设备部署

0.159 支持独立运行主对话、任务执行、设备连接和长期记忆服务。部署说明、测试依赖和恢复演练见[网关与设备配置](scripts/cloud/README.md)。
