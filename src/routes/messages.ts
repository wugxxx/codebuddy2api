import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { log, ensureReasoningEffort, sessionTail } from "../config";
import { acquireAndForward, iterateChunks, discardBody } from "../relay";
import { AnthropicAggregator, AnthropicStreamEncoder, anthropicRequestToOpenAI } from "../translate/anthropic";
import { estimateChunkBytes, MAX_AGGREGATE_BYTES, AggregateTooLargeError, backpressuredTransform } from "../sse";
import { moderationJson } from "../moderation";
import type { KeyPool } from "../pool";
import { clientAbortController, isRecord, setSseHeaders } from "./common";

const STREAM_ERROR_FRAME = `event: error\ndata: ${JSON.stringify({
  type: "error",
  error: { type: "api_error", message: "upstream stream interrupted" },
})}\n\n`;

export function messagesRoute(pool: KeyPool) {
  const app = new Hono();

  app.post("/v1/messages", async (c) => {
    let req: Record<string, unknown>;
    try {
      const parsed: unknown = await c.req.json();
      if (!isRecord(parsed)) throw new TypeError("body must be an object");
      req = parsed;
    } catch {
      return c.json({ type: "error", error: { type: "invalid_request_error", message: "Invalid JSON body" } }, 400);
    }

    // Anthropic 协议要求 model 与 max_tokens 必填，缺失直接 400（不静默兜底）
    const model = req.model;
    if (typeof model !== "string" || !model) {
      return c.json({ type: "error", error: { type: "invalid_request_error", message: "model is required" } }, 400);
    }
    if (typeof req.max_tokens !== "number" || req.max_tokens <= 0) {
      return c.json({ type: "error", error: { type: "invalid_request_error", message: "max_tokens is required" } }, 400);
    }
    if (!Array.isArray(req.messages)) {
      return c.json({ type: "error", error: { type: "invalid_request_error", message: "messages is required" } }, 400);
    }

    const clientStream = req.stream === true;
    const openaiBody = anthropicRequestToOpenAI(req);
    ensureReasoningEffort(openaiBody);
    const sessionKey =
      c.req.header("x-codebuddy2api-session") ||
      (typeof (req.metadata as Record<string, unknown> | undefined)?.user_id === "string"
        ? ((req.metadata as Record<string, unknown>).user_id as string)
        : undefined);

    // 客户端断开（可用时）→ 中止上游请求/流
    const ctrl = clientAbortController(c);

    const { acquired, error } = await acquireAndForward(openaiBody, pool, sessionKey, ctrl);
    if (!acquired) {
      const status = (error?.status && error.status >= 400 && error.status < 600 ? error.status : 502) as ContentfulStatusCode;
      return c.json(
        {
          type: "error",
          error: { type: "api_error", message: `Upstream failed (HTTP ${error?.status ?? "network"})` },
        },
        status,
      );
    }

    if (acquired.moderation) {
      log("warn", `messages moderation hit → key ${acquired.state.id}`);
      await discardBody(acquired.result.body);
      pool.release(acquired.state);
      return c.json(moderationJson("anthropic"), 400 as ContentfulStatusCode);
    }

    log("info", `messages → key ${acquired.state.id}`, {
      model,
      stream: clientStream,
      session: sessionTail(sessionKey),
    });

    if (clientStream) {
      setSseHeaders(c);
      const ts = backpressuredTransform();
      (async () => {
        const writer = ts.writable.getWriter();
        const enc = new TextEncoder();
        const encoder = new AnthropicStreamEncoder(model);
        let finishReason: string | null = null;
        try {
          for await (const ch of iterateChunks(acquired.result.body)) {
            const fr = ch.choices?.[0]?.finish_reason;
            if (fr) finishReason = fr;
            await writer.write(enc.encode(encoder.push(ch)));
          }
          await writer.write(enc.encode(encoder.flush(finishReason)));
        } catch (e) {
          const clientAbort = ctrl.signal.aborted;
          ctrl.abort();
          log("warn", "Anthropic 流式中断", { msg: (e as Error).message, clientAbort });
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

    const aggregator = new AnthropicAggregator(model);
    let aggBytes = 0;
    try {
      for await (const ch of iterateChunks(acquired.result.body)) {
        aggBytes += estimateChunkBytes(ch);
        if (aggBytes > MAX_AGGREGATE_BYTES) throw new AggregateTooLargeError();
        aggregator.push(ch);
      }
    } catch (e) {
      log("warn", "messages 非流式聚合失败", { msg: (e as Error).message });
      if (!(e instanceof AggregateTooLargeError)) pool.markFailed(acquired.state, 500);
      const status = e instanceof AggregateTooLargeError ? 413 : 502;
      return c.json(
        {
          type: "error",
          error: {
            type: e instanceof AggregateTooLargeError ? "invalid_request_error" : "api_error",
            message: e instanceof AggregateTooLargeError ? (e as Error).message : "upstream stream error",
          },
        },
        status as ContentfulStatusCode,
      );
    } finally {
      pool.release(acquired.state);
    }

    return c.json(aggregator.result());
  });

  return app;
}
