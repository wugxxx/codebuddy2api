import { log } from "./config";
import { KeyPool, type KeyState } from "./pool";
import { forwardChat, readError, type UpstreamResult } from "./upstream";
import { SseLineBuffer, parseChunk, type ChatChunk } from "./sse";
import { desensitizeBody } from "./desensitize";
import { hasModerationText } from "./moderation";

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
 *  注意：一旦上游开始流式返回（200），就不再切号（流已开始无法回滚）。
 *  成功路径不释放 key 额度——由调用方在流消费完/取消后 pool.release(state)；
 *  失败路径在循环内释放。ctrl 为外部中止控制器（客户端断开/超时），中止后立即停止重试。 */
export async function acquireAndForward(
  body: Record<string, unknown>,
  pool: KeyPool,
  sessionKey: string | undefined,
  ctrl?: AbortController,
): Promise<{ acquired: AcquiredWithModeration | null; error: { status: number; body: string } | null }> {
  const desensitized = desensitizeBody(body);
  let switches = 0;
  let lastErr: { status: number; body: string } | null = null;

  while (switches <= MAX_SWITCHES) {
    if (ctrl && ctrl.signal.aborted) {
      return { acquired: null, error: lastErr ?? { status: 0, body: "" } };
    }
    const state = pool.acquire(sessionKey);
    if (!state) {
      return { acquired: null, error: lastErr ?? { status: 503, body: noKeyMsg(pool) } };
    }

    const result = await forwardChat(desensitized, state.key, ctrl);
    if (result.ok && result.body) {
      pool.markSuccess(state);
      const [moderation, stream] = await detectModeration(result.body);
      return { acquired: { state, result: { ...result, body: stream }, moderation }, error: null };
    }

    pool.release(state);
    const status = result.status;
    const errBody = result.body ? await readError(result) : "";
    pool.markFailed(state, status);
    lastErr = { status, body: errBody };
    log("warn", `key ${state.id} 失败，尝试 failover`, { status, switches, upstream: errBody.slice(0, 200) });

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

/** 检测上游流是否被审核拦截：tee 出旁路流，在固定扫描窗口内累积判断。
 *  返回 [是否命中, 可继续消费的完整流]（tee 的 r2 从头开始，无需回写）。
 *
 *  命中条件（避免误报正常回复、避免漏报拆分包）：
 *  - 扫描窗口（SCAN_WINDOW_BYTES）内出现 finish_reason=content_filter —— 立即命中；
 *  - 或窗口内累积文本命中拦截特征 且 流在窗口内结束（[DONE] 后读到 EOF）。
 *  拦截文案会被上游作为一个完整短消息发出并立即收流，符合"特征+窗口内结束"；
 *  正常长回复即使前段恰好含特征短语，也不会在流结束前被误判。
 *  窗口超限仍未结束时放弃检测（漏报，但不会误杀正常回复）。
 *  旁路流 r1 读取完后 cancel，避免 tee 分支把剩余数据全部缓冲进内存。 */
const SCAN_WINDOW_BYTES = 4096;

export async function detectModeration(
  body: ReadableStream<Uint8Array>,
): Promise<[boolean, ReadableStream<Uint8Array>]> {
  const [r1, r2] = body.tee();
  const reader = r1.getReader();
  const dec = new TextDecoder();
  const lineBuf = new SseLineBuffer();
  let buf = "";
  let hit = false;
  let scanned = 0;
  try {
    while (!hit) {
      const { value, done } = await reader.read();
      if (done) {
        if (!hit && hasModerationText(buf)) hit = true;
        break;
      }
      if (value) {
        scanned += value.byteLength;
        const text = dec.decode(value, { stream: true });
        buf += text;
        for (const data of lineBuf.feed(text)) {
          const ch = parseChunk(data);
          if (!ch) continue;
          if (ch.choices?.[0]?.finish_reason === "content_filter") {
            hit = true;
            break;
          }
        }
      }
      if (scanned >= SCAN_WINDOW_BYTES) break;
    }
  } catch {
    /* ignore */
  } finally {
    await reader.cancel().catch(() => {});
  }
  return [hit, r2];
}

/** 取消不再需要消费的上游流（如审核命中后直接丢弃），尽快释放连接与额度 */
export async function discardBody(body: ReadableStream<Uint8Array> | null): Promise<void> {
  if (!body) return;
  try {
    await body.cancel();
  } catch {
    /* ignore */
  }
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
