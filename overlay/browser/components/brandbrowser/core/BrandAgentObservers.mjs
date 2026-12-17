import {
  CONTRACT_SENSITIVE_FIELD_PATTERNS,
  CONTRACT_SENSITIVE_HEADER_NAMES,
} from "./BrandAgentContract.generated.mjs";

export const DEFAULT_NETWORK_RING_SIZE = 500;
export const DEFAULT_CONSOLE_RING_SIZE = 200;
export const MAX_TAB_CAPTURE_BYTES = 2 * 1024 * 1024;
export const DEFAULT_CAPTURE_BODY_BYTES = 65536;
export const MAX_PATTERN_LENGTH = 512;

const SENSITIVE_HEADER_SET = new Set(CONTRACT_SENSITIVE_HEADER_NAMES.map(name => name.toLowerCase()));
const SENSITIVE_HEADER_RE = new RegExp(
  `^(?:${CONTRACT_SENSITIVE_HEADER_NAMES.map(n => n.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join("|")})$`,
  "iu",
);
const SENSITIVE_FIELD_RE = new RegExp(CONTRACT_SENSITIVE_FIELD_PATTERNS.sensitive_name_regex, "iu");
export { SENSITIVE_HEADER_SET };
const VALID_CONSOLE_LEVELS = new Set(["log", "info", "warn", "error", "debug"]);

export const DEFAULT_DIALOG_POLICY = Object.freeze({
  alert: "report",
  confirm: "report",
  beforeunload: "report",
  prompt: "report",
});

export function normalizeDialogPolicy(raw = null) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...DEFAULT_DIALOG_POLICY };
  }
  const alert = ["accept", "report"].includes(raw.alert) ? raw.alert : "report";
  const confirm = ["accept", "dismiss", "report"].includes(raw.confirm) ? raw.confirm : "report";
  const beforeunload = ["accept", "report"].includes(raw.beforeunload) ? raw.beforeunload : "report";
  const prompt = raw.prompt === "report" ? "report" : "report";
  return { alert, confirm, beforeunload, prompt };
}

export function normalizeDialogType(rawType) {
  const type = String(rawType ?? "alert").toLowerCase();
  switch (type) {
    case "confirmcheck":
    case "confirmex":
      return "confirm";
    case "alertcheck":
      return "alert";
    case "promptcheck":
      return "prompt";
    default:
      return type;
  }
}

export function resolveDialogPolicyDecision(policy = DEFAULT_DIALOG_POLICY, type = "alert", beforeUnloadOverride = null) {
  const normalizedType = normalizeDialogType(type);
  if (normalizedType === "beforeunload") {
    const mode = beforeUnloadOverride ?? policy?.beforeunload ?? "report";
    if (mode === "accept") {
      return { auto: true, accept: true };
    }
    return { auto: false, accept: false };
  }
  if (normalizedType === "alert") {
    if (policy?.alert === "accept") {
      return { auto: true, accept: true };
    }
    return { auto: false, accept: false };
  }
  if (normalizedType === "confirm") {
    if (policy?.confirm === "accept") {
      return { auto: true, accept: true };
    }
    if (policy?.confirm === "dismiss") {
      return { auto: true, accept: false };
    }
    return { auto: false, accept: false };
  }
  return { auto: false, accept: false };
}

/**
 * Linear-time glob matcher supporting `*` (any sequence) and `?` (single char).
 * Avoids regex backtracking / ReDoS on attacker-controlled URLs or patterns.
 */
export function matchGlob(value, pattern) {
  const str = String(value ?? "");
  const pat = String(pattern ?? "");
  if (pat.length > MAX_PATTERN_LENGTH) {
    return false;
  }
  if (pat === "*") {
    return true;
  }
  let s = 0;
  let p = 0;
  let starIdx = -1;
  let matchIdx = 0;
  while (s < str.length) {
    if (p < pat.length && (pat[p] === "?" || pat[p] === str[s])) {
      s++;
      p++;
    } else if (p < pat.length && pat[p] === "*") {
      starIdx = p;
      matchIdx = s;
      p++;
    } else if (starIdx !== -1) {
      p = starIdx + 1;
      matchIdx++;
      s = matchIdx;
    } else {
      return false;
    }
  }
  while (p < pat.length && pat[p] === "*") {
    p++;
  }
  return p === pat.length;
}

export function matchUrlPattern(url, pattern, matchMode = "glob") {
  const value = String(url ?? "");
  const pat = String(pattern ?? "");
  if (!pat || pat.length > MAX_PATTERN_LENGTH) {
    return false;
  }
  if (matchMode === "regex") {
    try {
      return new RegExp(pat).test(value);
    } catch {
      return false;
    }
  }
  return matchGlob(value, pat);
}

export function extractUrlOrigin(url) {
  try {
    const parsed = new URL(String(url ?? ""));
    return parsed.origin === "null" ? `${parsed.protocol}//` : parsed.origin;
  } catch {
    return "";
  }
}

export function classifyBlockReason(url, fallbackReason = "origin_not_allowed") {
  const raw = String(url ?? "").trim();
  try {
    const parsed = new URL(raw);
    if (parsed.href !== "about:blank" && parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return "scheme";
    }
    return fallbackReason;
  } catch {
    return fallbackReason;
  }
}

export function formatBlockAttribution({
  url = "",
  reason = null,
  stage = "document",
} = {}) {
  const finalReason = reason || classifyBlockReason(url, "origin_not_allowed");
  const origin = extractUrlOrigin(url);
  let hint = "";
  if (finalReason === "origin_not_allowed" && origin) {
    hint = `add ${origin} to brand allowlist`;
  } else if (finalReason === "scheme") {
    hint = "only http:// and https:// URLs are permitted for agent navigation";
  } else if (finalReason === "private_address") {
    hint = "private or loopback destination blocked by brand route policy";
  }
  return {
    url: String(url ?? ""),
    origin,
    reason: finalReason,
    stage: String(stage || "document"),
    hint,
  };
}

// Match nsHttpChannelAuthProvider's default port, unbracketed host, and directory scope.
export function httpAuthTarget(url, channelPort, channelHost) {
  const parsed = new URL(url);
  const rawHost = typeof channelHost === "string" && channelHost ? channelHost : parsed.hostname;
  const host = rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
  return {
    url,
    origin: parsed.origin,
    scheme: parsed.protocol.slice(0, -1),
    host,
    port: typeof channelPort === "number" ? channelPort : (parsed.port ? Number(parsed.port) : -1),
    path: parsed.pathname.slice(0, parsed.pathname.lastIndexOf("/") + 1) || "/",
  };
}

export function parseWwwAuthenticate(headerValue) {
  const raw = String(headerValue ?? "").trim();
  if (!raw) {
    return { authType: "basic", realm: "" };
  }
  const spaceIdx = raw.indexOf(" ");
  const scheme = (spaceIdx === -1 ? raw : raw.slice(0, spaceIdx)).trim().toLowerCase() || "basic";
  const realmMatch = /realm\s*=\s*(?:"([^"]*)"|([^\s,]+))/iu.exec(raw);
  const realm = realmMatch ? (realmMatch[1] ?? realmMatch[2] ?? "") : "";
  return { authType: scheme, realm };
}

export function redactHeaders(headers = null) {
  if (!headers || typeof headers !== "object") {
    return {};
  }
  const out = {};
  const entries = headers instanceof Map
    ? Array.from(headers.entries())
    : Array.isArray(headers)
      ? headers
      : Object.entries(headers);
  for (const [rawKey, rawVal] of entries) {
    const key = String(rawKey ?? "").trim();
    if (!key) {
      continue;
    }
    if (SENSITIVE_HEADER_RE.test(key)) {
      out[key.toLowerCase()] = "[REDACTED]";
    } else {
      out[key.toLowerCase()] = String(rawVal ?? "");
    }
  }
  return out;
}

export function redactBodySecrets(body, mime = "") {
  const text = String(body ?? "");
  if (!text) {
    return text;
  }
  const lowerMime = String(mime ?? "").toLowerCase();
  if (lowerMime.includes("application/x-www-form-urlencoded")) {
    return text.split("&").map(pair => {
      const idx = pair.indexOf("=");
      if (idx <= 0) {
        return pair;
      }
      const key = pair.slice(0, idx);
      let decoded = key;
      try {
        decoded = decodeURIComponent(key);
      } catch {}
      return SENSITIVE_FIELD_RE.test(decoded) ? `${key}=[REDACTED]` : pair;
    }).join("&");
  }
  if (lowerMime.includes("json")) {
    try {
      const parsed = JSON.parse(text);
      const scrub = val => {
        if (Array.isArray(val)) {
          return val.map(scrub);
        }
        if (val && typeof val === "object") {
          const copy = {};
          for (const [k, v] of Object.entries(val)) {
            if (SENSITIVE_FIELD_RE.test(k) && (typeof v === "string" || typeof v === "number")) {
              copy[k] = "[REDACTED]";
            } else {
              copy[k] = scrub(v);
            }
          }
          return copy;
        }
        return val;
      };
      return JSON.stringify(scrub(parsed));
    } catch {
      // Truncated or partial JSON: apply regex fallback so sensitive fields are never exposed raw.
      return text
        .replace(
          /("[^"]*(?:passw|pwd|secret|token|api[-_]?key|cvv|cvc|ssn|otp|2fa|auth)[^"]*"\s*:\s*)(?:"(?:\\.|[^"\\])*"|-?\d+(?:\.\d+)?)/giu,
          '$1"[REDACTED]"',
        )
        .replace(
          /("[^"]*(?:passw|pwd|secret|token|api[-_]?key|cvv|cvc|ssn|otp|2fa|auth)[^"]*"\s*:\s*)"[^"]*$/giu,
          '$1"[REDACTED]"',
        );
    }
  }
  return text;
}

export function classifyResourceType(externalContentPolicyType, nameHint = "") {
  // Gecko nsIContentPolicy constants:
  // TYPE_DOCUMENT = 6, TYPE_SUBDOCUMENT = 7, TYPE_XMLHTTPREQUEST = 11, TYPE_FETCH = 34
  switch (Number(externalContentPolicyType)) {
    case 6:
      return "document";
    case 7:
      return "subdocument";
    case 11:
      return "xhr";
    case 34:
      return "fetch";
    default: {
      const hint = String(nameHint ?? "").toLowerCase();
      if (["document", "subdocument", "xhr", "fetch"].includes(hint)) {
        return hint;
      }
      return "other";
    }
  }
}

export function nsResultName(status) {
  const code = Number(status) >>> 0;
  if (!code) {
    return null;
  }
  if (typeof Cr !== "undefined") {
    for (const name of ["NS_ERROR_NET_ERROR_RESPONSE", "NS_ERROR_NET_EMPTY_RESPONSE"]) {
      if ((Cr[name] >>> 0) === code) {
        return name;
      }
    }
  }
  const KNOWN = {
    0x804b001e: "NS_ERROR_UNKNOWN_HOST",
    0x804b000d: "NS_ERROR_CONNECTION_REFUSED",
    0x804b000e: "NS_ERROR_NET_TIMEOUT",
    0x804b0014: "NS_ERROR_NET_RESET",
    0x804b0047: "NS_ERROR_NET_INTERRUPT",
    0x804b0010: "NS_ERROR_OFFLINE",
    0x804b001f: "NS_ERROR_REDIRECT_LOOP",
    0x804b0048: "NS_ERROR_PROXY_CONNECTION_REFUSED",
    0x804b002a: "NS_ERROR_UNKNOWN_PROXY_HOST",
    0x805a1ff3: "SEC_ERROR_UNKNOWN_ISSUER",
    0x805a1ff4: "SEC_ERROR_EXPIRED_CERTIFICATE",
    0x805a2ff4: "SSL_ERROR_BAD_CERT_DOMAIN",
    0x804b0002: "NS_BINDING_ABORTED",
    0x804b0003: "NS_BINDING_REDIRECTED",
    0x804b0004: "NS_BINDING_RETARGETED",
    0x804b0011: "NS_ERROR_NO_CONTENT",
    0x804b0023: "NS_ERROR_NET_ERROR_RESPONSE",
    0x804b0024: "NS_ERROR_NET_EMPTY_RESPONSE",
    0x80004004: "NS_ERROR_ABORT",
    0x804b0033: "NS_ERROR_DOCUMENT_NOT_CACHED",
    0x804b004d: "NS_ERROR_NET_INADEQUATE_SECURITY",
  };
  return KNOWN[code] ?? `NS_ERROR_0x${code.toString(16).toUpperCase()}`;
}

export function isNonFatalNavigationError(errorName, httpStatus) {
  switch (errorName) {
    case "NS_BINDING_ABORTED":
    case "NS_ERROR_ABORT":
    case "NS_BINDING_REDIRECTED":
    case "NS_BINDING_RETARGETED":
    case "NS_ERROR_NO_CONTENT":
      return true;
    // These failures can accompany an HTTP error page. Without an HTTP
    // error status they still indicate a failed navigation.
    case "NS_ERROR_NET_EMPTY_RESPONSE":
    case "NS_ERROR_NET_ERROR_RESPONSE":
    case "NS_ERROR_FAILURE":
    case "NS_ERROR_0x80004005":
      return Number(httpStatus) >= 400;
    default:
      return false;
  }
}

export function concreteMime(value) {
  const mime = String(value ?? "").split(";", 1)[0].trim().toLowerCase();
  return mime === "application/x-unknown-content-type" ? "" : mime;
}

function updateResponseMetadata(entry, status, mime, bytes) {
  if (Number.isFinite(Number(status)) && Number(status) > 0) {
    entry.status = Number(status);
  }
  entry.mime = concreteMime(mime) || entry.mime;
  if (Number.isInteger(Number(bytes)) && Number(bytes) > 0) {
    entry.bytes = Number(bytes);
  }
}

const BACKGROUND_NETWORK_TYPES = new Set(["beacon", "ping", "image", "media", "font", "stylesheet"]);

function compactNetworkPath(rawUrl) {
  const raw = String(rawUrl ?? "");
  if (!raw) {
    return "";
  }
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.pathname || "/";
    }
  } catch {
    // Fall through to deterministic query/fragment stripping for relative URLs.
  }
  return raw.split("#", 1)[0].split("?", 1)[0];
}

function isBackgroundNetworkEntry(entry) {
  return BACKGROUND_NETWORK_TYPES.has(String(entry?.type ?? "").toLowerCase());
}

function completionPriority(entry) {
  const status = Number(entry?.status);
  const failed = entry?.blocked || entry?.net_error || (Number.isFinite(status) && status > 0 && (status < 200 || status >= 300));
  if (failed) {
    return 0;
  }
  if (["POST", "PUT", "PATCH", "DELETE"].includes(String(entry?.method ?? "").toUpperCase())) {
    return 1;
  }
  return 2;
}

export class TabNetworkRing {
  constructor({ maxEntries = DEFAULT_NETWORK_RING_SIZE, maxCaptureBytes = MAX_TAB_CAPTURE_BYTES } = {}) {
    this._maxEntries = Math.max(10, Number(maxEntries) || DEFAULT_NETWORK_RING_SIZE);
    this._maxCaptureBytes = Math.max(64, Number(maxCaptureBytes) || MAX_TAB_CAPTURE_BYTES);
    this._gen = 0;
    this._completionSeq = 0;
    this._entries = [];
    this._byId = new Map();
    this._inFlight = new Map();
    this._keyById = new Map();
    this._captureRules = [];
    this._bodies = new Map();
    this._capturedBytes = 0;
    this._lastActivityAt = Date.now();
    this._idleListeners = new Set();
  }

  get gen() {
    return this._gen;
  }

  get completionSeq() {
    return this._completionSeq;
  }

  get inFlightCount() {
    return this._inFlight.size;
  }

  countInFlight({ excludeBackground = true, startedAfterGen = 0, types = null, now = Date.now() } = {}) {
    this.pruneStaleInFlight(now);
    const afterGen = Math.max(0, Number(startedAfterGen) || 0);
    let count = 0;
    for (const entry of this._inFlight.values()) {
      if (excludeBackground && isBackgroundNetworkEntry(entry)) {
        continue;
      }
      if (Number(entry.gen) <= afterGen) {
        continue;
      }
      if (types && !types.includes(entry.type)) {
        continue;
      }
      count++;
    }
    return count;
  }

  idleDurationMs(now = Date.now()) {
    if (this._inFlight.size > 0) {
      return 0;
    }
    return Math.max(0, now - this._lastActivityAt);
  }

  onActivityChange(listener) {
    this._idleListeners.add(listener);
    return () => this._idleListeners.delete(listener);
  }

  _notifyActivity(kind, entry) {
    const activity = {
      kind, gen: entry?.gen, type: entry?.type, background: isBackgroundNetworkEntry(entry),
    };
    for (const listener of Array.from(this._idleListeners)) {
      try {
        listener(activity);
      } catch {}
    }
  }

  addCaptureRule({ urlGlob, maxBodyBytes = DEFAULT_CAPTURE_BODY_BYTES } = {}) {
    const glob = String(urlGlob ?? "").trim();
    if (!glob || glob.length > MAX_PATTERN_LENGTH) {
      return this.listCaptureRules();
    }
    const capped = Math.max(1, Math.min(this._maxCaptureBytes, Number(maxBodyBytes) || DEFAULT_CAPTURE_BODY_BYTES));
    const existing = this._captureRules.find(rule => rule.urlGlob === glob);
    if (existing) {
      existing.maxBodyBytes = capped;
    } else {
      this._captureRules.push({ urlGlob: glob, maxBodyBytes: capped });
    }
    return this.listCaptureRules();
  }

  clearCaptureRules() {
    this._captureRules.length = 0;
    this._bodies.clear();
    this._capturedBytes = 0;
    return [];
  }

  listCaptureRules() {
    return this._captureRules.map(rule => rule.urlGlob);
  }

  shouldCapture(url) {
    for (const rule of this._captureRules) {
      if (matchGlob(url, rule.urlGlob)) {
        return rule;
      }
    }
    return null;
  }

  _appendEntry(entry) {
    this._entries.push(entry);
    this._byId.set(entry.id, entry);
    while (this._entries.length > this._maxEntries) {
      const dropped = this._entries.shift();
      this._byId.delete(dropped.id);
      if (this._keyById.has(dropped.id)) {
        this._finishEntry(dropped, entry.started_at, true);
      }
      const body = this._bodies.get(dropped.id);
      if (body) {
        this._capturedBytes = Math.max(0, this._capturedBytes - body.byteLength);
        this._bodies.delete(dropped.id);
      }
    }
    return entry;
  }

  _finishEntry(entry, now, pruned = false) {
    const key = this._keyById.get(entry.id);
    this._keyById.delete(entry.id);
    this._inFlight.delete(key);
    entry.ms = Math.max(0, now - entry.started_at);
    entry.finished = true;
    const onPruned = entry.onPruned;
    entry.isPending = null;
    entry.onPruned = null;
    if (pruned) {
      onPruned?.(key);
    }
  }

  _markCompleted(entry, now) {
    if (!entry || entry.completion_seq) {
      return;
    }
    entry.completion_seq = ++this._completionSeq;
    this._lastActivityAt = now;
    const redirect = entry.type === "document" && !entry.blocked && !entry.net_error &&
      entry.status >= 300 && entry.status < 400 && entry.status !== 304;
    this._notifyActivity(redirect ? "redirect" : "finish", entry);
  }

  _notifyPruned(entries, now) {
    if (!entries.length) return;
    // Listeners can synchronously recount channels. Finish the batch first.
    this._lastActivityAt = now;
    for (const entry of entries) this._notifyActivity("prune", entry);
  }

  pruneStaleInFlight(now = Date.now()) {
    const pruned = [];
    for (const entry of this._inFlight.values()) {
      try {
        if (entry.isPending?.(now - entry.started_at) === false) {
          this._finishEntry(entry, now, true);
          pruned.push(entry);
        }
      } catch {
        // A temporarily inaccessible channel is not evidence of completion.
      }
    }
    this._notifyPruned(pruned, now);
    return pruned.length;
  }

  recordRequestStart({
    key = null,
    method = "GET",
    url = "",
    type = "other",
    requestHeaders = null,
    isPending = null,
    onPruned = null,
    captureEpoch = 0,
    now = Date.now(),
  } = {}) {
    // Auth retries can repeat modify-request without a matching stop.
    const previous = this._inFlight.get(key);
    if (previous) {
      // The same key still belongs to the retry, so do not untrack it.
      this._finishEntry(previous, now);
    }
    const gen = ++this._gen;
    const id = `n${gen}`;
    const entry = {
      id,
      gen,
      capture_epoch: Number(captureEpoch) || 0,
      method: String(method || "GET").toUpperCase(),
      url: String(url ?? ""),
      type: String(type || "other"),
      status: null,
      mime: "",
      bytes: 0,
      ms: 0,
      blocked: null,
      net_error: null,
      started_at: now,
      finished: false,
      isPending,
      onPruned,
      request_headers: redactHeaders(requestHeaders),
      response_headers: null,
    };
    this._appendEntry(entry);
    if (key != null) {
      this._inFlight.set(key, entry);
      this._keyById.set(entry.id, key);
    }
    this._lastActivityAt = now;
    this._notifyActivity("start", entry);
    return entry;
  }

  recordResponse({
    key = null,
    id = null,
    status = 0,
    mime = "",
    responseHeaders = null,
    bytes = 0,
    now = Date.now(),
  } = {}) {
    const entry = (key != null ? this._inFlight.get(key) : null) ?? (id ? this._byId.get(id) : null);
    if (!entry) {
      return null;
    }
    updateResponseMetadata(entry, status, mime, bytes);
    if (responseHeaders) {
      entry.response_headers = redactHeaders(responseHeaders);
    }
    entry.ms = Math.max(0, now - entry.started_at);
    this._lastActivityAt = now;
    return entry;
  }

  recordFinished({
    key = null,
    id = null,
    status = null,
    bytes = null,
    mime = "",
    netError = null,
    now = Date.now(),
  } = {}) {
    const entry = (key != null ? this._inFlight.get(key) : null) ?? (id ? this._byId.get(id) : null);
    if (entry) {
      updateResponseMetadata(entry, status, mime, entry.decodedBytes || bytes);
      if (netError) {
        entry.net_error = String(netError);
      }
      this._finishEntry(entry, now);
      this._markCompleted(entry, now);
    }
    return entry ?? null;
  }

  updateEntryMetrics(entryId, { bytes = null, mime = "" } = {}) {
    const id = String(entryId ?? "");
    for (let index = this._entries.length - 1; index >= 0; index--) {
      const entry = this._entries[index];
      if (entry.id !== id) {
        continue;
      }
      if (Number.isInteger(bytes) && bytes > entry.bytes) {
        entry.bytes = bytes;
      }
      const normalizedMime = concreteMime(mime);
      if (!entry.mime && normalizedMime) {
        entry.mime = normalizedMime;
      }
      return entry;
    }
    return null;
  }

  recordBlocked({
    key = null,
    url = "",
    reason = "origin_not_allowed",
    stage = "document",
    method = "GET",
    type = "document",
    now = Date.now(),
  } = {}) {
    const blocked = formatBlockAttribution({ url, reason, stage });
    if (key != null && this._inFlight.has(key)) {
      const existing = this._inFlight.get(key);
      existing.blocked = blocked;
      this._finishEntry(existing, now);
      this._markCompleted(existing, now);
      return existing;
    }
    const gen = ++this._gen;
    const id = `n${gen}`;
    const entry = {
      id,
      gen,
      method: String(method || "GET").toUpperCase(),
      url: String(url ?? ""),
      type: String(type || "document"),
      status: null,
      mime: "",
      bytes: 0,
      ms: 0,
      blocked,
      net_error: null,
      started_at: now,
      finished: true,
      request_headers: {},
      response_headers: null,
    };
    this._appendEntry(entry);
    this._markCompleted(entry, now);
    return entry;
  }

  recordBodySize(id, bytes, decoded = false) {
    const entry = this._byId.get(id);
    if (entry && bytes > 0 && (decoded || !entry.bytes)) {
      entry.bytes = bytes;
      if (decoded) {
        entry.decodedBytes = bytes;
      }
    }
  }

  recordResponseBody(id, bodyText, { mime = "", truncated = false } = {}) {
    const entry = this._byId.get(String(id ?? ""));
    if (!entry) {
      return false;
    }
    entry.mime ||= concreteMime(mime);
    const effectiveMime = entry.mime;
    const redacted = redactBodySecrets(bodyText, effectiveMime);
    const encoder = new TextEncoder();
    let encoded = encoder.encode(redacted);
    let wasTruncated = Boolean(truncated);
    if (encoded.byteLength > this._maxCaptureBytes) {
      encoded = encoded.subarray(0, this._maxCaptureBytes);
      wasTruncated = true;
    }
    const finalText = wasTruncated ? new TextDecoder("utf-8", { fatal: false }).decode(encoded) : redacted;
    const byteLength = encoded.byteLength;

    const prev = this._bodies.get(entry.id);
    if (prev) {
      this._capturedBytes = Math.max(0, this._capturedBytes - prev.byteLength);
      this._bodies.delete(entry.id);
    }
    // Evict oldest captured bodies to enforce the 2 MiB per-tab cap.
    while (this._capturedBytes + byteLength > this._maxCaptureBytes && this._bodies.size > 0) {
      const oldestKey = this._bodies.keys().next().value;
      const oldest = this._bodies.get(oldestKey);
      this._bodies.delete(oldestKey);
      this._capturedBytes = Math.max(0, this._capturedBytes - (oldest?.byteLength ?? 0));
    }
    this._bodies.set(entry.id, {
      mime: effectiveMime,
      body: finalText,
      byteLength,
      truncated: wasTruncated,
    });
    this._capturedBytes += byteLength;
    if (!entry.bytes && byteLength > 0) {
      entry.bytes = byteLength;
    }
    return true;
  }

  getBody(id, { maxBytes = 20000, captureEpoch = null } = {}) {
    const key = String(id ?? "");
    const entry = this._byId.get(key);
    if (captureEpoch != null && entry && entry.capture_epoch && entry.capture_epoch !== Number(captureEpoch)) {
      return null;
    }
    const record = this._bodies.get(key);
    if (!record) {
      return null;
    }
    const limit = Math.max(1, Math.min(this._maxCaptureBytes, Number(maxBytes) || 20000));
    const encoder = new TextEncoder();
    const bytes = encoder.encode(record.body);
    if (bytes.byteLength <= limit) {
      return {
        id: String(id),
        mime: record.mime,
        body: record.body,
        truncated: record.truncated,
      };
    }
    const sliced = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, limit));
    return {
      id: String(id),
      mime: record.mime,
      body: sliced,
      truncated: true,
    };
  }

  completedSince(sinceCompletionSeq = 0, { excludeBackground = true, limit = 5 } = {}) {
    const after = Math.max(0, Number(sinceCompletionSeq) || 0);
    const capped = Math.max(1, Math.min(50, Number(limit) || 5));
    const matched = [];
    for (const entry of this._entries) {
      if (!entry?.finished || !(Number(entry.completion_seq) > after)) {
        continue;
      }
      if (excludeBackground && isBackgroundNetworkEntry(entry)) {
        continue;
      }
      matched.push(entry);
    }
    matched.sort((a, b) =>
      completionPriority(a) - completionPriority(b)
      || (Number(a.completion_seq) - Number(b.completion_seq)),
    );
    return matched.slice(0, capped).map(entry => ({
      id: entry.id,
      method: entry.method,
      path: compactNetworkPath(entry.url),
      status: entry.status,
      type: entry.type,
      ...((entry.net_error || entry.blocked?.reason) ? { error: entry.net_error || entry.blocked.reason } : {}),
    }));
  }

  clearCapturedBodies() {
    this._bodies.clear();
    this._capturedBytes = 0;
  }

  query({ sinceGen = 0, filter = null, includeBodies = false, maxEntries = 50, captureEpoch = null } = {}) {
    const after = Math.max(0, Number(sinceGen) || 0);
    const limit = Math.max(1, Math.min(this._maxEntries, Number(maxEntries) || 50));
    const urlGlob = filter?.url_glob ? String(filter.url_glob) : null;
    const method = filter?.method ? String(filter.method).toUpperCase() : null;
    const types = Array.isArray(filter?.types) && filter.types.length
      ? new Set(filter.types.map(t => String(t).toLowerCase()))
      : null;

    const matched = [];
    for (const entry of this._entries) {
      if (entry.gen <= after) {
        continue;
      }
      if (captureEpoch != null && entry.capture_epoch && entry.capture_epoch !== Number(captureEpoch)) {
        continue;
      }
      if (urlGlob && !matchGlob(entry.url, urlGlob)) {
        continue;
      }
      if (method && entry.method !== method) {
        continue;
      }
      if (types && !types.has(entry.type)) {
        continue;
      }
      const item = {
        id: entry.id,
        gen: entry.gen,
        method: entry.method,
        url: entry.url,
        status: entry.status,
        type: entry.type,
        mime: entry.mime,
        bytes: entry.bytes,
        ms: entry.ms,
        blocked: entry.blocked,
        ...(entry.net_error ? { net_error: entry.net_error } : {}),
        request_headers: entry.request_headers,
        ...(entry.response_headers ? { response_headers: entry.response_headers } : {}),
      };
      if (includeBodies) {
        const body = this.getBody(entry.id, { maxBytes: 20000, captureEpoch });
        if (body) {
          item.body = body.body;
          item.body_truncated = body.truncated;
        }
      }
      matched.push(item);
    }
    const entries = matched.length > limit ? matched.slice(matched.length - limit) : matched;
    return {
      entries,
      gen: this._gen,
    };
  }

  summary() {
    this.pruneStaleInFlight();
    let failedRequests = 0;
    for (const entry of this._entries) {
      if (entry.blocked || entry.net_error || (Number.isFinite(Number(entry.status)) && Number(entry.status) >= 400)) {
        failedRequests += 1;
      }
    }
    return {
      total: this._entries.length,
      errors: failedRequests,
      total_requests: this._entries.length,
      failed_requests: failedRequests,
      in_flight: this._inFlight.size,
      captured_bodies: this._bodies.size,
    };
  }

  clearInFlight(now = Date.now()) {
    const pruned = Array.from(this._inFlight.values());
    for (const entry of pruned) this._finishEntry(entry, now, true);
    this._notifyPruned(pruned, now);
  }
}

export class TabConsoleRing {
  constructor({ maxEntries = DEFAULT_CONSOLE_RING_SIZE } = {}) {
    this._maxEntries = Math.max(10, Number(maxEntries) || DEFAULT_CONSOLE_RING_SIZE);
    this._gen = 0;
    this._entries = [];
  }

  get gen() {
    return this._gen;
  }

  push({
    level = "log",
    text = "",
    source = "",
    line = 0,
    column = 0,
    timestamp = Date.now(),
    stack = "",
    captureEpoch = 0,
  } = {}) {
    const rawLevel = String(level ?? "log").toLowerCase();
    const normalized = VALID_CONSOLE_LEVELS.has(rawLevel)
      ? rawLevel
      : rawLevel === "warning"
        ? "warn"
        : rawLevel === "trace" || rawLevel === "dir"
          ? "debug"
          : "log";
    const gen = ++this._gen;
    const entry = {
      id: `c${gen}`,
      gen,
      capture_epoch: Number(captureEpoch) || 0,
      level: normalized,
      text: String(text ?? "").slice(0, 4096),
      source: String(source ?? ""),
      line: Number.isFinite(Number(line)) ? Number(line) : 0,
      column: Number.isFinite(Number(column)) ? Number(column) : 0,
      timestamp: Number.isFinite(Number(timestamp)) ? Number(timestamp) : Date.now(),
      ...(stack ? { stack: String(stack).slice(0, 2048) } : {}),
    };
    this._entries.push(entry);
    while (this._entries.length > this._maxEntries) {
      this._entries.shift();
    }
    return entry;
  }

  clear() {
    this._entries.length = 0;
  }

  query({ sinceGen = 0, levels = null, maxEntries = 50, captureEpoch = null } = {}) {
    const after = Math.max(0, Number(sinceGen) || 0);
    const limit = Math.max(1, Math.min(this._maxEntries, Number(maxEntries) || 50));
    const levelSet = Array.isArray(levels) && levels.length
      ? new Set(levels.map(l => String(l).toLowerCase()))
      : null;
    const matched = [];
    for (const entry of this._entries) {
      if (entry.gen <= after) {
        continue;
      }
      if (captureEpoch != null && entry.capture_epoch && entry.capture_epoch !== Number(captureEpoch)) {
        continue;
      }
      if (levelSet && !levelSet.has(entry.level)) {
        continue;
      }
      matched.push({ ...entry });
    }
    const entries = matched.length > limit ? matched.slice(matched.length - limit) : matched;
    return {
      entries,
      gen: this._gen,
    };
  }
}

export class TabNavigationTracker {
  constructor({ requestedUrl = "", action = "goto", waitUntil = "load" } = {}) {
    this.requestedUrl = String(requestedUrl ?? "");
    this.action = String(action || "goto");
    this.waitUntil = String(waitUntil || "load");
    this.started = false;
    this.redirects = [];
    this.httpStatus = null;
    this.blocked = null;
    this.netError = null;
    this.committed = false;
    this.domContentLoaded = false;
    this.loaded = false;
    this.finalUrl = "";
    this.title = "";
    this.staleChannelKeys = new Set();
    this.pendingDocChannels = new Set();
    this._listeners = new Set();
  }

  ignoreChannelKey(key) {
    if (key !== null && key !== undefined && key !== "") {
      this.staleChannelKeys.add(key);
    }
  }

  noteDocChannelStart(key) {
    if (key !== null && key !== undefined && key !== "") {
      this.pendingDocChannels.add(key);
    }
  }

  noteDocChannelStop(key) {
    if (key !== null && key !== undefined && key !== "") {
      this.pendingDocChannels.delete(key);
    }
  }

  noteStart() {
    this.started = true;
  }

  get targetUrl() {
    return this.redirects.at(-1) || this.requestedUrl;
  }

  _shouldIgnoreAboutBlank(url) {
    return this.requestedUrl && this.requestedUrl !== "about:blank" && String(url ?? "") === "about:blank";
  }

  onUpdate(fn) {
    this._listeners.add(fn);
    return () => this._listeners.delete(fn);
  }

  _emit() {
    for (const fn of Array.from(this._listeners)) {
      try {
        fn(this);
      } catch {}
    }
  }

  noteRedirect(url) {
    const next = String(url ?? "");
    if (next && this.redirects[this.redirects.length - 1] !== next) {
      this.redirects.push(next);
    }
    this._emit();
  }

  noteResponseStatus(status) {
    const num = Number(status);
    if (Number.isFinite(num) && num > 0) {
      this.httpStatus = num;
      this._emit();
    }
  }

  noteBlocked(attribution) {
    if (!this.blocked) {
      this.blocked = attribution;
      this._emit();
    }
  }

  noteNetError(errorName) {
    if (errorName && !this.blocked) {
      this.netError = String(errorName);
      this._emit();
    }
  }

  noteCommit(url) {
    if (this._shouldIgnoreAboutBlank(url)) {
      return;
    }
    this.committed = true;
    if (url) {
      this.finalUrl = String(url);
    }
    this._emit();
  }

  noteDomContentLoaded(url, title = "") {
    if (this._shouldIgnoreAboutBlank(url)) {
      return;
    }
    this.committed = true;
    this.domContentLoaded = true;
    if (url) {
      this.finalUrl = String(url);
    }
    if (title) {
      this.title = String(title);
    }
    this._emit();
  }

  noteLoad(url, title = "") {
    if (this._shouldIgnoreAboutBlank(url)) {
      return;
    }
    this.committed = true;
    this.domContentLoaded = true;
    this.loaded = true;
    if (url) {
      this.finalUrl = String(url);
    }
    if (title) {
      this.title = String(title);
    }
    this._emit();
  }

  isMilestoneReached(networkRing = null, now = Date.now(), idleMs = 500) {
    if (this.blocked || this.netError) {
      return true;
    }
    switch (this.waitUntil) {
      case "none":
        return true;
      case "commit":
        return this.committed;
      case "domcontentloaded":
        return this.domContentLoaded;
      case "networkidle":
        return this.loaded && (!networkRing || networkRing.idleDurationMs(now) >= idleMs);
      case "load":
      default:
        return this.loaded;
    }
  }

  buildResult({ fallbackUrl = "", fallbackTitle = "", timedOut = false } = {}) {
    if (!this.finalUrl && this._shouldIgnoreAboutBlank(fallbackUrl)) {
      fallbackUrl = this.targetUrl;
    }
    let outcome = "loaded";
    if (this.blocked) {
      outcome = "blocked";
    } else if (this.netError) {
      outcome = "error";
    } else if (timedOut) {
      outcome = "timeout";
    }
    return {
      outcome,
      action: this.action,
      url: this.finalUrl || fallbackUrl || "",
      requested_url: this.requestedUrl,
      title: this.title || fallbackTitle || "",
      http_status: this.httpStatus,
      redirects: [...this.redirects],
      blocked: this.blocked,
      net_error: this.netError,
    };
  }
}
