import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { log, ensureReasoningEffort } from "../config";
import { acquireAndForward, iterateChunks } from "../relay";
import { aggregateChunks, encodeChunk, DONE_FRAME } from "../sse";
import { MODERATION_ERROR } from "../moderation";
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

    const clientStream = body.stream === true;
    const sessionKey =
      c.req.header("x-codebuddy2api-session") ||
      (typeof body.user === "string" ? body.user : undefined);

    ensureReasoningEffort(body);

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

    if (acquired.moderation) {
      log("warn", `chat/completions moderation hit → key ${acquired.state.id}`);
      return c.json(JSON.parse(MODERATION_ERROR), 400 as ContentfulStatusCode);
    }

    log("info", `chat/completions → key ${acquired.state.id}`, {
      model: body.model,
      stream: clientStream,
    });

    if (clientStream) {
      c.header("Content-Type", "text/event-stream");
      c.header("Cache-Control", "no-cache");
      c.header("Connection", "keep-alive");
      c.header("X-Accel-Buffering", "no");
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

    const chunks = [];
    for await (const ch of iterateChunks(acquired.result.body)) chunks.push(ch);
    const agg = aggregateChunks(chunks);
    if (!agg) {
      return c.json(
        { error: { message: "Upstream returned empty stream", type: "upstream_error" } },
        502 as ContentfulStatusCode,
      );
    }
    return c.json(agg);
  });

  return app;
}
