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
const firstUpstreamKey = config.upstreamKeys[0];

app.use("*", async (c, next) => {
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
  if (firstUpstreamKey) await refreshModels(firstUpstreamKey);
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

serve({ fetch: app.fetch, hostname: config.host, port: config.port }, (info) => {
  log("info", `codebuddy2api 监听 http://${config.host}:${info.port}`, { keys: pool.size() });
});

// 启动即预热模型目录缓存（失败不阻塞，/v1/models 被调用时会再试）
if (firstUpstreamKey) {
  refreshModels(firstUpstreamKey).catch((e) => log("warn", "模型目录预热失败", { msg: (e as Error).message }));
}
