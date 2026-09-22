import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { acquireAndForward, detectModeration, iterateChunks, discardBody } from "./relay";
import { KeyPool } from "./pool";
import { sseFrame, chunk, streamOf, sseResponse, chatStreamText } from "./testutils";
import { config } from "./config";

const enc = new TextEncoder();
const origFetch = globalThis.fetch;

function streamOfParts(parts: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(c) {
      for (const p of parts) c.enqueue(enc.encode(p));
      c.close();
    },
  });
}

/** 模拟上游 SSE keep-alive：推入数据后【不关闭连接】，流结束只能靠 [DONE] 帧识别 */
function hangStream(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(c) {
      c.enqueue(enc.encode(text));
    },
  });
}

/** 带超时的断言，防止回归把测试本身挂死（定时器保持 ref，挂起时表现为 fail） */
async function withTimeout<T>(p: Promise<T>, ms = 2000, label = "operation"): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<T>((_, rej) => {
        timer = setTimeout(() => rej(new Error(`${label} hung (>${ms}ms)`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

describe("detectModeration", () => {
  it("拦截文案拆在多个 chunk 内且流在窗口内结束 → 命中", async () => {
    const text =
      sseFrame(chunk("a", { content: "系统检测到您当前输入的信息" })) +
      sseFrame(chunk("b", { content: "存在敏感内容，请调整或重新描述您的请求" })) +
      "data: [DONE]\n\n";
    const [hit] = await detectModeration(streamOfParts([text.slice(0, 40), text.slice(40)]));
    assert.equal(hit, true);
  });

  it("finish_reason=content_filter 立即命中", async () => {
    const text = sseFrame(chunk("a", {}, { finish: "content_filter" })) + "data: [DONE]\n\n";
    const [hit] = await detectModeration(streamOfParts([text.slice(0, 20), text.slice(20)]));
    assert.equal(hit, true);
  });

  it("超过扫描窗口的正常长回复不误判", async () => {
    const long = "这是一段完全正常的模型回复内容。".repeat(400); // > 4KB
    const text = sseFrame(chunk("a", { content: long })) + "data: [DONE]\n\n";
    const [hit, r2] = await detectModeration(streamOfParts([text.slice(0, 1024), text.slice(1024)]));
    assert.equal(hit, false);
    // r2 仍可从头消费
    const reader = r2.getReader();
    const { value } = await reader.read();
    assert.ok(value && value.byteLength > 0);
    await discardBody(r2);
  });

  it("窗口内结束且含特征短语（含短正常拒绝语）→ 命中（启发式文档化行为）", async () => {
    const text = sseFrame(chunk("a", { content: "抱歉，我无法回答该问题。" })) + "data: [DONE]\n\n";
    const [hit] = await detectModeration(streamOf(text));
    assert.equal(hit, true);
  });

  it("无特征正常短回复不命中", async () => {
    const text = sseFrame(chunk("a", { content: "一切正常。" })) + "data: [DONE]\n\n";
    const [hit] = await detectModeration(streamOf(text));
    assert.equal(hit, false);
  });

  it("[DONE] 后连接保持（keep-alive 不关）也不挂死", async () => {
    const text = sseFrame(chunk("a", { content: "系统检测到您当前输入的信息存在敏感内容" })) + "data: [DONE]\n\n";
    const [hit, r2] = await withTimeout(detectModeration(hangStream(text)), 2000, "detectModeration");
    assert.equal(hit, true);
    // r2 仍可从头消费
    const reader = r2.getReader();
    const { value } = await reader.read();
    assert.ok(value && value.byteLength > 0);
    await discardBody(r2);
  });
});

describe("iterateChunks", () => {
  it("解析 SSE 为 chunk，跳过坏行，[DONE] 结束", async () => {
    const text =
      sseFrame(chunk("c1", { content: "a" })) +
      "data: not-json\n\n" +
      sseFrame({ id: "c2", choices: [{ index: 0, delta: { content: "b" }, finish_reason: null }] }) +
      "data: [DONE]\n\n";
    const ids: string[] = [];
    for await (const c of iterateChunks(streamOf(text))) ids.push(c.id);
    assert.deepEqual(ids, ["c1", "c2"]);
  });

  it("EOF 前没有 [DONE] 时拒绝把截断流当成功", async () => {
    const text = sseFrame(chunk("c1", { content: "partial" }));
    await assert.rejects(async () => {
      for await (const _ of iterateChunks(streamOf(text))) {
        // consume
      }
    }, /before \[DONE\]/);
  });

  it("只有 [DONE]、没有合法 chunk 时视为无效流", async () => {
    await assert.rejects(async () => {
      for await (const _ of iterateChunks(streamOf("data: [DONE]"))) {
        // consume
      }
    }, /no valid chunks/);
  });

  it("流空闲超时后失败", async () => {
    const previous = config.streamIdleTimeoutMs;
    config.streamIdleTimeoutMs = 10;
    try {
      await assert.rejects(async () => {
        for await (const _ of iterateChunks(hangStream(""))) {
          // consume
        }
      }, /idle/);
    } finally {
      config.streamIdleTimeoutMs = previous;
    }
  });

  it("[DONE] 后连接保持也能正常结束（不依赖 EOF）", async () => {
    const text =
      sseFrame(chunk("c1", { content: "走" })) +
      sseFrame(chunk("c2", { content: "起" })) +
      "data: [DONE]\n\n";
    const out: string[] = [];
    await withTimeout(
      (async () => {
        for await (const c of iterateChunks(hangStream(text))) {
          out.push(c.choices?.[0]?.delta?.content ?? "");
        }
      })(),
      2000,
      "iterateChunks",
    );
    assert.deepEqual(out, ["走", "起"]);
  });
});

describe("acquireAndForward", () => {
  let calls: Array<{ url: string; init: RequestInit }> = [];

  beforeEach(() => {
    calls = [];
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      calls.push({ url: String(url), init: init ?? {} });
      return pendingResponse!;
    }) as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    pendingResponse = null;
  });

  let pendingResponse: Response | null = null;
  const respond = (r: Response) => {
    pendingResponse = r;
  };

  it("成功：不释放 key 额度（由路由消费后释放），经检测后仍可迭代", async () => {
    const pool = new KeyPool(["ck_a"]);
    respond(sseResponse([sseFrame({ ...chunk("ch1", { content: "hi" }) }), "data: [DONE]\n\n"], 200));
    const { acquired, error } = await acquireAndForward(
      { model: "m", messages: [{ role: "user", content: "hi" }] },
      pool,
      undefined,
    );
    assert.equal(error, null);
    assert.ok(acquired);
    assert.equal(acquired!.moderation, false);
    // 槽位仍被占用（流式期间）
    assert.equal(pool.states[0].inflight, 1);
    // 消费流后释放
    const texts: string[] = [];
    for await (const c of iterateChunks(acquired!.result.body)) {
      texts.push(c.choices?.[0]?.delta?.content ?? "");
    }
    assert.deepEqual(texts, ["hi"]);
    pool.release(acquired!.state);
    assert.equal(pool.states[0].inflight, 0);
  });

  it("外部控制器已中止：不发起请求直接失败", async () => {
    const pool = new KeyPool(["ck_a"]);
    const ctrl = new AbortController();
    ctrl.abort();
    const { acquired } = await acquireAndForward({ model: "m", messages: [] }, pool, undefined, ctrl);
    assert.equal(acquired, null);
    assert.equal(calls.length, 0);
  });

  it("failover：429 后切到第二个 key 成功，首 key 进入冷却", async () => {
    const pool = new KeyPool(["ck_a", "ck_b"]);
    const ok = chatStreamText("world");
    const handler = (() => {
      let n = 0;
      return () => {
        n++;
        return n === 1 ? new Response("rate limited", { status: 429 }) : sseResponse([ok], 200);
      };
    })();
    globalThis.fetch = (async () => handler()) as typeof fetch;
    const { acquired, error } = await acquireAndForward({ model: "m", messages: [] }, pool, undefined);
    assert.equal(error, null);
    assert.equal(acquired!.state.id, pool.states[1].id);
    assert.ok(pool.states[0].cooldownUntil > Date.now());
    assert.equal(pool.states[1].inflight, 1); // 成功槽位未释放
    pool.release(acquired!.state);
  });

  it("全部失败：返回错误且槽位全部释放", async () => {
    const pool = new KeyPool(["ck_a", "ck_b"]);
    globalThis.fetch = (async () => new Response("boom", { status: 500 })) as typeof fetch;
    const { acquired, error } = await acquireAndForward({ model: "m", messages: [] }, pool, undefined);
    assert.equal(acquired, null);
    assert.equal(error!.status, 500);
    assert.equal(pool.states[0].inflight, 0);
    assert.equal(pool.states[1].inflight, 0);
    assert.ok(pool.states[0].cooldownUntil > Date.now());
  });

  it("风控类 400（code 11128）参与 failover，首 key 按限流冷却", async () => {
    const pool = new KeyPool(["ck_a", "ck_b"]);
    const antiAbuse = JSON.stringify({
      code: 11128,
      msg: "Illegal API invocation from an unapproved channel",
      displayMsg: { en: "The request was blocked by security policy. Please retry later" },
    });
    const ok = chatStreamText("fine");
    const handler = (() => {
      let n = 0;
      return () => {
        n++;
        return n === 1 ? new Response(antiAbuse, { status: 400 }) : sseResponse([ok], 200);
      };
    })();
    globalThis.fetch = (async () => handler()) as typeof fetch;
    const { acquired, error } = await acquireAndForward({ model: "m", messages: [] }, pool, undefined);
    assert.equal(error, null);
    assert.equal(acquired!.state.id, pool.states[1].id);
    assert.ok(pool.states[0].cooldownUntil > Date.now() + 50_000); // 风控按 429 语义冷却 60s
    pool.release(acquired!.state);
  });

  it("普通 400（model not found）不参与 failover，立即失败", async () => {
    const pool = new KeyPool(["ck_a", "ck_b"]);
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls++;
      return new Response('{"error":{"message":"model not found"}}', { status: 400 });
    }) as typeof fetch;
    const { acquired, error } = await acquireAndForward({ model: "m", messages: [] }, pool, undefined);
    assert.equal(acquired, null);
    assert.equal(error!.status, 400);
    assert.equal(fetchCalls, 1);
    assert.equal(pool.states[0].cooldownUntil, 0);
    assert.equal(pool.states[1].inflight, 0);
  });

  it("单次请求超时后切换到第二个 key", async () => {
    const previous = config.upstreamTimeoutMs;
    config.upstreamTimeoutMs = 10;
    const pool = new KeyPool(["ck_a", "ck_b"]);
    let fetchCalls = 0;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      fetchCalls++;
      if (fetchCalls === 1) {
        return await new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
        });
      }
      return sseResponse([chatStreamText("ok")], 200);
    }) as typeof fetch;
    try {
      const ctrl = new AbortController();
      const { acquired } = await acquireAndForward({ model: "m", messages: [] }, pool, undefined, ctrl);
      assert.equal(fetchCalls, 2);
      assert.equal(ctrl.signal.aborted, false);
      assert.equal(acquired?.state.id, pool.states[1].id);
      pool.release(acquired!.state);
    } finally {
      config.upstreamTimeoutMs = previous;
    }
  });

  it("审核命中：返回 moderation 标记，body 可被 discardBody 取消", async () => {
    const pool = new KeyPool(["ck_a"]);
    respond(sseResponse([sseFrame(chunk("a", { content: "系统检测到您当前输入的信息存在敏感内容" })), "data: [DONE]\n\n"], 200));
    const { acquired } = await acquireAndForward({ model: "m", messages: [] }, pool, undefined);
    assert.ok(acquired);
    assert.equal(acquired!.moderation, true);
    await discardBody(acquired!.result.body);
    pool.release(acquired!.state);
    assert.equal(pool.states[0].inflight, 0);
  });
});
