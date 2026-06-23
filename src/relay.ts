import { log } from "./config";
import { KeyPool, type KeyState } from "./pool";
import { forwardChat, readError, type UpstreamResult } from "./upstream";
import { SseLineBuffer, parseChunk, type ChatChunk } from "./sse";

const RETRYABLE = new Set([0, 401, 403, 408, 425, 429, 500, 502, 503, 504]);
const MAX_SWITCHES = 4;

export interface AcquiredStream {
  state: KeyState;
  result: UpstreamResult;
}

/** 选取 key 并转发；上游在出流前返回错误时自动 failover 切号。
 *  注意：一旦上游开始流式返回（200），就不再切号（流已开始无法回滚）。 */
export async function acquireAndForward(
  body: Record<string, unknown>,
  pool: KeyPool,
  sessionKey: string | undefined,
): Promise<{ acquired: AcquiredStream | null; error: { status: number; body: string } | null }> {
  let switches = 0;
  let lastErr: { status: number; body: string } | null = null;

  while (switches <= MAX_SWITCHES) {
    const state = pool.acquire(sessionKey);
    if (!state) {
      return { acquired: null, error: lastErr ?? { status: 503, body: noKeyMsg(pool) } };
    }

    const result = await forwardChat(body, state.key);
    pool.release(state);

    if (result.ok && result.body) {
      pool.markSuccess(state);
      return { acquired: { state, result }, error: null };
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
