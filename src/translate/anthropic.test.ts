import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { anthropicRequestToOpenAI, AnthropicStreamEncoder, aggregateToAnthropic } from "./anthropic";
import { chunk } from "../testutils";

const ZWSP = "\u200b";

describe("anthropicRequestToOpenAI", () => {
  it("system 字符串 → system 消息", () => {
    const out = anthropicRequestToOpenAI({
      model: "m",
      system: "be nice",
      max_tokens: 100,
      messages: [{ role: "user", content: "hi" }],
    });
    assert.deepEqual(out.messages, [
      { role: "system", content: "be nice" },
      { role: "user", content: "hi" },
    ]);
    assert.equal(out.model, "m");
    assert.equal(out.max_tokens, 100);
    assert.equal(out.stream, true);
  });

  it("system 为数组时保留 text 与 thinking 块内容", () => {
    const out = anthropicRequestToOpenAI({
      model: "m",
      max_tokens: 10,
      system: [
        { type: "text", text: "规则一" },
        { type: "text", text: "规则二" },
        { type: "thinking", thinking: "思考前提" },
      ],
      messages: [{ role: "user", content: "hi" }],
    });
    const sys = (out.messages as Array<Record<string, unknown>>)[0];
    assert.equal(sys.role, "system");
    assert.equal(sys.content, "规则一\n规则二\n思考前提");
  });

  it("image / tool_use / tool_result 块翻译", () => {
    const out = anthropicRequestToOpenAI({
      model: "m",
      max_tokens: 10,
      messages: [
        {
          role: "user",
          content: [
            { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
            { type: "text", text: "看这张图" },
          ],
        },
        {
          role: "assistant",
          content: [
            { type: "text", text: "我来查" },
            { type: "tool_use", id: "tool_1", name: "look", input: { url: "x" } },
          ],
        },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "tool_1", content: "结果" }],
        },
      ],
    });
    const msgs = out.messages as Array<Record<string, unknown>>;
    assert.equal(msgs.length, 3);
    const img = (msgs[0].content as Array<Record<string, unknown>>)[0] as { image_url: { url: string } };
    assert.ok(img.image_url.url.startsWith("data:image/png;base64,AAAA"));
    assert.equal(msgs[1].content, "我来查");
    assert.equal((msgs[1].tool_calls as Array<Record<string, unknown>>)[0].id, "tool_1");
    assert.equal(msgs[2].role, "tool");
    assert.equal(msgs[2].tool_call_id, "tool_1");
  });

  it("tool_result 内嵌 thinking 块不丢失", () => {
    const out = anthropicRequestToOpenAI({
      model: "m",
      max_tokens: 10,
      messages: [
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "t1", content: [{ type: "thinking", thinking: "中间推理" }, { type: "text", text: "结果文本" }] },
          ],
        },
      ],
    });
    const msgs = out.messages as Array<Record<string, unknown>>;
    assert.equal(msgs[0].content, "中间推理\n结果文本");
  });

  it("tool_result 先于同一 user 消息中的附加文本输出", () => {
    const out = anthropicRequestToOpenAI({
      model: "m",
      max_tokens: 10,
      messages: [{
        role: "user",
        content: [
          { type: "text", text: "继续" },
          { type: "tool_result", tool_use_id: "t1", content: "ok" },
        ],
      }],
    });
    const msgs = out.messages as Array<Record<string, unknown>>;
    assert.equal(msgs[0].role, "tool");
    assert.deepEqual(msgs[1], { role: "user", content: "继续" });
  });

  it("tools 与 tool_choice 映射", () => {
    const out = anthropicRequestToOpenAI({
      model: "m",
      max_tokens: 10,
      messages: [{ role: "user", content: "hi" }],
      tools: [
        { name: "f", description: "desc", input_schema: { type: "object", properties: { a: { type: "string" } } } },
      ],
      tool_choice: { type: "tool", name: "f" },
    });
    const tools = out.tools as Array<Record<string, unknown>>;
    assert.deepEqual(tools[0].function, {
      name: "f",
      description: "desc",
      parameters: { type: "object", properties: { a: { type: "string" } } },
    });
    assert.deepEqual(out.tool_choice, { type: "function", function: { name: "f" } });
  });

  it("any/auto tool_choice 与 stop_sequences → stop", () => {
    const out = anthropicRequestToOpenAI({
      model: "m",
      max_tokens: 10,
      messages: [{ role: "user", content: "hi" }],
      tool_choice: { type: "any" },
      stop_sequences: ["END"],
    });
    assert.equal(out.tool_choice, "required");
    assert.deepEqual(out.stop, ["END"]);
  });

  it("max_tokens 缺失时不做静默兜底", () => {
    const out = anthropicRequestToOpenAI({ model: "m", messages: [{ role: "user", content: "hi" }] });
    assert.equal(out.max_tokens, undefined);
  });

  it("温度/top_p 透传", () => {
    const out = anthropicRequestToOpenAI({
      model: "m",
      max_tokens: 10,
      temperature: 0.5,
      top_p: 0.9,
      messages: [{ role: "user", content: "hi" }],
    });
    assert.equal(out.temperature, 0.5);
    assert.equal(out.top_p, 0.9);
  });
});

describe("AnthropicStreamEncoder", () => {
  it("thinking → thinking 块；text → text 块；flush 收尾", () => {
    const enc = new AnthropicStreamEncoder("m");
    const out1 = enc.push(chunk("a", { reasoning_content: "想" }));
    assert.match(out1, /event: message_start/);
    assert.match(out1, /"type":"thinking"/);
    assert.match(out1, /thinking_delta/);
    assert.match(out1, /"thinking":"想"/);
    const out2 = enc.push(chunk("b", { content: "答" }));
    assert.ok(out2.indexOf("content_block_stop") < out2.indexOf('"type":"text"'));
    assert.match(out2, /"type":"text"/);
    assert.match(out2, /text_delta/);
    const out3 = enc.push(chunk("c", {}, { finish: null, usage: { prompt_tokens: 2, completion_tokens: 3 } }));
    assert.equal(out3, "");
    const out4 = enc.flush("stop");
    assert.match(out4, /content_block_stop/);
    assert.match(out4, /"stop_reason":"end_turn"/);
    assert.match(out4, /"output_tokens":3/);
    assert.match(out4, /event: message_stop/);
  });

  it("工具调用 delta → tool_use 块 + input_json_delta，并行工具索引独立", () => {
    const enc = new AnthropicStreamEncoder("m");
    const out = enc.push(
      chunk("a", {
        tool_calls: [
          { index: 0, id: "c1", type: "function", function: { name: "f1", arguments: "{\"a\":" } },
          { index: 1, id: "c2", type: "function", function: { name: "f2", arguments: "" } },
        ],
      }),
    );
    assert.ok(!out.includes("content_block_start"));
    enc.push(
      chunk("b", { tool_calls: [{ index: 0, function: { arguments: "1}" } }, { index: 1, function: { arguments: "{}" } }] }),
    );
    const flush = enc.flush("tool_calls");
    const idx0 = flush.match(/"index":(\d+),"content_block":\{"type":"tool_use","id":"c1"/);
    const idx1 = flush.match(/"index":(\d+),"content_block":\{"type":"tool_use","id":"c2"/);
    assert.ok(idx0 && idx1 && idx0[1] !== idx1[1]);
    assert.match(flush, /"partial_json":"\{\\"a\\":1}"/);
    assert.match(flush, /"stop_reason":"tool_use"/);
  });

  it("max_tokens 截断映射", () => {
    const enc = new AnthropicStreamEncoder("m");
    enc.push(chunk("a", { content: "x" }));
    assert.match(enc.flush("length"), /"stop_reason":"max_tokens"/);
  });
});

describe("aggregateToAnthropic", () => {
  it("聚合 thinking/text/tool_use 块与 stop_reason/usage", () => {
    const msg = aggregateToAnthropic(
      [
        chunk("a", { reasoning_content: "想" }),
        chunk("b", { content: "答" }),
        chunk("c", {}, { finish: "tool_calls" }),
        chunk("d", { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "f", arguments: "{\"x\":1}" } }] }),
        chunk("e", {}, { usage: { prompt_tokens: 4, completion_tokens: 5 } }),
      ],
      "m",
    );
    assert.ok(msg);
    assert.equal(msg.type, "message");
    assert.equal(msg.model, "m");
    const content = msg.content as Array<Record<string, unknown>>;
    assert.equal(content.length, 3);
    assert.deepEqual(content[0], { type: "thinking", thinking: "想" });
    assert.deepEqual(content[1], { type: "text", text: "答" });
    assert.equal(content[2].type, "tool_use");
    assert.deepEqual(content[2].input, { x: 1 });
    assert.equal(msg.stop_reason, "tool_use");
    assert.deepEqual(msg.usage, { input_tokens: 4, output_tokens: 5 });
  });

  it("tool 参数跨 chunk 累积并解析 JSON", () => {
    const msg = aggregateToAnthropic(
      [
        chunk("a", { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "f", arguments: "{\"x\":" } }] }),
        chunk("b", { tool_calls: [{ index: 0, function: { arguments: "2}" } }] }),
      ],
      "m",
    );
    const content = msg.content as Array<Record<string, unknown>>;
    assert.deepEqual(content[0].input, { x: 2 });
  });
});
