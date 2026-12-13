# dsh-dot-bridge (v0.4.0)

一个零第三方依赖的 **OpenAI Dot 桥接方案**（包含 **自建 MCP Events 中继服务端 `server/`** + **DeepSeek Harness (DSH) 插件**）：通过标准 **MCP + MCP Events** 把你的个人 **OpenAI Dot** 包装成普通 HTTP API，让 DSH 主模型（或任意脚本 / IDE）按需委派 **GPT-6.3 Astra Ultra / Persistent**、**GPT-6.2**、**o3** 等云端原生子代理并自动回收结果。

> **核心特点**：
> - **首选自建 MCP Events 中继（v0.4.0）**：全程 HTTPS + JSON，**无需打开 ChatGPT 桌面版、无需 Gmail / Slack、全程零人工审批**，实测不消耗 Codex 5 小时 / 周限额（走 Dot 云端原生子代理，避免在提示词中调用 Codex CLI）。
> - **通用架构，不限于 DSH**：核心在 [`server/`](./server/)。部署好中继后，不仅 `dsh-dot-bridge` 插件能用，任何能发 HTTP 请求的工具（`curl`、Python、Cursor、Claude Code、机器人）都能直接调用你的 Dot。
> - **内置回退通道**：同时保留 **Dot Email（SMTP + 只读 IMAP）** 与 **Slack 后台浏览器 (CDP)** 通道，满足不同环境需求。
> - **零第三方 npm 依赖**：服务端与插件均仅依赖 Node.js >= 22 内置模块。

---

## 工作原理

```text
DSH 插件 (dot_delegate) / curl / 任意 HTTP 客户端
      │  REST API: POST /api/jobs + GET /api/jobs/:id?wait=1
      │  鉴权: Authorization: Bearer <ADMIN_TOKEN>
      ▼
┌───────────────────────────────────────────────┐
│     server/ (自建 MCP + MCP Events 中继)       │
│  左面：HTTP 任务队列（鉴权 + 分段长轮询）        │
│  右面：MCP Server + job.created Webhook 推送   │
└───────────────────────────────────────────────┘
      ▲  Dot 主动连入：收到 job.created → 调 claim_job / complete_job
      │
  个人 OpenAI Dot（云端原生子代理，gpt-6.3-astra / ultra）
```

1. **DSH / 客户端** 向你自己的中继服务提交任务（`POST /api/jobs`）。
2. **中继服务** 向 OpenAI 推送带签名的 `job.created` MCP Event，**主动唤醒云端 Dot**。
3. **Dot** 自动调用中继暴露的 `claim_job` 领单，在云端按请求的模型与推理档位执行子代理，完成后调用 `complete_job` 写回。
4. **DSH 插件** 通过长轮询收到最终结果并直接交给主模型继续工作。

---

## 前置条件

### 1. ChatGPT 账号侧
- 账号已开通 **个人 Dot（Dots）** 功能。
- 工作区/账号允许添加 **自定义远程 MCP 插件（Plugins / Custom MCP）**（已在 ChatGPT Business 实测通过）。
- 支持 **MCP Events（Event monitoring）**，用于让 Dot 订阅 `job.created`。
- 账号在 Dot 内具备目标模型权限（例如 `gpt-6.3-astra` / `ultra`）。

### 2. 部署与运行侧
- **Node.js >= 22**（或 Docker）。
- 一个**公网可达的合法 HTTPS 地址**供 OpenAI 连接你的 `/mcp` 端点（VPS + Caddy/Nginx，或本机 + `cloudflared` / Tailscale Funnel / Railway / Render 均可）。

---

## 快速上手（分 3 步）

### 第 1 步：部署你自己的 MCP Events 中继（`server/`）

> **隐私与安全**：每个用户请部署自己的中继实例，不要共用他人中继。

#### 选项 A：零服务器本机启动（Node.js + Cloudflare Tunnel）

```bash
git clone https://github.com/hartienyu/dsh-dot-bridge.git
cd dsh-dot-bridge/server
cp .env.example .env

# 1. 生成随机 ADMIN_TOKEN 并填入 .env
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"

# 2. 启动中继（Windows PowerShell 可用 $env:ADMIN_TOKEN="..."; node server.js）
ADMIN_TOKEN=替换成你的随机Token PORT=18795 node server.js
```

另开终端映射公网 HTTPS：

```bash
cloudflared tunnel --url http://127.0.0.1:18795
```

拿到类似 `https://xxxx.trycloudflare.com` 的地址后，你的 MCP URL 就是 `https://xxxx.trycloudflare.com/mcp`。
（注：Quick Tunnel 重启会换域名，长期使用建议绑定 Cloudflare Named Tunnel 或 VPS。）

#### 选项 B：Docker Compose / VPS + Caddy

```bash
cd dsh-dot-bridge/server
cp .env.example .env   # 填写 ADMIN_TOKEN
docker compose up -d --build
```

若部署在 VPS 上，参考 [`server/Caddyfile.example`](./server/Caddyfile.example) 用 Caddy 加一段随机路径前缀反代到 `127.0.0.1:18795`：
- 公网基地址（填进 DSH 的 `mcpRelayUrl`）：`https://your-domain.example.com/dot-mcp-<随机串>`
- 填进 ChatGPT 插件的 MCP URL：`https://your-domain.example.com/dot-mcp-<随机串>/mcp`

---

### 第 2 步：在 ChatGPT 添加自定义插件并让 Dot 订阅事件

1. 打开 **ChatGPT → Plugins / Apps → Create / Add custom MCP plugin**：
   - **Name**：`DSH Dot Bridge`（可自定义）
   - **MCP Server URL**：`https://<你的中继公网基地址>/mcp`
   - **Authentication**：`No Auth`（推荐通过随机长路径防止被公网扫描）
2. 点击 **Connect** 连接插件，确保 4 个工具（`list_pending_jobs`、`get_job`、`claim_job`、`complete_job`）和 1 个事件（`job.created`）识别正常。
3. 打开你的个人 **Dot**，发送下面这段订阅提示词：

```text
请帮我开启 DSH Dot Bridge 插件的 job.created 事件监听（Event monitoring，queue="default"）。
之后每当收到 job.created 事件时，请自动按以下流程执行（无需向我逐次确认）：
1. 调用 claim_job(job_id) 获取完整任务、目标 model 与 reasoning_effort。
2. 使用云端原生子代理按请求的 model 和 reasoning_effort 执行任务（严禁调用外部 Codex CLI，除非任务明确要求，否则不连接本地电脑）。
3. 完成后调用 complete_job(job_id, status="completed", result=最终结果, actual_model=实际模型, actual_reasoning_effort=实际推理档位) 写回结果。
```

订阅成功后，服务端日志会出现 `[mcp-events] verify OK sub=sub_...`，说明 Dot 已经在线待命。

---

### 第 3 步：在 DeepSeek Harness (DSH) 中安装并配置插件

#### 1. 安装插件
- **GitHub 一键安装**：DSH → **插件 (Plugins)** → **添加插件** → 输入 `github:hartienyu/dsh-dot-bridge`。
- **本地目录安装**：克隆仓库后在 DSH 中添加仓库根目录路径。

#### 2. 写入 `ADMIN_TOKEN` 到凭据文件
编辑 `~/.dsh/.credentials.yaml`（不要把 Token 写死在 `cordis.patch.yml`）：

```yaml
version: 1
refs:
  DOT_MCP_ADMIN_TOKEN: 替换成你在第1步生成的ADMIN_TOKEN
```

#### 3. 配置 `cordis.patch.yml`（或在 DSH 插件设置页填写）

```yaml
- id: dot-bridge
  name: dsh-dot-bridge
  config:
    transport: auto                      # auto 优先走 mcp，未配置时回退 email / slack
    mcpRelayUrl: https://your-domain.example.com/dot-mcp-REPLACE_WITH_RANDOM_HEX
    mcpAdminTokenEnv: DOT_MCP_ADMIN_TOKEN
    mcpQueue: default
    defaultExecution: auto               # mcp 模式下默认纯云端执行
    defaultModel: gpt-6.3-astra
    defaultReasoningEffort: ultra        # ultra | persistent | max | xhigh | high | medium | low | auto
    defaultMode: subagent
    defaultTimeoutSec: 600
```

#### 4. 自检与实战使用
1. **只读自检**：在 DSH 里调用 `dot_status`，看到 `MCP Events Relay: OK (..., subs=1)` 即就绪。
2. **一键委派**：在任意对话里对 DSH 主模型说：
   > 用 `dot_delegate` 把这个架构问题交给 Dot（GPT-6.3 Astra Ultra）分析，完成后汇总给我。

---

## 非 DSH 客户端直接调用（HTTP / `curl`）

只要部署了 `server/`，任何语言都能直接把 Dot 当成异步推理 API 调用：

```bash
# 1. 提交任务
curl -sS -X POST "https://<你的中继基地址>/api/jobs" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"task":"计算 2026 * 1213 并简述步骤","model":"gpt-6.3-astra","reasoning_effort":"ultra","mode":"subagent"}'

# 2. 长轮询等待结果（每次最多阻塞 60 秒，可循环直到 status 为 completed/failed）
curl -sS "https://<你的中继基地址>/api/jobs/<job_id>?wait=1&timeout=60" \
  -H "Authorization: Bearer $ADMIN_TOKEN"
```

---

## 备选通道：Dot Email（SMTP/IMAP）与 Slack CDP

如果所在工作区不允许自定义 MCP 插件或不支持 MCP Events，可以直接使用插件内置的 **Dot Email** 通道（无需自建服务器）：
1. 在 ChatGPT Dot 设置开启专属 `@*.dotmail.com` 邮箱。
2. 在 `~/.dsh/.credentials.yaml` 写入发件邮箱应用专用密码 `DOT_SMTP_PASS`（发件邮箱须与 ChatGPT 登录邮箱一致）。
3. 在 `cordis.patch.yml` 中留空 `mcpRelayUrl`，配置 `dotEmail`、`smtpHost`、`smtpPort`、`smtpUser`、`emailFrom`（如需代理可填 `smtpProxy`），插件会自动启用只读 IMAP 收信（`EXAMINE` + `BODY.PEEK[]`，不改未读状态）与 `continue_task` 线程续话。

---

## 本地离线测试

```bash
# 检查并测试 DSH 插件
npm run check
npm test

# 检查并测试 MCP Events 中继服务端
npm run check:server
npm run test:server
```

## 常见排查与回滚

- **`dot_status` 显示 `subs=0`**：Dot 尚未订阅 `job.created` 或中继更换了公网域名；请重新给 Dot 发送第 2 步的订阅提示词。
- **ChatGPT 连接插件报超时/证书错误**：确认 `/mcp` 为公网可达的有效 HTTPS（不支持 `localhost` 和自签名证书），并检查 `GET /health` 返回 `{"ok":true}`。
- **401 Unauthorized**：检查 `~/.dsh/.credentials.yaml` 中的 `DOT_MCP_ADMIN_TOKEN` 是否与服务端 `ADMIN_TOKEN` 一致。
- **回滚**：在 DSH 插件列表停用或移除 `dsh-dot-bridge`，删除 `~/.dsh/.credentials.yaml` 中对应凭据，并在 ChatGPT 插件列表断开连接即可。

## License

MIT
