import { config, log } from "./config";

const UPSTREAM_PATH = "/v2/chat/completions";

export interface UpstreamResult {
  ok: boolean;
  status: number;
  body: ReadableStream<Uint8Array> | null;
  headers: Headers;
}

function buildHeaders(key: string): Headers {
  const h = new Headers();
  h.set("Content-Type", "application/json");
  h.set("Accept", "text/event-stream");
  // 鉴权：X-API-Key 与 Authorization 同一个 key（实测两者同值）
  h.set("X-API-Key", key);
  h.set("Authorization", `Bearer ${key}`);
  // 指纹头（实测最小头即可通过，但补全更稳妥，防反作弊）
  h.set("x-codebuddy-request", "1");
  h.set("X-Product", "SaaS");
  h.set("X-IDE-Type", "CLI");
  h.set("X-IDE-Name", "CLI");
  h.set("X-IDE-Version", "2.109.2");
  h.set("User-Agent", "CLI/2.109.2 CodeBuddy/2.109.2");
  h.set("X-User-Id", "anonymous_" + key.slice(-8));
  return h;
}

/** 转发 chat/completions 请求。强制 stream:true（上游不支持非流式）。
 *  返回原始 fetch Response，调用方负责消费 body。 */
export async function forwardChat(body: Record<string, unknown>, key: string): Promise<UpstreamResult> {
  const url = config.endpoint + UPSTREAM_PATH;
  // 上游强制流式，这里覆盖
  const payload = { ...body, stream: true };

  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 5 * 60_000); // 上游推理可能较慢
  try {
    const resp = await fetch(url, {
      method: "POST",
      headers: buildHeaders(key),
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    });
    return {
      ok: resp.ok,
      status: resp.status,
      body: resp.body,
      headers: resp.headers,
    };
  } catch (e) {
    log("error", "上游请求异常", { msg: (e as Error).message });
    return { ok: false, status: 0, body: null, headers: new Headers() };
  } finally {
    clearTimeout(t);
  }
}

/** 读取上游错误响应体（非 SSE 时用于诊断） */
export async function readError(resp: { body: ReadableStream<Uint8Array> | null }): Promise<string> {
  if (!resp.body) return "";
  const dec = new TextDecoder();
  let out = "";
  for await (const chunk of resp.body) out += dec.decode(chunk, { stream: true });
  return out.slice(0, 500);
}
