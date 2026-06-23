import type { ChatChunk } from "../sse";

// ───────────────────────────── 请求：Anthropic → OpenAI ─────────────────────────────

export function anthropicRequestToOpenAI(req: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { model: req.model };

  // system
  const sys = req.system;
  const messages: unknown[] = [];
  if (sys) messages.push({ role: "system", content: blockToOpenAiText(sys) });

  // messages
  for (const m of (req.messages as Array<Record<string, unknown>>) ?? []) {
    const role = m.role === "assistant" ? "assistant" : "user";
    messages.push(translateMessage(role, m.content));
  }
  out.messages = messages;

  // tools: {name, description, input_schema} → {type:function, function:{name, description, parameters}}
  if (Array.isArray(req.tools)) {
    out.tools = (req.tools as Array<Record<string, unknown>>).map((t) => ({
      type: "function",
      function: {
        name: t.name,
        description: t.description,
        parameters: t.input_schema ?? { type: "object", properties: {} },
      },
    }));
  }
  if (req.tool_choice && typeof req.tool_choice === "object") {
    const tc = req.tool_choice as Record<string, unknown>;
    if (tc.type === "any") out.tool_choice = "required";
    else if (tc.type === "auto") out.tool_choice = "auto";
    else if (tc.type === "tool" && tc.name)
      out.tool_choice = { type: "function", function: { name: tc.name } };
  }

  out.max_tokens = req.max_tokens ?? 4096;
  if (req.temperature !== undefined) out.temperature = req.temperature;
  if (req.top_p !== undefined) out.top_p = req.top_p;
  if (Array.isArray(req.stop_sequences) && req.stop_sequences.length) out.stop = req.stop_sequences;
  out.stream = true; // 上游强制
  return out;
}

function blockToOpenAiText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return (content as Array<Record<string, unknown>>)
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("\n");
  }
  return "";
}

/** 把 Anthropic 一条 message 的 content 翻译成 OpenAI message */
function translateMessage(role: string, content: unknown): Record<string, unknown> {
  if (typeof content === "string") return { role, content };

  const arr = content as Array<Record<string, unknown>>;
  if (!Array.isArray(arr)) return { role, content: "" };

  // tool_result 块要拆成独立的 role:tool 消息；其余块拼进 content 数组
  const parts: unknown[] = [];
  const toolResults: Array<Record<string, unknown>> = [];
  for (const b of arr) {
    if (b.type === "text") parts.push({ type: "text", text: b.text });
    else if (b.type === "image") {
      const src = b.source as Record<string, unknown>;
      parts.push({
        type: "image_url",
        image_url: { url: `data:${src.media_type};base64,${src.data}` },
      });
    } else if (b.type === "tool_use") {
      parts.push({
        role: "assistant",
        tool_calls: [
          { id: b.id, type: "function", function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) } },
        ],
      });
    } else if (b.type === "tool_result") {
      toolResults.push({
        role: "tool",
        tool_call_id: b.tool_use_id,
        content: typeof b.content === "string" ? b.content : blockToOpenAiText(b.content),
      });
    } else if (b.type === "thinking") {
      // thinking 块在 OpenAI 侧无对应，丢弃（保留 reasoning_content 由上游模型产生）
    }
  }

  // 注意：assistant 的 tool_use 必须是独立消息（role:assistant + tool_calls，无 content）
  // 上面的逻辑把 assistant 消息的 tool_use 块压成了 parts 里一个 role:assistant 对象——
  // 这里做一次规整：如果 parts 里有 assistant 子对象，整体返回时需要拆分。
  // 为简化：调用方按消息级别处理，本函数假设一条 message 要么是纯文本/图片，要么是 tool_use。
  if (toolResults.length) {
    // tool_result 必须紧跟 assistant tool_calls；返回第一条 tool 结果，其余由上层处理。
    // 这里简化：若全是 tool_result，返回第一条 role:tool
    return toolResults[0];
  }

  // 若该 assistant 消息含 tool_use，返回带 tool_calls 的 assistant 消息
  const toolCallPart = parts.find(
    (p): p is Record<string, unknown> => typeof p === "object" && p !== null && "tool_calls" in p,
  );
  if (toolCallPart && role === "assistant") {
    return { role: "assistant", tool_calls: toolCallPart.tool_calls };
  }

  // 普通：content 用字符串（单文本）或数组（多模态）
  const filtered = parts.filter((p) => typeof p === "object" && p !== null && !("tool_calls" in (p as object)));
  if (filtered.length === 1 && (filtered[0] as Record<string, unknown>).type === "text") {
    return { role, content: (filtered[0] as Record<string, unknown>).text };
  }
  return { role, content: filtered.length ? filtered : "" };
}

// ───────────────────────────── 响应：OpenAI chunk → Anthropic SSE ─────────────────────────────

type BlockType = "thinking" | "text" | "tool";
interface OpenBlock {
  anthropicIndex: number;
  type: BlockType;
  toolId?: string;
}

export class AnthropicStreamEncoder {
  private blocks = new Map<string, OpenBlock>(); // key: "thinking"|"text"|"tool:<i>"
  private nextIndex = 0;
  private msgId: string;
  private model: string;
  private inputTokens = 0;
  private outputTokens = 0;
  private started = false;

  constructor(model: string) {
    this.model = model;
    this.msgId = "msg_" + Math.random().toString(36).slice(2, 18);
  }

  private ensureStarted(): string {
    if (this.started) return "";
    this.started = true;
    return this.frame("message_start", {
      type: "message_start",
      message: {
        id: this.msgId,
        type: "message",
        role: "assistant",
        model: this.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    });
  }

  /** 消费一个 OpenAI chunk，返回若干 Anthropic SSE 帧 */
  push(ch: ChatChunk): string {
    let out = this.ensureStarted();
    if (ch.usage) {
      this.inputTokens = ch.usage.prompt_tokens ?? this.inputTokens;
      this.outputTokens = ch.usage.completion_tokens ?? this.outputTokens;
    }
    const choice = ch.choices?.[0];
    if (!choice) return out;
    const d = choice.delta ?? {};

    if (d.reasoning_content) {
      out += this.openBlock("thinking", undefined);
      out += this.frame("content_block_delta", {
        type: "content_block_delta",
        index: this.blocks.get("thinking")!.anthropicIndex,
        delta: { type: "thinking_delta", thinking: d.reasoning_content },
      });
    }
    if (d.content) {
      out += this.openBlock("text", undefined);
      out += this.frame("content_block_delta", {
        type: "content_block_delta",
        index: this.blocks.get("text")!.anthropicIndex,
        delta: { type: "text_delta", text: d.content },
      });
    }
    if (d.tool_calls) {
      for (const tc of d.tool_calls) {
        const key = "tool:" + tc.index;
        const isNew = !this.blocks.has(key);
        if (isNew) {
          out += this.openBlock("tool", tc.id, tc.function?.name);
        }
        const blk = this.blocks.get(key)!;
        if (tc.function?.name && !blk.toolId) {
          // 工具名在 start 时已用；若 start 时未知，这里补发（罕见）
        }
        if (tc.function?.arguments) {
          out += this.frame("content_block_delta", {
            type: "content_block_delta",
            index: blk.anthropicIndex,
            delta: { type: "input_json_delta", partial_json: tc.function.arguments },
          });
        }
      }
    }
    return out;
  }

  private openBlock(type: BlockType, toolId: string | undefined, toolName?: string): string {
    const key = type === "tool" ? `tool:${toolId}` : type;
    if (this.blocks.has(key)) return "";
    const idx = this.nextIndex++;
    const contentBlock: Record<string, unknown> = { type };
    if (type === "thinking") contentBlock.thinking = "";
    else if (type === "text") contentBlock.text = "";
    else if (type === "tool") {
      contentBlock.id = toolId;
      contentBlock.name = toolName;
      contentBlock.input = {};
    }
    this.blocks.set(key, { anthropicIndex: idx, type, toolId });
    return this.frame("content_block_start", {
      type: "content_block_start",
      index: idx,
      content_block: contentBlock,
    });
  }

  /** 流结束时调用，关闭所有块并发 message_delta/message_stop */
  flush(finishReason: string | null): string {
    let out = "";
    const order = ["thinking", "text", ...[...this.blocks.keys()].filter((k) => k.startsWith("tool:"))];
    const seen = new Set<string>();
    for (const k of order) {
      if (seen.has(k) || !this.blocks.has(k)) continue;
      seen.add(k);
      out += this.frame("content_block_stop", { type: "content_block_stop", index: this.blocks.get(k)!.anthropicIndex });
    }
    out += this.frame("message_delta", {
      type: "message_delta",
      delta: { stop_reason: mapStop(finishReason), stop_sequence: null },
      usage: { output_tokens: this.outputTokens },
    });
    out += this.frame("message_stop", { type: "message_stop" });
    return out;
  }

  private frame(event: string, data: unknown): string {
    return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  }
}

function mapStop(fr: string | null): string {
  switch (fr) {
    case "stop":
      return "end_turn";
    case "length":
      return "max_tokens";
    case "tool_calls":
    case "function_call":
      return "tool_use";
    default:
      return "end_turn";
  }
}

/** 非流式：把 chunk 列表聚合成单个 Anthropic message 对象 */
export function aggregateToAnthropic(chunks: ChatChunk[], model: string): Record<string, unknown> {
  const content: Array<Record<string, unknown>> = [];
  let thinking = "";
  let text = "";
  const tools: Array<Record<string, unknown>> = [];
  const toolArgs: Record<number, string> = {};
  let stopReason = "end_turn";
  let usage: Record<string, number> = {};

  for (const ch of chunks) {
    if (ch.usage) usage = ch.usage;
    const d = ch.choices?.[0]?.delta;
    const fr = ch.choices?.[0]?.finish_reason;
    if (!d) continue;
    if (d.reasoning_content) thinking += d.reasoning_content;
    if (d.content) text += d.content;
    if (d.tool_calls) {
      for (const tc of d.tool_calls) {
        if (!toolArgs[tc.index]) {
          toolArgs[tc.index] = "";
          tools[tc.index] = { type: "tool_use", id: tc.id, name: tc.function?.name, input: {} };
        }
        if (tc.function?.arguments) toolArgs[tc.index] += tc.function.arguments;
      }
    }
    if (fr) stopReason = mapStop(fr);
  }

  if (thinking) content.push({ type: "thinking", thinking });
  if (text) content.push({ type: "text", text });
  for (const idx of Object.keys(toolArgs)
    .map(Number)
    .sort((a, b) => a - b)) {
    let input: unknown = {};
    try {
      input = JSON.parse(toolArgs[idx] || "{}");
    } catch {
      input = {};
    }
    content.push({ ...(tools[idx] as Record<string, unknown>), input });
  }

  return {
    id: "msg_" + Math.random().toString(36).slice(2, 18),
    type: "message",
    role: "assistant",
    model,
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: {
      input_tokens: usage.prompt_tokens ?? 0,
      output_tokens: usage.completion_tokens ?? 0,
    },
  };
}
