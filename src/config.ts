import { readFileSync } from "node:fs";

type LogLevel = "debug" | "info" | "warn" | "error";
const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

function loadDotenv() {
  try {
    const text = readFileSync(".env", "utf8");
    for (const line of text.split("\n")) {
      const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*)\s*$/);
      if (!m) continue;
      const val = m[2].replace(/^["']|["']$/g, "");
      if (process.env[m[1]] === undefined) process.env[m[1]] = val;
    }
  } catch {
    /* no .env, fine */
  }
}
loadDotenv();

function split(v: string | undefined): string[] {
  return (v ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export const config = {
  host: process.env.HOST ?? "0.0.0.0",
  port: Number(process.env.PORT ?? 8787),
  gatewayKeys: new Set(split(process.env.GATEWAY_API_KEYS)),
  upstreamKeys: split(process.env.CODEBUDDY_API_KEYS),
  endpoint: (process.env.CODEBUDDY_ENDPOINT ?? "https://copilot.tencent.com").replace(/\/$/, ""),
  maxConcurrencyPerKey: Number(process.env.MAX_CONCURRENCY_PER_KEY ?? 4),
  upstreamTimeoutMs: (() => {
    const n = Number(process.env.UPSTREAM_TIMEOUT_MS);
    return Number.isFinite(n) && n > 0 ? n : 300_000;
  })(),
  logLevel: (process.env.LOG_LEVEL ?? "info") as LogLevel,
  desensitize: (process.env.DESENSITIZE ?? "on").toLowerCase() !== "off",
  desensitizeTools: (process.env.DESENSITIZE_TOOLS ?? "off").toLowerCase() === "on",
  reasoningEffort: process.env.DEFAULT_REASONING_EFFORT === undefined
    ? "high"
    : process.env.DEFAULT_REASONING_EFFORT.trim(),
};

/** 请求体缺少 reasoning_effort 时，用配置的默认思考强度填充（作用于已转为 Chat 格式的 body）。 */
export function ensureReasoningEffort(body: Record<string, unknown>): void {
  if (body.reasoning_effort === undefined && config.reasoningEffort) {
    body.reasoning_effort = config.reasoningEffort;
  }
}

export function shouldLog(level: LogLevel): boolean {
  return LEVELS[level] >= LEVELS[config.logLevel];
}

/** 日志只露出会话标识的末段，避免完整 user id 进日志 */
export function sessionTail(sessionKey: string | undefined): string | undefined {
  if (!sessionKey) return undefined;
  return sessionKey.length > 8 ? `…${sessionKey.slice(-8)}` : sessionKey;
}

export function log(level: LogLevel, msg: string, extra?: unknown) {
  if (!shouldLog(level)) return;
  const ts = new Date().toISOString();
  const line = extra !== undefined ? `${ts} [${level}] ${msg} ${safeJson(extra)}` : `${ts} [${level}] ${msg}`;
  // eslint-disable-next-line no-console
  console[level === "debug" ? "log" : level](line);
}

function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}
