import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { log, ensureReasoningEffort } from "../config";
import { acquireAndForward, iterateChunks } from "../relay";
import { AnthropicStreamEncoder, aggregateToAnthropic, anthropicRequestToOpenAI } from "../translate/anthropic";
import { MODERATION_ERROR } from "../moderation";
import type { KeyPool } from "../pool";

export function messagesRoute(pool: KeyPool) {
  const app = new Hono();

  app.post("/v1/messages", async (c) => {
    let req: Record<string, unknown>;
    try {
      req = await c.req.json();
    } catch {
      return c.json({ type: "error", error: { type: "invalid_request_error", message: "Invalid JSON body" } }, 400);
    }

    const clientStream = req.stream === true;
    const openaiBody = anthropicRequestToOpenAI(req);
    ensureReasoningEffort(openaiBody);
    const model = (req.model as string) ?? "deepseek-v4-flash";
    const sessionKey =
      c.req.header("x-codebuddy2api-session") ||
      (typeof (req.metadata as Record<string, unknown> | undefined)?.user_id === "string"
        ? ((req.metadata as Record<string, unknown>).user_id as string)
        : undefined);

    const { acquired, error } = await acquireAndForward(openaiBody, pool, sessionKey);
    if (!acquired) {
      const status = (error?.status && error.status >= 400 && error.status < 600 ? error.status : 502) as ContentfulStatusCode;
      return c.json(
        {
          type: "error",
          error: { type: "api_error", message: `Upstream failed: ${error?.body ?? "unknown"}` },
        },
        status,
      );
    }

    if (acquired.moderation) {
      log("warn", `messages moderation hit → key ${acquired.state.id}`);
      return c.json(JSON.parse(MODERATION_ERROR), 400 as ContentfulStatusCode);
    }

    log("info", `messages → key ${acquired.state.id}`, { model, stream: clientStream });

    if (clientStream) {
      c.header("Content-Type", "text/event-stream");
      c.header("Cache-Control", "no-cache");
      c.header("Connection", "keep-alive");
      c.header("X-Accel-Buffering", "no");
      const { readable, writable } = new TransformStream();
      (async () => {
        const writer = writable.getWriter();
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
          log("warn", "Anthropic 流式中断", { msg: (e as Error).message });
        } finally {
          await writer.close().catch(() => {});
        }
      })();
      return c.body(readable);
    }

    const chunks = [];
    for await (const ch of iterateChunks(acquired.result.body)) chunks.push(ch);
    return c.json(aggregateToAnthropic(chunks, model));
  });

  return app;
}
