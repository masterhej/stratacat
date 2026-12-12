import { clearTimeout, setTimeout } from "resource://gre/modules/Timer.sys.mjs";
import {
  auditDateKey,
  filterAuditEntries,
  isAuditFileExpired,
  sanitizeAuditEntry,
} from "resource:///modules/brandbrowser/core/BrandAgentAuthLogic.mjs";

const AUDIT_DIR_NAME = "agent-audit";
const FLUSH_INTERVAL_MS = 250;
const FLUSH_BATCH_SIZE = 32;
const MAX_DAILY_BYTES = 50 * 1024 * 1024;
const RETENTION_DAYS = 30;
const encoder = new TextEncoder();

export const BrandAgentAudit = {
  _initialized: false,
  _dir: null,
  _pending: [],
  _flushTimer: null,
  _flushPromise: Promise.resolve(),
  _dailyBytes: new Map(),
  _dailyFull: new Set(),
  _lastRotationDate: null,

  async init(profileDir = PathUtils.profileDir) {
    if (this._initialized && this._dir) {
      return;
    }
    this._dir = PathUtils.join(profileDir, AUDIT_DIR_NAME);
    try {
      await IOUtils.makeDirectory(this._dir, { permissions: 0o700, createAncestors: true });
      await IOUtils.setPermissions(this._dir, 0o700).catch(() => {});
      await this._rotateOldFiles();
      this._lastRotationDate = auditDateKey(Date.now());
    } catch (ex) {
      console.error("BrandAgentAudit: failed to initialize audit directory", ex);
    }
    this._initialized = true;
  },

  async _rotateOldFiles() {
    if (!this._dir) {
      return;
    }
    try {
      const children = await IOUtils.getChildren(this._dir);
      const now = Date.now();
      for (const childPath of children) {
        const name = PathUtils.filename(childPath);
        if (isAuditFileExpired(name, now, RETENTION_DAYS)) {
          await IOUtils.remove(childPath, { ignoreAbsent: true }).catch(() => {});
        }
      }
      for (const key of Array.from(this._dailyBytes.keys())) {
        if (isAuditFileExpired(`${key}.jsonl`, now, RETENTION_DAYS)) {
          this._dailyBytes.delete(key);
        }
      }
      for (const key of Array.from(this._dailyFull)) {
        if (isAuditFileExpired(`${key}.jsonl`, now, RETENTION_DAYS)) {
          this._dailyFull.delete(key);
        }
      }
    } catch {}
  },

  recordInternalEvent({
    event = "internal_event",
    brand = "",
    session = "",
    client = "browser",
    tab = "",
    url = "",
    outcome = "ok",
    errorCode = null,
    params = {},
  } = {}) {
    return this.record({
      ts: new Date().toISOString(),
      session,
      client,
      brand,
      tab,
      method: `internal.${String(event || "event")}`,
      params,
      url,
      outcome,
      ms: 0,
      errorCode,
    });
  },

  record(rawEntry) {
    const entry = sanitizeAuditEntry(rawEntry);
    if (!this._dir) {
      try {
        this._dir = PathUtils.join(PathUtils.profileDir, AUDIT_DIR_NAME);
      } catch {
        return entry;
      }
    }
    this._pending.push(entry);
    if (this._pending.length >= FLUSH_BATCH_SIZE) {
      this.flush().catch(console.error);
    } else if (this._flushTimer == null) {
      this._flushTimer = setTimeout(() => {
        this._flushTimer = null;
        this.flush().catch(console.error);
      }, FLUSH_INTERVAL_MS);
    }
    return entry;
  },

  flush() {
    if (this._flushTimer != null) {
      clearTimeout(this._flushTimer);
      this._flushTimer = null;
    }
    if (!this._pending.length || !this._dir) {
      return this._flushPromise;
    }
    const batch = this._pending.splice(0, this._pending.length);
    this._flushPromise = this._flushPromise.then(() => this._writeBatch(batch)).catch(ex => {
      console.error("BrandAgentAudit: flush failed", ex);
    });
    return this._flushPromise;
  },

  async _ensurePrivateAuditFile(filePath, dateKey) {
    if (await IOUtils.exists(filePath)) {
      return;
    }
    // Create atomically with 0600 permissions to avoid umask TOCTOU exposure (#37).
    const temp = await IOUtils.createUniqueFile(this._dir, `.${dateKey}.`, 0o600);
    try {
      await IOUtils.move(temp, filePath, { noOverwrite: true });
    } catch {
      // Another flush created it first; ensure permissions remain strict.
      await IOUtils.remove(temp, { ignoreAbsent: true }).catch(() => {});
    }
    await IOUtils.setPermissions(filePath, 0o600).catch(() => {});
  },

  async _writeBatch(batch) {
    await IOUtils.makeDirectory(this._dir, { permissions: 0o700, createAncestors: true });
    await IOUtils.setPermissions(this._dir, 0o700).catch(() => {});

    const todayKey = auditDateKey(Date.now());
    if (this._lastRotationDate !== todayKey) {
      this._lastRotationDate = todayKey;
      await this._rotateOldFiles();
    }

    const byDate = new Map();
    for (const entry of batch) {
      const dateKey = auditDateKey(Date.parse(entry.ts) || Date.now());
      if (!byDate.has(dateKey)) {
        byDate.set(dateKey, []);
      }
      byDate.get(dateKey).push(JSON.stringify(entry) + "\n");
    }

    for (const [dateKey, lines] of byDate.entries()) {
      if (this._dailyFull.has(dateKey)) {
        continue;
      }
      const filePath = PathUtils.join(this._dir, `${dateKey}.jsonl`);
      let currentBytes = this._dailyBytes.get(dateKey);
      if (currentBytes === undefined) {
        try {
          const st = await IOUtils.stat(filePath);
          currentBytes = Number(st?.size) || 0;
        } catch {
          currentBytes = 0;
        }
      }
      if (currentBytes >= MAX_DAILY_BYTES) {
        this._dailyFull.add(dateKey);
        continue;
      }

      // Append as many leading lines as fit within the 50 MiB/day cap, then mark day full.
      const accepted = [];
      let acceptedBytes = 0;
      for (const line of lines) {
        const lineBytes = encoder.encode(line).byteLength;
        if (currentBytes + acceptedBytes + lineBytes > MAX_DAILY_BYTES) {
          this._dailyFull.add(dateKey);
          break;
        }
        accepted.push(line);
        acceptedBytes += lineBytes;
      }
      if (!accepted.length) {
        continue;
      }

      await this._ensurePrivateAuditFile(filePath, dateKey);
      const bytes = encoder.encode(accepted.join(""));
      await IOUtils.write(filePath, bytes, { mode: "appendOrCreate" });
      await IOUtils.setPermissions(filePath, 0o600).catch(() => {});
      this._dailyBytes.set(dateKey, currentBytes + bytes.byteLength);
      if (currentBytes + bytes.byteLength >= MAX_DAILY_BYTES) {
        this._dailyFull.add(dateKey);
      }
    }
  },

  async query({ brand = "", allowedBrands = null, since = null, client = "", method = "", session_id = "", limit = 100, cursor = 0 } = {}) {
    await this.flush();
    if (!this._dir) {
      return { entries: [], total: 0, truncated: false };
    }
    const cap = Math.max(1, Math.min(1000, Number(limit) || 100));
    const offset = Math.max(0, Math.floor(Number(cursor) || 0));
    const sessionFilter = String(session_id || "");
    const sinceMs = since != null
      ? (typeof since === "number" ? since : Date.parse(String(since)))
      : null;
    const minDateKey = (sinceMs != null && Number.isFinite(sinceMs)) ? auditDateKey(sinceMs) : null;

    let files = [];
    try {
      const children = await IOUtils.getChildren(this._dir);
      files = children
        .filter(p => {
          const name = PathUtils.filename(p);
          const match = /^(\d{4}-\d{2}-\d{2})\.jsonl$/u.exec(name);
          if (!match) {
            return false;
          }
          return !minDateKey || match[1] >= minDateKey;
        })
        .sort()
        .reverse(); // Newest file first to bound memory and I/O (#37).
    } catch {
      return { entries: [], total: 0, truncated: false };
    }

    const needed = offset + cap + 1;
    const matchedReversed = [];
    for (const filePath of files) {
      if (matchedReversed.length >= needed) {
        break;
      }
      let text = "";
      try {
        text = await IOUtils.readUTF8(filePath);
      } catch {
        continue;
      }
      const lines = text.split("\n");
      for (let i = lines.length - 1; i >= 0 && matchedReversed.length < needed; i--) {
        const trimmed = lines[i].trim();
        if (!trimmed) {
          continue;
        }
        let parsed;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          continue;
        }
        if (sessionFilter && String(parsed?.session ?? "") !== sessionFilter) {
          continue;
        }
        const matched = filterAuditEntries([parsed], {
          brand,
          allowedBrands,
          since,
          client,
          method,
          limit: 1,
        });
        if (matched.length) {
          matchedReversed.push(matched[0]);
        }
      }
    }
    const truncated = matchedReversed.length > offset + cap;
    const page = matchedReversed.slice(offset, offset + cap);
    page.reverse();
    return {
      entries: page,
      total: page.length,
      truncated,
      ...(truncated ? { next_cursor: offset + page.length } : {}),
    };
  },

  async shutdown() {
    await this.flush();
    this._initialized = false;
  },
};
