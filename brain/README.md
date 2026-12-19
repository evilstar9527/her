# 记忆库

仓库里的 `brain/` 是空白模板。运行 `node bin/her brain init "你取的名字"` 后，在本机的 `~/brain` 里编辑自己的资料。可通过 `HER_BRAIN` 指定其他目录。请把真实记忆放在公开仓库之外。

| 内容 | 位置 | 使用方式 |
| --- | --- | --- |
| 身份和偏好 | `CORE.md`、`preferences/` | 会话共享核心背景，按场景补充偏好 |
| 长期知识 | `me.md`、`people.md`、`projects/`、`infra/`、`processes/` | 从 [索引](INDEX.md) 定位，按需查阅 |
| 日常经历 | `journal/`、`together/` | 按日期回顾工作与共同经历 |
| 伙伴 | `companion/card.json`、`growth.md`、`relationship.md`、`diary/` | 人格、相处经验和日记分开保存 |
| 整理 | `inbox/`、`open-decisions.md` | 待确认的信息与问题 |
| 工作 | `todo.md`、`tools.md`、`rubric/` | 待办、工具与优先级标准 |

先写下希望对方怎样称呼你，再选一个项目填写目标与进展。修改本地人格卡的 `name` 可以改名，重新开始会话后使用新名字。凭据保存在钥匙串或环境变量中，`secrets.md` 只记录查找方式。
