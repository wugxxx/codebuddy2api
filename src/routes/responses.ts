import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { log, ensureReasoningEffort } from "../config";
import { acquireAndForward, iterateChunks } from "../relay";
import { responsesRequestToChat, ResponsesStreamConverter } from "../translate/responses";
import { MODERATION_ERROR } from "../moderation";
import type { KeyPool } from "../pool";

export function responsesRoute(pool: KeyPool) {
  const app = new Hono();

  app.post("/v1/responses", async (c) => {
    let body: Record<string, unknown>;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: { message: "Invalid JSON body", type: "invalid_request_error" } }, 400);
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

    const { acquired, error } = await acquireAndForward(chatBody, pool, sessionKey);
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
      log("warn", `responses moderation hit → key ${acquired.state.id}`);
      return c.json(JSON.parse(MODERATION_ERROR), 400 as ContentfulStatusCode);
    }

    log("info", `responses → key ${acquired.state.id}`, { model, stream: clientStream });

    if (clientStream) {
      c.header("Content-Type", "text/event-stream");
      c.header("Cache-Control", "no-cache");
      c.header("Connection", "keep-alive");
      c.header("X-Accel-Buffering", "no");
      const { readable, writable } = new TransformStream();
      (async () => {
        const writer = writable.getWriter();
        const enc = new TextEncoder();
        const converter = new ResponsesStreamConverter(model);
        try {
          for await (const ch of iterateChunks(acquired.result.body)) {
            const events = converter.feed(ch);
            if (events) await writer.write(enc.encode(events));
          }
          await writer.write(enc.encode(converter.finish()));
        } catch (e) {
          log("warn", "Responses 流式中断", { msg: (e as Error).message });
        } finally {
          await writer.close().catch(() => {});
        }
      })();
      return c.body(readable);
    }

    const chunks = [];
    for await (const ch of iterateChunks(acquired.result.body)) chunks.push(ch);
    const converter = new ResponsesStreamConverter(model);
    for (const ch of chunks) converter.feed(ch);
    return c.json(converter.getNonStreamResponse());
  });

  return app;
}
