/** OpenAI Responses API ↔ OpenAI Chat Completions 协议转换。
 *  移植自 ShouZhuo0413/codebuddy2api 的 responses_adapter.py。
 *  仅做协议翻译，脱敏/投影不在本文件范围内。 */

import type { ChatChunk } from "../sse";

/** 把 Responses API 请求体转成标准 Chat Completions 请求体。 */
export function responsesRequestToChat(body: Record<string, unknown>): Record<string, unknown> {
  const messages: Array<Record<string, unknown>> = [];

  const instructions = body.instructions;
  if (typeof instructions === "string" && instructions) {
    messages.push({ role: "system", content: instructions });
  }

  const inp = body.input;
  if (typeof inp === "string") {
    messages.push({ role: "user", content: inp });
  } else if (Array.isArray(inp)) {
    messages.push(...convertInputItems(inp));
  }

  const chat: Record<string, unknown> = { messages, stream: true };

  if (typeof body.model === "string") chat.model = body.model;

  const tools = body.tools;
  if (Array.isArray(tools)) chat.tools = convertToolsForChat(tools);
  if (body.tool_choice !== undefined) {
    const choice = body.tool_choice;
    if (choice && typeof choice === "object") {
      const item = choice as Record<string, unknown>;
      chat.tool_choice = item.type === "function" && typeof item.name === "string"
        ? { type: "function", function: { name: item.name } }
        : choice;
    } else {
      chat.tool_choice = choice;
    }
  }

  for (const key of [
    "temperature",
    "top_p",
    "stop",
    "seed",
    "presence_penalty",
    "frequency_penalty",
    "response_format",
    "reasoning_effort",
  ]) {
    if (body[key] !== undefined) chat[key] = body[key];
  }

  if (typeof body.max_output_tokens === "number") chat.max_tokens = body.max_output_tokens;
  else if (typeof body.max_tokens === "number") chat.max_tokens = body.max_tokens;

  return chat;
}

type InputItem = Record<string, unknown>;

function extractContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const p of content) {
      if (typeof p === "string") {
        parts.push(p);
      } else if (p && typeof p === "object") {
        const o = p as Record<string, unknown>;
        const t = o.type;
        if (t === "input_text" || t === "text" || t === "output_text") {
          if (typeof o.text === "string") parts.push(o.text);
        }
      }
    }
    return parts.join("") || String(content);
  }
  return String(content ?? "");
}

function convertMessageContent(content: unknown): string | Array<Record<string, unknown>> {
  if (!Array.isArray(content)) return extractContent(content);
  const parts: Array<Record<string, unknown>> = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const item = part as Record<string, unknown>;
    if ((item.type === "input_text" || item.type === "text" || item.type === "output_text") && typeof item.text === "string") {
      parts.push({ type: "text", text: item.text });
    } else if (item.type === "input_image" && typeof item.image_url === "string") {
      parts.push({ type: "image_url", image_url: { url: item.image_url } });
    }
  }
  if (parts.length === 1 && parts[0].type === "text") return String(parts[0].text ?? "");
  return parts;
}

function extractOutputText(parts: unknown): string {
  if (!Array.isArray(parts)) return typeof parts === "string" ? parts : "";
  const texts: string[] = [];
  for (const p of parts) {
    if (p && typeof p === "object") {
      const o = p as Record<string, unknown>;
      if (o.type === "output_text" && typeof o.text === "string") texts.push(o.text);
    }
  }
  return texts.join("");
}

function randId(prefix: string): string {
  return prefix + crypto.randomUUID().replace(/-/g, "").slice(0, 24);
}

function convertInputItems(items: unknown[]): Array<Record<string, unknown>> {
  const messages: Array<Record<string, unknown>> = [];
  let pendingContent: string | null = null;
  let pendingToolCalls: Array<Record<string, unknown>> = [];

  const flushAssistant = () => {
    if (pendingContent !== null || pendingToolCalls.length) {
      const msg: Record<string, unknown> = {
        role: "assistant",
        content: pendingContent || "",
      };
      if (pendingToolCalls.length) msg.tool_calls = pendingToolCalls.slice();
      messages.push(msg);
      pendingContent = null;
      pendingToolCalls = [];
    }
  };

  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const it = item as InputItem;
    const type = it.type;
    const role = it.role;

    if (type === undefined && (role === "user" || role === "system" || role === "developer")) {
      flushAssistant();
      messages.push({ role: role === "developer" ? "system" : role, content: convertMessageContent(it.content) });
      continue;
    }
    if (type === "message" && (role === "user" || role === "system" || role === "developer")) {
      flushAssistant();
      messages.push({ role: role === "developer" ? "system" : role, content: convertMessageContent(it.content) });
      continue;
    }
    if (type === "message" && role === "assistant") {
      flushAssistant();
      const content = it.content;
      pendingContent = Array.isArray(content) ? extractOutputText(content) : extractContent(content);
      continue;
    }
    if (type === undefined && role === "assistant") {
      flushAssistant();
      pendingContent = extractContent(it.content);
      continue;
    }
    if (type === "function_call") {
      if (pendingContent === null) pendingContent = "";
      pendingToolCalls.push({
        id: (it.call_id as string) ?? (it.id as string) ?? randId("call_"),
        type: "function",
        function: {
          name: (it.name as string) ?? "",
          arguments: (it.arguments as string) ?? "{}",
        },
      });
      continue;
    }
    if (type === "function_call_output") {
      flushAssistant();
      messages.push({
        role: "tool",
        tool_call_id: (it.call_id as string) ?? "",
        content: typeof it.output === "string" ? it.output : JSON.stringify(it.output ?? ""),
      });
      continue;
    }
    if (role) {
      flushAssistant();
      messages.push({ role, content: extractContent(it.content) });
    }
  }
  flushAssistant();
  return messages;
}

function convertToolsForChat(tools: unknown[]): unknown[] {
  const out: unknown[] = [];
  for (const t of tools) {
    if (!t || typeof t !== "object") continue;
    const tool = t as Record<string, unknown>;
    if (tool.type !== "function") continue;
    if (tool.function) {
      out.push(tool);
      continue;
    }
    const fn: Record<string, unknown> = { name: tool.name ?? "" };
    if (tool.description !== undefined) fn.description = tool.description;
    if (tool.parameters !== undefined) fn.parameters = tool.parameters;
    if (tool.strict !== undefined) fn.strict = tool.strict;
    out.push({ type: "function", function: fn });
  }
  return out;
}

interface ToolCallSlot {
  id: string;
  name: string;
  args: string;
  fcId: string;
  outputIdx: number;
  emitted: boolean;
}

type ResponseStatus = "completed" | "failed" | "incomplete";

/** 把上游 Chat SSE 流（ChatChunk）实时转成 Responses API 事件流。 */
export class ResponsesStreamConverter {
  private respId = randId("resp_");
  private msgId = randId("msg_");
  private model: string;
  private createdAt = Math.floor(Date.now() / 1000);

  private emittedCreated = false;
  private emittedMsgItem = false;
  private emittedContentPart = false;
  private emittedReasoningItem = false;
  private emittedReasoningPart = false;

  private content = "";
  private reasoning = "";
  private toolCalls: Record<number, ToolCallSlot> = {};
  private messageOutputIdx: number | null = null;
  private reasoningOutputIdx: number | null = null;
  private reasoningId = randId("rs_");
  private nextOutputIdx = 0;
  private sequence = 0;
  private finishReason: string | null = null;
  private usage: Record<string, number> | null = null;

  constructor(model: string = "auto") {
    this.model = model;
  }

  feed(chunk: ChatChunk): string {
    const events: string[] = [];
    if (chunk.model) this.model = chunk.model;

    if (!this.emittedCreated) {
      const resp = this.responseObj("in_progress");
      events.push(this.evt("response.created", { response: resp }));
      events.push(this.evt("response.in_progress", { response: resp }));
      this.emittedCreated = true;
    }

    if (chunk.usage) this.usage = chunk.usage;

    for (const choice of chunk.choices ?? []) {
      const delta = choice.delta ?? {};
      const finish = choice.finish_reason;

      const reasoning = delta.reasoning_content;
      if (reasoning) {
        if (!this.emittedReasoningItem) {
          this.reasoningOutputIdx = this.nextOutputIdx++;
          events.push(this.evt("response.output_item.added", {
            output_index: this.reasoningOutputIdx,
            item: this.reasoningItem("in_progress", true),
          }));
          this.emittedReasoningItem = true;
        }
        if (!this.emittedReasoningPart) {
          events.push(this.evt("response.reasoning_summary_part.added", {
            output_index: this.reasoningOutputIdx,
            summary_index: 0,
            part: { type: "summary_text", text: "" },
          }));
          this.emittedReasoningPart = true;
        }
        this.reasoning += reasoning;
        events.push(this.evt("response.reasoning_summary_text.delta", {
          output_index: this.reasoningOutputIdx,
          summary_index: 0,
          delta: reasoning,
        }));
      }

      const content = delta.content;
      if (content) {
        if (!this.emittedMsgItem) {
          this.messageOutputIdx = this.nextOutputIdx++;
          events.push(this.evt("response.output_item.added", {
            output_index: this.messageOutputIdx,
            item: this.msgItem("in_progress", true),
          }));
          this.emittedMsgItem = true;
        }
        if (!this.emittedContentPart) {
          events.push(this.evt("response.content_part.added", {
            output_index: this.messageOutputIdx,
            content_index: 0,
            part: { type: "output_text", text: "", annotations: [] },
          }));
          this.emittedContentPart = true;
        }
        this.content += content;
        events.push(this.evt("response.output_text.delta", {
          output_index: this.messageOutputIdx,
          content_index: 0,
          delta: content,
        }));
      }

      for (const tc of delta.tool_calls ?? []) {
        const idx = tc.index ?? 0;
        if (!this.toolCalls[idx]) {
          this.toolCalls[idx] = {
            id: tc.id ?? "",
            name: "",
            args: "",
            fcId: randId("fc_"),
            outputIdx: this.nextOutputIdx++,
            emitted: false,
          };
        }
        const slot = this.toolCalls[idx];
        if (tc.id) slot.id = tc.id;
        const fn = tc.function ?? {};
        if (fn.name) slot.name = fn.name;

        if (!slot.emitted) {
          events.push(this.evt("response.output_item.added", {
            output_index: slot.outputIdx,
            item: this.fcItem(slot, "in_progress"),
          }));
          slot.emitted = true;
        }
        if (fn.arguments) {
          slot.args += fn.arguments;
          events.push(this.evt("response.function_call_arguments.delta", {
            output_index: slot.outputIdx,
            delta: fn.arguments,
          }));
        }
      }

      if (finish) this.finishReason = finish;
    }
    return events.join("");
  }

  /** 流结束：收尾已打开的 item，并按最终状态发出 completed/incomplete/failed 事件。 */
  finish(status?: ResponseStatus, errorMessage?: string): string {
    const events: string[] = [];
    const finalStatus = status ?? this.statusFromFinishReason();
    const itemStatus = finalStatus === "completed" ? "completed" : "incomplete";

    if (this.emittedReasoningPart) {
      events.push(this.evt("response.reasoning_summary_text.done", {
        output_index: this.reasoningOutputIdx,
        summary_index: 0,
        text: this.reasoning,
      }));
      events.push(this.evt("response.reasoning_summary_part.done", {
        output_index: this.reasoningOutputIdx,
        summary_index: 0,
        part: { type: "summary_text", text: this.reasoning },
      }));
    }
    if (this.emittedReasoningItem) {
      events.push(this.evt("response.output_item.done", {
        output_index: this.reasoningOutputIdx,
        item: this.reasoningItem(itemStatus),
      }));
    }

    if (this.emittedContentPart) {
      events.push(this.evt("response.output_text.done", {
        output_index: this.messageOutputIdx,
        content_index: 0,
        text: this.content,
      }));
      events.push(this.evt("response.content_part.done", {
        output_index: this.messageOutputIdx,
        content_index: 0,
        part: { type: "output_text", text: this.content, annotations: [] },
      }));
    }
    if (this.emittedMsgItem) {
      events.push(this.evt("response.output_item.done", {
        output_index: this.messageOutputIdx,
        item: this.msgItem(itemStatus),
      }));
    }
    for (const idx of Object.keys(this.toolCalls).map(Number).sort((a, b) => a - b)) {
      const tc = this.toolCalls[idx];
      if (!tc.emitted) continue;
      events.push(this.evt("response.function_call_arguments.done", {
        output_index: tc.outputIdx,
        arguments: tc.args,
      }));
      events.push(this.evt("response.output_item.done", {
        output_index: tc.outputIdx,
        item: this.fcItem(tc, itemStatus),
      }));
    }
    events.push(this.evt(`response.${finalStatus}`, { response: this.responseObj(finalStatus, errorMessage) }));
    return events.join("");
  }

  getNonStreamResponse(): Record<string, unknown> {
    return this.responseObj(this.statusFromFinishReason());
  }

  private evt(type: string, data: Record<string, unknown>): string {
    return `data: ${JSON.stringify({ type, sequence_number: this.sequence++, ...data })}\n\n`;
  }

  private msgItem(status: string, empty = false): Record<string, unknown> {
    const content = empty
      ? []
      : [{ type: "output_text", text: this.content, annotations: [] }];
    return {
      type: "message",
      id: this.msgId,
      status,
      role: "assistant",
      content,
    };
  }

  private fcItem(tc: ToolCallSlot, status: string): Record<string, unknown> {
    return {
      type: "function_call",
      id: tc.fcId,
      call_id: tc.id,
      name: tc.name,
      arguments: tc.args,
      status,
    };
  }

  private reasoningItem(status: string, empty = false): Record<string, unknown> {
    return {
      type: "reasoning",
      id: this.reasoningId,
      status,
      summary: empty ? [] : [{ type: "summary_text", text: this.reasoning }],
    };
  }

  private statusFromFinishReason(): ResponseStatus {
    return this.finishReason === "length" ? "incomplete" : "completed";
  }

  private responseObj(status: string, errorMessage?: string): Record<string, unknown> {
    const itemStatus = status === "failed" || status === "incomplete" ? "incomplete" : status;
    const output: Array<{ index: number; item: unknown }> = [];
    if (this.emittedReasoningItem && this.reasoningOutputIdx !== null) {
      output.push({ index: this.reasoningOutputIdx, item: this.reasoningItem(itemStatus) });
    }
    if ((this.emittedMsgItem || this.content) && this.messageOutputIdx !== null) {
      output.push({ index: this.messageOutputIdx, item: this.msgItem(itemStatus) });
    }
    for (const idx of Object.keys(this.toolCalls).map(Number).sort((a, b) => a - b)) {
      const tc = this.toolCalls[idx];
      if (tc.emitted) output.push({ index: tc.outputIdx, item: this.fcItem(tc, itemStatus) });
    }

    let usage: Record<string, unknown> | null = null;
    if (this.usage) {
      const u = this.usage;
      usage = {
        input_tokens: u.prompt_tokens ?? u.input_tokens ?? 0,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens: u.completion_tokens ?? u.output_tokens ?? 0,
        output_tokens_details: { reasoning_tokens: 0 },
        total_tokens: u.total_tokens ?? 0,
      };
    }

    const resp: Record<string, unknown> = {
      id: this.respId,
      object: "response",
      created_at: this.createdAt,
      status,
      model: this.model,
      output: output.sort((a, b) => a.index - b.index).map((entry) => entry.item),
      parallel_tool_calls: true,
      usage,
    };
    if (status === "incomplete") resp.incomplete_details = { reason: "max_output_tokens" };
    if (errorMessage) {
      resp.error = { code: "upstream_error", message: errorMessage };
    }
    return resp;
  }
}
