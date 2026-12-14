# dsh-dot-bridge v0.8.0

在 DeepSeek Harness（DSH）里通过自建 MCP Events 中继向 OpenAI Dot 派单，按操作 UUID 或任务 ID 查回结果。插件只使用这一条通道：DSH 通过 HTTPS 调用中继管理 API，中继通过 `job.created` 通知 Dot，由 Dot 领取任务并回写结果。

**升级顺序：先升级服务器/VPS 上的 [dsh-dot-mcp-server](https://github.com/Ayanami0-39/dsh-dot-mcp-server) 到支持 hybridTeams 的 0.4.0 扩展版，再升级插件。** 0.1 可能忽略幂等键，导致重试创建重复任务。插件每次写入前都重新检查 `/api/status`，版本太旧、缺失或检查失败时停止写入。不要让新旧实例混在同一个负载均衡池中。

## 云端与本地混合委派

此分支基于 [hartienyu/dsh-dot-bridge](https://github.com/hartienyu/dsh-dot-bridge)。本地任务要求 Dot 已连接指定设备，设备在线，并具备相应权限。插件无法授予额外权限。团队功能要求 /api/status 返回 hybridTeams=true。未升级的中继仍可使用兼容的单次派单。

```js
// 工具调用示例，Workstation 替换为 Dot 中显示的设备名
dot_spawn({team:"demo",agents:[
  {name:"review",environment:"cloud",task:"比较两种分页策略"},
  {name:"bench",environment:"local",device:"Workstation",task:"只读查询 Python 版本"}
]})
// 等 dot_job 报告 completed，检查绑定
dot_list({team:"demo"})
dot_followup({team:"demo",tasks:[{agent:"bench",task:"沿用原线程，只读查询当前工作目录"}]})
// 待团队空闲后登记用户明确指定的既有线程，也可指定新团队名
dot_attach({team:"demo",agent:"existing",device:"Workstation",thread_id:"<已有线程 UUID>",confirm:true})
dot_followup({team:"demo",tasks:[{agent:"existing",task:"概述上一轮完成的工作"}]})
```

dot_spawn 在整轮成功且回执完整后自动登记。dot_attach 仅登记，既不启动任务也不改变线程模型。首次续接收到匹配回执后 bindings.verified 才变为 true，这只代表 Dot 回报了同一标识。每个线程至多属于一个未归档团队。完全相同的绑定可重复提交，无法覆盖已有别名。同一团队按轮串行，失败时保留原绑定，不会派给其他设备。云端与本地执行均受实际环境限制。默认只读是行为要求，只有明确需要写入且有权限时才使用 read_only:false。团队或目标有只读限制时整轮按只读请求。

## 持久会话

配套本地中继 0.4.0。单次任务保留 dot_delegate。请求默认 gpt-6.3-astra + xhigh，用户明确指定的参数优先。

```js
dot_spawn({team:"inference",agents:[{name:"paging",task:"分析分页内存开销"},{name:"prefix",task:"分析前缀缓存命中"}]})
dot_list({team:"inference"}) // 查看 active、agents、history
// 等待第一轮完成后再追加
dot_followup({team:"inference",tasks:[{agent:"paging",task:"延续上次的例子估算尾页浪费"},{agent:"prefix",task:"延续上次的例子比较 LRU 和 LFU"}]})
dot_job({job_id:"<回执中的 jobId>",wait:true})
```

每轮先用 dry_run:true 生成并保留 operationId，再使用相同参数和 operation_id 发送。团队调用默认异步。dot_list({}) 列出全部团队，指定 team 可查最近 30 轮，用 before_turn 向前翻页。dot_close({team:"inference",confirm:true}) 只归档空闲团队，名称不再复用，不终止远端进程。

每轮允许 1–8 个不同目标。单项任务可能被 Dot 拒绝。仅提交真实独立任务，不要补造任务。回执的 direct 代表 Dot 负责调度；子代理是否启动、路径及上下文保留情况依赖 Dot 的回报。中继重启可恢复映射，无法保证远端代理长期存在。

## 安装与配置

1. 准备 Node.js **≥ 22.13.0** 和 DSH。在服务器/VPS 部署中继，按服务端文档在 ChatGPT 中配置 **Dot MCP Server**，让 Dot 订阅目标队列的 `job.created`。该订阅与 DSH 插件是两个独立步骤。
2. 在 DSH 的「插件 → 添加插件」选择本仓库本地目录。已有旧版时，按插件管理器提示重启 DSH 并开新会话确认工具版本。
3. 在 DSH 凭据服务或启动 DSH 的进程环境中配置 `DOT_MCP_ADMIN_TOKEN`，其值为服务端的 `ADMIN_TOKEN`。这是中继管理权限，与 ChatGPT 的 MCP 接入凭据分开保管。不要把令牌填入对话、仓库、插件配置或命令行参数。
4. 在插件设置里填写下列字段。`mcpRelayUrl` 是包含私有前缀的 **HTTPS 基址**，末尾不加 `/api`、`/mcp`、查询参数或片段。示例域名仅作占位。仅本机回环地址允许明文 HTTP 用于测试；插件不跟随重定向。

```yaml
mcpRelayUrl: https://relay.example.invalid/PRIVATE_PREFIX
mcpAdminTokenEnv: DOT_MCP_ADMIN_TOKEN
mcpQueue: default
defaultModel: gpt-6.3-astra
defaultReasoningEffort: xhigh
defaultMode: subagent
defaultTimeoutSec: 600
maxOutputChars: 60000
customAliases: {}
stateDir: ''
```

5. 调用 `dot_status({})`。确认 `version` 为 `0.8.0`、`mcpCompatible` 为 `true`、`mcpQueueSubscriptionCount` 大于 0。`mcpSubscriptionCount` 是所有队列的总数。仅有订阅或出站队列计数不代表 Dot 已收到、已领取或已完成。

**数据与费用**：任务正文会发送到中继和 Dot，工具调用和结果可能进入 DSH 会话记录。只发送获准共享的材料，不要包含令牌、私有 URL 或本机凭据。`read_only:true` 是给 Dot 的行为要求，不是技术隔离。模型可用性、审批、计费与额度均以平台和账号为准。

## 第一次调用：先留恢复键，再派单

DSH 有 `skills` 服务时，插件注册 `dot-bridge` Skill；也可直接阅读 [调用指导](skills/dot-bridge/SKILL.md)。以下是工具调用示意，尖括号换成真实返回值，不是终端命令。

```text
dot_status({"queue":"default"})
dot_delegate({"task":"列出评审设计文档的三个问题","model":"auto","dry_run":true})
dot_delegate({"task":"列出评审设计文档的三个问题","model":"auto","operation_id":"<上一步的 operationId>","wait":false})
dot_job({"operation_id":"<原 operationId>"})
dot_job({"job_id":"<已返回的 jobId>","wait":true,"timeout_seconds":120})
```

`dry_run` 只预览设置并生成 UUID，不读凭据、不联网、不记入恢复目录，也不回显任务。先保存这个 UUID：即使宿主在派单时只显示 `ABORTED`，也可以按它查回。正式调用省略 `operation_id` 时，每次都会生成新 UUID，**重复同一句任务并不会自动去重**。

| 工具 | 入参和作用 |
| --- | --- |
| `dot_delegate` | 必填 `task`；可选 `operation_id`、`model`、`reasoning_effort`、`mode`（`direct` / `subagent`）、`queue`、`read_only`（默认 true）、`dry_run`、`wait`（默认 true）、`timeout_seconds`（10–3600）。建议用 `wait:false` 先收回执。 |
| `dot_job` | `job_id` 与 `operation_id` 二选一。默认只查一次；`wait:true` 继续等待，可设置 `timeout_seconds`。不会创建新任务。 |
| `dot_status` | 查看配置、版本、队列订阅、`mcpOutbox` 数量、服务端 `recentJobs` 和本机 `recentRuns` 各至多 10 条。可指定 `queue`；`check_mcp:false` 仅检查本地。 |
| `dot_cancel` | **仅在用户明确要求远端取消时**传 `{"job_id":"<jobId>","confirm":true}`。按返回状态判断，只有 `cancelled` 表示中继已取消；已经发生的外部操作不随之撤销。 |

`model` / `reasoningEffort` 是请求值；`reportedModel` / `reportedReasoningEffort` 是 Dot 自报，缺失时未知。支持 `auto`、`astra-ultra` 等别名和自定义字符串映射，例如 `customAliases: { fast: gpt-6.2 }`。指定 `subagent` 是请求由 Dot 使用子代理，不是执行保证。`content` 超出 `maxOutputChars`（2000–500000）时保留首尾并标记 `truncated`，提高上限后可按 ID 再查。

## 恢复与故障处理

- **正常回执**：`operationId` 是操作键，`jobId`（兼容字段 `taskId`）是远端任务 ID。201 表示新建，200 且 `replayed:true` 表示服务端回放旧操作；`queuedDeliveries` 是原任务的投递记录数，重放不会新增投递，也不代表已经送达。`pending` 且为 0 时直接返回并提示检查订阅，避免空等。`claimed` 表示已领取；终态是 `completed`、`failed`、`cancelled`。
- **结果不明**：`submission_unknown`、本地 `unconfirmed` 或连接中断时，先 `dot_job` 查原 UUID。即使短时 404，也先核对中继与服务端记录保留情况。确需重试时，仅向同一中继带**原键和完全相同的请求参数**重发；HTTP 409 / `conflict` 表示同键参数不同，停止并查原单。`not_submitted` 表示本次未发送创建请求，例如版本过旧或恢复目录不可写。
- **停止等待**：`timed_out`、`stopped_waiting`、`wait_error` 仅说明本地等待结束，`remoteStatus` 是最后一次观测。超时和宿主中止都不会自动发取消请求。`cancel_unknown` 也要用 `dot_job` 核实。
- **本地恢复记录**：默认目录 `~/.dsh-dot-bridge/operations`，`stateDir` 可设为当前用户专用的绝对目录。插件按中继基址摘要分隔，POST 前落盘 UUID，后续保存时间、已知任务 ID 和最近观察到的状态，不存令牌、原始地址、任务或结果。它不是实时状态；按任务 ID 查询、取消后可能仍显示旧值，以中继为准。目录默认持续保留，清理前先保存需要的 ID；不同账号或 Profile 建议配置不同目录。
- **401 / 403 或订阅不匹配**：核对凭据引用及 `ADMIN_TOKEN`，确认 URL 前缀、队列和 ChatGPT 中 **Dot MCP Server** 的订阅；不要把诊断变成重复派单。停用插件不会取消已派发任务。退回旧版前应核对未完成任务，避免旧客户端重派。

## 协议与本地验证

管理请求使用 `Authorization: Bearer <ADMIN_TOKEN>`。`GET /api/status` 预检后，`POST /api/jobs` 通过 `Idempotency-Key` 发送稳定 UUID，任务体包含 `task`、`queue`、`model`、`reasoning_effort`、`mode`、`read_only` 和稳定的 `metadata.source`。异步回执不依赖同步投递详情。读取使用 `GET /api/operations/:key`、`GET /api/jobs/:id` 和 `GET /api/jobs/:id?wait=1&timeout=N`，远端取消使用 `POST /api/jobs/:id/cancel`。

```bash
npm run check
npm test
npm run doctor
```

以上使用本地 Node.js、模拟 HTTP 和临时目录，无需真实中继或凭据。`npm run doctor` 默认只验证离线预览与工具/Skill 配套。需要主动检测自己的中继时，在受信任的进程环境中设置 `DOT_MCP_RELAY_URL`、`DOT_MCP_ADMIN_TOKEN`，可选 `DOT_MCP_QUEUE` 和 `DOT_MCP_STATE_DIR`，运行 `npm run doctor -- --relay`。该模式使用环境变量而非 DSH 凭据服务，只读查询状态，不派单；不兼容、目标队列无订阅或本地记录目录读取失败时退出码为 1。

许可：[MIT](LICENSE)。
