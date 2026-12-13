# dsh-dot-mcp-server (Self-Hosted MCP Events Relay)

零第三方依赖的 **OpenAI MCP + MCP Events** 中继服务（仅需 Node.js >= 22），把你的个人 **OpenAI Dot** 包装成标准 REST HTTP API，供 **DeepSeek Harness (`dsh-dot-bridge`)**、脚本、IDE 或任意 HTTP 客户端调用。

## 暴露的接口

### 1. 给 OpenAI Dot 使用（MCP + MCP Events）

- `POST /mcp`（可通过 `MCP_PATH` 自定义）：
  - MCP Tools：`list_pending_jobs`、`get_job`、`claim_job`、`complete_job`
  - MCP Events：`job.created`（按 Standard Webhooks HMAC-SHA256 签名推送到 OpenAI 回调地址）

### 2. 给本地调用端使用（需 `Authorization: Bearer <ADMIN_TOKEN>`）

- `GET /health`：无需鉴权的探活接口
- `GET /api/status`：查看在线 Dot 订阅数与最近任务状态
- `POST /api/jobs`：提交任务并立即触发 `job.created` 推送唤醒 Dot
- `GET /api/jobs/:id?wait=1&timeout=60`：长轮询等待任务完成并返回结果

## 快速启动

### 方式 A：直接运行（配合 `cloudflared` 零服务器自建）

```bash
cp .env.example .env
# 生成随机 ADMIN_TOKEN 并写入 .env
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"

# 启动服务（Node.js >= 22）
ADMIN_TOKEN=你的随机Token PORT=18795 node server.js
```

另开终端用 Cloudflare Quick Tunnel（或固定域名 Named Tunnel）暴露公网 HTTPS：

```bash
cloudflared tunnel --url http://127.0.0.1:18795
```

> 提示：Quick Tunnel 重启后会换域名，需要让 Dot 重新订阅一次 `job.created`；长期使用建议配置 Cloudflare Named Tunnel 或 VPS + Caddy。

### 方式 B：Docker Compose

```bash
cp .env.example .env
# 编辑 .env 设置 ADMIN_TOKEN
docker compose up -d --build
```

### 方式 C：VPS + Caddy 反代

参考 [`Caddyfile.example`](./Caddyfile.example)，建议在公网路径加上随机前缀（例如 `/dot-mcp-<随机串>/*`），降低 `/mcp` 被公网扫描的概率。

## 自检测试

```bash
npm run check
npm test
```
