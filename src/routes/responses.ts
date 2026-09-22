import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { log, ensureReasoningEffort, sessionTail } from "../config";
import { acquireAndForward, iterateChunks, discardBody } from "../relay";
import { responsesRequestToChat, ResponsesStreamConverter } from "../translate/responses";
import { estimateChunkBytes, MAX_AGGREGATE_BYTES, AggregateTooLargeError, backpressuredTransform } from "../sse";
import { moderationJson } from "../moderation";
import type { KeyPool } from "../pool";
import { clientAbortController, isRecord, setSseHeaders } from "./common";

export function responsesRoute(pool: KeyPool) {
  const app = new Hono();

  app.post("/v1/responses", async (c) => {
    let body: Record<string, unknown>;
    try {
      const parsed: unknown = await c.req.json();
      if (!isRecord(parsed)) throw new TypeError("body must be an object");
      body = parsed;
    } catch {
      return c.json({ error: { message: "Invalid JSON body", type: "invalid_request_error" } }, 400);
    }
    if (body.model !== undefined && (typeof body.model !== "string" || !body.model)) {
      return c.json({ error: { message: "model must be a non-empty string", type: "invalid_request_error" } }, 400);
    }
    if (typeof body.input !== "string" && !Array.isArray(body.input)) {
      return c.json({ error: { message: "input is required", type: "invalid_request_error" } }, 400);
    }

    let chatBody: Record<string, unknown>;
    try {
      chatBody = responsesRequestToChat(body);
    } catch (e) {
      return c.json(
        { error: { message: `request conversion error: ${(e as Error).message}`, type: "invalid_request_error" } },
        400,
      );
    }
    if (!chatBody.model) chatBody.model = "auto";
    chatBody.stream = true;
    if (!chatBody.stream_options) chatBody.stream_options = { include_usage: true };
    ensureReasoningEffort(chatBody);

    const clientStream = body.stream !== false;
    const model = (chatBody.model as string) ?? "auto";
    const sessionKey =
      c.req.header("x-codebuddy2api-session") ||
      (typeof body.user === "string" ? body.user : undefined);

    // 客户端断开（可用时）→ 中止上游请求/流
    const ctrl = clientAbortController(c);

    const { acquired, error } = await acquireAndForward(chatBody, pool, sessionKey, ctrl);
    if (!acquired) {
      const status = (error?.status && error.status >= 400 && error.status < 600 ? error.status : 502) as ContentfulStatusCode;
      return c.json(
        { error: { message: `Upstream failed (HTTP ${error?.status ?? "network"})`, type: "upstream_error" } },
        status,
      );
    }

    if (acquired.moderation) {
      log("warn", `responses moderation hit → key ${acquired.state.id}`);
      await discardBody(acquired.result.body);
      pool.release(acquired.state);
      return c.json(moderationJson("openai"), 400 as ContentfulStatusCode);
    }

    log("info", `responses → key ${acquired.state.id}`, {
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
        const converter = new ResponsesStreamConverter(model);
        try {
          for await (const ch of iterateChunks(acquired.result.body)) {
            const events = converter.feed(ch);
            if (events) await writer.write(enc.encode(events));
          }
          await writer.write(enc.encode(converter.finish()));
        } catch (e) {
          const clientAbort = ctrl.signal.aborted;
          ctrl.abort();
          log("warn", "Responses 流式中断", { msg: (e as Error).message, clientAbort });
          if (!clientAbort) {
            pool.markFailed(acquired.state, 500);
            try {
              await writer.write(enc.encode(converter.finish("failed", "upstream stream interrupted")));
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

    const converter = new ResponsesStreamConverter(model);
    let aggBytes = 0;
    try {
      for await (const ch of iterateChunks(acquired.result.body)) {
        aggBytes += estimateChunkBytes(ch);
        if (aggBytes > MAX_AGGREGATE_BYTES) throw new AggregateTooLargeError();
        converter.feed(ch);
      }
    } catch (e) {
      log("warn", "responses 非流式聚合失败", { msg: (e as Error).message });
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

    return c.json(converter.getNonStreamResponse());
  });

  return app;
}
