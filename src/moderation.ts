import type { ChatChunk } from "./sse";

// 上游推理前审核拦截的文案特征。命中即视为「敏感内容拦截」而非真实回复。
// 注意：文案可能被拆在多个 SSE chunk 里，判断前需累积（见 relay.ts detectModeration）。
export const TEXT_PATTERNS = [
  "敏感内容",
  "无法响应您的请求",
  "系统检测到您当前输入",
  "请调整或重新描述您的请求",
  "无法回答该问题",
];

export function hasModerationText(text: string): boolean {
  for (const p of TEXT_PATTERNS) {
    if (text.includes(p)) return true;
  }
  return false;
}

export function isModerationChunk(chunk: ChatChunk): boolean {
  const choice = chunk.choices?.[0];
  if (!choice) return false;
  if (choice.finish_reason === "content_filter") return true;

  const d = choice.delta ?? {};
  return hasModerationText(`${d.content ?? ""}${d.reasoning_content ?? ""}`);
}

export const MODERATION_ERROR = JSON.stringify({
  error: {
    message: "Upstream moderation: the request was flagged as sensitive content by the upstream provider.",
    type: "content_filter",
  },
});