import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { chatRoute } from "./chat";
import { messagesRoute } from "./messages";
import { responsesRoute } from "./responses";
import { KeyPool } from "../pool";
import { sseResponse, sseFrame, chunk, splitFrames, parseDataLine, chatStreamText } from "../testutils";

const enc = new TextEncoder();
const origFetch = globalThis.fetch;

interface Capture {
  calls: number;
  body: Record<string, unknown> | null;
}

function mockUpstream(handler: (capture: Capture) => Response | Promise<Response>) {
  const capture: Capture = { calls: 0, body: null };
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    capture.calls++;
    capture.body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    return handler(capture);
  }) as typeof fetch;
  return capture;
}

const BASIC_CHAT = {
  model: "m",
  messages: [{ role: "user", content: "hi" }],
};

describe("POST /v1/chat/completions", () => {
  beforeEach(() => {
    globalThis.fetch = origFetch;
  });
  afterEach(() => {
    globalThis.fetch = origFetch;
  });

  it("非流式：聚合为 chat.completion，上游 body 强制 stream:true", async () => {
    const pool = new KeyPool(["ck_route_a"]);
    const capture = mockUpstream(() => sseResponse([chatStreamText("Hello world", { reasoning: "think", usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } })], 200));
    const res = await chatRoute(pool).request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(BASIC_CHAT), // 无 stream → 非流式
    });
    assert.equal(res.status, 200);
    assert.equal(capture.body?.stream, true);
    assert.equal(capture.calls, 1);
    const json = (await res.json()) as {
      object: string;
      choices: Array<{ message: Record<string, unknown>; finish_reason: string }>;
      usage: Record<string, number>;
    };
    assert.equal(json.object, "chat.completion");
    assert.equal(json.choices[0].message.content, "Hello world");
    assert.equal(json.choices[0].message.reasoning_content, "think");
    assert.deepEqual(json.usage, { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 });
    assert.equal(pool.states[0].inflight, 0);
  });

  it("流式：逐帧透传且以 [DONE] 收尾", async () => {
    const pool = new KeyPool(["ck_route_a"]);
    mockUpstream(() => sseResponse([chatStreamText("Hello")], 200));
    const res = await chatRoute(pool).request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...BASIC_CHAT, stream: true }),
    });
    assert.equal(res.status, 200);
    const text = await res.text();
    const frames = splitFrames(text);
    assert.equal(frames[frames.length - 1], "data: [DONE]");
    const first = parseDataLine(frames[0]);
    assert.equal((first.data as { object: string }).object, "chat.completion.chunk");
  });

  it("审核命中：400 content_filter，且 key 额度已释放", async () => {
    const pool = new KeyPool(["ck_route_a"]);
    mockUpstream(() =>
      sseResponse([sseFrame(chunk("x", { content: "系统检测到您当前输入的信息存在敏感内容" })), "data: [DONE]\n\n"], 200),
    );
    const res = await chatRoute(pool).request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(BASIC_CHAT),
    });
    assert.equal(res.status, 400);
    const json = (await res.json()) as { error: { type: string } };
    assert.equal(json.error.type, "content_filter");
    assert.equal(pool.states[0].inflight, 0);
  });

  it("上游 500：failover 后返回通用错误，不泄露上游响应体", async () => {
    const pool = new KeyPool(["ck_route_a", "ck_route_b"]);
    mockUpstream(() => new Response("boom-internal-detail", { status: 500 }));
    const res = await chatRoute(pool).request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(BASIC_CHAT),
    });
    assert.equal(res.status, 500);
    const text = await res.text();
    assert.ok(!text.includes("boom-internal-detail"), "不应泄露上游响应体");
    assert.ok(text.includes("HTTP 500"));
    assert.equal(pool.states[0].inflight, 0);
    assert.equal(pool.states[1].inflight, 0);
  });

  it("非法 JSON → 400", async () => {
    const pool = new KeyPool(["ck_route_a"]);
    const res = await chatRoute(pool).request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "not json",
    });
    assert.equal(res.status, 400);
  });

  it("合法 JSON 但顶层不是对象 → 400", async () => {
    const pool = new KeyPool(["ck_route_a"]);
    const res = await chatRoute(pool).request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "null",
    });
    assert.equal(res.status, 400);
  });

  it("上游空 200 流不会被伪装成非流式成功", async () => {
    const pool = new KeyPool(["ck_route_a"]);
    mockUpstream(() => new Response("", { status: 200 }));
    const res = await chatRoute(pool).request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(BASIC_CHAT),
    });
    assert.equal(res.status, 502);
  });
});

describe("POST /v1/messages", () => {
  afterEach(() => {
    globalThis.fetch = origFetch;
  });

  it("缺少 max_tokens / model → 400（Anthropic 协议必填）", async () => {
    const pool = new KeyPool(["ck_route_a"]);
    const res1 = await messagesRoute(pool).request("/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(res1.status, 400);
    const j1 = (await res1.json()) as { type: string; error: { type: string } };
    assert.equal(j1.type, "error");
    assert.equal(j1.error.type, "invalid_request_error");

    const res2 = await messagesRoute(pool).request("/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ max_tokens: 10, messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(res2.status, 400);
  });

  it("非流式：请求双向转换 + 响应聚合（thinking/text/tool_use）", async () => {
    const pool = new KeyPool(["ck_route_a"]);
    const capture = mockUpstream(() =>
      sseResponse(
        [
          chatStreamText("答案", {
            reasoning: "推演",
            toolCalls: [{ index: 0, id: "call_1", name: "f", args: "{\"x\":1}" }],
            finish: "tool_calls",
          }),
        ],
        200,
      ),
    );
    const res = await messagesRoute(pool).request("/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "m",
        max_tokens: 10,
        system: "rules",
        messages: [{ role: "user", content: "hi" }],
        tools: [{ name: "f", description: "d", input_schema: { type: "object" } }],
      }),
    });
    assert.equal(res.status, 200);
    const body = capture.body!;
    assert.equal(body.stream, true);
    const msgs = body.messages as Array<Record<string, unknown>>;
    assert.equal(msgs[0].role, "system");
    assert.equal(msgs[0].content, "rules");
    assert.deepEqual(body.tools, [{ type: "function", function: { name: "f", description: "d", parameters: { type: "object" } } }]);

    const json = (await res.json()) as {
      type: string;
      content: Array<Record<string, unknown>>;
      stop_reason: string;
      usage: Record<string, number>;
    };
    assert.equal(json.type, "message");
    const types = json.content.map((b) => b.type);
    assert.deepEqual(types, ["thinking", "text", "tool_use"]);
    assert.equal(json.stop_reason, "tool_use");
    assert.equal(pool.states[0].inflight, 0);
  });

  it("流式：message_start → thinking/text delta → message_stop", async () => {
    const pool = new KeyPool(["ck_route_a"]);
    mockUpstream(() =>
      sseResponse([chatStreamText("答案", { reasoning: "推演", usage: { prompt_tokens: 1, completion_tokens: 2 } })], 200),
    );
    const res = await messagesRoute(pool).request("/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m", max_tokens: 10, messages: [{ role: "user", content: "hi" }], stream: true }),
    });
    const text = await res.text();
    assert.ok(text.includes("event: message_start"));
    assert.ok(text.includes('"type":"thinking_delta"'));
    assert.ok(text.includes('"type":"text_delta"'));
    assert.ok(text.includes("event: message_stop"));
  });

  it("审核命中返回 Anthropic 形状错误", async () => {
    const pool = new KeyPool(["ck_route_a"]);
    mockUpstream(() =>
      sseResponse([sseFrame(chunk("x", { content: "系统检测到您当前输入的信息存在敏感内容" })), "data: [DONE]\n\n"], 200),
    );
    const res = await messagesRoute(pool).request("/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m", max_tokens: 10, messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(res.status, 400);
    const json = (await res.json()) as { type: string; error: { type: string } };
    assert.equal(json.type, "error");
    assert.equal(json.error.type, "api_error");
  });
});

describe("POST /v1/responses", () => {
  afterEach(() => {
    globalThis.fetch = origFetch;
  });

  it("非流式：input 转换 + 聚合 response 对象", async () => {
    const pool = new KeyPool(["ck_route_a"]);
    const capture = mockUpstream(() =>
      sseResponse([chatStreamText("你好", { usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } })], 200),
    );
    const res = await responsesRoute(pool).request("/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "m",
        instructions: "be terse",
        input: "hi",
        max_output_tokens: 10,
        stream: false,
      }),
    });
    assert.equal(res.status, 200);
    const upstream = capture.body!;
    assert.equal(upstream.stream, true);
    assert.deepEqual(upstream.stream_options, { include_usage: true });
    assert.equal((upstream.messages as Array<Record<string, unknown>>)[1].content, "hi");
    assert.equal(upstream.max_tokens, 10);

    const json = (await res.json()) as {
      object: string;
      status: string;
      output: Array<{ type: string; content: Array<{ text: string }> }>;
      usage: Record<string, unknown>;
    };
    assert.equal(json.object, "response");
    assert.equal(json.status, "completed");
    assert.equal(json.output[0].content[0].text, "你好");
    assert.equal(json.usage.output_tokens, 2);
    assert.equal(pool.states[0].inflight, 0);
  });

  it("流式：response.created → response.completed", async () => {
    const pool = new KeyPool(["ck_route_a"]);
    mockUpstream(() => sseResponse([chatStreamText("hi")], 200));
    const res = await responsesRoute(pool).request("/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m", input: "hi", stream: true }),
    });
    const text = await res.text();
    assert.ok(text.includes('"type":"response.created"'));
    assert.ok(text.includes('"type":"response.completed"'));
    assert.ok(text.includes('"status":"completed"'));
  });

  it("流中中断：输出 response.failed + error", async () => {
    const pool = new KeyPool(["ck_route_a"]);
    const failing = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode(sseFrame(chunk("partial", { content: "部".repeat(5000) }))));
        setTimeout(() => c.error(new Error("mid-stream broken")), 20);
      },
    });
    globalThis.fetch = (async () => new Response(failing, { status: 200 })) as typeof fetch;
    const res = await responsesRoute(pool).request("/v1/responses", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m", input: "hi", stream: true }),
    });
    const text = await res.text();
    assert.match(text, /"type":"response.failed"/);
    assert.ok(text.includes('"status":"failed"'));
    assert.ok(text.includes('"code":"upstream_error"'));
    assert.ok(text.includes('"message":"upstream stream interrupted"'));
  });
});
