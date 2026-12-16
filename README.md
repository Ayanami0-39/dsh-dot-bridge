# dsh-dot-bridge v0.11.0

在 DeepSeek Harness（DSH）里通过自建 MCP Events 中继向 OpenAI Dot 派单，按操作 UUID 或任务 ID 查回结果。插件只使用这一条通道：DSH 通过 HTTPS 调用中继管理 API，中继通过 `job.created` 通知 Dot，由 Dot 领取任务并回写结果。

**升级顺序：先升级服务器/VPS 上的 [dsh-dot-mcp-server](https://github.com/Ayanami0-39/dsh-dot-mcp-server) 到支持 teamProgress 的 0.5.0 扩展版，再升级插件。** 0.1 可能忽略幂等键，导致重试创建重复任务。插件每次写入前都重新检查 `/api/status`，版本太旧、缺失或检查失败时停止写入。不要让新旧实例混在同一个负载均衡池中。

## 按名称绑定本机 Codex 会话

先调用 `dot_threads({query:"关键词"})`，再调用 `dot_attach({team:"demo",agent:"lab",thread_name:"完整会话标题",confirm:true})`。重名时请用户按更新时间选择，将对应的 selection 一并传入。原 thread_id 参数仍可用。已归档或重命名的本地条目会在下次读取时更新，短选择码不依赖列表顺序。

列表只读当前设备 CODEX_HOME 的 SQLite 索引，默认 ~/.codex，依赖 Node 内置 SQLite。它不读取聊天消息表，不向中继发送列表。标题可能包含用户首条消息的片段，查询结果会进入 DSH 会话。可选 ~/.dsh-dot-bridge/desktop-threads.json 格式为 `{"device":"Workstation","threads":[{"id":"<UUID>","title":"示例","updatedAt":1700000000}]}`，用于补充仅在桌面历史可见的线程，可由桌面端自动刷新。设备名与主机名匹配时才会读取。绑定只登记关联，实际续接由 Dot 回执确认。

## 托管会话同步

每次 dot_threads 和按名 dot_attach 都读取 /api/teams，合并本机的 local 目标与桌面标题。列表只发起只读请求，不上传本机目录，也不派发任务。正式标题尚未同步时，用 team/agent 查询。相同 UUID 只出现一次，按名冲突时需要 selection。桌面快照标记已归档的 UUID 不会从中继重新出现。dot_close 只关闭团队关联。中继不可达时可查看本地结果，按名绑定等待恢复。

桌面历史需由具备权限的 Codex 主机提供。安装 npm 包不会自行获得 Codex Desktop 历史权限。在 Codex Desktop 中安排周期任务，使用 list_threads 的 history 模式分别分页读取 durable 主机的活跃及归档列表，按已确认的设备筛选。只导出最小元数据，禁止凭标题猜测设备。将下列格式的完整 JSON 通过标准输入交给 `node scripts/sync-threads.mjs`，可选第一个参数指定缓存文件。默认路径为 ~/.dsh-dot-bridge/desktop-threads.json。自定义路径应与 createDotTools 的第三参数 desktopCache 一致。

```json
{"device":"Workstation","complete":true,"active":[{"id":"11111111-1111-4111-8111-111111111111","title":"示例","updatedAt":1700000000}],"archived":[]}
```

updatedAt 为 Unix 秒，archived 只包含已确认归档的线程 UUID。切勿将标题拼入 shell 命令。缺页、设备不符、重复 ID 或缺失旧线程且未确认归档时应停止更新，保留旧缓存。同步器使用同目录临时文件并原子替换，列表中的 syncedAt 为最近一次成功快照时间。新标题会使旧选择码失效，旧名称无法再绑定。已保存的团队绑定不受改名影响。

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

升级后先刷新 Dot 的 MCP 工具清单，核对 progress_job 可用。旧清单仍可用最终回执绑定，但不支持中途登记或续期，长任务可能超时。

配合 MCP Server 0.5.0，dot_spawn 接受 Dot 的 progress_job 分批登记，后续失败时保留已登记目标。dot_job 显示 stage、heartbeatAt、leaseUntil，dot_list 查看当前绑定。空绑定不证明线程不存在。等待期间每 5 分钟续期，15 分钟超时释放团队，不会终止远端工作或自动重派。

最新 spawn 失败或取消后，可经用户授权用 dot_restore({team:"demo",job_id:"job_...",device:"Workstation",confirm:true,bindings:[{agent:"bench",thread_id:"<UUID>"}]}) 补登。Bridge 检查当前设备的本地索引及桌面快照，服务端核对原任务、别名、设备和唯一占用。人工恢复不代表已核验执行结果，首次续接回执匹配后才标为 verified。

dot_attach 仅登记，既不启动任务也不改变线程模型。首次续接收到匹配回执后 bindings.verified 才变为 true，这只代表 Dot 回报了同一标识。每个线程至多属于一个未归档团队。完全相同的绑定可重复提交，无法覆盖已有别名。同一团队按轮串行，失败时保留原绑定，不会派给其他设备。云端与本地执行均受实际环境限制。默认只读是行为要求，只有明确需要写入且有权限时才使用 read_only:false。团队或目标有只读限制时整轮按只读请求。

## 持久会话

配套本地中继 0.5.0。单次任务保留 dot_delegate。请求默认 gpt-6.3-astra + xhigh，用户明确指定的参数优先。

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

5. 调用 `dot_status({})`。确认 `version` 为 `0.11.0`、`mcpCompatible` 为 `true`、`mcpQueueSubscriptionCount` 大于 0。`mcpSubscriptionCount` 是所有队列的总数。仅有订阅或出站队列计数不代表 Dot 已收到、已领取或已完成。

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
