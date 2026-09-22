import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { serve } from "@hono/node-server";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { config, log, validateRuntimeConfig } from "./config";
import { KeyPool } from "./pool";
import { chatRoute } from "./routes/chat";
import { messagesRoute } from "./routes/messages";
import { responsesRoute } from "./routes/responses";
import { refreshModels, getCachedModels } from "./upstream";

export interface GatewayRuntime {
  app: Hono;
  pool: KeyPool;
  setShuttingDown(value: boolean): void;
}

export function createApp(pool = new KeyPool(config.upstreamKeys)): GatewayRuntime {
  const app = new Hono();
  let shuttingDown = false;

  app.use("*", async (c, next) => {
    if (shuttingDown && c.req.path !== "/health") {
      return c.json({ error: { message: "server is shutting down", type: "server_error" } }, 503);
    }
    if (["/", "/health", "/ready", "/v1/models"].includes(c.req.path)) return next();
    if (config.gatewayKeys.size === 0) {
      if (config.allowUnauthenticated) return next();
      return c.json({ error: { message: "gateway authentication is not configured", type: "server_error" } }, 503);
    }
    const auth = c.req.header("Authorization") ?? "";
    const bearer = auth.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
    const token = bearer || c.req.header("x-api-key")?.trim() || "";
    if (!token || !config.gatewayKeys.has(token)) {
      return c.json({ error: { message: "Invalid gateway API key", type: "authentication_error" } }, 401);
    }
    return next();
  });

  app.use("*", bodyLimit({
    maxSize: config.requestBodyLimitBytes,
    onError: (c) => {
      if (c.req.path === "/v1/messages") {
        return c.json(
          { type: "error", error: { type: "invalid_request_error", message: "Request body too large" } },
          413,
        );
      }
      return c.json({ error: { message: "Request body too large", type: "request_too_large" } }, 413);
    },
  }));

  app.get("/", (c) => c.json({
    service: "codebuddy2api",
    upstream: config.endpoint,
    keys: pool.size(),
    models: getCachedModels().length,
  }));
  app.get("/health", (c) => c.json({ status: "ok" }));
  app.get("/ready", (c) => {
    const available = pool.availableCount();
    const ready = available > 0;
    return c.json(
      { status: ready ? "ready" : "unavailable", keys: pool.size(), available },
      (ready ? 200 : 503) as ContentfulStatusCode,
    );
  });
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

  return { app, pool, setShuttingDown: (value) => { shuttingDown = value; } };
}

export function startServer() {
  const errors = validateRuntimeConfig();
  if (errors.length) throw new Error(`Invalid configuration: ${errors.join("; ")}`);

  const runtime = createApp();
  if (config.allowUnauthenticated) {
    log("warn", "ALLOW_UNAUTHENTICATED=true，网关处于开放访问状态");
  }

  const server = serve({ fetch: runtime.app.fetch, hostname: config.host, port: config.port }, (info) => {
    log("info", `codebuddy2api 监听 http://${config.host}:${info.port}`, { keys: runtime.pool.size() });
  });
  const httpServer = server as unknown as {
    closeIdleConnections?: () => void;
    close: (cb?: () => void) => unknown;
  };

  let draining = false;
  const shutdown = (sig: string) => {
    if (draining) return;
    draining = true;
    runtime.setShuttingDown(true);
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
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  refreshModels(config.upstreamKeys).catch((e) => log("warn", "模型目录预热失败", { msg: (e as Error).message }));
  return server;
}

const isMain = process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isMain) startServer();
