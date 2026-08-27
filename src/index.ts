import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { config, log } from "./config";
import { KeyPool } from "./pool";
import { chatRoute } from "./routes/chat";
import { messagesRoute } from "./routes/messages";
import { responsesRoute } from "./routes/responses";
import { refreshModels, getCachedModels } from "./upstream";

const pool = new KeyPool(config.upstreamKeys);
const app = new Hono();

let shuttingDown = false;

app.use("*", async (c, next) => {
  if (shuttingDown && c.req.path !== "/health") {
    return c.json({ error: { message: "server is shutting down", type: "server_error" } }, 503);
  }
  if (c.req.path === "/" || c.req.path === "/health" || c.req.path === "/v1/models") return next();
  if (config.gatewayKeys.size === 0) return next(); // 未配置网关 key 则放行（本地调试）
  const auth = c.req.header("Authorization") ?? "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : c.req.header("x-api-key") ?? "";
  if (!token || !config.gatewayKeys.has(token)) {
    return c.json({ error: { message: "Invalid gateway API key", type: "authentication_error" } }, 401);
  }
  return next();
});

app.get("/", (c) =>
  c.json({
    service: "codebuddy2api",
    upstream: config.endpoint,
    keys: pool.size(),
    models: getCachedModels().length,
  }),
);
app.get("/health", (c) => c.json({ status: "ok", keys: pool.size() }));
app.get("/v1/models", async (c) => {
  await refreshModels(config.upstreamKeys);
  return c.json({
    object: "list",
    data: getCachedModels().map((m) => ({
      id: m.id,
      object: "model",
      created: 0,
      owned_by: "codebuddy",
    })),
  });
});
app.get("/admin/pool", (c) => c.json({ keys: pool.snapshot() }));

app.route("/", chatRoute(pool));
app.route("/", messagesRoute(pool));
app.route("/", responsesRoute(pool));

if (pool.size() === 0) {
  log("error", "未配置 CODEBUDDY_API_KEYS，网关将无法转发任何请求");
}
if (config.gatewayKeys.size === 0) {
  log("warn", "未配置 GATEWAY_API_KEYS → 网关处于开放访问状态（无鉴权）。生产部署请务必设置。");
}

const server = serve({ fetch: app.fetch, hostname: config.host, port: config.port }, (info) => {
  log("info", `codebuddy2api 监听 http://${config.host}:${info.port}`, { keys: pool.size() });
});
// ServerType 可能是 http 或 http2 server，这里只用到两者共有/可选成员
const httpServer = server as unknown as {
  closeIdleConnections?: () => void;
  close: (cb?: () => void) => unknown;
};

// 优雅退出：停止接收新请求与空闲连接，等在途流式请求结束，超时强制退出
let draining = false;
function shutdown(sig: string) {
  if (draining) return;
  draining = true;
  shuttingDown = true;
  log("warn", `收到 ${sig}，开始优雅退出（新请求返回 503，等待在途连接结束）`);
  httpServer.closeIdleConnections?.();
  httpServer.close(() => {
    log("info", "所有连接已关闭，退出");
    process.exit(0);
  });
  const force = setTimeout(() => {
    log("warn", "优雅退出超时（30s），强制退出");
    process.exit(1);
  }, 30_000);
  force.unref();
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

// 启动即预热模型目录缓存（失败不阻塞，/v1/models 被调用时会再试）
refreshModels(config.upstreamKeys).catch((e) => log("warn", "模型目录预热失败", { msg: (e as Error).message }));
