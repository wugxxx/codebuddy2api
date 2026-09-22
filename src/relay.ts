import { config, log } from "./config";
import { KeyPool, type KeyState } from "./pool";
import { forwardChat, readError, type UpstreamResult } from "./upstream";
import { SseLineBuffer, parseChunk, DONE, type ChatChunk } from "./sse";
import { desensitizeBody } from "./desensitize";
import { hasModerationText } from "./moderation";

const RETRYABLE = new Set([0, 401, 403, 408, 425, 429, 500, 502, 503, 504]);
const MAX_SWITCHES = 4;

/** 上游安全策略/渠道风控的 400（code 11128 "Illegal API invocation from an unapproved channel"）。
 *  displayMsg 明确提示 "blocked by security policy. Please retry"，属于可重试拦截；
 *  识别到即参与 failover 切 key 重试（按 429 语义冷却），其它 400 不重试。 */
function isAntiAbuse400(status: number, errBody: string): boolean {
  if (status !== 400) return false;
  return errBody.includes('"code":11128') || errBody.includes("Illegal API invocation") || errBody.includes("unapproved channel");
}

/** 请求特征摘要，写入失败日志便于对账定位（不含消息内容） */
function requestProfile(body: Record<string, unknown>): Record<string, unknown> {
  return {
    model: body.model ?? null,
    stream: body.stream !== false,
    tools: Array.isArray(body.tools) ? body.tools.length : 0,
    responseFormat: body.response_format !== undefined,
    reasoningEffort: body.reasoning_effort ?? null,
  };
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
      try {
        const [moderation, stream] = await detectModeration(result.body);
        pool.markSuccess(state);
        return { acquired: { state, result: { ...result, body: stream }, moderation }, error: null };
      } catch (e) {
        pool.release(state);
        if (ctrl?.signal.aborted) {
          return { acquired: null, error: lastErr ?? { status: 0, body: "" } };
        }
        pool.markFailed(state, 504);
        lastErr = { status: 504, body: (e as Error).message };
        log("warn", `key ${state.id} 首帧等待失败，尝试 failover`, { msg: (e as Error).message });
        switches++;
        continue;
      }
    }

    pool.release(state);
    const status = result.status;
    const errBody = result.body ? await readError(result) : "";
    const antiAbuse = isAntiAbuse400(status, errBody);
    // 风控类 400 视同限流（冷却 60s），普通 400 只按状态码处理
    pool.markFailed(state, antiAbuse ? 429 : status);
    lastErr = { status, body: errBody };
    log("warn", `key ${state.id} 失败，尝试 failover`, {
      status,
      switches,
      antiAbuse,
      upstream: errBody.slice(0, 200),
      req: requestProfile(desensitized),
    });

    if (!RETRYABLE.has(status) && !antiAbuse) break;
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
 *  - 或窗口内累积文本命中拦截特征 且 流在窗口内结束。
 *  流结束以 [DONE] 帧或 EOF 为准——SSE 长连接可能 [DONE] 后不关闭连接，绝不能等 EOF。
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
  let streamEnded = false;
  let scanned = 0;
  const checkText = () => {
    if (!hit && hasModerationText(buf)) hit = true;
  };
  try {
    while (!hit) {
      const { value, done } = await readWithIdleTimeout(reader);
      if (done) {
        checkText();
        break;
      }
      if (value) {
        scanned += value.byteLength;
        const text = dec.decode(value, { stream: true });
        buf += text;
        for (const data of lineBuf.feed(text)) {
          if (data === DONE) {
            streamEnded = true;
            checkText();
            break;
          }
          const ch = parseChunk(data);
          if (!ch) continue;
          if (ch.choices?.[0]?.finish_reason === "content_filter") {
            hit = true;
            break;
          }
        }
      }
      if (hit || streamEnded) break;
      if (scanned >= SCAN_WINDOW_BYTES) break;
    }
  } catch (e) {
    void r2.cancel().catch(() => {});
    throw e;
  } finally {
    // 注意：tee 分支的 cancel 在源流未关闭时可能永不 resolve（undici 行为），
    // 这里 fire-and-forget，绝不能让检测结果等 cancel。
    void reader.cancel().catch(() => {});
  }
  return [hit, r2];
}

/** 取消不再需要消费的上游流（如审核命中后直接丢弃），尽快释放连接与额度。
 *  tee 分支的 cancel 可能永不 resolve，fire-and-forget，不阻塞调用方。 */
export async function discardBody(body: ReadableStream<Uint8Array> | null): Promise<void> {
  if (!body) return;
  void body.cancel().catch(() => {});
}

/** 迭代上游 SSE 流，逐条 yield 解析后的 ChatChunk（跳过 [DONE] 与坏行）。
 *  上游保证流式，所以这里只处理 SSE。
 *  以 [DONE] 帧为流结束信号：SSE 长连接可能 [DONE] 后不关闭连接，
 *  必须显式识别 DONE 并取消上游 body，否则依赖 EOF 会永久挂起。 */
export async function* iterateChunks(body: ReadableStream<Uint8Array> | null): AsyncGenerator<ChatChunk> {
  if (!body) throw new IncompleteStreamError("upstream response has no body");
  const reader = body.getReader();
  const dec = new TextDecoder();
  const lineBuf = new SseLineBuffer();
  let ended = false;
  let parsed = 0;
  const consume = function* (items: string[]): Generator<ChatChunk> {
    for (const data of items) {
      if (data === DONE) {
        ended = true;
        break;
      }
      const ch = parseChunk(data);
      if (ch) {
        parsed++;
        yield ch;
      }
    }
  };
  try {
    for (;;) {
      const { value: raw, done } = await readWithIdleTimeout(reader);
      if (done) break;
      if (raw) yield* consume(lineBuf.feed(dec.decode(raw, { stream: true })));
      if (ended) break;
    }
    if (!ended) {
      yield* consume(lineBuf.feed(dec.decode()));
      if (!ended) yield* consume(lineBuf.tail());
    }
    if (!ended) throw new IncompleteStreamError("upstream stream ended before [DONE]");
    if (parsed === 0) throw new IncompleteStreamError("upstream stream contained no valid chunks");
  } finally {
    void reader.cancel().catch(() => {});
  }
}

export class IncompleteStreamError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IncompleteStreamError";
  }
}

export class StreamIdleTimeoutError extends Error {
  constructor() {
    super(`upstream stream idle for more than ${config.streamIdleTimeoutMs}ms`);
    this.name = "StreamIdleTimeoutError";
  }
}

async function readWithIdleTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<{ done: boolean; value?: Uint8Array }> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new StreamIdleTimeoutError()), config.streamIdleTimeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
