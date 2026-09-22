import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { KeyPool } from "./pool";
import { config } from "./config";

const MAX = config.maxConcurrencyPerKey;

function poolOf(keys: string[]): KeyPool {
  return new KeyPool(keys);
}

describe("KeyPool", () => {
  it("acquire/release 计数", () => {
    const p = poolOf(["ck_a"]);
    const s = p.acquire();
    assert.ok(s);
    assert.equal(p.states[0].inflight, 1);
    p.release(s!);
    assert.equal(p.states[0].inflight, 0);
  });

  it("并发上限：超出返回 null，释放后可再取", () => {
    const p = poolOf(["ck_a"]);
    const got: Array<ReturnType<KeyPool["acquire"]>> = [];
    for (let i = 0; i < MAX; i++) got.push(p.acquire());
    assert.ok(got.every(Boolean));
    assert.equal(p.acquire(), null);
    p.release(got[0]!);
    assert.ok(p.acquire());
  });

  it("粘性会话：同会话复用同一 key", () => {
    const p = poolOf(["ck_a", "ck_b"]);
    const a = p.acquire("sess-1");
    const b = p.acquire("sess-1");
    assert.equal(a!.id, b!.id);
    p.release(a!);
    p.release(b!);
    // 不同会话可负载均衡到另一 key
    const c = p.acquire("sess-2");
    assert.ok(c);
    assert.notEqual(c!.id, a!.id);
    p.release(c!);
  });

  it("401/403 永久摘除，429 冷却 60s，5xx 冷却 10s，markSuccess 恢复", () => {
    const p = poolOf(["ck_a"]);
    const s = p.acquire()!;
    p.release(s);
    p.markFailed(s, 401);
    assert.equal(p.states[0].cooldownUntil, Number.MAX_SAFE_INTEGER);
    assert.equal(p.acquire(), null);

    const p2 = poolOf(["ck_b"]);
    const s2 = p2.acquire()!;
    p2.release(s2);
    p2.markFailed(s2, 429);
    assert.ok(p2.states[0].cooldownUntil > Date.now() + 50_000);
    p2.markSuccess(s2);
    assert.equal(p2.states[0].cooldownUntil, 0);
    assert.ok(p2.acquire());
  });

  it("冷却中不可用", () => {
    const p = poolOf(["ck_a"]);
    const s = p.acquire()!;
    p.release(s);
    p.markFailed(s, 500);
    assert.equal(p.acquire(), null);
  });

  it("普通客户端 4xx 不冷却健康 key", () => {
    const p = poolOf(["ck_a"]);
    const s = p.acquire()!;
    p.release(s);
    p.markFailed(s, 400);
    assert.equal(p.states[0].cooldownUntil, 0);
    assert.ok(p.acquire());
  });
});
