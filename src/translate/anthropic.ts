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
  const toolCalls: Array<Record<string, unknown>> = [];

  for (const b of arr) {
    if (b.type === "text") {
      parts.push({ type: "text", text: b.text });
    } else if (b.type === "thinking" && typeof b.thinking === "string") {
      parts.push({ type: "text", text: b.thinking });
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

  if (role === "assistant") {
    const message: Record<string, unknown> = { role: "assistant", content: openAiContent(parts) };
    if (toolCalls.length) message.tool_calls = toolCalls;
    if (parts.length || toolCalls.length) out.push(message);
  } else {
    // OpenAI 要求 tool 消息紧跟产生 tool_calls 的 assistant 消息，附加用户文本放在其后。
    out.push(...toolResults);
    if (parts.length) out.push({ role, content: openAiContent(parts) });
  }

  if (!out.length) {
    return [{ role, content: "" }];
  }

  return out;
}

function openAiContent(parts: Array<Record<string, unknown>>): string | Array<Record<string, unknown>> {
  if (parts.length === 0) return "";
  if (parts.length === 1 && parts[0].type === "text") return String(parts[0].text ?? "");
  return parts;
}

// ───────────────────────────── 响应：OpenAI chunk → Anthropic SSE ─────────────────────────────

type BlockType = "thinking" | "text";
interface ActiveBlock {
  index: number;
  type: BlockType;
}
interface ToolBuffer {
  id: string;
  name: string;
  args: string;
}

export class AnthropicStreamEncoder {
  private nextIndex = 0;
  private active: ActiveBlock | null = null;
  private tools = new Map<number, ToolBuffer>();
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
      out += this.switchBlock("thinking");
      out += this.frame("content_block_delta", {
        type: "content_block_delta",
        index: this.active!.index,
        delta: { type: "thinking_delta", thinking: d.reasoning_content },
      });
    }
    if (d.content) {
      out += this.switchBlock("text");
      out += this.frame("content_block_delta", {
        type: "content_block_delta",
        index: this.active!.index,
        delta: { type: "text_delta", text: d.content },
      });
    }
    if (d.tool_calls) {
      for (const tc of d.tool_calls) {
        const slot = this.tools.get(tc.index) ?? { id: "", name: "", args: "" };
        if (tc.id) slot.id = tc.id;
        if (tc.function?.name) slot.name = tc.function.name;
        if (tc.function?.arguments) slot.args += tc.function.arguments;
        this.tools.set(tc.index, slot);
      }
    }
    return out;
  }

  private switchBlock(type: BlockType): string {
    if (this.active?.type === type) return "";
    let out = this.closeActive();
    const index = this.nextIndex++;
    this.active = { index, type };
    out += this.frame("content_block_start", {
      type: "content_block_start",
      index,
      content_block: type === "thinking" ? { type, thinking: "" } : { type, text: "" },
    });
    return out;
  }

  private closeActive(): string {
    if (!this.active) return "";
    const out = this.frame("content_block_stop", { type: "content_block_stop", index: this.active.index });
    this.active = null;
    return out;
  }

  /** 流结束时调用，关闭所有块并发 message_delta/message_stop */
  flush(finishReason: string | null): string {
    let out = this.closeActive();
    for (const [, tool] of [...this.tools.entries()].sort(([a], [b]) => a - b)) {
      const index = this.nextIndex++;
      out += this.frame("content_block_start", {
        type: "content_block_start",
        index,
        content_block: { type: "tool_use", id: tool.id, name: tool.name, input: {} },
      });
      if (tool.args) {
        out += this.frame("content_block_delta", {
          type: "content_block_delta",
          index,
          delta: { type: "input_json_delta", partial_json: tool.args },
        });
      }
      out += this.frame("content_block_stop", { type: "content_block_stop", index });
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
export class AnthropicAggregator {
  private thinking = "";
  private text = "";
  private tools: Array<Record<string, unknown>> = [];
  private toolArgs: Record<number, string> = {};
  private stopReason = "end_turn";
  private usage: Record<string, number> = {};

  constructor(private readonly model: string) {}

  push(ch: ChatChunk): void {
    if (ch.usage) this.usage = ch.usage;
    const d = ch.choices?.[0]?.delta;
    const fr = ch.choices?.[0]?.finish_reason;
    if (!d) return;
    if (d.reasoning_content) this.thinking += d.reasoning_content;
    if (d.content) this.text += d.content;
    if (d.tool_calls) {
      for (const tc of d.tool_calls) {
        if (!(tc.index in this.toolArgs)) {
          this.toolArgs[tc.index] = "";
          this.tools[tc.index] = { type: "tool_use", id: tc.id, name: tc.function?.name, input: {} };
        }
        if (tc.id) this.tools[tc.index].id = tc.id;
        if (tc.function?.name) this.tools[tc.index].name = tc.function.name;
        if (tc.function?.arguments) this.toolArgs[tc.index] += tc.function.arguments;
      }
    }
    if (fr) this.stopReason = mapStop(fr);
  }

  result(): Record<string, unknown> {
    const content: Array<Record<string, unknown>> = [];
    if (this.thinking) content.push({ type: "thinking", thinking: this.thinking });
    if (this.text) content.push({ type: "text", text: this.text });
    for (const idx of Object.keys(this.toolArgs).map(Number).sort((a, b) => a - b)) {
      let input: unknown = {};
      try {
        input = JSON.parse(this.toolArgs[idx] || "{}");
      } catch {
        input = {};
      }
      content.push({ ...this.tools[idx], input });
    }

    return {
      id: "msg_" + Math.random().toString(36).slice(2, 18),
      type: "message",
      role: "assistant",
      model: this.model,
      content,
      stop_reason: this.stopReason,
      stop_sequence: null,
      usage: {
        input_tokens: this.usage.prompt_tokens ?? 0,
        output_tokens: this.usage.completion_tokens ?? 0,
      },
    };
  }
}

export function aggregateToAnthropic(chunks: ChatChunk[], model: string): Record<string, unknown> {
  const aggregator = new AnthropicAggregator(model);
  for (const chunk of chunks) aggregator.push(chunk);
  return aggregator.result();
}
