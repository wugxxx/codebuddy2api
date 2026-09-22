import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { log, ensureReasoningEffort, sessionTail } from "../config";
import { acquireAndForward, iterateChunks, discardBody } from "../relay";
import {
  ChatAggregator,
  encodeChunk,
  DONE_FRAME,
  estimateChunkBytes,
  MAX_AGGREGATE_BYTES,
  AggregateTooLargeError,
  backpressuredTransform,
} from "../sse";
import { moderationJson } from "../moderation";
import type { KeyPool } from "../pool";
import { clientAbortController, isRecord, setSseHeaders } from "./common";

const STREAM_ERROR_FRAME = `data: ${JSON.stringify({
  error: { message: "upstream stream interrupted", type: "upstream_error" },
})}\n\n`;

export function chatRoute(pool: KeyPool) {
  const app = new Hono();

  app.post("/v1/chat/completions", async (c) => {
    let body: Record<string, unknown>;
    try {
      const parsed: unknown = await c.req.json();
      if (!isRecord(parsed)) throw new TypeError("body must be an object");
      body = parsed;
    } catch {
      return c.json({ error: { message: "Invalid JSON body", type: "invalid_request_error" } }, 400);
    }
    if (typeof body.model !== "string" || !body.model || !Array.isArray(body.messages)) {
      return c.json({ error: { message: "model and messages are required", type: "invalid_request_error" } }, 400);
    }

    const clientStream = body.stream === true;
    const sessionKey =
      c.req.header("x-codebuddy2api-session") ||
      (typeof body.user === "string" ? body.user : undefined);

    // 客户端断开（可用时）→ 中止上游请求/流
    const ctrl = clientAbortController(c);

    ensureReasoningEffort(body);

    const { acquired, error } = await acquireAndForward(body, pool, sessionKey, ctrl);
    if (!acquired) {
      const status = (error?.status && error.status >= 400 && error.status < 600 ? error.status : 502) as ContentfulStatusCode;
      return c.json(
        { error: { message: `Upstream failed (HTTP ${error?.status ?? "network"})`, type: "upstream_error" } },
        status,
      );
    }

    if (acquired.moderation) {
      log("warn", `chat/completions moderation hit → key ${acquired.state.id}`);
      await discardBody(acquired.result.body);
      pool.release(acquired.state);
      return c.json(moderationJson("openai"), 400 as ContentfulStatusCode);
    }

    log("info", `chat/completions → key ${acquired.state.id}`, {
      model: body.model,
      stream: clientStream,
      session: sessionTail(sessionKey),
    });

    if (clientStream) {
      setSseHeaders(c);
      const ts = backpressuredTransform();
      (async () => {
        const writer = ts.writable.getWriter();
        const enc = new TextEncoder();
        try {
          for await (const ch of iterateChunks(acquired.result.body)) {
            await writer.write(enc.encode(encodeChunk(ch)));
          }
          await writer.write(enc.encode(DONE_FRAME));
        } catch (e) {
          const clientAbort = ctrl.signal.aborted;
          ctrl.abort();
          log("warn", "流式透传中断", { msg: (e as Error).message, clientAbort });
          if (!clientAbort) {
            pool.markFailed(acquired.state, 500);
            try {
              await writer.write(enc.encode(STREAM_ERROR_FRAME));
            } catch {
              /* 客户端已断开，忽略 */
            }
          }
        } finally {
          await writer.close().catch(() => {});
          pool.release(acquired.state);
        }
      })();
      return c.body(ts.readable);
    }

    const aggregator = new ChatAggregator();
    let aggBytes = 0;
    try {
      for await (const ch of iterateChunks(acquired.result.body)) {
        aggBytes += estimateChunkBytes(ch);
        if (aggBytes > MAX_AGGREGATE_BYTES) throw new AggregateTooLargeError();
        aggregator.push(ch);
      }
    } catch (e) {
      log("warn", "chat/completions 非流式聚合失败", { msg: (e as Error).message });
      if (e instanceof AggregateTooLargeError) {
        return c.json(
          { error: { message: (e as Error).message, type: "request_too_large" } },
          413 as ContentfulStatusCode,
        );
      }
      pool.markFailed(acquired.state, 500);
      return c.json(
        { error: { message: "upstream stream error", type: "upstream_error" } },
        502 as ContentfulStatusCode,
      );
    } finally {
      pool.release(acquired.state);
    }

    const agg = aggregator.result();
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
