import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { config } from "./config";
import { createApp } from "./index";
import { KeyPool } from "./pool";

const originalGatewayKeys = new Set(config.gatewayKeys);
const originalAllowUnauthenticated = config.allowUnauthenticated;
const originalBodyLimit = config.requestBodyLimitBytes;

afterEach(() => {
  config.gatewayKeys.clear();
  for (const key of originalGatewayKeys) config.gatewayKeys.add(key);
  config.allowUnauthenticated = originalAllowUnauthenticated;
  config.requestBodyLimitBytes = originalBodyLimit;
});

describe("gateway app", () => {
  it("缺少网关 key 且未显式允许匿名访问时拒绝受保护路由", async () => {
    config.gatewayKeys.clear();
    config.allowUnauthenticated = false;
    const { app } = createApp(new KeyPool(["upstream"]));
    const res = await app.request("/admin/pool");
    assert.equal(res.status, 503);
  });

  it("Bearer scheme 大小写不敏感", async () => {
    config.gatewayKeys.clear();
    config.gatewayKeys.add("secret");
    const { app } = createApp(new KeyPool(["upstream"]));
    const unauthorized = await app.request("/admin/pool");
    assert.equal(unauthorized.status, 401);
    const authorized = await app.request("/admin/pool", { headers: { authorization: "bearer secret" } });
    assert.equal(authorized.status, 200);
  });

  it("ready 区分无可用 key，health 只表示进程存活", async () => {
    config.allowUnauthenticated = true;
    const empty = createApp(new KeyPool([])).app;
    assert.equal((await empty.request("/health")).status, 200);
    assert.equal((await empty.request("/ready")).status, 503);
    const ready = createApp(new KeyPool(["upstream"])).app;
    assert.equal((await ready.request("/ready")).status, 200);
  });

  it("请求体超过配置上限时返回 413", async () => {
    config.gatewayKeys.clear();
    config.allowUnauthenticated = true;
    config.requestBodyLimitBytes = 16;
    const { app } = createApp(new KeyPool(["upstream"]));
    const res = await app.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": "100" },
      body: JSON.stringify({ model: "m", messages: [] }),
    });
    assert.equal(res.status, 413);
  });

  it("未认证请求在读取超大请求体之前返回 401", async () => {
    config.gatewayKeys.clear();
    config.gatewayKeys.add("secret");
    config.requestBodyLimitBytes = 16;
    const { app } = createApp(new KeyPool(["upstream"]));
    const res = await app.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": "100" },
      body: JSON.stringify({ model: "m", messages: [] }),
    });
    assert.equal(res.status, 401);
  });
});
