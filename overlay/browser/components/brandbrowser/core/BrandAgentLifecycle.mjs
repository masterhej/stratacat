// Pure lifecycle, queue, advisory-lock, and event-ring primitives shared by
// BrandAgentManager and Node unit tests (no Gecko globals required).

export const DEFAULT_MAX_SESSIONS_PER_BRAND = 4;
export const MAX_SESSIONS_PER_BRAND_CAP = 16;
export const MAX_GLOBAL_SESSIONS = 48;
export const DEFAULT_IDLE_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_SESSION_TTL_MS = 30 * 60 * 1000;
export const MAX_SESSION_TTL_MS = 8 * 60 * 60 * 1000;
export const DEFAULT_ORPHAN_GRACE_S = 60;
export const MAX_ORPHAN_GRACE_S = 300;
export const DEFAULT_TAKEOVER_IDLE_S = 60;
export const MAX_TAB_QUEUE_DEPTH = 32;
export const MAX_BRAND_LOCK_TTL_S = 300;
export const DEFAULT_EVENT_RING_SIZE = 200;

export const AGENT_OWNED_ATTR = "stratacat-agent-owned";
export const AGENT_EPHEMERAL_ATTR = "stratacat-agent-ephemeral";
export const AGENT_HANDOFF_ATTR = "stratacat-agent-handoff";

export function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) {
    return fallback;
  }
  return Math.max(min, Math.min(max, Math.round(n)));
}

export function normalizeKeepTabs(value, fallback = "handed_off") {
  return ["none", "handed_off", "all"].includes(value) ? value : fallback;
}

export function computeSessionTimings({
  now = Date.now(),
  ttlMs = null,
  ttlS = null,
  hardTtlS = null,
  orphanGraceS = DEFAULT_ORPHAN_GRACE_S,
} = {}) {
  const requestedMs = ttlMs != null
    ? Number(ttlMs)
    : ttlS != null
      ? Number(ttlS) * 1000
      : DEFAULT_IDLE_TTL_MS;
  const idleTtlMs = clampInt(
    Number.isFinite(requestedMs) && requestedMs > 0 ? requestedMs : DEFAULT_IDLE_TTL_MS,
    DEFAULT_IDLE_TTL_MS,
    1000,
    MAX_SESSION_TTL_MS,
  );
  const requestedHardMs = hardTtlS != null ? Number(hardTtlS) * 1000 : MAX_SESSION_TTL_MS;
  const hardTtlMs = clampInt(
    Number.isFinite(requestedHardMs) && requestedHardMs > 0 ? requestedHardMs : MAX_SESSION_TTL_MS,
    MAX_SESSION_TTL_MS,
    idleTtlMs,
    MAX_SESSION_TTL_MS,
  );
  const hardExpiresAt = now + hardTtlMs;
  const expiresAt = Math.min(hardExpiresAt, now + idleTtlMs);
  const graceS = clampInt(orphanGraceS, DEFAULT_ORPHAN_GRACE_S, 1, MAX_ORPHAN_GRACE_S);
  return {
    createdAt: now,
    lastActivityAt: now,
    idleTtlMs,
    expiresAt,
    hardExpiresAt,
    orphanGraceS: graceS,
  };
}

export function renewSessionExpiry(session, { now = Date.now(), ttlS = null, ttlMs = null } = {}) {
  const requestedMs = ttlMs != null
    ? Number(ttlMs)
    : ttlS != null
      ? Number(ttlS) * 1000
      : session.idleTtlMs || DEFAULT_IDLE_TTL_MS;
  const stepMs = clampInt(requestedMs, session.idleTtlMs || DEFAULT_IDLE_TTL_MS, 1000, MAX_SESSION_TTL_MS);
  const hardLimit = session.hardExpiresAt ?? (session.createdAt + MAX_SESSION_TTL_MS);
  session.lastActivityAt = now;
  session.idleTtlMs = stepMs;
  session.expiresAt = Math.min(hardLimit, Math.max(session.expiresAt ?? 0, now + stepMs));
  return {
    expiresAt: session.expiresAt,
    hardExpiresAt: hardLimit,
    lastActivityAt: session.lastActivityAt,
  };
}

export function summarizeHolder(session) {
  if (!session) {
    return null;
  }
  return {
    session_id: session.id,
    client_id: session.clientId ?? "",
    client_name: session.clientName ?? "",
    purpose: session.purpose ?? "",
    pid: Number.isInteger(session.peerPid) ? session.peerPid : null,
    started_at: session.createdAt,
    last_activity_at: session.lastActivityAt ?? session.createdAt,
    expires_at: session.expiresAt,
    hard_expires_at: session.hardExpiresAt ?? (session.createdAt + MAX_SESSION_TTL_MS),
    connected: Boolean(session.connectionId),
    orphan_deadline_at: session.orphanDeadlineAt ?? null,
    status: session.status,
  };
}

/**
 * Select a takeover candidate among active sessions on a brand.
 * Prefers the oldest idle session; without `force`, requires idle >= takeoverIdleMs.
 */
export function selectTakeoverCandidate(sessions, {
  now = Date.now(),
  force = false,
  takeoverIdleMs = DEFAULT_TAKEOVER_IDLE_S * 1000,
} = {}) {
  if (!Array.isArray(sessions) || !sessions.length) {
    return null;
  }
  const sorted = [...sessions].sort(
    (a, b) => (a.lastActivityAt ?? a.createdAt ?? 0) - (b.lastActivityAt ?? b.createdAt ?? 0),
  );
  if (force) {
    return sorted[0];
  }
  return sorted.find(s => (now - (s.lastActivityAt ?? s.createdAt ?? 0)) >= takeoverIdleMs) ?? null;
}

/**
 * Per-tab FIFO mutation queue with bounded depth and zero cross-tab contention.
 */
export class TabActionQueue {
  constructor(maxDepth = MAX_TAB_QUEUE_DEPTH) {
    this.maxDepth = maxDepth;
    this._tail = Promise.resolve();
    this._depth = 0;
  }

  get depth() {
    return this._depth;
  }

  enqueue(task, onFull) {
    if (this._depth >= this.maxDepth) {
      if (typeof onFull === "function") {
        throw onFull(this._depth, this.maxDepth);
      }
      const err = new Error(`Per-tab action queue is full (${this.maxDepth})`);
      err.agentCode = "queue_full";
      throw err;
    }
    this._depth += 1;
    const run = this._tail.then(
      () => task(),
      () => task(),
    );
    const settled = run.finally(() => {
      this._depth = Math.max(0, this._depth - 1);
    });
    this._tail = settled.catch(() => {});
    return settled;
  }

  drain() {
    return this._tail;
  }
}

/**
 * Bounded per-session event ring supporting both live push callbacks and
 * cursor-based `events.poll({ since_seq })` + action delta snapshots.
 */
export class SessionEventRing {
  constructor({ maxEntries = DEFAULT_EVENT_RING_SIZE, now = () => Date.now() } = {}) {
    this.maxEntries = maxEntries;
    this._now = now;
    this._seq = 0;
    this._entries = [];
    this._listeners = new Set();
  }

  get seq() {
    return this._seq;
  }

  addListener(fn) {
    if (typeof fn === "function") {
      this._listeners.add(fn);
    }
    return () => this._listeners.delete(fn);
  }

  emit(type, payload = {}) {
    const safePayload = payload && typeof payload === "object" ? { ...payload } : {};
    if (Object.prototype.hasOwnProperty.call(safePayload, "type") && safePayload.type !== type) {
      if (type.startsWith("dialog_") && !Object.prototype.hasOwnProperty.call(safePayload, "dialog_type")) {
        safePayload.dialog_type = safePayload.type;
      } else if (type === "prompt_blocked" && !Object.prototype.hasOwnProperty.call(safePayload, "prompt_type")) {
        safePayload.prompt_type = safePayload.type;
      }
      delete safePayload.type;
    }
    const entry = {
      seq: ++this._seq,
      ts: this._now(),
      ...safePayload,
      type,
    };
    this._entries.push(entry);
    if (this._entries.length > this.maxEntries) {
      this._entries.splice(0, this._entries.length - this.maxEntries);
    }
    for (const listener of this._listeners) {
      try {
        listener(entry);
      } catch {}
    }
    return entry;
  }

  poll({ sinceSeq = 0, limit = 50 } = {}) {
    const cursor = Math.max(0, Number(sinceSeq) || 0);
    const maxItems = clampInt(limit, 50, 1, this.maxEntries);
    const matched = this._entries.filter(entry => entry.seq > cursor).slice(0, maxItems);
    const nextSeq = matched.length ? matched[matched.length - 1].seq : Math.max(cursor, this._seq);
    return {
      events: matched,
      next_seq: nextSeq,
    };
  }

  tabDeltaSince(cursorSeq) {
    const newTabs = [];
    const closedTabs = [];
    for (const entry of this._entries) {
      if (entry.seq <= cursorSeq) {
        continue;
      }
      if (entry.type === "tab_opened") {
        newTabs.push({
          tab_id: entry.tab_id,
          url: entry.url ?? "",
          opener_tab_id: entry.opener_tab_id ?? null,
        });
      } else if (entry.type === "tab_closed") {
        closedTabs.push({
          tab_id: entry.tab_id,
          url: entry.url ?? "",
          opener_tab_id: entry.opener_tab_id ?? null,
        });
      }
    }
    return { newTabs, closedTabs };
  }
}

/**
 * In-memory advisory locks scoped per (brandUuid, lockName) with TTL and waiter wakeup.
 */
export class AdvisoryBrandLockManager {
  constructor({
    now = () => Date.now(),
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = id => clearTimeout(id),
  } = {}) {
    this._now = now;
    this._setTimer = setTimer;
    this._clearTimer = clearTimer;
    this._locks = new Map();
    this._waiters = new Map();
  }

  _key(brandUuid, name) {
    return `${brandUuid}::${name}`;
  }

  _purgeIfExpired(key) {
    const existing = this._locks.get(key);
    if (existing && existing.expiresAt <= this._now()) {
      if (existing.timer != null) {
        this._clearTimer(existing.timer);
      }
      this._locks.delete(key);
      this._wakeWaiters(key);
      return null;
    }
    return existing ?? null;
  }

  _wakeWaiters(key) {
    const list = this._waiters.get(key);
    if (!list || !list.size) {
      return;
    }
    for (const wake of Array.from(list)) {
      list.delete(wake);
      wake();
    }
    if (!list.size) {
      this._waiters.delete(key);
    }
  }

  _scheduleExpiry(key, entry) {
    if (entry.timer != null) {
      this._clearTimer(entry.timer);
    }
    const delay = Math.max(1, entry.expiresAt - this._now());
    entry.timer = this._setTimer(() => {
      if (this._locks.get(key) === entry) {
        this._locks.delete(key);
        this._wakeWaiters(key);
      }
    }, Math.min(delay, 0x7fffffff));
  }

  async acquire({ brandUuid, name, sessionId, holder = null, ttlS = 60, waitTimeoutS = 0, isAlive = null }) {
    const key = this._key(brandUuid, name);
    const clampedTtlS = clampInt(ttlS, 60, 1, MAX_BRAND_LOCK_TTL_S);
    const deadline = this._now() + clampInt(waitTimeoutS, 0, 0, MAX_BRAND_LOCK_TTL_S) * 1000;

    for (;;) {
      if (typeof isAlive === "function" && !isAlive()) {
        const err = new Error("Session is no longer active");
        err.agentCode = "lease_revoked";
        throw err;
      }
      const current = this._purgeIfExpired(key);
      if (!current || current.sessionId === sessionId) {
        const entry = current ?? { brandUuid, name, sessionId, holder, timer: null };
        entry.holder = holder;
        entry.expiresAt = this._now() + clampedTtlS * 1000;
        this._locks.set(key, entry);
        this._scheduleExpiry(key, entry);
        return { ok: true, name, expires_at: entry.expiresAt };
      }
      const remaining = deadline - this._now();
      if (remaining <= 0) {
        const err = new Error(`Advisory lock "${name}" is held by another session`);
        err.agentCode = "lock_busy";
        err.agentData = {
          name,
          holder: current.holder ?? { session_id: current.sessionId },
          expires_at: current.expiresAt,
        };
        throw err;
      }
      await new Promise(resolve => {
        if (!this._waiters.has(key)) {
          this._waiters.set(key, new Set());
        }
        const set = this._waiters.get(key);
        let done = false;
        const finish = () => {
          if (done) {
            return;
          }
          done = true;
          this._clearTimer(timer);
          set.delete(finish);
          if (!set.size) {
            this._waiters.delete(key);
          }
          resolve();
        };
        const timer = this._setTimer(finish, Math.min(remaining, 0x7fffffff));
        set.add(finish);
      });
    }
  }

  renew({ brandUuid, name, sessionId, ttlS = 60 }) {
    const key = this._key(brandUuid, name);
    const current = this._purgeIfExpired(key);
    if (!current || current.sessionId !== sessionId) {
      const err = new Error(`Advisory lock "${name}" is not held by this session`);
      err.agentCode = "lock_busy";
      err.agentData = {
        name,
        holder: current?.holder ?? null,
      };
      throw err;
    }
    const clampedTtlS = clampInt(ttlS, 60, 1, MAX_BRAND_LOCK_TTL_S);
    current.expiresAt = this._now() + clampedTtlS * 1000;
    this._scheduleExpiry(key, current);
    return { ok: true, name, expires_at: current.expiresAt };
  }

  release({ brandUuid, name, sessionId }) {
    const key = this._key(brandUuid, name);
    const current = this._purgeIfExpired(key);
    if (!current) {
      return { ok: true, name, released: false };
    }
    if (current.sessionId !== sessionId) {
      const err = new Error(`Advisory lock "${name}" is held by another session`);
      err.agentCode = "lock_busy";
      err.agentData = {
        name,
        holder: current.holder ?? { session_id: current.sessionId },
      };
      throw err;
    }
    if (current.timer != null) {
      this._clearTimer(current.timer);
    }
    this._locks.delete(key);
    this._wakeWaiters(key);
    return { ok: true, name, released: true };
  }

  releaseAllForSession(sessionId) {
    let released = 0;
    for (const [key, entry] of Array.from(this._locks.entries())) {
      if (entry.sessionId === sessionId) {
        if (entry.timer != null) {
          this._clearTimer(entry.timer);
        }
        this._locks.delete(key);
        this._wakeWaiters(key);
        released += 1;
      }
    }
    return released;
  }

  listForBrand(brandUuid) {
    const result = [];
    for (const [key, entry] of Array.from(this._locks.entries())) {
      if (entry.brandUuid === brandUuid && this._purgeIfExpired(key)) {
        result.push({
          name: entry.name,
          session_id: entry.sessionId,
          holder: entry.holder ?? null,
          expires_at: entry.expiresAt,
        });
      }
    }
    return result;
  }

  clearAll() {
    for (const entry of this._locks.values()) {
      if (entry.timer != null) {
        this._clearTimer(entry.timer);
      }
    }
    this._locks.clear();
    for (const key of Array.from(this._waiters.keys())) {
      this._wakeWaiters(key);
    }
  }
}

export function isAgentEphemeralTabState(tabState) {
  if (!tabState || typeof tabState !== "object") {
    return false;
  }
  if (tabState.stratacatAgentEphemeral === true) {
    return true;
  }
  const attrs = tabState.attributes ?? tabState.state?.attributes;
  if (!attrs || typeof attrs !== "object") {
    return false;
  }
  return attrs[AGENT_EPHEMERAL_ATTR] === "1" || attrs[AGENT_EPHEMERAL_ATTR] === "true";
}
