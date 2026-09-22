import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { responsesRequestToChat, ResponsesStreamConverter } from "./responses";
import { chunk } from "../testutils";

describe("responsesRequestToChat", () => {
  it("instructions + 字符串 input", () => {
    const chat = responsesRequestToChat({ instructions: "be terse", input: "hi" });
    const msgs = chat.messages as Array<Record<string, unknown>>;
    assert.deepEqual(msgs[0], { role: "system", content: "be terse" });
    assert.deepEqual(msgs[1], { role: "user", content: "hi" });
    assert.equal(chat.stream, true);
  });

  it("input 条目数组：message/developer/function_call/function_call_output", () => {
    const chat = responsesRequestToChat({
      instructions: "sys",
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "q1" }] },
        { type: "message", role: "developer", content: "rules" },
        { role: "assistant", content: "走起" },
        { type: "function_call", call_id: "fc1", name: "f", arguments: "{\"a\":1}" },
        { type: "function_call_output", call_id: "fc1", output: "42" },
        { type: "message", role: "user", content: "接着" },
      ],
    });
    const msgs = chat.messages as Array<Record<string, unknown>>;
    assert.equal(msgs.length, 6);
    assert.deepEqual(msgs[0], { role: "system", content: "sys" });
    assert.deepEqual(msgs[1], { role: "user", content: "q1" });
    assert.deepEqual(msgs[2], { role: "system", content: "rules" });
    const asst = msgs[3] as { role: string; content: string; tool_calls: Array<Record<string, unknown>> };
    assert.equal(asst.role, "assistant");
    assert.equal(asst.content, "走起");
    assert.equal(asst.tool_calls.length, 1);
    assert.equal(asst.tool_calls[0].id, "fc1");
    assert.equal((asst.tool_calls[0].function as Record<string, unknown>).name, "f");
    assert.deepEqual(msgs[4], { role: "tool", tool_call_id: "fc1", content: "42" });
  });

  it("tools 双形态 + 参数透传 + max_output_tokens → max_tokens", () => {
    const chat = responsesRequestToChat({
      model: "m",
      input: "hi",
      max_output_tokens: 50,
      temperature: 0.1,
      reasoning_effort: "xhigh",
      tools: [
        { type: "function", function: { name: "a", parameters: { type: "object" } } },
        { type: "function", name: "b", description: "d", parameters: {} },
        { type: "custom", name: "ignored" },
      ],
      tool_choice: "auto",
    });
    assert.equal(chat.model, "m");
    assert.equal(chat.max_tokens, 50);
    assert.equal(chat.temperature, 0.1);
    assert.equal(chat.reasoning_effort, "xhigh");
    assert.equal(chat.tool_choice, "auto");
    const tools = chat.tools as Array<Record<string, unknown>>;
    assert.equal(tools.length, 2);
    assert.deepEqual(tools[0], { type: "function", function: { name: "a", parameters: { type: "object" } } });
    assert.deepEqual(tools[1].function, { name: "b", description: "d", parameters: {} });
  });

  it("指定函数 tool_choice 转成 Chat Completions 形状", () => {
    const chat = responsesRequestToChat({
      input: "hi",
      tool_choice: { type: "function", name: "lookup" },
    });
    assert.deepEqual(chat.tool_choice, { type: "function", function: { name: "lookup" } });
  });

  it("input_image 转成 image_url 内容块", () => {
    const chat = responsesRequestToChat({
      input: [{ type: "message", role: "user", content: [
        { type: "input_image", image_url: "data:image/png;base64,AAAA" },
        { type: "input_text", text: "看图" },
      ] }],
    });
    const content = (chat.messages as Array<Record<string, unknown>>)[0].content as Array<Record<string, unknown>>;
    assert.equal(content[0].type, "image_url");
    assert.deepEqual(content[0].image_url, { url: "data:image/png;base64,AAAA" });
  });
});

describe("ResponsesStreamConverter", () => {
  function stripIds(v: unknown): unknown {
    if (Array.isArray(v)) return v.map(stripIds);
    if (v && typeof v === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        if (k !== "id") out[k] = stripIds(val);
      }
      return out;
    }
    return v;
  }

  function eventsFrom(text: string): string[] {
    const out: string[] = [];
    for (const frame of text.split("\n\n").filter((f) => f.trim())) {
      const m = frame.match(/^data: (.*)$/s);
      if (m) out.push(m[1]);
    }
    return out;
  }

  function lastData(text: string, type: string): Record<string, unknown> {
    const all = eventsFrom(text).map((d) => JSON.parse(d) as Record<string, unknown>);
    const found = all.filter((d) => d.type === type);
    assert.ok(found.length > 0, `no event ${type}`);
    return found[found.length - 1];
  }

  it("流式：created → output_text.delta → completed（含 usage）", () => {
    const conv = new ResponsesStreamConverter("m");
    const out1 = conv.feed(chunk("a", { content: "Hel" }));
    assert.match(out1, /"type":"response.created"/);
    assert.match(out1, /"type":"response.in_progress"/);
    assert.match(out1, /"type":"response.output_item.added"/);
    assert.match(out1, /"type":"response.content_part.added"/);
    assert.match(out1, /"type":"response.output_text.delta"/);
    assert.match(out1, /"delta":"Hel"/);
    const out2 = conv.feed(chunk("b", { content: "lo" }));
    assert.match(out2, /"delta":"lo"/);
    const fin = conv.finish();
    const completed = lastData(out1 + out2 + fin, "response.completed");
    assert.equal((completed.response as Record<string, unknown>).status, "completed");
    const output = (completed.response as Record<string, unknown>).output as Array<{ type: string; content: Array<{ text: string }> }>;
    assert.equal(output[0].type, "message");
    assert.equal(output[0].content[0].text, "Hello");
  });

  it("工具调用：fc 事件与 completed 输出", () => {
    const conv = new ResponsesStreamConverter("m");
    conv.feed(chunk("a", { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "f", arguments: "{\"x\":" } }] }));
    const out2 = conv.feed(chunk("b", { tool_calls: [{ index: 0, function: { arguments: "1}" } }] }));
    assert.match(out2, /"type":"response.function_call_arguments.delta"/);
    const fin = conv.finish();
    assert.match(fin, /"type":"response.function_call_arguments.done"/);
    const completed = lastData(fin, "response.completed");
    const output = (completed.response as Record<string, unknown>).output as Array<Record<string, unknown>>;
    assert.equal(output[0].type, "function_call");
    assert.equal(output[0].name, "f");
    assert.equal(output[0].arguments, '{"x":1}');
  });

  it("工具先于文本时 output_index 仍唯一且顺序稳定", () => {
    const conv = new ResponsesStreamConverter("m");
    const first = conv.feed(chunk("a", { tool_calls: [{ index: 0, id: "c1", function: { name: "f", arguments: "{}" } }] }));
    const second = conv.feed(chunk("b", { content: "after" }));
    const events = eventsFrom(first + second + conv.finish()).map((d) => JSON.parse(d) as Record<string, unknown>);
    const added = events.filter((event) => event.type === "response.output_item.added");
    assert.deepEqual(added.map((event) => event.output_index), [0, 1]);
    const completed = events.find((event) => event.type === "response.completed")!;
    const output = (completed.response as Record<string, unknown>).output as Array<Record<string, unknown>>;
    assert.deepEqual(output.map((item) => item.type), ["function_call", "message"]);
  });

  it("reasoning_content 转成 reasoning summary 事件与输出项", () => {
    const conv = new ResponsesStreamConverter("m");
    const streamed = conv.feed(chunk("a", { reasoning_content: "推理" })) + conv.finish();
    assert.match(streamed, /response\.reasoning_summary_text\.delta/);
    const completed = lastData(streamed, "response.completed");
    const output = (completed.response as Record<string, unknown>).output as Array<Record<string, unknown>>;
    assert.equal(output[0].type, "reasoning");
  });

  it("finish_reason=length 映射为 response.incomplete", () => {
    const conv = new ResponsesStreamConverter("m");
    const streamed = conv.feed(chunk("a", { content: "partial" }, { finish: "length" })) + conv.finish();
    const incomplete = lastData(streamed, "response.incomplete");
    assert.equal((incomplete.response as Record<string, unknown>).status, "incomplete");
    assert.deepEqual((incomplete.response as Record<string, unknown>).incomplete_details, { reason: "max_output_tokens" });
  });

  it("getNonStreamResponse 与 feed+finish 的 completed 一致（除随机 id 外）", () => {
    const feedChunks = [
      chunk("a", { role: "assistant" }),
      chunk("b", { content: "你好" }),
      chunk("c", {}, { finish: "stop", usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }),
    ];
    const conv = new ResponsesStreamConverter("m");
    const conv2 = new ResponsesStreamConverter("m");
    for (const c of feedChunks) {
      conv.feed(c);
      conv2.feed(c);
    }
    const streamed = lastData(conv.finish(), "response.completed").response as Record<string, unknown>;
    const nonStream = conv2.getNonStreamResponse();
    assert.deepEqual(stripIds(nonStream), stripIds(streamed));
  });

  it("finish('failed') 输出 response.failed + error", () => {
    const conv = new ResponsesStreamConverter("m");
    conv.feed(chunk("a", { content: "部分" }));
    const fin = conv.finish("failed", "upstream stream interrupted");
    assert.match(fin, /"type":"response.failed"/);
    const failed = lastData(fin, "response.failed");
    assert.equal((failed.response as Record<string, unknown>).status, "failed");
    assert.deepEqual((failed.response as Record<string, unknown>).error, {
      code: "upstream_error",
      message: "upstream stream interrupted",
    });
  });

  it("空流 finish 也能输出 completed", () => {
    const conv = new ResponsesStreamConverter("m");
    const fin = conv.finish();
    const completed = lastData(fin, "response.completed");
    assert.equal((completed.response as Record<string, unknown>).status, "completed");
    assert.deepEqual((completed.response as Record<string, unknown>).output, []);
  });
});
