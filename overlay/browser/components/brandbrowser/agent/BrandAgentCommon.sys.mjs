import { setTimeout, clearTimeout } from "resource://gre/modules/Timer.sys.mjs";
import {
  AGENT_EPHEMERAL_ATTR,
  AGENT_HANDOFF_ATTR,
  AGENT_OWNED_ATTR,
} from "resource:///modules/brandbrowser/core/BrandAgentLifecycle.mjs";

const DEFAULT_VIEWPORT = Object.freeze({ width: 1280, height: 800 });
const SHA256_K = Object.freeze([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function utf8Bytes(value) {
  if (value instanceof Uint8Array) {
    return value;
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return new TextEncoder().encode(String(value ?? ""));
}

function rotateRight(value, bits) {
  return (value >>> bits) | (value << (32 - bits));
}

export function sha256Bytes(value) {
  const input = utf8Bytes(value);
  const bitLengthLow = (input.length << 3) >>> 0;
  const bitLengthHigh = Math.floor(input.length / 0x20000000);
  const paddedLength = (((input.length + 8) >> 6) + 1) << 6;
  const padded = new Uint8Array(paddedLength);
  padded.set(input);
  padded[input.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLength - 4, bitLengthLow, false);
  view.setUint32(paddedLength - 8, bitLengthHigh, false);

  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);
  for (let block = 0; block < paddedLength; block += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(block + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotateRight(w[i - 15], 7) ^ rotateRight(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotateRight(w[i - 2], 17) ^ rotateRight(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h[0];
    let b = h[1];
    let c = h[2];
    let d = h[3];
    let e = h[4];
    let f = h[5];
    let g = h[6];
    let hh = h[7];
    for (let i = 0; i < 64; i++) {
      const s1 = rotateRight(e, 6) ^ rotateRight(e, 11) ^ rotateRight(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (hh + s1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const s0 = rotateRight(a, 2) ^ rotateRight(a, 13) ^ rotateRight(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h[0] = (h[0] + a) >>> 0;
    h[1] = (h[1] + b) >>> 0;
    h[2] = (h[2] + c) >>> 0;
    h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0;
    h[5] = (h[5] + f) >>> 0;
    h[6] = (h[6] + g) >>> 0;
    h[7] = (h[7] + hh) >>> 0;
  }
  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) {
    outView.setUint32(i * 4, h[i], false);
  }
  return out;
}

export function sha256HexString(value) {
  return Array.from(sha256Bytes(value), byte => byte.toString(16).padStart(2, "0")).join("");
}

export function agentError(code, message, data = {}) {
  const error = new Error(String(message ?? code ?? "agent error"));
  error.agentCode = String(code ?? "internal_error");
  error.agentData = data && typeof data === "object" ? data : {};
  if (data && typeof data === "object") {
    Object.assign(error, data);
  }
  return error;
}

export function randomHexToken(bytes = 32) {
  const count = Math.max(1, Math.floor(Number(bytes) || 32));
  const random = new Uint8Array(count);
  const source = globalThis.crypto;
  if (!source || typeof source.getRandomValues !== "function") {
    throw agentError("internal_error", "cryptographically secure randomness is unavailable");
  }
  source.getRandomValues(random);
  return Array.from(random, byte => byte.toString(16).padStart(2, "0")).join("");
}

export function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") {
    return false;
  }
  const da = sha256Bytes(a);
  const db = sha256Bytes(b);
  let diff = 0;
  for (let i = 0; i < da.length; i++) {
    diff |= da[i] ^ db[i];
  }
  return diff === 0;
}

export function numberOrZero(value) {
  const numeric = Number(value ?? 0);
  return Number.isFinite(numeric) ? numeric : 0;
}

export function isSuccessNsResult(status) {
  const code = Number(status ?? 0) >>> 0;
  if (!code) {
    return true;
  }
  try {
    if (typeof Components !== "undefined" && typeof Components.isSuccessCode === "function") {
      return Components.isSuccessCode(code);
    }
  } catch {}
  return (code & 0x80000000) === 0;
}

// A fallback key must not keep a channel without nsIIdentChannel alive.
const anonymousChannelKeys = new WeakMap();

export function channelCorrelationKey(channel) {
  if (!channel) {
    return null;
  }
  try {
    if (typeof Ci !== "undefined" && Ci.nsIIdentChannel && channel instanceof Ci.nsIIdentChannel &&
        channel.channelId != null) {
      return channel.channelId;
    }
  } catch {}
  try {
    if (channel.channelId != null) {
      return channel.channelId;
    }
  } catch {}
  if (!anonymousChannelKeys.has(channel)) {
    anonymousChannelKeys.set(channel, Symbol());
  }
  return anonymousChannelKeys.get(channel);
}

export function effectiveTabUrl(record) {
  for (const url of [record?.pendingAuthChallenge?.url, record?.pendingAuthPrompt?.url]) {
    if (typeof url === "string" && url) {
      return url;
    }
  }
  const current = record?.browser?.currentURI?.spec;
  return current && current !== "about:blank" ? current : record?.url || current || "";
}

export function rememberBlockedPromptUrl(record, result) {
  const current = record.browser?.currentURI?.spec;
  if (result.outcome === "prompt_blocked" && typeof result.url === "string" &&
      result.url && result.url !== "about:blank" && (!current || current === "about:blank")) {
    record.url = result.url;
  }
}

export function clearHttpAuthState(session, record) {
  const pending = record.pendingAuthPrompt;
  record.pendingAuthPrompt = null;
  record.pendingAuthChallenge = null;
  if (Array.isArray(session?.blockedPrompts)) {
    session.blockedPrompts = session.blockedPrompts.filter(
      prompt => !(prompt.tab_id === record.id && prompt.type === "http_auth"),
    );
  }
  pending?.resolve?.({ ok: false });
}

export function summarizeDialog(dialog) {
  return {
    dialog_id: dialog.id,
    tab_id: dialog.tabId,
    type: dialog.type,
    message: dialog.message ?? "",
    default_value: dialog.defaultValue ?? "",
    url: dialog.url ?? "",
    created_at: dialog.createdAt,
  };
}

export function arrayInputStreamForBytes(bytes) {
  if (typeof Cc !== "undefined" && Cc?.["@mozilla.org/io/arraybuffer-input-stream;1"] && Ci?.nsIArrayBufferInputStream) {
    const stream = Cc["@mozilla.org/io/arraybuffer-input-stream;1"].createInstance(Ci.nsIArrayBufferInputStream);
    if (typeof stream.setData === "function") {
      try {
        stream.setData(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        return stream;
      } catch {
        try {
          stream.setData(bytes, 0, bytes.byteLength);
          return stream;
        } catch {}
      }
    }
  }
  if (typeof Cc !== "undefined" && Cc?.["@mozilla.org/storagestream;1"] && Cc?.["@mozilla.org/binaryoutputstream;1"]) {
    const storage = Cc["@mozilla.org/storagestream;1"].createInstance(Ci.nsIStorageStream);
    storage.init(8192, Math.max(1, bytes.byteLength), null);
    const binaryOut = Cc["@mozilla.org/binaryoutputstream;1"].createInstance(Ci.nsIBinaryOutputStream);
    binaryOut.setOutputStream(storage.getOutputStream(0));
    if (bytes.byteLength) {
      binaryOut.writeByteArray(Array.from(bytes));
    }
    binaryOut.close();
    return storage.newInputStream(0);
  }
  throw agentError("internal_error", "Unable to construct an input stream for byte data");
}

export function tabWindow(tab) {
  return tab?.ownerDocument?.defaultView ?? null;
}

export function tabUserContextId(tab) {
  return numberOrZero(
    tab?.linkedBrowser?.browsingContext?.originAttributes?.userContextId ??
      tab?.userContextId ??
      tab?.getAttribute?.("usercontextid"),
  );
}

export function tabJobOwnerId(tab) {
  return numberOrZero(
    tab?.linkedBrowser?._brandAgentJobOwnerId ??
      tab?.linkedBrowser?.browsingContext?.agentJobOwnerId,
  );
}

export function markAgentTabAttributes(tab, { owned = true, ephemeral = true, handoff = false } = {}) {
  if (!tab?.setAttribute) {
    return;
  }
  if (owned) {
    tab.setAttribute(AGENT_OWNED_ATTR, "1");
  } else {
    tab.removeAttribute?.(AGENT_OWNED_ATTR);
  }
  if (ephemeral) {
    tab.setAttribute(AGENT_EPHEMERAL_ATTR, "1");
  } else {
    tab.removeAttribute?.(AGENT_EPHEMERAL_ATTR);
  }
  if (handoff) {
    tab.setAttribute(AGENT_HANDOFF_ATTR, "1");
  } else {
    tab.removeAttribute?.(AGENT_HANDOFF_ATTR);
  }
}

export function normalizeViewport(viewport = {}) {
  const width = Number(viewport?.width ?? DEFAULT_VIEWPORT.width);
  const height = Number(viewport?.height ?? DEFAULT_VIEWPORT.height);
  return {
    width: Number.isFinite(width) ? Math.max(1, Math.min(16384, Math.round(width))) : DEFAULT_VIEWPORT.width,
    height: Number.isFinite(height) ? Math.max(1, Math.min(16384, Math.round(height))) : DEFAULT_VIEWPORT.height,
  };
}

export class KeyedWaiterQueue {
  constructor({
    now = () => Date.now(),
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = id => clearTimeout(id),
  } = {}) {
    this._now = now;
    this._setTimer = setTimer;
    this._clearTimer = clearTimer;
    this._queues = new Map();
  }

  get size() {
    let total = 0;
    for (const queue of this._queues.values()) {
      total += queue.length;
    }
    return total;
  }

  sizeFor(key) {
    return this._queues.get(this._key(key))?.length ?? 0;
  }

  _key(key) {
    return String(key ?? "");
  }

  _remove(key, entry) {
    const mapKey = this._key(key);
    const queue = this._queues.get(mapKey);
    if (!queue) {
      return false;
    }
    const index = queue.indexOf(entry);
    if (index === -1) {
      return false;
    }
    queue.splice(index, 1);
    if (!queue.length) {
      this._queues.delete(mapKey);
    }
    return true;
  }

  wait(key, { timeoutMs = 0, value = undefined, metadata = null } = {}) {
    const mapKey = this._key(key);
    let entry;
    const promise = new Promise((resolve, reject) => {
      entry = {
        key: mapKey,
        metadata,
        resolve,
        reject,
        timer: null,
        settled: false,
      };
      const timeout = Number(timeoutMs) || 0;
      if (timeout > 0) {
        entry.timer = this._setTimer(() => {
          if (this._remove(mapKey, entry) && !entry.settled) {
            entry.settled = true;
            reject(agentError("timeout", `Timed out waiting for ${mapKey}`, {
              key: mapKey,
              timeout_ms: timeout,
            }));
          }
        }, Math.min(timeout, 0x7fffffff));
      }
    });
    if (!this._queues.has(mapKey)) {
      this._queues.set(mapKey, []);
    }
    this._queues.get(mapKey).push(entry);
    promise.key = mapKey;
    promise.waiterValue = value;
    return promise;
  }

  wake(key, value = undefined, { count = 1 } = {}) {
    const queue = this._queues.get(this._key(key));
    if (!queue?.length) {
      return 0;
    }
    const limit = count == null ? queue.length : Math.max(0, Math.floor(Number(count) || 0));
    let woke = 0;
    while (queue.length && woke < limit) {
      const entry = queue.shift();
      if (entry.timer != null) {
        this._clearTimer(entry.timer);
      }
      entry.settled = true;
      woke += 1;
      entry.resolve(value);
    }
    if (!queue.length) {
      this._queues.delete(this._key(key));
    }
    return woke;
  }

  wakeAll(key, value = undefined) {
    return this.wake(key, value, { count: Number.MAX_SAFE_INTEGER });
  }

  cancel(key, reason = "cancelled", { count = Number.MAX_SAFE_INTEGER } = {}) {
    const queue = this._queues.get(this._key(key));
    if (!queue?.length) {
      return 0;
    }
    const limit = Math.max(0, Math.floor(Number(count) || 0));
    const error = reason instanceof Error
      ? reason
      : agentError("lease_revoked", String(reason ?? "cancelled"), { key: this._key(key) });
    let cancelled = 0;
    while (queue.length && cancelled < limit) {
      const entry = queue.shift();
      if (entry.timer != null) {
        this._clearTimer(entry.timer);
      }
      entry.settled = true;
      cancelled += 1;
      entry.reject(error);
    }
    if (!queue.length) {
      this._queues.delete(this._key(key));
    }
    return cancelled;
  }

  cancelAll(reason = "cancelled") {
    let total = 0;
    for (const key of Array.from(this._queues.keys())) {
      total += this.cancel(key, reason);
    }
    return total;
  }
}

export { DEFAULT_VIEWPORT };
