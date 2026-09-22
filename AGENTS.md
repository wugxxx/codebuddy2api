# AGENTS.md

Guidance for AI agents (and humans) working in this repository.

## What this is

`codebuddy2api` is a gateway that turns a **腾讯云 CodeBuddy subscription** (`CODEBUDDY_API_KEY`) into a **standard OpenAI / Anthropic compatible API**. It holds a pool of CodeBuddy API keys, exposes OpenAI Chat Completions, OpenAI Responses, and Anthropic Messages endpoints, forwards requests to the CodeBuddy backend, and rotates / fails over across keys.

Single-purpose, TypeScript, no external database, no billing — built for small-group account sharing.

## Commands

```bash
npm install          # install deps
npm run typecheck    # TypeScript typecheck (tsc --noEmit) — RUN BEFORE CONSIDERING WORK DONE
npm test             # node:test unit tests (tsx --test)
npm start            # run the gateway (tsx src/index.ts), reads .env
npm run dev          # run with auto-reload (tsx watch)
# Run a single test file (npm test runs all *.test.ts via globs):
npx tsx --test src/translate/anthropic.test.ts
# Run one test case by name:
npx tsx --test --test-name-pattern="tool_use" src/translate/anthropic.test.ts

# Docker (prod image runs tsx directly, no build step):
docker build -t codebuddy2api .
docker run -p 8787:8787 -e GATEWAY_API_KEYS=sk-xxx -e CODEBUDDY_API_KEYS=ck_a,ck_b codebuddy2api
```

There is no linter. The verification gate is **`npm run typecheck` and `npm test` must pass**, plus a manual smoke test against a live key (see "Manual smoke test" below).

Config comes from `.env` (see `.env.example`). Required to run: `GATEWAY_API_KEYS` and `CODEBUDDY_API_KEYS`. Anonymous mode requires the explicit `ALLOW_UNAUTHENTICATED=true` opt-in. Optional: `DEFAULT_REASONING_EFFORT` (default reasoning strength, `high` by default; empty disables injection), `DESENSITIZE_TOOLS` (also desensitize tool descriptions, `off` by default), `HOST` (default `0.0.0.0`), `STREAM_IDLE_TIMEOUT_MS`, and `REQUEST_BODY_LIMIT_BYTES`. Full table in `README.md`.

## Architecture

Request flow:

```
client (OpenAI/Anthropic) → Hono app (src/index.ts, auth middleware)
   → route (routes/chat.ts | routes/messages.ts | routes/responses.ts)
   → relay.acquireAndForward()  → pool picks a key → upstream.forwardChat()
   → POST https://copilot.tencent.com/v2/chat/completions
   → SSE streamed back, passthrough (OpenAI) or translated (Anthropic / Responses)
```

Key modules:

| File | Responsibility |
|---|---|
| `src/index.ts` | `createApp()` + server entry, body limit, **auth middleware** (gateway API key), mounts routes, `/health`, `/ready`, `/v1/models`, `/admin/pool`; graceful shutdown (SIGTERM/SIGINT → 503 for new requests, wait for in-flight streams, force-exit after 30s) |
| `src/config.ts` | Loads `.env`, exports `config` + `log()`. Auth precedence: explicit `Authorization: Bearer` → `x-api-key` header |
| `src/pool.ts` | `KeyPool`: load-balanced selection, sticky session (1h, lazily pruned; session key = `x-codebuddy2api-session` header, falling back to the request's `user` field), failover (401/403=disable, 429=60s cooldown, 5xx=10s), per-key concurrency cap — the slot is held for the **whole stream** (released by the route when the body is consumed/cancelled, not at headers) |
| `src/upstream.ts` | `forwardChat()`: POST to `/v2/chat/completions` with `X-API-Key` + `Authorization: Bearer` (same key) + CLI fingerprint headers; **forces `stream:true`**; accepts an external AbortController (client disconnect aborts upstream); request-phase timeout `UPSTREAM_TIMEOUT_MS` |
| `src/relay.ts` | `acquireAndForward()`: key selection + pre-stream failover retry (stops immediately when the client aborted) + desensitize + bounded 4KB peek moderation detection. `iterateChunks()` enforces stream idle timeout and requires at least one valid chunk plus `[DONE]`. On success the route owns the key slot and must `pool.release()` |
| `src/sse.ts` | `SseLineBuffer` / `parseChunk` / `encodeChunk` / `aggregateChunks` (stream→non-stream) |
| `src/routes/chat.ts` | `POST /v1/chat/completions` — OpenAI passthrough (stream) or aggregation (non-stream) |
| `src/routes/messages.ts` | `POST /v1/messages` — Anthropic: translate request → upstream stream → translate SSE to Anthropic events |
| `src/routes/responses.ts` | `POST /v1/responses` — OpenAI Responses API (Codex CLI etc.): translate request → upstream stream → translate SSE to Responses events; non-stream aggregates |
| `src/translate/anthropic.ts` | `anthropicRequestToOpenAI()`, `AnthropicStreamEncoder` (state machine: thinking/text/tool_use blocks), `aggregateToAnthropic()` |
| `src/translate/responses.ts` | `responsesRequestToChat()` (Responses → Chat body, incl. `reasoning_effort` passthrough), `ResponsesStreamConverter` (Chat SSE → Responses events, non-stream response via `getNonStreamResponse()`). Ported from `responses_adapter.py` |
| `src/models.ts` | `ModelInfo` type only — no static list. The catalog is fetched live from `/v3/config` at runtime |
| `src/desensitize.ts` | `desensitizeBody()`: U+200B zero-width space insertion into security terms in system/harness messages to bypass upstream content moderation. Controlled by `DESENSITIZE` env |
| `src/moderation.ts` | `isModerationChunk()` / `hasModerationText()`: detects upstream content-filter responses (敏感内容 / finish_reason=content_filter); `moderationJson()`: per-protocol (OpenAI/Anthropic) moderation error body |
| `src/testutils.ts` | Test helpers shared by all `*.test.ts`: build fake upstream SSE streams / chunks / Responses (`chatStreamText`, `sseResponse`, `parseDataLine`). Use these instead of hand-rolling SSE fixtures |

Tooling: `tools/capture.sh` + `tools/redact_dump.py` — mitmproxy capture that produced the protocol spec below (redacts keys).

## Critical domain knowledge (not obvious from code)

This is hard-won from reverse-engineering the CodeBuddy CLI (`@tencent-ai/codebuddy-code`). **Do not assume standard OpenAI semantics blindly — read this.**

### Upstream protocol (实测确认)

- **Endpoint**: `POST https://copilot.tencent.com/v2/chat/completions` (China edition `internal`). Overseas edition endpoint differs (`https://www.codebuddy.ai`); set via `CODEBUDDY_ENDPOINT`. The old `CODEBUDDY_INTERNET_ENVIRONMENT` env is gone — it was never read by any request code.
- **Auth**: two headers, **same value**: `X-API-Key: <key>` AND `Authorization: Bearer <key>`.
- **Request body**: standard OpenAI Chat Completions. Extra fields accepted for reasoning models: `reasoning_effort`, `reasoning_summary`, `verbosity` (all optional).
- **Reasoning strength** (`reasoning_effort`): official CLI setting documented at `codebuddy.cn/docs/cli/settings`. Levels: `low` / `medium` / `high` / `xhigh`. Leaving it unset applies the product default (or `auto` in the `/config` panel clears the setting). Related CLI settings: `alwaysThinkingEnabled` (bool, force thinking mode) and env `MAX_THINKING_TOKENS` (extended-thinking budget). The gateway passes `reasoning_effort` through **unvalidated**, so any of these values work; `xhigh` is valid even though `AGENTS.md`'s original record only listed `reasoning_effort` as an opaque passthrough. Default: the gateway injects `DEFAULT_REASONING_EFFORT` (default `high`) into the Chat body when the client omits `reasoning_effort` — see `ensureReasoningEffort()` in `src/config.ts`.
- **Response**: standard OpenAI SSE (`object: chat.completion.chunk`, ends with `data: [DONE]`). The delta has one non-standard field: **`reasoning_content`** (the model's thinking tokens, separate from `content`).

### Hard constraints

1. **Upstream is stream-only.** `stream:false` returns `400 "Non-stream chat request is currently not supported"`. `forwardChat()` always sets `stream:true`. When a client requests non-stream, the route aggregates the SSE into a single object (`aggregateChunks` / `aggregateToAnthropic`).
2. **No gzip required.** The CLI gzips request bodies (`product.internal.json: RequestBodyGzip:true`), but the server accepts plain JSON — verified. Do not add gzip.
3. **Fingerprint headers gate the model catalog.** `GET /v3/config` returns `models: null` with auth-only headers, but returns the **full live catalog** (incl. newest models) when the complete CLI fingerprint set (`X-IDE-*, X-Product, User-Agent, X-User-Id, x-codebuddy-request`) is sent. `fingerprintHeaders()` centralizes these; `upstream.ts` `refreshModels()/getCachedModels()` sync the catalog into `/v1/models` (60s TTL cache, dynamic-only — no static fallback, no env override). This works with API key auth — no OAuth needed.
4. **Fingerprint headers are not auth-required for inference** (minimal headers pass `/v2/chat/completions`), but `upstream.ts` sends the full set defensively against anti-abuse.
5. **`X-User-Id` is derived from the key** (`anonymous_` + last 8 chars). When pooling keys, this per-key fingerprint comes for free.

### CodeBuddy is NOT a Claude proxy

China-edition CodeBuddy exposes **only domestic models** (GLM, DeepSeek, Kimi, MiniMax, Hunyuan). There is no Claude. Anthropic clients (Claude Code, opencode) will work against this gateway but receive domestic models — this is expected, not a bug.

### Protocol translation gotchas

- **Anthropic tool_use ↔ OpenAI tool_calls**: handled in `src/translate/anthropic.ts`. Anthropic `tool_result` content blocks become OpenAI `role:tool` messages; OpenAI `tool_calls` deltas become Anthropic `tool_use` content blocks with `input_json_delta`. Block index allocation in `AnthropicStreamEncoder` is dynamic (thinking → text → tool:N).
- **`reasoning_content` → Anthropic `thinking` blocks**: emitted as `{type:"thinking"}` content blocks with `thinking_delta`. Clients that don't support thinking ignore unknown block types.
- **stop_reason mapping**: `stop→end_turn`, `length→max_tokens`, `tool_calls/function_call→tool_use`.
- **Responses reasoning_effort**: `responsesRequestToChat()` explicitly passes `reasoning_effort` through to the Chat body (`responses.ts:39`). The gateway injects the `DEFAULT_REASONING_EFFORT` default when the client omits it (like the other routes), and a client-sent value is never overridden. `temperature/top_p/stop/seed/*_penalty/response_format` are also passed through; other Responses fields (`store`, `previous_response_id`, etc.) are dropped.
- **Anthropic path can't send a client reasoning_effort**: the Anthropic protocol has no `reasoning_effort` field, so `/v1/messages` requests can't set it per-request — but `messages.ts` still runs `ensureReasoningEffort()` on the converted Chat body, so the gateway default (`DEFAULT_REASONING_EFFORT`) applies. Per-request control is only available on `chat/completions` and `responses`.

## Conventions

- **Language/runtime**: TypeScript, ESM (`"type":"module"`). Run via `tsx` in both dev and prod (NOT compiled `node dist/` — extensionless ESM imports don't resolve under plain node). `npm start` uses tsx.
- **Code style**: strict TS. No comments unless explaining non-obvious logic. Mimic existing patterns.
- **Imports**: relative, **no `.ts`/`.js` extension** (tsx resolves them; tsc with Bundler moduleResolution accepts extensionless). If you add `.ts` extensions, typecheck breaks.
- **Logging**: use `log(level, msg, extra?)` from `src/config.ts`. Never `console.log` directly. Levels: debug/info/warn/error, controlled by `LOG_LEVEL`.
- **Secrets**: never log raw keys. The pool logs only `id` = `"…"` + last 8 chars. `.env` is gitignored.
- **Errors to clients**: OpenAI shape `{error:{message,type,...}}` with a valid HTTP status; Anthropic shape `{type:"error",error:{type,message}}`. Status must be cast to Hono's `ContentfulStatusCode` (see existing routes).

## Manual smoke test (requires a valid key in `.env`)

```bash
npm start &
# OpenAI non-stream
curl -s localhost:8787/v1/chat/completions -H "Authorization: Bearer $GW_KEY" -H "Content-Type: application/json" \
  -d '{"model":"deepseek-v4-flash","messages":[{"role":"user","content":"say OK"}],"stream":false,"max_tokens":10}'
# Anthropic non-stream
curl -s localhost:8787/v1/messages -H "x-api-key: $GW_KEY" -H "Content-Type: application/json" \
  -d '{"model":"deepseek-v4-flash","max_tokens":10,"messages":[{"role":"user","content":"say OK"}]}'
# OpenAI Responses non-stream
curl -s localhost:8787/v1/responses -H "Authorization: Bearer $GW_KEY" -H "Content-Type: application/json" \
  -d '{"model":"deepseek-v4-flash","stream":false,"max_output_tokens":10,"input":"say OK"}'
# Function calling
curl -s localhost:8787/v1/chat/completions -H "Authorization: Bearer $GW_KEY" -H "Content-Type: application/json" \
  -d '{"model":"glm-5.1","stream":false,"max_tokens":200,"messages":[{"role":"user","content":"查上海天气"}],"tools":[{"type":"function","function":{"name":"get_weather","parameters":{"type":"object","properties":{"city":{"type":"string"}}}}}]}' | jq '.choices[0].message.tool_calls'
```

Expected: a content string, and a `tool_calls` array with `get_weather({city:"上海"})`.

## When you change something

- Touching `upstream.ts` headers or endpoint → re-verify with `tools/capture.sh` if unsure the server still accepts it.
- Touching `translate/anthropic.ts` → test BOTH stream and non-stream, AND a tool_use round trip (both directions) with **parallel tool calls** (multiple tool_result in one message). The state machine is the most regression-prone file.
- Touching `translate/responses.ts` / `routes/responses.ts` → test BOTH stream and non-stream, AND a tool-call round trip (function call + function_call_output input). `ResponsesStreamConverter` mirrors the Anthropic state machine; `getNonStreamResponse()` must match what `feed()+finish()` would emit.
- Models → fully dynamic, no config: `/v1/models` fetches `/v3/config` (cached 60s). New upstream models appear automatically within a minute. There is no static list and no env override by design ("没有就是没有"). Note: the gateway passes `model` through to upstream **unvalidated** — `/v1/models` is display-only, so any id works at inference time regardless of the list.
- Adding a route → register in `src/index.ts` and decide whether it's behind the auth middleware (default: yes; only `/`, `/health`, `/ready`, `/v1/models` are public).
