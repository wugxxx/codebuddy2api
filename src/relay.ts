import { log } from "./config";
import { KeyPool, type KeyState } from "./pool";
import { forwardChat, readError, type UpstreamResult } from "./upstream";
import { SseLineBuffer, parseChunk, type ChatChunk } from "./sse";
import { desensitizeBody } from "./desensitize";
import { isModerationChunk, hasModerationText } from "./moderation";

const RETRYABLE = new Set([0, 401, 403, 408, 425, 429, 500, 502, 503, 504]);
const MAX_SWITCHES = 4;

export interface AcquiredStream {
  state: KeyState;
  result: UpstreamResult;
}

export interface AcquiredWithModeration {
  state: KeyState;
  result: UpstreamResult;
  moderation: boolean;
}

/** 选取 key 并转发；上游在出流前返回错误时自动 failover 切号。
 *  注意：一旦上游开始流式返回（200），就不再切号（流已开始无法回滚）。 */
export async function acquireAndForward(
  body: Record<string, unknown>,
  pool: KeyPool,
  sessionKey: string | undefined,
): Promise<{ acquired: AcquiredWithModeration | null; error: { status: number; body: string } | null }> {
  const desensitized = desensitizeBody(body);
  let switches = 0;
  let lastErr: { status: number; body: string } | null = null;

  while (switches <= MAX_SWITCHES) {
    const state = pool.acquire(sessionKey);
    if (!state) {
      return { acquired: null, error: lastErr ?? { status: 503, body: noKeyMsg(pool) } };
    }

    const result = await forwardChat(desensitized, state.key);
    pool.release(state);

    if (result.ok && result.body) {
      pool.markSuccess(state);
      const [moderation, stream] = await detectModeration(result.body);
      return { acquired: { state, result: { ...result, body: stream }, moderation }, error: null };
    }

    const status = result.status;
    const errBody = result.body ? await readError(result) : "";
    pool.markFailed(state, status);
    lastErr = { status, body: errBody };
    log("warn", `key ${state.id} 失败，尝试 failover`, { status, switches });

    if (!RETRYABLE.has(status)) break;
    switches++;
  }
  return { acquired: null, error: lastErr };
}

function noKeyMsg(pool: KeyPool): string {
  return JSON.stringify({
    error: {
      message: "No available CodeBuddy key. All keys cooling down, disabled, or at concurrency limit.",
      type: "server_error",
      pool: pool.snapshot(),
    },
  });
}

/** 检测上游流是否被审核拦截：tee 出旁路流，累积前几个 chunk 的文本做判断。
 *  返回 [是否命中, 可继续消费的完整流]（tee 的 r2 从头开始，无需回写）。
 *  拦截文案可能被拆在多个 chunk 里，故累积至文本长度 >= 40 或读完为止。 */
const MODERATION_MIN_TEXT = 40;

async function detectModeration(
  body: ReadableStream<Uint8Array>,
): Promise<[boolean, ReadableStream<Uint8Array>]> {
  const [r1, r2] = body.tee();
  const reader = r1.getReader();
  const dec = new TextDecoder();
  const lineBuf = new SseLineBuffer();
  let buf = "";
  let hit = false;
  try {
    while (!hit) {
      const { value, done } = await reader.read();
      if (value) {
        for (const data of lineBuf.feed(dec.decode(value, { stream: true }))) {
          const ch = parseChunk(data);
          if (!ch) continue;
          if (isModerationChunk(ch)) {
            hit = true;
            break;
          }
          const d = ch.choices?.[0]?.delta;
          if (d?.content) buf += d.content;
          if (d?.reasoning_content) buf += d.reasoning_content;
        }
      }
      if (done) break;
      if (buf.length >= MODERATION_MIN_TEXT) break;
    }
  } catch {
    /* ignore */
  } finally {
    reader.releaseLock();
  }
  return [hit || (buf !== "" && hasModerationText(buf)), r2];
}

/** 迭代上游 SSE 流，逐条 yield 解析后的 ChatChunk（跳过 [DONE] 与坏行）。
 *  上游保证流式，所以这里只处理 SSE。 */
export async function* iterateChunks(body: ReadableStream<Uint8Array> | null): AsyncGenerator<ChatChunk> {
  if (!body) return;
  const dec = new TextDecoder();
  const lineBuf = new SseLineBuffer();
  for await (const raw of body) {
    for (const data of lineBuf.feed(dec.decode(raw, { stream: true }))) {
      const ch = parseChunk(data);
      if (ch) yield ch;
    }
  }
  for (const data of lineBuf.tail()) {
    const ch = parseChunk(data);
    if (ch) yield ch;
  }
}
