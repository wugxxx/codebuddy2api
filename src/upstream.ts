import { config, log } from "./config";
import type { ModelInfo } from "./models";

const UPSTREAM_PATH = "/v2/chat/completions";
const CONFIG_PATH = "/v3/config";

export interface UpstreamResult {
  ok: boolean;
  status: number;
  body: ReadableStream<Uint8Array> | null;
  headers: Headers;
}

/** 鉴权 + CLI 指纹头（实测：模型目录接口只有在带完整指纹头时才下发 models 数组） */
export function fingerprintHeaders(key: string): Headers {
  const h = new Headers();
  h.set("X-API-Key", key);
  h.set("Authorization", `Bearer ${key}`);
  h.set("x-codebuddy-request", "1");
  h.set("X-Product", "SaaS");
  h.set("X-IDE-Type", "CLI");
  h.set("X-IDE-Name", "CLI");
  h.set("X-IDE-Version", "2.109.2");
  h.set("User-Agent", "CLI/2.109.2 CodeBuddy/2.109.2");
  h.set("X-User-Id", "anonymous_" + key.slice(-8));
  return h;
}

function buildHeaders(key: string): Headers {
  const h = fingerprintHeaders(key);
  h.set("Content-Type", "application/json");
  h.set("Accept", "text/event-stream");
  return h;
}

/** 转发 chat/completions 请求。强制 stream:true（上游不支持非流式）。
 *  返回原始 fetch Response，调用方负责消费 body。
 *  传入的外部 AbortController 在请求阶段超时（UPSTREAM_TIMEOUT_MS）与客户端中止时都会触发；
 *  fetch 拿到响应头后超时计时器即清除，此后仅外部 controller 可中断 body 流。 */
export async function forwardChat(
  body: Record<string, unknown>,
  key: string,
  externalCtrl?: AbortController,
): Promise<UpstreamResult> {
  const url = config.endpoint + UPSTREAM_PATH;
  // 上游强制流式，这里覆盖
  const payload = { ...body, stream: true };

  const timeoutCtrl = new AbortController();
  const signal = externalCtrl
    ? AbortSignal.any([externalCtrl.signal, timeoutCtrl.signal])
    : timeoutCtrl.signal;
  const t = setTimeout(() => timeoutCtrl.abort(new Error("upstream request timeout")), config.upstreamTimeoutMs);
  try {
    if (signal.aborted) {
      return { ok: false, status: 0, body: null, headers: new Headers() };
    }
    const resp = await fetch(url, {
      method: "POST",
      headers: buildHeaders(key),
      body: JSON.stringify(payload),
      signal,
    });
    return {
      ok: resp.ok,
      status: resp.status,
      body: resp.body,
      headers: resp.headers,
    };
  } catch (e) {
    log(signal.aborted ? "debug" : "error", "上游请求异常", { msg: (e as Error).message });
    return { ok: false, status: 0, body: null, headers: new Headers() };
  } finally {
    clearTimeout(t);
  }
}

/** 读取上游错误响应体（非 SSE 时用于诊断） */
export async function readError(resp: { body: ReadableStream<Uint8Array> | null }): Promise<string> {
  if (!resp.body) return "";
  const maxBytes = 16 * 1024;
  const reader = resp.body.getReader();
  const dec = new TextDecoder();
  let out = "";
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      const remaining = maxBytes - bytes;
      if (remaining <= 0) break;
      const part = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      bytes += part.byteLength;
      out += dec.decode(part, { stream: true });
      if (bytes >= maxBytes) break;
    }
    out += dec.decode();
  } catch (e) {
    log("debug", "读取上游错误响应失败", { msg: (e as Error).message });
  } finally {
    void reader.cancel().catch(() => {});
  }
  return out.slice(0, 500);
}

/** 动态拉取模型目录（GET /v3/config，必须带完整指纹头）。
 *  成功返回 ModelInfo[]；失败返回 null。 */
export async function fetchModelCatalog(key: string): Promise<ModelInfo[] | null> {
  const h = fingerprintHeaders(key);
  h.set("Accept", "application/json");
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 15_000);
  try {
    const resp = await fetch(config.endpoint + CONFIG_PATH, { method: "GET", headers: h, signal: ctrl.signal });
    if (!resp.ok) {
      log("warn", `拉取模型目录失败 HTTP ${resp.status}（无静态兜底，列表将为空）`);
      return null;
    }
    const json = (await resp.json()) as { data?: { models?: unknown[] } | null } | null;
    const arr = json?.data?.models;
    if (!Array.isArray(arr)) return null;
    const models: ModelInfo[] = arr
      .map((m): ModelInfo | null => {
        const x = m as Record<string, unknown>;
        if (typeof x.id !== "string") return null;
        return {
          id: x.id,
          name: (x.name as string) ?? x.id,
          credits: typeof x.credits === "string" ? String(x.credits).replace(/\s*credits$/, "") : "—",
          context: Number(x.maxInputTokens ?? x.maxAllowedSize ?? 0) || 0,
          reasoning: Boolean(x.onlyReasoning ?? x.supportsReasoning),
          multimodal: Boolean(x.supportsImages),
        };
      })
      .filter((m): m is ModelInfo => m !== null);
    return models;
  } catch (e) {
    log("warn", "拉取模型目录异常", { msg: (e as Error).message });
    return null;
  } finally {
    clearTimeout(t);
  }
}

// ── 模型目录缓存：60s TTL，避免每次 /v1/models 都打上游 ──
const MODEL_TTL_MS = 60_000;
let cachedModels: ModelInfo[] = [];
let cachedAt = 0;
let lastAttemptAt = 0;
let refreshInFlight: Promise<ModelInfo[]> | null = null;
const MODEL_RETRY_BACKOFF_MS = 10_000;

export function getCachedModels(): ModelInfo[] {
  return cachedModels;
}

/** 超过 TTL 则重新拉取；拉取失败不清空已有缓存（"没有就是没有"仅在首次/彻底失败时为空）。
 *  依次尝试池中的 key，取第一个能成功返回目录的。 */
export async function refreshModels(keys: string[]): Promise<ModelInfo[]> {
  const now = Date.now();
  if (cachedAt > 0 && now - cachedAt < MODEL_TTL_MS) return cachedModels;
  if (refreshInFlight) return refreshInFlight;
  if (lastAttemptAt > 0 && now - lastAttemptAt < MODEL_RETRY_BACKOFF_MS) return cachedModels;

  refreshInFlight = (async () => {
    lastAttemptAt = Date.now();
    for (const key of keys) {
      const list = await fetchModelCatalog(key);
      if (list !== null) {
        cachedModels = list;
        cachedAt = Date.now();
        log("info", `模型目录已同步：${list.length} 个`);
        return cachedModels;
      }
    }
    if (cachedAt === 0) log("warn", "模型目录为空（所有 key 均未返回）");
    return cachedModels;
  })();

  try {
    return await refreshInFlight;
  } finally {
    refreshInFlight = null;
  }
}
