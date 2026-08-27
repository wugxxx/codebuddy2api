/** OpenAI chat.completion.chunk SSE 解析与聚合工具 */

export interface ChunkDelta {
  role?: string;
  content?: string;
  reasoning_content?: string;
  tool_calls?: Array<{ index: number; id?: string; type?: string; function?: { name?: string; arguments?: string } }>;
}
export interface ChatChunk {
  id: string;
  model: string;
  object: string;
  created?: number;
  choices: Array<{ index: number; delta: ChunkDelta; finish_reason: string | null }>;
  usage: Record<string, number> | null;
}

/** SSE 结束帧。上游流式响应以该帧结束，但连接（EOF）不一定随之关闭——消费方必须以它为准 */
export const DONE = "[DONE]";

/** 把一段 SSE 文本切成 [data-json 行]。处理跨 chunk 的边界。 */
export class SseLineBuffer {
  private buf = "";
  feed(chunk: string): string[] {
    this.buf += chunk;
    const out: string[] = [];
    let idx: number;
    while ((idx = this.buf.indexOf("\n")) >= 0) {
      let line = this.buf.slice(0, idx);
      this.buf = this.buf.slice(idx + 1);
      line = line.replace(/\r$/, "");
      if (line.startsWith("data:")) {
        const d = line.slice(5).trim();
        if (d) out.push(d);
      }
    }
    return out;
  }
  tail(): string[] {
    return this.feed("");
  }
}

export function parseChunk(data: string): ChatChunk | null {
  if (data === DONE) return null;
  try {
    return JSON.parse(data) as ChatChunk;
  } catch {
    return null;
  }
}

/** 将一条 SSE data 序列化为 `data: {...}\n\n` */
export function encodeChunk(obj: unknown): string {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

export const DONE_FRAME = "data: [DONE]\n\n";

/** 非流式聚合的累计内容上限（估算字节），防止超大回复把内存吃满 */
export const MAX_AGGREGATE_BYTES = 16 * 1024 * 1024;

export class AggregateTooLargeError extends Error {
  constructor() {
    super("response too large for non-stream mode; retry with stream:true");
    this.name = "AggregateTooLargeError";
  }
}

/** 估算一个 chunk 对聚合内存的贡献（delta 文本/工具参数字节数） */
export function estimateChunkBytes(ch: ChatChunk): number {
  let n = 0;
  const d = ch.choices?.[0]?.delta;
  if (!d) return 0;
  if (d.content) n += d.content.length;
  if (d.reasoning_content) n += d.reasoning_content.length;
  for (const tc of d.tool_calls ?? []) {
    if (tc.function?.name) n += tc.function.name.length;
    if (tc.function?.arguments) n += tc.function.arguments.length;
  }
  return n;
}

/** 字节级背压的透传 TransformStream：客户端消费慢时（readable 队列超过阈值）
 *  transform 挂起等待，写端 write() 自然反压，把积压内存限制在 highWaterMark 内。 */
export function backpressuredTransform(
  highWaterMark = 512 * 1024,
): TransformStream<Uint8Array, Uint8Array> {
  return new TransformStream<Uint8Array, Uint8Array>(
    {
      async transform(chunk, ctrl) {
        while (ctrl.desiredSize !== null && ctrl.desiredSize < 0) {
          // 消费者读得太慢：等队列排空后再入队（正常路径 desiredSize>=0，零开销）
          await new Promise((r) => setTimeout(r, 5));
        }
        ctrl.enqueue(chunk);
      },
    },
    undefined,
    new ByteLengthQueuingStrategy({ highWaterMark }),
  );
}

/** 把多个流式 chunk 聚合成一个非流式 chat.completion 对象 */
export function aggregateChunks(chunks: ChatChunk[]): Record<string, unknown> | null {
  if (chunks.length === 0) return null;
  const first = chunks[0];
  let content = "";
  let reasoning = "";
  let role = "assistant";
  const toolCalls: Record<number, { index: number; id?: string; type: string; function: { name?: string; arguments: string } }> = {};
  let finishReason: string | null = null;
  let usage: Record<string, number> | null = null;

  for (const c of chunks) {
    const ch = c.choices?.[0];
    if (!ch) {
      if (c.usage) usage = c.usage;
      continue;
    }
    const d = ch.delta ?? {};
    if (d.role) role = d.role;
    if (d.content) content += d.content;
    if (d.reasoning_content) reasoning += d.reasoning_content;
    if (d.tool_calls) {
      for (const tc of d.tool_calls) {
        const slot = toolCalls[tc.index] ?? { index: tc.index, type: "function", function: { arguments: "" } };
        if (tc.id) slot.id = tc.id;
        if (tc.function?.name) slot.function.name = tc.function.name;
        if (tc.function?.arguments) slot.function.arguments += tc.function.arguments;
        toolCalls[tc.index] = slot;
      }
    }
    if (ch.finish_reason) finishReason = ch.finish_reason;
    if (c.usage) usage = c.usage;
  }

  const message: Record<string, unknown> = { role, content: content || null };
  if (reasoning) message["reasoning_content"] = reasoning;
  const tcList = Object.values(toolCalls).sort((a, b) => a.index - b.index);
  if (tcList.length) message["tool_calls"] = tcList;

  return {
    id: first.id,
    object: "chat.completion",
    created: first.created ?? Math.floor(Date.now() / 1000),
    model: first.model,
    choices: [{ index: 0, message, finish_reason: finishReason ?? "stop" }],
    usage: usage ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  };
}
