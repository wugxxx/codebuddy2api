import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { log } from "../config";
import { acquireAndForward, iterateChunks } from "../relay";
import { aggregateChunks, encodeChunk, DONE_FRAME } from "../sse";
import type { KeyPool } from "../pool";

export function chatRoute(pool: KeyPool) {
  const app = new Hono();

  app.post("/v1/chat/completions", async (c) => {
    let body: Record<string, unknown>;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: { message: "Invalid JSON body", type: "invalid_request_error" } }, 400);
    }

    const clientStream = body.stream === true; // OpenAI 默认非流式；上游强制流式，由网关聚合
    const sessionKey =
      c.req.header("x-codebuddy2api-session") ||
      (typeof body.user === "string" ? body.user : undefined);

    const { acquired, error } = await acquireAndForward(body, pool, sessionKey);
    if (!acquired) {
      const status = (error?.status && error.status >= 400 && error.status < 600 ? error.status : 502) as ContentfulStatusCode;
      return c.json(
        {
          error: {
            message: `Upstream failed: ${error?.body ?? "unknown"}`,
            type: "upstream_error",
            upstream_status: error?.status,
          },
        },
        status,
      );
    }

    log("info", `chat/completions → key ${acquired.state.id}`, {
      model: body.model,
      stream: clientStream,
    });

    // 上游始终流式；客户端要流式 → 直接透传 SSE
    if (clientStream) {
      c.header("Content-Type", "text/event-stream");
      c.header("Cache-Control", "no-cache");
      c.header("Connection", "keep-alive");
      const { readable, writable } = new TransformStream();
      (async () => {
        const writer = writable.getWriter();
        const enc = new TextEncoder();
        try {
          for await (const ch of iterateChunks(acquired.result.body)) {
            await writer.write(enc.encode(encodeChunk(ch)));
          }
          await writer.write(enc.encode(DONE_FRAME));
        } catch (e) {
          log("warn", "流式透传中断", { msg: (e as Error).message });
        } finally {
          await writer.close().catch(() => {});
        }
      })();
      return c.body(readable);
    }

    // 客户端要非流式 → 聚合 SSE 为单个 chat.completion
    const chunks = [];
    for await (const ch of iterateChunks(acquired.result.body)) chunks.push(ch);
    const agg = aggregateChunks(chunks);
    return c.json(agg);
  });

  return app;
}
