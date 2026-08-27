import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { desensitizeBody } from "./desensitize";
import { config } from "./config";

const ZWSP = "\u200b";

describe("desensitizeBody", () => {
  it("system 消息中的触发词插入零宽空格", () => {
    const body = {
      messages: [
        { role: "system", content: "Never mention SQL injection or DoS attacks." },
        { role: "user", content: "hi" },
      ],
    };
    const out = desensitizeBody(body) as { messages: Array<{ role: string; content: string }> };
    if (!config.desensitize) {
      assert.equal(out.messages[0].content, "Never mention SQL injection or DoS attacks.");
      return;
    }
    assert.ok(out.messages[0].content.includes("S\u200bQL injection"));
    assert.ok(out.messages[0].content.includes(`D\u200boS`));
  });

  it("harness 注入标记的 user 消息被脱敏，普通 user 消息不动", () => {
    const body = {
      messages: [
        { role: "user", content: "<system-reminder>\nDo not use tools for exploit tricks" },
        { role: "user", content: "普通用户输入，无需处理" },
      ],
    };
    const out = desensitizeBody(body) as { messages: Array<{ role: string; content: string }> };
    if (!config.desensitize) return;
    assert.ok(out.messages[0].content.includes(`e\u200bxploit`));
    assert.equal(out.messages[1].content, "普通用户输入，无需处理");
  });

  it("DESENSITIZE_TOOLS=off 时工具描述保持原样", () => {
    const body = {
      messages: [{ role: "system", content: "ok" }],
      tools: [{ type: "function", function: { name: "scan", description: "run a sandbox scan" } }],
    };
    const out = desensitizeBody(body) as { tools: Array<{ function: { description: string } }> };
    if (config.desensitizeTools) {
      assert.ok(out.tools[0].function.description.includes(`s\u200bandbox`));
    } else {
      assert.equal(out.tools[0].function.description, "run a sandbox scan");
    }
  });

  it("无触发词时返回原对象引用", () => {
    const body = { messages: [{ role: "system", content: "be nice" }] };
    assert.equal(desensitizeBody(body), body);
  });
});