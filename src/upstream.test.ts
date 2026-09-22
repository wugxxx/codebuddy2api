import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { forwardChat, readError, refreshModels } from "./upstream";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("upstream helpers", () => {
  it("并发模型刷新共享一次上游请求", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      await new Promise((resolve) => setTimeout(resolve, 10));
      return new Response(JSON.stringify({ data: { models: [{ id: "model-a", name: "A" }] } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    const [a, b, c] = await Promise.all([
      refreshModels(["key"]),
      refreshModels(["key"]),
      refreshModels(["key"]),
    ]);
    assert.equal(calls, 1);
    assert.equal(a[0].id, "model-a");
    assert.deepEqual(a, b);
    assert.deepEqual(b, c);
  });

  it("错误响应只保留有限诊断文本", async () => {
    const text = await readError(new Response("x".repeat(100_000)));
    assert.equal(text.length, 500);
  });

  it("拿到响应头后客户端取消仍会中止上游 body", async () => {
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      let controller: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          controller = c;
        },
      });
      init?.signal?.addEventListener("abort", () => controller.error(new Error("client aborted")), { once: true });
      return new Response(body, { status: 200 });
    }) as typeof fetch;
    const client = new AbortController();
    const result = await forwardChat({ model: "m", messages: [] }, "key", client);
    const pending = result.body!.getReader().read();
    client.abort();
    await assert.rejects(pending, /client aborted/);
  });
});
