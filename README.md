# dsh-dot-bridge

一个极简、零外部依赖的 **DeepSeek Harness (DSH)** 插件：通过 **Dot Email (SMTP)** 或 **Slack 后台浏览器 (CDP)** 唤醒 **OpenAI Dot**（支持 Dot 内的**全部模型与推理档位**，如 `GPT-6.3 Astra Ultra`、`GPT-6.2`、`GPT-6.1 Sol`、`o3`、`auto` 等），并通过**原子本地文件回传（`.md` + `.done`）**低延迟收回结果。

> **核心优势**：不抢桌面焦点、不逆向 ChatGPT 内部接口、零 npm 第三方依赖（仅用 Node 22 内置模块）、支持 SMTP HTTP CONNECT 代理隧道，且使用你自己的 OpenAI Dot 额度。

---

## 工作原理

```text
DSH 主模型
   │  调用 dot_delegate 工具
   ▼
dsh-dot-bridge 插件 ──(Dot Email SMTP / Slack CDP)──▶ OpenAI Dot
   │                                                       │
   │                                                       ▼  (通过后台 ChatGPT 桌面版连接本机)
   │                                                 Dot 在本机工作目录开原生子代理
   │                                                 (任意 Dot 模型 + 任意推理档位)
   │                                                       │
   │                                                       ▼
   └── fs.watch 原子校验 (<100ms) ◀── 写入 .md.tmp → 重命名 .md → 写入 .done
```

- **多通道自动择优（`transport: "auto"`）**：优先使用 **Dot Email (SMTP)**（最稳、免浏览器），其次 **Slack CDP**（后台 Chrome 调试端口发送，不带 `bot_id`），最后兼容传统 **Slack Web API**。
- **内置零依赖 SMTP 代理隧道**：支持配置 `smtpProxy`（如 `http://127.0.0.1:7890`）或自动回退读取 `HTTPS_PROXY` / `HTTP_PROXY`，解决受限网络直连 `smtp.gmail.com:465` 超时问题。
- **原子文件交接与严格校验**：强制先写 `.md.tmp` 再重命名为 `.md`，最后写入含对应 `taskId` 的 `.done` 标记文件（`strictDoneMarker: true`），避免读到半截文件或误把 Slack 确认消息当完成结果。
- **支持 Dot 全部模型**：`model` 与 `reasoning_effort` 采用开放透传设计，内置常见别名（如 `astra-ultra`、`gpt-6.3-astra`、`gpt-6.2`、`o3`、`auto`），也可直接传入 Dot 任意模型名与推理档位。

---

## 前置条件

1. **DeepSeek Harness (DSH)**（Node.js >= 22，零额外 npm 依赖）。
2. **ChatGPT 桌面版**在后台运行，且已开启本地电脑连接（供 Dot 在 `subagent` 模式下访问本机目录并写入回传文件）。
3. 选择以下任意一种唤醒通道：
   - **推荐：Dot Email** —— 在 ChatGPT 桌面版 Dot 设置（`Customize` → `Email`）中启用你的专属 `@*.dotmail.com` 地址，并准备与 ChatGPT 账号一致的发件邮箱 SMTP 应用专用密码（如 Gmail App Password）。
   - **备选：Slack 后台浏览器 (CDP)** —— 将 Dot 绑定到个人 Slack 工作区，并以 `--remote-debugging-port=9222` 启动 Chrome。

---

## 安装与配置

### 1. 在 DSH 中安装插件

将本仓库克隆到本机固定目录（例如 `C:\dsh-plugins\dsh-dot-bridge`），然后在 DSH 中：

1. 打开 **插件 (Plugins)** → **添加插件 (Add plugin)**。
2. 输入插件目录的**绝对路径**（包含 `package.json` 和 `cordis.patch.yml` 的目录），安装并启用。

### 2. 配置本地凭据（不要将密码写入 `cordis.patch.yml`）

插件按 DSH 凭据优先级读取密钥（优先 `~/.dsh/.credentials.yaml`，其次环境变量）：

```yaml
# ~/.dsh/.credentials.yaml
version: 1
refs:
  DOT_SMTP_PASS: 你的邮箱应用专用密码
  # 如需同时使用 Slack 通道或读取 Slack 线程，再配置：
  # SLACK_USER_TOKEN: xoxp-你的Slack用户Token
```

### 3. 配置插件参数（推荐 Dot Email 方案）

在 DSH 插件设置或 Profile 的 `cordis.patch.yml` 中配置 `dot-bridge`：

```yaml
- id: dot-bridge
  name: dsh-dot-bridge
  config:
    transport: auto                    # auto | email | slack-cdp | slack-api
    dotEmail: yourdot@example.dotmail.com
    smtpHost: smtp.gmail.com
    smtpPort: 465
    smtpSecure: true
    smtpProxy: ""                      # 如需走本地代理可填 http://127.0.0.1:7890
    smtpUser: your-account@gmail.com   # 必须与 ChatGPT 登录邮箱一致
    smtpPassEnv: DOT_SMTP_PASS
    emailFrom: your-account@gmail.com
    defaultModel: gpt-6.3-astra
    defaultReasoningEffort: ultra
    defaultMode: subagent
    defaultDelivery: auto
    strictDoneMarker: true
    defaultTimeoutSec: 600
    handoffSubdir: .dsh-dot-bridge
    cleanupHandoff: false
```

> 若同时使用 Slack 通道，可补充 `cdpUrl`、`channelId`、`dotUserId`、`dotBotId`、`tokenEnv`；默认 `allowChannelOverride: false` 防止跨频道误发。

---

## 工具说明

### 1. `dot_status`（只读自检）

检查 Dot Email SMTP 配置、Slack CDP 端口可达性、Slack Token 鉴权状态、交接目录可写性及内置模型别名，**不会泄露任何密钥，也不会给 Dot 发消息**。

### 2. `dot_delegate`（委派任务给 Dot）

支持 `dry_run: true` 零成本预览最终提示词、解析后的传输通道与本地交接路径。

| 场景 | `model` | `reasoning_effort` | `mode` | 说明 |
|---|---|---|---|---|
| 复杂架构/深度排障 | `gpt-6.3-astra` | `ultra` | `subagent` | 本机子代理 + 原子 `.md`/`.done` 回传 |
| 只读代码审查 | `gpt-6.2` | `high` | `subagent` | 传入 `read_only: true` 约束不改源码 |
| 逻辑/数学推理 | `o3` | `high` | `direct` | 直接向 Dot 提问 |
| 使用 Dot 新上线模型 | 任意模型名 | 任意档位 / `auto` | `subagent` / `direct` | 开放透传，无需改插件代码 |
| 让 Dot 自己选模型 | `auto` | `auto` | `subagent` / `direct` | 不强制指定模型 |

**内置快捷别名**（不区分大小写，可通过 `customAliases` 扩展）：
`astra`, `gpt-6.3-astra`, `6.3-astra`, `astra-ultra`, `astra-max`, `astra-high`, `gpt-6.2`, `6.2`, `sol`, `gpt-6.1-sol`, `gpt-5.4`, `o3`, `o4-mini`。

---

## 本地离线测试

在插件目录运行（全模拟环境，不发真实网络请求、不消耗额度）：

```powershell
npm run check
npm test
```

---

## 常见问题与回滚

- **SMTP `ETIMEDOUT`**：本机无法直连 `smtp.gmail.com:465` 时，在配置中填写 `smtpProxy: "http://127.0.0.1:<端口>"`（支持 HTTP `CONNECT` 隧道）或设置环境变量 `HTTPS_PROXY`。
- **Dot 未收到或拒收邮件**：确认 `smtpUser` / `emailFrom` 与你的 ChatGPT 登录邮箱完全一致，且已在 Dot 设置中开启 Email。
- **Slack API 发出消息但 Dot 无回应**：Slack `chat.postMessage` 会附带 `bot_id`，Dot 默认忽略机器人消息；请优先使用 `email` 或 `slack-cdp` 通道。
- **回滚**：在 DSH 插件列表停用或移除 `dsh-dot-bridge`，删除 `~/.dsh/.credentials.yaml` 中的 `DOT_SMTP_PASS` / `SLACK_USER_TOKEN` 即可完全恢复。

## License

MIT
