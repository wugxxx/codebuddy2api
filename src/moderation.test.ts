import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { hasModerationText, isModerationChunk, moderationJson } from "./moderation";
import { chunk } from "./testutils";

describe("hasModerationText", () => {
  it("命中拦截特征", () => {
    assert.equal(hasModerationText("系统检测到您当前输入的信息存在敏感内容"), true);
    assert.equal(hasModerationText("抱歉，我无法回答该问题"), true);
    assert.equal(hasModerationText("这是一段正常回复"), false);
  });
});

describe("isModerationChunk", () => {
  it("finish_reason=content_filter 命中", () => {
    assert.equal(isModerationChunk(chunk("a", {}, { finish: "content_filter" }) as never), true);
  });

  it("单帧文本命中/正常", () => {
    assert.equal(
      isModerationChunk(chunk("b", { content: "无法响应您的请求" }) as never),
      true,
    );
    assert.equal(isModerationChunk(chunk("c", { content: "正常内容" }) as never), false);
  });
});

describe("moderationJson", () => {
  it("OpenAI 形状", () => {
    const j = moderationJson("openai") as { error: { type: string; message: string } };
    assert.equal(j.error.type, "content_filter");
    assert.ok(j.error.message.length > 0);
  });

  it("Anthropic 形状（无 content_filter 类型，用 api_error）", () => {
    const j = moderationJson("anthropic") as { type: string; error: { type: string } };
    assert.equal(j.type, "error");
    assert.equal(j.error.type, "api_error");
  });
});