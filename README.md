# dsh-dot-bridge (v0.5.0)

一个极简、零第三方依赖的 **DeepSeek Harness (DSH)** 插件：通过你自建的 **MCP Events 中继服务（[`dsh-dot-mcp-server`](https://github.com/hartienyu/dsh-dot-mcp-server)）** 唤醒 **OpenAI Dot**，在云端免审批运行 **GPT-6.3 Astra Ultra / Persistent**、**GPT-6.2**、**o3** 等原生子代理并自动回收结果。

> **核心特点**：
> - **纯 MCP Events 架构**：不再依赖 Gmail SMTP/IMAP、Slack 或 ChatGPT 桌面版，全程标准 HTTPS + JSON。
> - **零审批、免开桌面版**：通过官方 MCP Events（`job.created`）唤醒云端 Dot 自动领单与写回。
> - **不走 Codex 限额**：实测走 Dot 云端原生子代理（不在提示词中调用外部 Codex CLI）不扣减 Codex 5 小时/周限额。
> - **零第三方 npm 依赖**：仅使用 Node.js >= 22 内置模块。

---

## 工作原理

```text
DSH 主模型 (调用 dot_delegate)
      │  POST /api/jobs + GET /api/jobs/:id?wait=1
      │  Authorization: Bearer <ADMIN_TOKEN>
      ▼
dsh-dot-mcp-server（自建独立服务端仓库）
      ▲  MCP Events: 推送签名 job.created → Dot 调 claim_job / complete_job
      │
  个人 OpenAI Dot（云端原生子代理，gpt-6.3-astra / ultra）
```

服务端源码与部署教程已独立维护在：**[hartienyu/dsh-dot-mcp-server](https://github.com/hartienyu/dsh-dot-mcp-server)**。

---

## 前置条件

1. 已部署你自己的 **[`dsh-dot-mcp-server`](https://github.com/hartienyu/dsh-dot-mcp-server)**（支持 VPS + Caddy、Docker Compose 或本机 + `cloudflared` 零服务器方案），并在 ChatGPT 中完成自定义 MCP 插件安装与 Dot `job.created` 订阅。
2. **DeepSeek Harness (DSH)**（Node.js >= 22）。

---

## 快速安装与配置（2 分钟）

### 1. 安装插件

- **GitHub 一键安装**：DSH → **插件 (Plugins)** → **添加插件** → 输入 `github:hartienyu/dsh-dot-bridge`。
- **本地目录安装**：克隆仓库后在 DSH 中输入仓库目录绝对路径。

### 2. 写入中继 `ADMIN_TOKEN` 到凭据文件

将部署服务端时生成的 `ADMIN_TOKEN` 写入 `~/.dsh/.credentials.yaml`（不要明文写进 `cordis.patch.yml`）：

```yaml
version: 1
refs:
  DOT_MCP_ADMIN_TOKEN: 替换成你的中继ADMIN_TOKEN
```

### 3. 配置 `cordis.patch.yml`（或 DSH 插件设置页）

```yaml
- id: dot-bridge
  name: dsh-dot-bridge
  config:
    mcpRelayUrl: https://your-domain.example.com/dot-mcp-REPLACE_WITH_RANDOM_HEX
    mcpAdminTokenEnv: DOT_MCP_ADMIN_TOKEN
    mcpQueue: default
    defaultModel: gpt-6.3-astra
    defaultReasoningEffort: ultra   # ultra | persistent | max | xhigh | high | medium | low | auto
    defaultMode: subagent           # subagent | direct
    defaultTimeoutSec: 600
    maxOutputChars: 60000
```

### 4. 自检与使用

1. **只读自检**：在 DSH 里调用 `dot_status`，看到 `MCP Events Relay: OK (..., subs=1)` 即就绪。
2. **一键派单**：在任意对话里对 DSH 主模型说：
   > 用 `dot_delegate` 把这个问题交给 Dot（GPT-6.3 Astra Ultra）深度分析，完成后汇总给我。

---

## 工具说明

- **`dot_status`**：只读检查中继 `/api/status` 连通性、Dot 活跃订阅数（`subs`）、凭据配置与最近 10 次调用记录。
- **`dot_delegate`**：提交任务并长轮询等待结果；支持 `model`、`reasoning_effort`、`mode`、`queue`、`read_only`、`timeout_seconds` 和 `dry_run`。

## 本地测试

```bash
npm run check
npm test
```

## 常见问题与回滚

- **`subs=0`**：Dot 尚未订阅 `job.created` 或中继更换了域名，请按 [`dsh-dot-mcp-server`](https://github.com/hartienyu/dsh-dot-mcp-server) 说明重新发送订阅提示词。
- **`401 Unauthorized`**：检查 `~/.dsh/.credentials.yaml` 中的 `DOT_MCP_ADMIN_TOKEN` 是否与服务端 `ADMIN_TOKEN` 一致。
- **回滚**：在 DSH 插件列表停用或移除 `dsh-dot-bridge`，删除 `~/.dsh/.credentials.yaml` 中的 `DOT_MCP_ADMIN_TOKEN` 即可。

## License

MIT
