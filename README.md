# codebuddy2api

把 **腾讯云 CodeBuddy 订阅**（`CODEBUDDY_API_KEY`）转换成**标准 OpenAI / Anthropic 兼容 API**，支持多账号池化、粘性会话、自动 failover。

> ⚠️ 仅用于学习研究。使用本项目可能违反腾讯云服务条款，风险自负。

## 它做什么

CodeBuddy CLI 的后端 `https://copilot.tencent.com/v2/chat/completions` 本质是一个**纯 OpenAI Chat Completions 推理接口**（带 gzip / 流式），用 `X-API-Key` + `Authorization: Bearer <key>` 鉴权。本网关：

- 持有多个 CodeBuddy API Key 组成**账号池**，对外发你自己的网关 Key
- 暴露：
  - `POST /v1/chat/completions` —— OpenAI 兼容（流式透传 / 非流式聚合）
  - `POST /v1/messages` —— Anthropic 兼容（双向协议转换，含 tool_use / thinking）
  - `POST /v1/responses` —— OpenAI Responses API 兼容（Codex CLI 等）
  - `GET /v1/models` —— 模型列表
  - `GET /health` / `GET /ready` —— 存活与就绪检查
  - `GET /admin/pool` —— 账号池状态
- 支持 **function calling**（OpenAI tools 与 Anthropic tool_use 互通）
- 上游强制流式；客户端要非流式时网关自动聚合

## 快速开始

```bash
cp .env.example .env
# 编辑 .env：
#   GATEWAY_API_KEYS=你自己定的网关 key（给客户端用）
#   CODEBUDDY_API_KEYS=多个 ck_xxx 用逗号分隔（从 https://copilot.tencent.com/profile/ 获取）
npm install
npm start
```

## 客户端接入

**OpenAI 系（Codex / OpenWebUI / Cherry Studio / Continue / Cursor）**
- Base URL: `http://your-host:8787/v1`
- API Key: 你在 `GATEWAY_API_KEYS` 里设的值

**Anthropic 系（Claude Code / opencode / Cline）**
```bash
export ANTHROPIC_BASE_URL=http://your-host:8787
export ANTHROPIC_AUTH_TOKEN=你的网关key
```
> 注：中国版 CodeBuddy 只有国产模型（GLM / DeepSeek / Kimi / MiniMax / Hunyuan），没有 Claude。

## 可用模型

glm-5.1 · glm-5.0 · glm-5.0-turbo · glm-4.7 · deepseek-v4-pro · deepseek-v4-flash ·
kimi-k2.6 · kimi-k2.5 · minimax-m3-play · minimax-m2.7 · hy3-preview-agent · hunyuan-chat 等（见 `/v1/models`）。
每个模型有积分倍率（如 glm-5.1=x1.06，deepseek-v4-flash=x0.06）。

## 账号池行为

- **负载均衡**：每次请求选 inflight 最少的 key
- **粘性会话**：同一会话（`x-codebuddy2api-session` 头或 `user` 字段）1 小时内复用同一 key
- **failover**：上游 401/403 永久摘除该 key；429 冷却 60s；5xx 冷却 10s，并自动切换到下一个 key 重试（出流前）
- **并发控制**：每 key 默认最多 4 并发（`MAX_CONCURRENCY_PER_KEY`），额度在**流式响应结束**后才释放
- **优雅退出**：收到 SIGTERM/SIGINT 后停止接收新请求（503），等待在途流结束，30s 超时强制退出

## 配置项（`.env`）

| 变量 | 说明 | 默认 |
|---|---|---|
| `PORT` | 监听端口 | 8787 |
| `GATEWAY_API_KEYS` | 网关自身的访问 key，逗号分隔 | — |
| `ALLOW_UNAUTHENTICATED` | 显式允许无网关 key 运行，仅限本地调试 | false |
| `CODEBUDDY_API_KEYS` | CodeBuddy 上游 key 池，逗号分隔 | — |
| `CODEBUDDY_ENDPOINT` | 上游端点 | https://copilot.tencent.com |
| `MAX_CONCURRENCY_PER_KEY` | 每 key 并发上限（含流式期间） | 4 |
| `UPSTREAM_TIMEOUT_MS` | 单次上游请求等待响应头的超时（毫秒） | 300000 |
| `STREAM_IDLE_TIMEOUT_MS` | 上游流两段数据之间的空闲超时（毫秒） | 120000 |
| `REQUEST_BODY_LIMIT_BYTES` | 客户端请求体上限（字节） | 8388608 |
| `LOG_LEVEL` | debug/info/warn/error | info |
| `DESENSITIZE` | 敏感词脱敏：`on`(默认) 对 system/harness 消息自动插入零宽空格绕过上游审核，`off` 关闭 | on |
| `DESENSITIZE_TOOLS` | 是否对工具描述也脱敏：`on` 开启，`off`(默认) 不处理 | off |
| `DEFAULT_REASONING_EFFORT` | 默认思考强度 `low`/`medium`/`high`/`xhigh`；留空则不注入 | high |

> `CODEBUDDY_INTERNET_ENVIRONMENT` 已弃用（不再读取），端点切换只认 `CODEBUDDY_ENDPOINT`。
>
> `GATEWAY_API_KEYS` 默认必填。只有显式设置 `ALLOW_UNAUTHENTICATED=true` 才会开放无鉴权访问。

`/health` 只表示进程存活；`/ready` 在没有可用上游 key 时返回 503，容器健康检查使用后者。

## 开发与测试

```bash
npm run typecheck   # TypeScript 类型检查（改动后必须通过）
npm test            # node:test 单元/路由测试
```

## 敏感内容拦截说明

腾讯云 CodeBuddy 后端在推理前会做内容审核。当 AI 客户端（如 Claude Code、opencode、Cursor 等）注入的固定 system 模板包含「DoS」「exploit」「credential」「sandbox」「escalation」等安全英文术语时，可能被误判为敏感内容并返回「系统检测到您当前输入的信息存在敏感内容」。

**默认行为（`DESENSITIZE=on`）**：自动在触发词中插入零宽空格（`U+200B`，例 `DoS` → `Do\u200bS`），打断后端子串匹配，人/模型阅读与代码字面量均无损。只处理 system 消息和 AI 注入的 harness 上下文，不动用户真实输入。

**关闭脱敏（`DESENSITIZE=off`）**：不修改请求。若上游命中拦截，网关检测到后直接返回 **400 错误**（而非假文本），防止污染 agent 对话历史。

## Docker

```bash
docker build -t codebuddy2api .
docker run -p 8787:8787 -e GATEWAY_API_KEYS=sk-xxx -e CODEBUDDY_API_KEYS=ck_a,ck_b codebuddy2api
```

## 工具

- `tools/capture.sh` + `tools/redact_dump.py` —— mitmproxy 抓包并脱敏分析 CodeBuddy 真实协议（开发用）

## 协议参考（实测）

```
POST https://copilot.tencent.com/v2/chat/completions
X-API-Key: <key>
Authorization: Bearer <key>          # 与 X-API-Key 同值
Content-Type: application/json
Body: 标准 OpenAI chat/completions（必须 stream:true）
响应: 标准 OpenAI SSE，delta 多一个 reasoning_content 字段
```

## License

MIT
