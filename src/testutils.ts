/** 测试共享工具：构造上游 SSE 响应流与 chunk 对象 */
import type { ChatChunk, ChunkDelta } from "./sse";

const enc = new TextEncoder();

export function sseFrame(data: unknown, event?: string): string {
  const payload = typeof data === "string" ? data : JSON.stringify(data);
  const ev = event ? `event: ${event}\n` : "";
  return ev + `data: ${payload}\n\n`;
}

export function chunk(
  id: string,
  delta: Record<string, unknown>,
  extra?: { finish?: string | null; usage?: Record<string, number> | null; model?: string },
): ChatChunk {
  return {
    id,
    model: extra?.model ?? "test-model",
    object: "chat.completion.chunk",
    created: 1_700_000_000,
    choices: [{ index: 0, delta: delta as unknown as ChunkDelta, finish_reason: extra?.finish ?? null }],
    usage: extra?.usage ?? null,
  };
}

/** 把 SSE 文本包装成单个一次性推入的 ReadableStream */
export function streamOf(text: string): ReadableStream<Uint8Array> {
  const bytes = enc.encode(text);
  return new ReadableStream({
    start(c) {
      c.enqueue(bytes);
      c.close();
    },
  });
}

export function sseResponse(frames: string[], status = 200): Response {
  return new Response(streamOf(frames.join("")), { status });
}

export function splitFrames(text: string): string[] {
  return text.split("\n\n").filter((f) => f.trim().length > 0);
}

export function parseDataLine(frame: string): { event?: string; data: unknown } {
  let event: string | undefined;
  let data = "";
  for (const line of frame.split("\n")) {
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) data = line.slice(5).trim();
  }
  return { event, data: JSON.parse(data) };
}

/** 一段完整的上游流式回复（含 [DONE]） */
export function chatStreamText(content = "Hello world", extra?: {
  reasoning?: string;
  toolCalls?: Array<{ index: number; id: string; name: string; args: string }>;
  usage?: Record<string, number>;
  finish?: string | null;
}): string {
  const frames: string[] = [];
  frames.push(sseFrame(chunk("ch1", { role: "assistant" })));
  if (extra?.reasoning) {
    // 拆两段 reasoning 验证累积
    const half = Math.ceil(extra.reasoning.length / 2);
    frames.push(sseFrame(chunk("ch2", { reasoning_content: extra.reasoning.slice(0, half) })));
    frames.push(sseFrame(chunk("ch3", { reasoning_content: extra.reasoning.slice(half) })));
  }
  const parts = content.match(/.{1,6}/gs) ?? [content];
  parts.forEach((p, i) => frames.push(sseFrame(chunk(`ch${4 + i}`, { content: p }))));
  if (extra?.toolCalls) {
    for (const tc of extra.toolCalls) {
      frames.push(
        sseFrame(chunk(`tc${tc.index}`, { tool_calls: [{ index: tc.index, id: tc.id, type: "function", function: { name: tc.name, arguments: tc.args } }] })),
      );
    }
  }
  frames.push(sseFrame(chunk("chf", {}, { finish: extra?.finish ?? "stop" })));
  if (extra?.usage) {
    frames.push(sseFrame(chunk("chu", {}, { usage: extra.usage })));
  }
  frames.push("data: [DONE]\n\n");
  return frames.join("");
}