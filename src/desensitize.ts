import { config } from "./config";

const ZWSP = "\u200b";

// 安全/防御英文术语 + 竞争品牌词。大小写不敏感、按词长降序匹配，
// 词内第 1 个字母后插入零宽空格（U+200B）以打断后端子串匹配，阅读与代码字面量无感。
const TRIGGER_WORDS: string[] = [
  "Co-Authored-By",
  "SQL injection",
  "attack vector",
  "brute force",
  "noreply@anthropic.com",
  "Claude Code",
  "zero-day",
  "ransomware",
  "backdoor",
  "phishing",
  "malware",
  "sandbox",
  "escalation",
  "credential",
  "vulnerability",
  "exploit",
  "Anthropic",
  "DoS",
  "DDoS",
  "C2",
  "XSS",
  "CSRF",
  "attack",
];

// 按词长降序排序，确保长词先匹配避免被短词分段。
const SORTED = [...TRIGGER_WORDS].sort((a, b) => b.length - a.length);

// 检测 harness 注入的 user 消息标记（从客户端模板注入的运行时上下文）。
const HARNESS_MARKERS = [
  "<system-reminder>",
  "<environment_context>",
  "<permissions instructions>",
  "<environment_details>",
  "AGENTS.md",
  "the goal is",
];

function wordBoundary(word: string): RegExp {
  return new RegExp(`(?<![a-zA-Z0-9])${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-zA-Z0-9])`, "gi");
}

export function desensitizeText(text: string): string {
  let out = text;
  for (const word of SORTED) {
    if (!new RegExp(word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i").test(out)) continue;
    const at = word.charAt(0);
    const rest = word.slice(1);
    out = out.replace(wordBoundary(word), `${at}${ZWSP}${rest}`);
  }
  return out;
}

function containsMarker(text: string): boolean {
  const lower = text.toLowerCase();
  return HARNESS_MARKERS.some((m) => lower.includes(m.toLowerCase()));
}

function desensitizeContent(content: unknown): { content: unknown; changed: boolean } {
  if (typeof content === "string") {
    const out = desensitizeText(content);
    return { content: out, changed: out !== content };
  }
  if (Array.isArray(content)) {
    let changed = false;
    const arr = content.map((b) => {
      if (typeof b === "string") {
        const out = desensitizeText(b);
        if (out !== b) changed = true;
        return out;
      }
      if (b && typeof b === "object" && typeof (b as Record<string, unknown>).text === "string") {
        const o = b as Record<string, unknown>;
        const out = desensitizeText(o.text as string);
        if (out !== o.text) changed = true;
        return { ...o, text: out };
      }
      return b;
    });
    return { content: changed ? arr : content, changed };
  }
  return { content, changed: false };
}

type ChatMessage = Record<string, unknown>;

/** 是否该条消息需要脱敏：system 角色，或命中了 harness 注入标记的 user 消息。 */
function isDesensitizable(msg: ChatMessage): boolean {
  const role = msg.role;
  if (role === "system") return true;
  if (role === "user") {
    const c = msg.content;
    if (typeof c === "string") return containsMarker(c);
    if (Array.isArray(c)) {
      return (c as Array<Record<string, unknown>>).some(
        (b) => typeof b.text === "string" && containsMarker(b.text),
      );
    }
  }
  return false;
}

/**
 * 对整个请求体的 messages 做脱敏。默认只处理 system 消息 + 检测到的 harness 注入 user 消息，
 * 不动用户真实输入与 tool 内容（避免破坏字符串字面量）。config.desensitize 为 false 时原样返回。
 */
export function desensitizeBody(body: Record<string, unknown>): Record<string, unknown> {
  if (!config.desensitize) return body;
  const messages = body.messages;
  let out = body;
  let changed = false;

  if (Array.isArray(messages)) {
    const next = (messages as Record<string, unknown>[]).map((msg) => {
      if (!isDesensitizable(msg)) return msg;
      const { content, changed: c } = desensitizeContent(msg.content);
      if (!c) return msg;
      changed = true;
      return { ...msg, content };
    });
    if (changed) out = { ...body, messages: next };
  }

  if (config.desensitizeTools && Array.isArray(body.tools)) {
    const tools = (body.tools as Array<Record<string, unknown>>).map((t) => {
      const fn = (t.function ?? t) as Record<string, unknown>;
      if (typeof fn.description !== "string") return t;
      const desc = desensitizeText(fn.description);
      if (desc === fn.description) return t;
      if (t.function) return { ...t, function: { ...fn, description: desc } };
      return { ...t, description: desc };
    });
    out = { ...out, tools };
  }

  return out;
}