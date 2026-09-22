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
    if (!this.buf) return [];
    let line = this.buf.replace(/\r$/, "");
    this.buf = "";
    if (!line.startsWith("data:")) return [];
    line = line.slice(5).trim();
    return line ? [line] : [];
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
  if (d.content) n += Buffer.byteLength(d.content, "utf8");
  if (d.reasoning_content) n += Buffer.byteLength(d.reasoning_content, "utf8");
  for (const tc of d.tool_calls ?? []) {
    if (tc.function?.name) n += Buffer.byteLength(tc.function.name, "utf8");
    if (tc.function?.arguments) n += Buffer.byteLength(tc.function.arguments, "utf8");
  }
  return n;
}

/** 字节级背压的透传 TransformStream：客户端消费慢时（readable 队列超过阈值）
 *  transform 挂起等待，写端 write() 自然反压，把积压内存限制在 highWaterMark 内。 */
export function backpressuredTransform(
  highWaterMark = 512 * 1024,
): TransformStream<Uint8Array, Uint8Array> {
  return new TransformStream<Uint8Array, Uint8Array>(
    { transform: (chunk, ctrl) => ctrl.enqueue(chunk) },
    undefined,
    new ByteLengthQueuingStrategy({ highWaterMark }),
  );
}

/** 把多个流式 chunk 聚合成一个非流式 chat.completion 对象 */
export class ChatAggregator {
  private first: ChatChunk | null = null;
  private content = "";
  private reasoning = "";
  private role = "assistant";
  private toolCalls: Record<number, { index: number; id?: string; type: string; function: { name?: string; arguments: string } }> = {};
  private finishReason: string | null = null;
  private usage: Record<string, number> | null = null;

  push(c: ChatChunk): void {
    this.first ??= c;
    const ch = c.choices?.[0];
    if (!ch) {
      if (c.usage) this.usage = c.usage;
      return;
    }
    const d = ch.delta ?? {};
    if (d.role) this.role = d.role;
    if (d.content) this.content += d.content;
    if (d.reasoning_content) this.reasoning += d.reasoning_content;
    if (d.tool_calls) {
      for (const tc of d.tool_calls) {
        const slot = this.toolCalls[tc.index] ?? { index: tc.index, type: "function", function: { arguments: "" } };
        if (tc.id) slot.id = tc.id;
        if (tc.function?.name) slot.function.name = tc.function.name;
        if (tc.function?.arguments) slot.function.arguments += tc.function.arguments;
        this.toolCalls[tc.index] = slot;
      }
    }
    if (ch.finish_reason) this.finishReason = ch.finish_reason;
    if (c.usage) this.usage = c.usage;
  }

  result(): Record<string, unknown> | null {
    if (!this.first) return null;
    const message: Record<string, unknown> = { role: this.role, content: this.content || null };
    if (this.reasoning) message.reasoning_content = this.reasoning;
    const tcList = Object.values(this.toolCalls).sort((a, b) => a.index - b.index);
    if (tcList.length) message.tool_calls = tcList;

    return {
      id: this.first.id,
      object: "chat.completion",
      created: this.first.created ?? Math.floor(Date.now() / 1000),
      model: this.first.model,
      choices: [{ index: 0, message, finish_reason: this.finishReason ?? "stop" }],
      usage: this.usage ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    };
  }
}

export function aggregateChunks(chunks: ChatChunk[]): Record<string, unknown> | null {
  const aggregator = new ChatAggregator();
  for (const chunk of chunks) aggregator.push(chunk);
  return aggregator.result();
}
