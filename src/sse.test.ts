import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  SseLineBuffer,
  parseChunk,
  encodeChunk,
  DONE_FRAME,
  aggregateChunks,
  estimateChunkBytes,
  backpressuredTransform,
  AggregateTooLargeError,
  MAX_AGGREGATE_BYTES,
} from "./sse";
import { chunk } from "./testutils";

describe("SseLineBuffer", () => {
  it("跨多次 feed 切分 data 行，跳过 event/空行，处理 CRLF", () => {
    const buf = new SseLineBuffer();
    assert.deepEqual(buf.feed("event: x\ndata: {\"a\":1}\ndata: "), ['{"a":1}']);
    assert.deepEqual(buf.feed('{"b":2}\r\n\nignored line\ndata: [DONE]\n'), ['{"b":2}', "[DONE]"]);
    assert.deepEqual(buf.tail(), []);
  });

  it("未终止的行停留在缓冲，补齐换行后才取出", () => {
    const buf = new SseLineBuffer();
    assert.deepEqual(buf.feed('data: {"y":2}'), []);
    assert.deepEqual(buf.feed('\ndata: [DONE]\n'), ['{"y":2}', "[DONE]"]);
  });

  it("tail 提取 EOF 前没有换行的最后一行", () => {
    const buf = new SseLineBuffer();
    assert.deepEqual(buf.feed("data: [DONE]"), []);
    assert.deepEqual(buf.tail(), ["[DONE]"]);
  });
});

describe("parseChunk / encodeChunk", () => {
  it("[DONE] 与坏 JSON 返回 null", () => {
    assert.equal(parseChunk("[DONE]"), null);
    assert.equal(parseChunk("not json"), null);
  });

  it("合法 JSON 解析为 chunk", () => {
    const c = parseChunk('{"id":"a","choices":[]}');
    assert.equal(c?.id, "a");
  });

  it("encodeChunk 输出 data: 帧", () => {
    assert.equal(encodeChunk({ a: 1 }), 'data: {"a":1}\n\n');
  });

  it("DONE_FRAME 固定格式", () => {
    assert.equal(DONE_FRAME, "data: [DONE]\n\n");
  });
});

describe("aggregateChunks", () => {
  it("合并 content/reasoning/tool_calls/usage/finish_reason", () => {
    const agg = aggregateChunks([
      chunk("c1", { role: "assistant" }),
      chunk("c2", { reasoning_content: "think" }),
      chunk("c3", { content: "Hello" }),
      chunk("c4", { content: " world" }),
      chunk("c5", {}, { finish: "tool_calls" }),
      chunk("c6", {}, { usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }),
      chunk("t0", { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "f", arguments: "{\"a\":" } }] }),
      chunk("t1", { tool_calls: [{ index: 0, function: { arguments: "1}" } }] }),
      chunk("t2", { tool_calls: [{ index: 1, id: "call_2", type: "function", function: { name: "g", arguments: "{}" } }] }),
    ]) as {
      choices: Array<{ message: Record<string, unknown>; finish_reason: string | null }>;
      usage: Record<string, number>;
    } | null;
    assert.ok(agg);
    const msg = agg!.choices[0].message as Record<string, unknown>;
    assert.equal(msg.role, "assistant");
    assert.equal(msg.content, "Hello world");
    assert.equal(msg.reasoning_content, "think");
    const tcs = msg.tool_calls as Array<Record<string, unknown>>;
    assert.equal(tcs.length, 2);
    assert.equal(tcs[0].id, "call_1");
    assert.deepEqual((tcs[0].function as Record<string, unknown>).arguments, '{"a":1}');
    assert.equal(tcs[1].id, "call_2");
    assert.equal(agg!.choices[0].finish_reason, "tool_calls");
    assert.deepEqual(agg!.usage, { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 });
  });

  it("空数组返回 null", () => {
    assert.equal(aggregateChunks([]), null);
  });
});

describe("estimateChunkBytes / 上限", () => {
  it("估算 delta 文本与工具参数字节", () => {
    assert.equal(estimateChunkBytes(chunk("a", { content: "12345", reasoning_content: "678" })), 8);
    assert.equal(
      estimateChunkBytes(chunk("b", { tool_calls: [{ index: 0, function: { name: "abc", arguments: "{}" } }] })),
      5,
    );
    assert.equal(estimateChunkBytes(chunk("c", {})), 0);
    assert.equal(estimateChunkBytes(chunk("d", { content: "中文" })), 6);
  });

  it("AggregateTooLargeError 常量与错误类型", () => {
    assert.ok(MAX_AGGREGATE_BYTES > 0);
    const e = new AggregateTooLargeError();
    assert.equal(e.name, "AggregateTooLargeError");
    assert.match(e.message, /too large/);
    assert.ok(e instanceof Error);
  });
});

describe("backpressuredTransform", () => {
  it("透传数据", async () => {
    const ts = backpressuredTransform();
    const writer = ts.writable.getWriter();
    const enc = new TextEncoder();
    await writer.write(enc.encode("ab"));
    await writer.write(enc.encode("cd"));
    await writer.close();
    const reader = ts.readable.getReader();
    const out: string[] = [];
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      out.push(new TextDecoder().decode(value));
    }
    assert.equal(out.join(""), "abcd");
  });
});
