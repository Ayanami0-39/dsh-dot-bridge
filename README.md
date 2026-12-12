# dsh-dot-bridge

一个极简、零外部依赖的 **DeepSeek Harness (DSH)** 插件：通过 **Slack 通道 + 本地文件回传**，让 DSH 主模型按需将复杂任务委派给 **OpenAI Dot**（支持 Dot 内的**全部模型与推理档位**，如 `GPT-6.3 Astra Ultra`、`GPT-6.2`、`o3`、`auto` 等），并在本地低延迟收回结果。

> **核心优势**：不碰浏览器、不抢桌面焦点、不逆向 ChatGPT 内部接口、不消耗 Codex 5 小时额度或 OpenAI API 账单——使用你的 OpenAI Dot 自身额度。

---

## 工作原理

```text
DSH 主模型 (DeepSeek)
   │  调用 dot_delegate 工具
   ▼
dsh-dot-bridge 插件 ──(Slack Web API, <1s)──▶ Slack 频道 / 私聊中的 OpenAI Dot
   │                                                  │
   │                                                  ▼  (通过后台 ChatGPT 桌面版连接本机)
   │                                            Dot 在本机工作目录开子代理
   │                                            (任意 Dot 模型 + 任意推理档位)
   │                                                  │
   │                                                  ▼
   └── fs.watch 本地直读 (<100ms) ◀── 写入 .dsh-dot-bridge/<taskId>.md + .done
```

- **无浏览器自动化**：全链路走官方 Slack Web API + 本地磁盘监听，不干扰你正常使用电脑。
- **支持 Dot 全部模型**：`model` 与 `reasoning_effort` 参数采用**开放透传**设计，内置常见别名（如 `astra-ultra`、`gpt-6.3-astra`、`gpt-6.2`、`o3`、`auto`），同时支持直接传入 Dot 当前或未来开放的任意模型名与推理档位。
- **双模式与回退**：
  - `mode: "subagent"`（默认）：让 Dot 连接本机并在指定工作目录开启子代理，结果写入本地 `.md` + `.done` 标记文件（无 Slack 消息长度截断，落盘即返回）。若超时仍未生成文件，自动回退返回 Slack 线程中 Dot 的最新回复。
  - `mode: "direct"`：直接向 Dot 提问并轮询 Slack 线程回复，无需本机子代理。
  - 支持传入上次返回的 `thread_ts` 在同一 Slack 线程里续聊。

---

## 前置条件

1. **DeepSeek Harness (DSH)**（已按 `0.2.2-rc.5` 接口编写，Node.js >= 22，零额外 npm 依赖）。
2. **ChatGPT 桌面版**在后台运行，且已开启本地电脑连接（供 Dot 在 `subagent` 模式下访问本机目录）。
3. 一个**免费的个人 Slack 工作区**，并在 ChatGPT 设置中将 **OpenAI Dot** 绑定到该工作区。

---

## 配置步骤（约 5 分钟）

### 1. 创建 Slack App 获取 User Token (`xoxp-...`)

> 必须使用 **User Token (`xoxp-...`)** 而不是 Bot Token (`xoxb-...`)，因为 Slack 中机器人之间默认不会互相触发。

1. 打开 [Slack API Apps](https://api.slack.com/apps) → **Create New App** → **From scratch**，选择你的个人工作区。
2. 进入左侧 **OAuth & Permissions** → **User Token Scopes**，添加最小权限：
   - `chat:write`（发送任务消息给 Dot）
   - `channels:history` / `groups:history` / `im:history` / `mpim:history`（按你放 Dot 的频道或私聊类型勾选，用于 `slack` 模式与超时回退读取线程回复）
3. 点击 **Install to Workspace**，复制生成的 **User OAuth Token (`xoxp-...`)**。
4. 在 Slack 里打开你与 Dot 对话的频道或私聊（DM），右键频道名 → **View channel details**，底部复制 **Channel ID**（`C...` 或 `D...`）。
   - 如果是在频道里需要 `@Dot` 才会触发，顺便复制 Dot 的 Slack Member ID（形如 `U0123456789`），配置 `dotMention: "<@U0123456789>"`；如果是 1:1 私聊则留空即可。

### 2. 在 DSH 中安装插件

将本仓库克隆或放到本机固定目录（例如 `C:\dsh-plugins\dsh-dot-bridge`），然后在 DSH 中：

1. 打开 **插件 (Plugins)** → **添加插件 (Add plugin)**。
2. 输入插件目录的**绝对路径**（包含 `package.json` 和 `cordis.patch.yml` 的目录），安装并启用。

### 3. 配置凭据与频道（不把 Token 写进配置文件）

本插件**不会**把 Slack Token 存进 `cordis.patch.yml`，而是按 DSH 凭据优先级读取 `SLACK_USER_TOKEN`：

- **方式 A（推荐）**：在 DSH 凭据文件 `~/.dsh/.credentials.yaml` 的 `refs:` 下添加：
  ```yaml
  version: 1
  refs:
    SLACK_USER_TOKEN: xoxp-你的真实Token
  ```
- **方式 B**：在系统环境变量或 `~/.dsh/.env` 中设置 `SLACK_USER_TOKEN=xoxp-...`。

然后在 DSH 插件设置（或 Profile 的 `cordis.patch.yml` 对应 `dot-bridge` 条目）里填入：

```yaml
channelId: "D0123456789"      # 你的 Slack 频道或 DM ID
dotMention: ""                # 频道内需 @Dot 时填 "<@U...>"，私聊留空
defaultModel: "gpt-6.3-astra" # 默认模型，可随时在调用时覆盖
defaultReasoningEffort: "ultra"
```

---

## 使用方法

插件会向 DSH 注册两个工具：

### 1. `dot_status`（只读自检，不发消息、不消耗额度）

在 DSH 对话中发送：

> 调用 `dot_status` 检查 Slack Token、频道配置和本地交接目录是否正常。

### 2. `dot_delegate`（向 Dot 委派任务，支持全部模型）

先用 `dry_run` 零成本预览将要发给 Dot 的提示词：

> 调用 `dot_delegate`（`dry_run: true`），看看用 `GPT-6.3 Astra Ultra` 委派分析当前目录的提示词长什么样。

正式调用示例（DSH 主模型会自动填入对应参数）：

| 场景 | `model` | `reasoning_effort` | `mode` | 说明 |
|---|---|---|---|---|
| 复杂架构/深度排障 | `gpt-6.3-astra` | `ultra` | `subagent` | 本机子代理 + 本地 `.md` 回传 |
| 日常快速代码审查 | `gpt-6.2` | `high` | `subagent` | 指定 `read_only: true` 只读不改文件 |
| 逻辑/数学推理 | `o3` | `high` | `direct` | 直接走 Dot + Slack 线程回复 |
| 使用 Dot 新上线模型 | 任意模型名 | 任意档位 / `auto` | `subagent` / `direct` | 开放透传，无需改插件代码 |
| 让 Dot 自己选模型 | `auto` | `auto` | `subagent` / `direct` | 不强制指定模型 |

**内置快捷别名**（不区分大小写，也可在插件配置 `customAliases` 里自定义）：
`astra`, `gpt-6.3-astra`, `6.3-astra`, `astra-ultra`, `astra-max`, `astra-high`, `gpt-6.2`, `6.2`, `sol`, `gpt-6.1-sol`, `gpt-5.4`, `o3`, `o4-mini`。

---

## 本地离线测试

在插件目录运行（使用模拟 Slack 与临时目录，不发网络请求、不耗额度）：

```powershell
npm run check
npm test
```

---

## 常见问题与回滚

- **`Slack API chat.postMessage failed: channel_not_found` / `not_in_channel`**：确认 `channelId` 正确且你的账号已在该频道内，私聊需使用 `D...` 开头的 DM ID。
- **Dot 在 Slack 里没有回应**：检查是否使用了 User Token (`xoxp-...`) 而非 Bot Token；若在频道里，确认是否配置了 `dotMention: "<@U...>"`。
- **超时未生成 `.md` 文件**：确认 ChatGPT 桌面版正在后台运行且已连接本机；在 `auto` 模式下超时时会自动返回 Slack 线程里 Dot 的最新回复（通常会说明连接失败原因）。
- **回滚**：在 DSH「插件」里停用或移除 `dsh-dot-bridge`，删除 `~/.dsh/.credentials.yaml` 中的 `SLACK_USER_TOKEN` 即可完全恢复原状。

## License

MIT
