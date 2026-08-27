import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { acquireAndForward, detectModeration, iterateChunks, discardBody } from "./relay";
import { KeyPool } from "./pool";
import { sseFrame, chunk, streamOf, sseResponse, chatStreamText } from "./testutils";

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
});

describe("iterateChunks", () => {
  it("解析 SSE 为 chunk，跳过 [DONE] 与坏行", async () => {
    const text =
      sseFrame(chunk("c1", { content: "a" })) +
      "data: not-json\n\n" +
      "data: [DONE]\n\n" +
      sseFrame({ id: "c2", choices: [{ index: 0, delta: { content: "b" }, finish_reason: null }] });
    const ids: string[] = [];
    for await (const c of iterateChunks(streamOf(text))) ids.push(c.id);
    assert.deepEqual(ids, ["c1", "c2"]);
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