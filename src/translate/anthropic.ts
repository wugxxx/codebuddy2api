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
    const translated = translateMessage(role, m.content);
    for (const t of translated) messages.push(t);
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

  // Anthropic 协议中 max_tokens 为必填；缺失时由路由返回 400，这里不做静默兜底
  if (req.max_tokens !== undefined) out.max_tokens = req.max_tokens;
  if (req.temperature !== undefined) out.temperature = req.temperature;
  if (req.top_p !== undefined) out.top_p = req.top_p;
  if (Array.isArray(req.stop_sequences) && req.stop_sequences.length) out.stop = req.stop_sequences;
  out.stream = true; // 上游强制
  return out;
}

/** 内容块数组 → OpenAI 纯文本。text 与 thinking 块都保留（OpenAI 无 thinking 块，
 *  但丢弃会产生上下文的静默丢失，拼入正文是损失最小的表示）。 */
function blockToOpenAiText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const b of content as Array<Record<string, unknown>>) {
      if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
      else if (b.type === "thinking" && typeof b.thinking === "string") parts.push(b.thinking);
    }
    return parts.join("\n");
  }
  return "";
}

/** 把 Anthropic 一条 message 的 content 翻译成 OpenAI messages（可能拆成多条）。 */
function translateMessage(role: string, content: unknown): Array<Record<string, unknown>> {
  if (typeof content === "string") return [{ role, content }];

  const arr = content as Array<Record<string, unknown>>;
  if (!Array.isArray(arr)) return [{ role, content: "" }];

  const parts: Array<Record<string, unknown>> = [];
  const toolResults: Array<Record<string, unknown>> = [];
  const assistantTexts: string[] = [];
  const toolCalls: Array<Record<string, unknown>> = [];

  for (const b of arr) {
    if (b.type === "text") {
      assistantTexts.push(b.text as string);
      parts.push({ type: "text", text: b.text });
    } else if (b.type === "image") {
      const src = b.source as Record<string, unknown>;
      parts.push({
        type: "image_url",
        image_url: { url: `data:${src.media_type};base64,${src.data}` },
      });
    } else if (b.type === "tool_use") {
      toolCalls.push({
        id: b.id, type: "function", function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) },
      });
    } else if (b.type === "tool_result") {
      toolResults.push({
        role: "tool",
        tool_call_id: b.tool_use_id,
        content: typeof b.content === "string" ? b.content : blockToOpenAiText(b.content),
      });
    }
  }

  const out: Array<Record<string, unknown>> = [];

  if (assistantTexts.length || parts.some((p) => p.type === "image_url")) {
    const textContent = assistantTexts.length === 1 ? assistantTexts[0] : assistantTexts.join("\n");
    const textParts = parts.filter((p) => p.type === "text" || p.type === "image_url");
    if (textParts.length === 1 && textParts[0].type === "text") {
      out.push({ role, content: textContent });
    } else if (textParts.length > 0) {
      out.push({ role, content: textParts });
    }
  }

  if (toolCalls.length) {
    out.push({ role: "assistant", tool_calls: toolCalls });
  }

  for (const tr of toolResults) {
    out.push(tr);
  }

  if (!out.length) {
    return [{ role, content: "" }];
  }

  return out;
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
      out += this.openBlock("thinking", "thinking");
      out += this.frame("content_block_delta", {
        type: "content_block_delta",
        index: this.blocks.get("thinking")!.anthropicIndex,
        delta: { type: "thinking_delta", thinking: d.reasoning_content },
      });
    }
    if (d.content) {
      out += this.openBlock("text", "text");
      out += this.frame("content_block_delta", {
        type: "content_block_delta",
        index: this.blocks.get("text")!.anthropicIndex,
        delta: { type: "text_delta", text: d.content },
      });
    }
    if (d.tool_calls) {
      for (const tc of d.tool_calls) {
        // 存储 key 用 OpenAI 的 tool_call index（跨 delta 稳定），与 tc.id 解耦
        const key = "tool:" + tc.index;
        const isNew = !this.blocks.has(key);
        if (isNew) {
          out += this.openBlock("tool", key, tc.id, tc.function?.name);
        }
        const blk = this.blocks.get(key)!;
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

  private openBlock(type: BlockType, key: string, toolId?: string, toolName?: string): string {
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
