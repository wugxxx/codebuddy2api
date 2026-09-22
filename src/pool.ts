import { config, log } from "./config";

export interface KeyState {
  key: string;
  id: string; // 短标识，日志用（key 末 8 位）
  inflight: number;
  cooldownUntil: number; // epoch ms，0=未冷却
  totalUsed: number;
}

const STICKY_TTL_MS = 60 * 60 * 1000; // 1h
export class KeyPool {
  states: KeyState[];
  private rr = 0;
  private sessionBind = new Map<string, { state: KeyState; expires: number }>();

  constructor(keys: string[]) {
    this.states = keys.map((k) => ({
      key: k,
      id: "…" + k.slice(-8),
      inflight: 0,
      cooldownUntil: 0,
      totalUsed: 0,
    }));
  }

  size() {
    return this.states.length;
  }

  /** 选一个可用 key；优先粘性会话，其次负载均衡。找不到返回 null。 */
  acquire(sessionKey?: string): KeyState | null {
    const now = Date.now();

    // 粘性会话表惰性清理：超过阈值时顺带扫掉过期绑定，避免长期运行缓慢增长
    if (this.sessionBind.size > 512) {
      for (const [k, v] of this.sessionBind) {
        if (v.expires <= now) this.sessionBind.delete(k);
      }
    }

    // 1) 粘性会话：同会话尽量复用同一 key
    if (sessionKey) {
      const bound = this.sessionBind.get(sessionKey);
      if (bound && bound.expires > now) {
        const s = bound.state;
        if (s && this.isUsable(s, now)) {
          s.inflight++;
          s.totalUsed++;
          return s;
        }
      }
    }

    // 2) 负载均衡：在可用 key 里挑 inflight 最小、轮转靠前的
    const usable = this.states.filter((s) => this.isUsable(s, now));
    if (usable.length === 0) return null;
    usable.sort((a, b) => a.inflight - b.inflight);
    const min = usable[0].inflight;
    const candidates = usable.filter((s) => s.inflight === min);
    const picked = candidates[this.rr % candidates.length];
    this.rr++;
    picked.inflight++;
    picked.totalUsed++;

    if (sessionKey) {
      this.sessionBind.set(sessionKey, { state: picked, expires: now + STICKY_TTL_MS });
    }
    return picked;
  }

  release(s: KeyState) {
    if (s.inflight > 0) s.inflight--;
  }

  markSuccess(s: KeyState) {
    s.cooldownUntil = 0;
  }

  /** status: 401/403→禁用；429→冷却 60s；5xx→冷却 10s；网络/超时→短暂冷却；普通 4xx 不影响 key。 */
  markFailed(s: KeyState, httpStatus: number) {
    if (httpStatus === 401 || httpStatus === 403) {
      log("error", `key ${s.id} 鉴权失败，永久摘除`, { status: httpStatus });
      s.cooldownUntil = Number.MAX_SAFE_INTEGER; // 永久摘除
    } else if (httpStatus === 429) {
      s.cooldownUntil = Date.now() + 60_000;
      log("warn", `key ${s.id} 限流，冷却 60s`);
    } else if (httpStatus >= 500) {
      s.cooldownUntil = Date.now() + 10_000;
      log("warn", `key ${s.id} 上游 ${httpStatus}，冷却 10s`);
    } else if (httpStatus === 0 || httpStatus === 408 || httpStatus === 425) {
      s.cooldownUntil = Date.now() + 2_000;
    }
  }

  availableCount(): number {
    const now = Date.now();
    return this.states.filter((s) => this.isUsable(s, now)).length;
  }

  private isUsable(s: KeyState, now: number): boolean {
    return s.cooldownUntil <= now && s.inflight < config.maxConcurrencyPerKey;
  }

  snapshot() {
    return this.states.map((s) => ({
      id: s.id,
      inflight: s.inflight,
      cooldown: s.cooldownUntil > Date.now(),
      used: s.totalUsed,
    }));
  }
}
