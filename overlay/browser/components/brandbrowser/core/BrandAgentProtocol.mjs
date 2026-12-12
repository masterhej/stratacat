import {
  CONTRACT_CONTROL_LANE_METHODS,
  CONTRACT_ERROR_CATALOG,
  CONTRACT_METHOD_META,
  CONTRACT_OBSERVER_LANE_METHODS,
  CONTRACT_PROTOCOL_VERSION,
  CONTRACT_RPC_METHODS,
  lookupErrorMeta as lookupContractErrorMeta,
} from "./BrandAgentContract.generated.mjs";
import {
  KNOWN_EMBED_PATTERNS,
  intersectOriginPolicies,
  isDomAccessAllowed,
  isNavigationAllowed,
  isSubframeAllowed,
  isUrlAllowedByPatterns,
  normalizeOriginPattern,
  normalizeOriginPatterns,
  parseOriginPattern,
} from "./BrandAgentAllowlist.mjs";

export {
  KNOWN_EMBED_PATTERNS,
  intersectOriginPolicies,
  isDomAccessAllowed,
  isNavigationAllowed,
  isSubframeAllowed,
  isUrlAllowedByPatterns,
  normalizeOriginPattern,
  normalizeOriginPatterns,
  parseOriginPattern,
};

export const AGENT_PROTOCOL_VERSION = CONTRACT_PROTOCOL_VERSION;
export const AGENT_SOCKET_MAX_PATH_BYTES = 103;
export const AGENT_SOCKET_PATH_BUDGET = 28;
export const DEFAULT_NDJSON_MAX_LINE_BYTES = 1024 * 1024;

export const RPC_METHODS = CONTRACT_RPC_METHODS;
export const CONTROL_LANE_METHODS = CONTRACT_CONTROL_LANE_METHODS;
export const OBSERVER_LANE_METHODS = CONTRACT_OBSERVER_LANE_METHODS;
export const METHOD_META = CONTRACT_METHOD_META;
export const ERROR_CATALOG = CONTRACT_ERROR_CATALOG;
export const lookupErrorMeta = lookupContractErrorMeta;

export const AGENT_CAPABILITIES = Object.freeze(
  RPC_METHODS.filter((method) => method !== "auth"),
);

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

export function utf8ByteLength(value) {
  return encoder.encode(String(value ?? "")).length;
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizePathSlashes(path) {
  return String(path ?? "").replace(/\\+/g, "/").replace(/\/{2,}/g, "/");
}

function stripTrailingSlashes(path) {
  const normalized = normalizePathSlashes(path).replace(/\/+$/u, "");
  return normalized || "/";
}

function joinPosix(directory, leaf) {
  const base = stripTrailingSlashes(directory);
  return (base === "/" ? "" : base) + "/" + leaf;
}

function safeProfileHash8(profileHash) {
  const cleaned = String(profileHash ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "x");
  return (cleaned + "00000000").slice(0, 8);
}

function safeUint(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isSafeInteger(numeric) && numeric >= 0 ? numeric : fallback;
}

/**
 * Compute the private Unix-domain-socket layout used by the native agent.
 *
 * NSPR exposes PRNetAddr.local.path as a fixed 104-byte buffer including the
 * terminating NUL, so every pathname used here must fit in 103 UTF-8 bytes.
 * The caller supplied runtime directory is preferred, but the conservative
 * 28-byte leaf budget from the protocol is enforced before the socket is
 * created. If it does not fit, a short per-user temporary directory is used.
 */
export function computeAgentSocketLayout({
  socketDir = "",
  stateHome = "",
  homeDir = "",
  runtimeDir = "",
  uid = 0,
  profileHash = "",
  pid = 0,
  platform = "",
} = {}) {
  const numericUid = safeUint(uid, 0);
  const numericPid = safeUint(pid, 0);
  const hash8 = safeProfileHash8(profileHash);
  const socketName = `${hash8}-${numericPid}.sock`;
  const discoveryName = `${hash8}-${numericPid}.json`;
  const fallbackDirectory = `${platform === "Darwin" ? "/private/tmp" : "/tmp"}/bb-${numericUid}`;

  let preferredDirectory = "";
  let preferredRuntime = "";
  const hasExplicitSocketDir = typeof socketDir === "string" && socketDir.startsWith("/");
  const hasStateHome = typeof stateHome === "string" && stateHome.startsWith("/");
  const hasHomeDir = typeof homeDir === "string" && homeDir.startsWith("/");
  const hasRuntimeDir = typeof runtimeDir === "string" && runtimeDir.startsWith("/");

  if (hasExplicitSocketDir) {
    preferredDirectory = stripTrailingSlashes(socketDir);
    preferredRuntime = preferredDirectory;
  } else if (hasStateHome) {
    preferredRuntime = stripTrailingSlashes(stateHome);
    preferredDirectory = joinPosix(preferredRuntime, "stratacat/agent");
  } else if (hasHomeDir) {
    preferredRuntime = stripTrailingSlashes(homeDir);
    preferredDirectory = joinPosix(preferredRuntime, ".local/state/stratacat/agent");
  } else {
    preferredRuntime = stripTrailingSlashes(typeof runtimeDir === "string" ? runtimeDir : "/");
    preferredDirectory = joinPosix(preferredRuntime, "bb");
  }

  let directory = preferredDirectory;
  let usedFallback = false;
  const hasPreferred = hasExplicitSocketDir || hasStateHome || hasHomeDir || hasRuntimeDir;
  // The protocol budget leaves room for the slash, profile hash, pid, suffix,
  // and future-proofing of very large pids. It is deliberately stricter than
  // measuring only the current leaf name.
  if (!hasPreferred || utf8ByteLength(directory) + AGENT_SOCKET_PATH_BUDGET > AGENT_SOCKET_MAX_PATH_BYTES) {
    directory = fallbackDirectory;
    usedFallback = true;
  }

  let socketPath = joinPosix(directory, socketName);
  let discoveryPath = joinPosix(directory, discoveryName);
  if (
    utf8ByteLength(socketPath) > AGENT_SOCKET_MAX_PATH_BYTES ||
    utf8ByteLength(discoveryPath) > AGENT_SOCKET_MAX_PATH_BYTES
  ) {
    if (!usedFallback) {
      directory = fallbackDirectory;
      usedFallback = true;
      socketPath = joinPosix(directory, socketName);
      discoveryPath = joinPosix(directory, discoveryName);
    }
  }

  const socketPathBytes = utf8ByteLength(socketPath);
  const discoveryPathBytes = utf8ByteLength(discoveryPath);
  if (
    socketPathBytes > AGENT_SOCKET_MAX_PATH_BYTES ||
    discoveryPathBytes > AGENT_SOCKET_MAX_PATH_BYTES
  ) {
    throw new RangeError(
      `Agent socket path exceeds ${AGENT_SOCKET_MAX_PATH_BYTES} UTF-8 bytes`,
    );
  }

  return Object.freeze({
    version: 1,
    uid: numericUid,
    pid: numericPid,
    profileHash: String(profileHash ?? ""),
    profileHash8: hash8,
    runtimeDirectory: preferredRuntime,
    directory,
    preferredDirectory,
    fallbackDirectory,
    usedFallback,
    socketName,
    discoveryName,
    socketPath,
    discoveryPath,
    socketFile: socketPath,
    discoveryFile: discoveryPath,
    socketPathBytes,
    discoveryPathBytes,
    maxPathBytes: AGENT_SOCKET_MAX_PATH_BYTES,
  });
}

function parseUrl(value) {
  if (value instanceof URL) {
    return value;
  }
  if (typeof value !== "string" || !value.trim()) {
    return null;
  }
  try {
    return new URL(value.trim());
  } catch {
    return null;
  }
}

export function isExplicitlyBlockedUrl(value) {
  const url = parseUrl(value);
  if (!url) {
    return true;
  }
  return url.href !== "about:blank" && !["http:", "https:"].includes(url.protocol);
}

export function isNavigableAgentUrl(value) {
  return !isExplicitlyBlockedUrl(value);
}

export function normalizeAllowedOrigin(pattern) {
  return normalizeOriginPattern(pattern);
}

export function normalizeAllowedOrigins(patterns = []) {
  return normalizeOriginPatterns(patterns);
}

export function isOriginAllowed(value, allowedOrigins = []) {
  return isUrlAllowedByPatterns(value, allowedOrigins);
}

export function isRedirectAllowed(fromUrl, toUrl, allowedOrigins = []) {
  return isOriginAllowed(fromUrl, allowedOrigins) &&
    isOriginAllowed(toUrl, allowedOrigins);
}

export class NdjsonFrameError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "NdjsonFrameError";
    this.code = code;
    Object.assign(this, details);
  }
}

function bytesFromChunk(chunk) {
  if (typeof chunk === "string") {
    return encoder.encode(chunk);
  }
  if (chunk instanceof Uint8Array) {
    return chunk;
  }
  if (chunk instanceof ArrayBuffer) {
    return new Uint8Array(chunk);
  }
  if (ArrayBuffer.isView(chunk)) {
    return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
  throw new TypeError("NDJSON chunks must be strings or byte arrays");
}

export class NdjsonFramer {
  constructor({ maxLineBytes = DEFAULT_NDJSON_MAX_LINE_BYTES } = {}) {
    if (!Number.isSafeInteger(maxLineBytes) || maxLineBytes < 1) {
      throw new RangeError("maxLineBytes must be a positive integer");
    }
    this.maxLineBytes = maxLineBytes;
    this._pending = new Uint8Array(Math.min(4096, maxLineBytes + 1));
    this.bytesBuffered = 0;
  }

  get pendingBytes() {
    return this.bytesBuffered;
  }

  reset() {
    this.bytesBuffered = 0;
  }

  push(chunk) {
    const bytes = bytesFromChunk(chunk);
    const frames = [];
    let start = 0;
    while (start < bytes.length) {
      const newline = bytes.indexOf(10, start);
      const end = newline === -1 ? bytes.length : newline;
      const size = this.bytesBuffered + end - start;
      const last = end > start ? bytes[end - 1] : this._pending[this.bytesBuffered - 1];
      if (size > this.maxLineBytes + (last === 13 ? 1 : 0)) {
        this.reset();
        throw new NdjsonFrameError("NDJSON_LINE_TOO_LONG", "NDJSON line exceeds byte limit");
      }
      if (size > this._pending.length) {
        const capacity = Math.min(this.maxLineBytes + 1, Math.max(size, this._pending.length * 2));
        const buffer = new Uint8Array(capacity);
        buffer.set(this._pending.subarray(0, this.bytesBuffered));
        this._pending = buffer;
      }
      this._pending.set(bytes.subarray(start, end), this.bytesBuffered);
      this.bytesBuffered = size;
      if (newline === -1) {
        break;
      }
      frames.push(...this.end());
      start = newline + 1;
    }
    return frames;
  }

  feed(chunk) {
    return this.push(chunk);
  }

  end({ allowPartial = true } = {}) {
    if (!this.bytesBuffered) {
      return [];
    }
    if (!allowPartial) {
      const length = this.bytesBuffered;
      this.reset();
      throw new NdjsonFrameError(
        "NDJSON_TRUNCATED_FRAME",
        "Stream ended in the middle of an NDJSON frame",
        { bufferedBytes: length },
      );
    }
    let line = this._pending.subarray(0, this.bytesBuffered);
    if (line.length && line[line.length - 1] === 0x0d) {
      line = line.subarray(0, -1);
    }
    this.reset();
    return line.length ? [this._parseLine(line)] : [];
  }

  _parseLine(bytes) {
    let text;
    try {
      text = decoder.decode(bytes);
    } catch (cause) {
      throw new NdjsonFrameError(
        "NDJSON_INVALID_UTF8",
        "NDJSON frame is not valid UTF-8",
        { cause },
      );
    }
    try {
      return JSON.parse(text);
    } catch (cause) {
      throw new NdjsonFrameError(
        "NDJSON_INVALID_JSON",
        "NDJSON frame is not valid JSON",
        { cause },
      );
    }
  }

  static encode(value) {
    return JSON.stringify(value) + "\n";
  }
}

export function encodeNdjsonFrame(value) {
  return NdjsonFramer.encode(value);
}

export function parseFrameRef(ref) {
  const match = /^@(?:f(\d+))?e(\d+)$/u.exec(String(ref ?? ""));
  if (!match) {
    return null;
  }
  const frameIndex = match[1] == null ? 0 : Number(match[1]);
  const elementIndex = Number(match[2]);
  if (!Number.isSafeInteger(frameIndex) || !Number.isSafeInteger(elementIndex)) {
    return null;
  }
  return { frameIndex, elementIndex };
}

export function parseFrameRefOrThrow(ref) {
  const parsed = parseFrameRef(ref);
  if (!parsed) {
    throw new TypeError(`Invalid frame-qualified element ref: ${String(ref)}`);
  }
  return parsed;
}

export function formatFrameRef(frameIndex, elementIndex) {
  const f = Number(frameIndex);
  const e = Number(elementIndex);
  if (
    !Number.isSafeInteger(f) ||
    !Number.isSafeInteger(e) ||
    f < 0 ||
    e < 0
  ) {
    throw new RangeError("Frame and element indexes must be non-negative integers");
  }
  return f === 0 ? `@e${e}` : `@f${f}e${e}`;
}

export class RpcValidationError extends Error {
  constructor(message, code = -32602, details = {}) {
    super(message);
    this.name = "RpcValidationError";
    this.code = code;
    Object.assign(this, details);
  }
}

export function isRpcMethod(method) {
  return RPC_METHODS.includes(String(method ?? ""));
}

export function isControlLaneMethod(method) {
  return CONTROL_LANE_METHODS.includes(String(method ?? ""));
}

export function isObserverLaneMethod(method) {
  return OBSERVER_LANE_METHODS.includes(String(method ?? ""));
}

export function validateRpcRequest(frame) {
  const errors = [];
  if (!isObject(frame)) {
    errors.push("request must be an object");
    return { ok: false, errors, value: null };
  }
  if (frame.jsonrpc !== "2.0") {
    errors.push('jsonrpc must be "2.0"');
  }
  if (typeof frame.method !== "string" || !frame.method) {
    errors.push("method must be a non-empty string");
  }
  if (
    Object.hasOwn(frame, "params") &&
    frame.params !== undefined &&
    !isObject(frame.params)
  ) {
    errors.push("params must be an object when present");
  }
  if (
    Object.hasOwn(frame, "id") &&
    frame.id !== null &&
    !["string", "number"].includes(typeof frame.id)
  ) {
    errors.push("id must be a string, number, or null");
  }
  return {
    ok: errors.length === 0,
    errors,
    value: errors.length
      ? null
      : {
          jsonrpc: "2.0",
          id: Object.hasOwn(frame, "id") ? frame.id : undefined,
          method: frame.method,
          params: isObject(frame.params) ? frame.params : {},
          notification: !Object.hasOwn(frame, "id"),
        },
  };
}

function requireString(params, key, errors, { allowEmpty = false } = {}) {
  if (typeof params[key] !== "string" || (!allowEmpty && !params[key])) {
    errors.push(`${key} must be a non-empty string`);
  }
}

function optionalString(params, key, errors) {
  if (params[key] != null && typeof params[key] !== "string") {
    errors.push(`${key} must be a string`);
  }
}

function optionalNumber(params, key, errors, { min = -Infinity, max = Infinity, integer = false } = {}) {
  if (params[key] == null) {
    return;
  }
  const numeric = params[key];
  if (!Number.isFinite(numeric) || numeric < min || numeric > max || (integer && !Number.isInteger(numeric))) {
    const range = Number.isFinite(max) ? `between ${min} and ${max}` : `>= ${min}`;
    errors.push(`${key} must be a${integer ? "n integer" : " number"} ${range}`);
  }
}

function validateSessionAndTab(params, errors, { tab = false } = {}) {
  requireString(params, "session_id", errors);
  if (tab) {
    requireString(params, "tab_id", errors);
  }
}

export const DOCUMENT_WAIT_STATES = Object.freeze(["loading", "interactive", "complete", "load"]);
const ELEMENT_WAIT_STATES = [
  "attached", "detached", "visible", "hidden", "enabled", "disabled", "checked", "editable",
];

const BATCH_PARAMETERS = new Map(Object.entries({
  click: ["ref", "x", "y", "button", "click_count", "modifiers"],
  hover: ["ref", "x", "y", "steps", "modifiers"],
  drag: ["from_ref", "from_x", "from_y", "to_ref", "to_x", "to_y", "steps", "button", "modifiers"],
  scroll: ["ref", "x", "y", "delta_x", "delta_y", "modifiers"],
  fill: ["ref", "text", "clear", "mode", "delay_ms", "press_sequentially"],
  insert_text: ["ref", "text"],
  press_key: ["ref", "key", "modifiers"],
  select_option: ["ref", "value", "values", "label", "index"],
  wait_for: ["ref", "selector", "state", "text", "url", "url_pattern", "value", "network_idle_ms", "any_of", "timeout_ms"],
}));

function optionalChoice(params, key, choices, errors) {
  if (params[key] != null && !choices.includes(params[key])) {
    errors.push(`${key} must be one of ${choices.join(", ")}`);
  }
}

function optionalBoolean(params, key, errors) {
  if (params[key] != null && typeof params[key] !== "boolean") {
    errors.push(`${key} must be a boolean`);
  }
}

function validateBatchStep(step, target, errors) {
  if (!isObject(step) || !BATCH_PARAMETERS.has(step.action)) {
    errors.push("unsupported batch step");
    return;
  }
  const { action, ...fields } = step;
  const params = fields.params ?? fields;
  if (!isObject(params) || ("params" in fields && Object.keys(fields).length !== 1) ||
      Object.keys(params).some(key => !BATCH_PARAMETERS.get(action).includes(key))) {
    errors.push(`unexpected parameters for ${action}`);
    return;
  }
  const method = action === "wait_for" ? "page.wait_for" : "input." + action;
  errors.push(...validateRpcParams(method, { ...params, ...target }).errors);
  for (const key of ["x", "y", "from_x", "from_y", "to_x", "to_y", "delta_x", "delta_y"]) {
    optionalNumber(params, key, errors);
  }
  for (const key of ["steps", "click_count", "index"]) {
    optionalNumber(params, key, errors, { integer: true, min: key === "index" ? 0 : 1 });
  }
  optionalBoolean(params, "clear", errors);
  optionalChoice(params, "button", ["left", "middle", "right", "back", "forward"], errors);
  optionalString(params, "label", errors);
  optionalString(params, "value", errors);
  if (params.values != null && (!Array.isArray(params.values) || params.values.some(v => typeof v !== "string"))) {
    errors.push("values must be an array of strings");
  }
  if (params.modifiers != null && !Number.isSafeInteger(params.modifiers) &&
      !(Array.isArray(params.modifiers) && params.modifiers.every(v => typeof v === "string"))) {
    errors.push("invalid modifiers");
  }
}

function validateWaitCriteria(params, errors, label = "", depth = 0) {
  const {
    ref, state, text, url, url_pattern, value, selector, network_idle_ms, any_of,
    load, dialog, new_tab, download, match,
  } = params;
  if ([ref, state, text, url, url_pattern, value, selector, network_idle_ms, any_of,
    load, dialog, new_tab, download].every(criterion => criterion == null)) {
    errors.push(`${label}wait_for requires a wait criterion`);
  }
  for (const key of ["text", "url", "url_pattern", "selector"]) {
    if (params[key] != null) {
      requireString(params, key, errors);
    }
  }
  optionalString(params, "value", errors);
  optionalChoice(params, "match", ["glob", "regex"], errors);
  optionalChoice(params, "load", ["load", "domcontentloaded", "complete", "interactive"], errors);
  optionalBoolean(params, "dialog", errors);
  optionalBoolean(params, "new_tab", errors);
  optionalBoolean(params, "download", errors);
  if (params.in != null && params.in !== "body" && !parseFrameRef(params.in)) {
    errors.push("in must be 'body' or a frame-qualified element reference");
  }
  if (state != null && !DOCUMENT_WAIT_STATES.includes(state) && !ELEMENT_WAIT_STATES.includes(state)) {
    errors.push("unknown wait state");
  }
  if ((value != null || ELEMENT_WAIT_STATES.includes(state)) && !ref && !selector) {
    errors.push("element waits require a ref or selector");
  }
  optionalNumber(params, "network_idle_ms", errors, { min: 1, integer: true });
  if (any_of != null) {
    if (!Array.isArray(any_of) || !any_of.length) {
      errors.push("any_of must be a non-empty array of wait criteria");
    } else if (depth >= 4) {
      errors.push("any_of wait criteria are nested too deeply");
    } else {
      for (const criterion of any_of) {
        if (!isObject(criterion)) {
          errors.push("any_of entries must be objects");
        } else {
          validateWaitCriteria(criterion, errors, "any_of entry ", depth + 1);
        }
      }
    }
  }
}

function validateFetch(params, errors) {
  const url = parseUrl(params.url);
  if (!url || !["https:", "http:"].includes(url.protocol) || url.username || url.password) {
    errors.push("url must be an absolute HTTP(S) URL without userinfo");
  }
  optionalChoice(params, "method", ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"], errors);
  optionalChoice(params, "cache", ["default", "force-cache", "no-cache", "reload"], errors);
  optionalChoice(params, "response_type", ["text", "json", "headers_only"], errors);
  optionalString(params, "body", errors);
  if (params.body != null && ["GET", "HEAD"].includes(params.method ?? "GET")) {
    errors.push("GET and HEAD cannot have a body");
  }
  optionalNumber(params, "max_bytes", errors, { integer: true, min: 1 });
  if (params.headers != null && (!isObject(params.headers) || Object.entries(params.headers).some(([name, value]) =>
    !/^[!#$%&'*+.^_`|~a-z0-9-]+$/iu.test(name) ||
    /^(?:cookie2?$|set-cookie2?$|host$|origin$|referer$|proxy-|sec-)/iu.test(name) ||
    typeof value !== "string" || /[\r\n\0]/u.test(value)))) {
    errors.push("invalid fetch headers");
  }
}

export function validateRpcParams(method, params = {}) {
  const errors = [];
  if (!isObject(params)) {
    return { ok: false, errors: ["params must be an object"] };
  }
  for (const key of ["ref", "scope_ref", "from_ref", "to_ref"]) {
    if (params[key] != null && !parseFrameRef(params[key])) {
      errors.push(`${key} must be a frame-qualified element reference`);
    }
  }
  switch (method) {
    case "auth":
      requireString(params, "token", errors);
      break;
    case "brands.list":
      break;
    case "session.start":
      requireString(params, "brand", errors);
      if (
        params.allowed_origins != null &&
        (!Array.isArray(params.allowed_origins) ||
          params.allowed_origins.some((origin) => typeof origin !== "string"))
      ) {
        errors.push("allowed_origins must be an array of strings");
      }
      if (
        params.extra_origins != null &&
        (!Array.isArray(params.extra_origins) ||
          params.extra_origins.some((origin) => typeof origin !== "string"))
      ) {
        errors.push("extra_origins must be an array of strings");
      }
      optionalNumber(params, "extra_ttl", errors, { min: 1, integer: true });
      optionalNumber(params, "ttl_ms", errors, { min: 1, integer: true });
      optionalNumber(params, "ttl_s", errors, { min: 1, integer: true });
      optionalNumber(params, "idle_ttl_s", errors, { min: 1, integer: true });
      optionalNumber(params, "hard_ttl_s", errors, { min: 1, integer: true });
      optionalNumber(params, "orphan_grace_s", errors, { min: 1, integer: true });
      optionalNumber(params, "wait_timeout_s", errors, { min: 1, integer: true });
      optionalString(params, "client_name", errors);
      optionalString(params, "client_id", errors);
      optionalString(params, "purpose", errors);
      optionalChoice(params, "if_busy", ["error", "wait", "takeover"], errors);
      optionalBoolean(params, "force", errors);
      optionalBoolean(params, "trace", errors);
      optionalBoolean(params, "on_error_screenshot", errors);
      optionalChoice(params, "device", ["desktop", "mobile"], errors);
      optionalString(params, "timezone", errors);
      optionalString(params, "accept_language", errors);
      optionalString(params, "user_agent", errors);
      if (params.geo != null) {
        if (!isObject(params.geo)) {
          errors.push("geo must be an object");
        } else {
          const lat = params.geo.lat ?? params.geo.latitude;
          const lon = params.geo.lon ?? params.geo.longitude;
          if (!Number.isFinite(lat) || lat < -90 || lat > 90) {
            errors.push("geo.lat must be a number between -90 and 90");
          }
          if (!Number.isFinite(lon) || lon < -180 || lon > 180) {
            errors.push("geo.lon must be a number between -180 and 180");
          }
          optionalNumber(params.geo, "accuracy", errors, { min: 1, max: 100000 });
        }
      }
      if (params.viewport != null) {
        if (!isObject(params.viewport)) {
          errors.push("viewport must be an object");
        } else {
          const vw = params.viewport.width ?? params.viewport.w;
          const vh = params.viewport.height ?? params.viewport.h;
          if (!Number.isInteger(vw) || vw < 100 || vw > 16384 || !Number.isInteger(vh) || vh < 100 || vh > 16384) {
            errors.push("viewport width and height must be integers between 100 and 16384");
          }
        }
      }
      if (params.dialog_policy != null) {
        if (!isObject(params.dialog_policy)) {
          errors.push("dialog_policy must be an object");
        } else {
          optionalChoice(params.dialog_policy, "alert", ["accept", "report"], errors);
          optionalChoice(params.dialog_policy, "confirm", ["accept", "dismiss", "report"], errors);
          optionalChoice(params.dialog_policy, "beforeunload", ["accept", "report"], errors);
          optionalChoice(params.dialog_policy, "prompt", ["report"], errors);
        }
      }
      break;
    case "session.status":
      requireString(params, "session_id", errors);
      break;
    case "session.stop":
      requireString(params, "session_id", errors);
      optionalChoice(params, "keep_tabs", ["none", "handed_off", "all"], errors);
      break;
    case "tab.list":
      requireString(params, "session_id", errors);
      optionalBoolean(params, "include_pool", errors);
      break;
    case "tab.open":
      requireString(params, "session_id", errors);
      requireString(params, "url", errors);
      optionalBoolean(params, "block_media", errors);
      optionalChoice(params, "wait_until", ["none", "commit", "domcontentloaded", "load", "networkidle"], errors);
      optionalNumber(params, "timeout_ms", errors, { min: 1, integer: true });
      if (params.viewport != null) {
        if (!isObject(params.viewport)) {
          errors.push("viewport must be an object");
        } else {
          optionalNumber(params.viewport, "width", errors, { min: 1, integer: true });
          optionalNumber(params.viewport, "height", errors, { min: 1, integer: true });
        }
      }
      break;
    case "tab.release":
      validateSessionAndTab(params, errors, { tab: true });
      optionalChoice(params, "to", ["brand", "human"], errors);
      break;
    case "tab.claim":
      validateSessionAndTab(params, errors, { tab: true });
      optionalChoice(params, "if_busy", ["error", "wait", "takeover"], errors);
      optionalNumber(params, "wait_timeout_s", errors, { min: 1, integer: true });
      break;
    case "tab.close":
      validateSessionAndTab(params, errors, { tab: true });
      break;
    case "brand.lock":
      requireString(params, "session_id", errors);
      requireString(params, "name", errors);
      optionalChoice(params, "action", ["acquire", "release", "renew"], errors);
      optionalNumber(params, "ttl_s", errors, { min: 1, integer: true });
      optionalNumber(params, "wait_timeout_s", errors, { min: 0, integer: true });
      break;
    case "tab.navigate": {
      validateSessionAndTab(params, errors, { tab: true });
      const action = params.action ?? "goto";
      if (!["goto", "back", "forward", "reload"].includes(action)) {
        errors.push('action must be "goto", "back", "forward", or "reload"');
      }
      if (action === "goto") {
        requireString(params, "url", errors);
      }
      optionalChoice(params, "wait_until", ["none", "commit", "domcontentloaded", "load", "networkidle"], errors);
      optionalNumber(params, "timeout_ms", errors, { min: 1, integer: true });
      optionalChoice(params, "beforeunload", ["accept", "report"], errors);
      break;
    }
    case "page.screenshot":
      optionalChoice(params, "format", ["png", "webp", "jpeg"], errors);
      optionalBoolean(params, "full_page", errors);
      optionalBoolean(params, "annotate", errors);
      optionalNumber(params, "quality", errors, { min: 0.1, max: 1 });
      optionalNumber(params, "max_width", errors, { min: 16, integer: true });
      optionalChoice(params, "save_to", ["inline", "download_root"], errors);
      optionalString(params, "filename", errors);
      validateSessionAndTab(params, errors, { tab: true });
      break;
    case "page.save_pdf":
      validateSessionAndTab(params, errors, { tab: true });
      requireString(params, "path_in_download_root", errors);
      optionalBoolean(params, "print_backgrounds", errors);
      break;
    case "page.find":
      validateSessionAndTab(params, errors, { tab: true });
      optionalString(params, "text", errors);
      optionalString(params, "role", errors);
      optionalString(params, "name", errors);
      optionalString(params, "selector", errors);
      optionalNumber(params, "limit", errors, { min: 1, max: 100, integer: true });
      if (![params.text, params.role, params.name, params.selector].some(v => typeof v === "string" && v.trim().length > 0)) {
        errors.push("page.find requires at least one non-empty text, role, name, or selector");
      }
      break;
    case "page.fetch":
      validateSessionAndTab(params, errors, { tab: true });
      validateFetch(params, errors);
      optionalChoice(params, "format", ["extracted", "raw"], errors);
      optionalChoice(params, "mode", ["markdown", "text", "links", "forms", "tables", "structured", "all", "raw"], errors);
      optionalNumber(params, "max_chars", errors, { integer: true, min: 1 });
      optionalNumber(params, "timeout_ms", errors, { integer: true, min: 1 });
      break;
    case "page.extract":
      validateSessionAndTab(params, errors, { tab: true });
      optionalChoice(params, "mode", ["markdown", "links", "forms", "tables", "text", "structured", "all"], errors);
      optionalNumber(params, "max_chars", errors, { integer: true, min: 1 });
      optionalNumber(params, "offset", errors, { integer: true, min: 0 });
      if (params.mode_budgets != null && !isObject(params.mode_budgets)) {
        errors.push("mode_budgets must be an object");
      }
      break;
    case "input.batch":
      optionalNumber(params, "timeout_ms", errors, { integer: true, min: 1 });
      if (params.timeout_ms > 120000) {
        errors.push("batch timeout_ms cannot exceed 120000");
      }
      if (params.deadline_ms != null && (!Number.isSafeInteger(params.deadline_ms) || params.deadline_ms <= 0)) {
        errors.push("deadline_ms must be a positive epoch timestamp in milliseconds");
      }
      validateSessionAndTab(params, errors, { tab: true });
      for (const key of ["continue_on_error", "snapshot_after", "interactive_only"]) {
        optionalBoolean(params, key, errors);
      }
      if (!Array.isArray(params.steps) || !params.steps.length || params.steps.length > 20) {
        errors.push("steps must contain 1 to 20 actions");
      } else {
        for (const step of params.steps) {
          validateBatchStep(step, { session_id: params.session_id, tab_id: params.tab_id }, errors);
        }
      }
      break;
    case "page.snapshot":
      optionalChoice(params, "format", ["json", "compact"], errors);
      optionalBoolean(params, "interactive_only", errors);
      optionalBoolean(params, "viewport_only", errors);
      optionalBoolean(params, "include_boxes", errors);
      optionalNumber(params, "max_nodes", errors, { min: 1, integer: true });
      optionalNumber(params, "max_bytes", errors, { min: 1, integer: true });
      optionalNumber(params, "diff_from_gen", errors, { min: 0, integer: true });
      if (params.max_nodes > 3000) {
        errors.push("max_nodes cannot exceed 3000");
      }
      if (params.roles != null && (!Array.isArray(params.roles) || params.roles.some(r => typeof r !== "string"))) {
        errors.push("roles must be an array of strings");
      }
      if (params.fields != null && (!Array.isArray(params.fields) || params.fields.some(f => typeof f !== "string"))) {
        errors.push("fields must be an array of strings");
      }
      validateSessionAndTab(params, errors, { tab: true });
      break;
    case "input.scroll":
      validateSessionAndTab(params, errors, { tab: true });
      if ((params.x != null || params.y != null) &&
          (!Number.isFinite(params.x) || !Number.isFinite(params.y))) {
        errors.push("scroll coordinates must include finite x and y");
      }
      break;
    case "input.click":
    case "input.hover":
      validateSessionAndTab(params, errors, { tab: true });
      if (params.ref == null && (!Number.isFinite(params.x) || !Number.isFinite(params.y))) {
        errors.push("a ref or x/y coordinates are required");
      }
      break;
    case "input.drag":
      validateSessionAndTab(params, errors, { tab: true });
      if (
        params.from_ref == null &&
        (!Number.isFinite(params.from_x) || !Number.isFinite(params.from_y))
      ) {
        errors.push("from_ref or from_x/from_y are required");
      }
      if (
        params.to_ref == null &&
        (!Number.isFinite(params.to_x) || !Number.isFinite(params.to_y))
      ) {
        errors.push("to_ref or to_x/to_y are required");
      }
      break;
    case "input.fill":
      if (typeof params.text !== "string") {
        errors.push("text must be a string");
      }
      optionalBoolean(params, "clear", errors);
      optionalChoice(params, "mode", ["auto", "composition", "type", "setter"], errors);
      optionalBoolean(params, "press_sequentially", errors);
      optionalNumber(params, "delay_ms", errors, { min: 0, max: 500, integer: true });
      validateSessionAndTab(params, errors, { tab: true });
      requireString(params, "ref", errors);
      break;
    case "input.select_option":
      if ([params.value, params.label, params.index, params.values].every(value => value == null)) {
        errors.push("option selector is required");
      }
      validateSessionAndTab(params, errors, { tab: true });
      requireString(params, "ref", errors);
      break;
    case "input.insert_text":
      validateSessionAndTab(params, errors, { tab: true });
      if (typeof params.text !== "string") {
        errors.push("text must be a string");
      }
      break;
    case "input.press_key":
      validateSessionAndTab(params, errors, { tab: true });
      requireString(params, "key", errors);
      break;
    case "file.stage":
      requireString(params, "session_id", errors);
      requireString(params, "path", errors);
      break;
    case "file.upload": {
      const hasSinglePath = typeof params.path === "string" && params.path.length > 0;
      if (params.path != null && !hasSinglePath) {
        errors.push("path must be a non-empty string");
      }
      if (!hasSinglePath && ![params.paths, params.asset_ids].some(items => Array.isArray(items) && items.length)) {
        errors.push("path, paths, or asset_ids are required");
      }
      for (const items of [params.paths, params.asset_ids]) {
        if (items != null && (!Array.isArray(items) || items.some(item => typeof item !== "string" || !item))) {
          errors.push("upload paths and asset IDs must be arrays of non-empty strings");
        }
      }
      optionalBoolean(params, "drop", errors);
      validateSessionAndTab(params, errors, { tab: true });
      requireString(params, "ref", errors);
      break;
    }
    case "page.wait_for": {
      validateSessionAndTab(params, errors, { tab: true });
      validateWaitCriteria(params, errors);
      optionalNumber(params, "timeout_ms", errors, { min: 1, integer: true });
      break;
    }
    case "dialog.handle":
      validateSessionAndTab(params, errors, { tab: true });
      if (typeof params.accept !== "boolean") {
        errors.push("accept must be a boolean");
      }
      break;
    case "input.inspect_secret_target":
      validateSessionAndTab(params, errors, { tab: true });
      if (!parseFrameRef(params.ref)) {
        errors.push("ref must be a valid element reference");
      }
      break;
    case "input.fill_secret":
      validateSessionAndTab(params, errors, { tab: true });
      if (!parseFrameRef(params.ref)) {
        errors.push("ref must be a valid element reference");
      }
      optionalString(params, "secret_ref", errors);
      optionalChoice(params, "field", ["password", "username", "totp"], errors);
      optionalBoolean(params, "submit", errors);
      optionalString(params, "target_nonce", errors);
      optionalString(params, "expected_origin", errors);
      optionalString(params, "secret_value", errors);
      break;
    case "input.fill_http_auth":
      validateSessionAndTab(params, errors, { tab: true });
      optionalBoolean(params, "cancel", errors);
      optionalString(params, "username", errors);
      optionalString(params, "password", errors);
      optionalString(params, "secret_ref", errors);
      optionalString(params, "expected_origin", errors);
      break;
    case "network.log":
      validateSessionAndTab(params, errors, { tab: true });
      optionalNumber(params, "since_gen", errors, { min: 0, integer: true });
      optionalNumber(params, "max_entries", errors, { min: 1, integer: true });
      optionalBoolean(params, "include_bodies", errors);
      if (params.filter != null && !isObject(params.filter)) {
        errors.push("filter must be an object");
      }
      break;
    case "network.capture":
      validateSessionAndTab(params, errors, { tab: true });
      optionalString(params, "url_glob", errors);
      optionalNumber(params, "max_body_bytes", errors, { min: 1, integer: true });
      optionalBoolean(params, "clear", errors);
      break;
    case "network.body":
      validateSessionAndTab(params, errors, { tab: true });
      requireString(params, "id", errors);
      optionalNumber(params, "max_bytes", errors, { min: 1, integer: true });
      break;
    case "console.log":
      validateSessionAndTab(params, errors, { tab: true });
      optionalNumber(params, "since_gen", errors, { min: 0, integer: true });
      optionalNumber(params, "max_entries", errors, { min: 1, integer: true });
      if (params.levels != null && (!Array.isArray(params.levels) ||
          params.levels.some(l => !["log", "info", "warn", "error", "debug"].includes(l)))) {
        errors.push("levels must be an array of log, info, warn, error, debug");
      }
      break;
    case "handoff.request":
      validateSessionAndTab(params, errors, { tab: true });
      requireString(params, "reason", errors);
      optionalString(params, "message", errors);
      optionalBoolean(params, "wait", errors);
      optionalNumber(params, "timeout_s", errors, { min: 1, integer: true });
      optionalNumber(params, "timeout_ms", errors, { min: 1, integer: true });
      if (params.notify != null && (!Array.isArray(params.notify) ||
          params.notify.some(ch => !["desktop", "webhook"].includes(ch)))) {
        errors.push("notify must be an array of desktop, webhook");
      }
      break;
    case "handoff.status":
      validateSessionAndTab(params, errors);
      requireString(params, "handoff_id", errors);
      break;
    case "handoff.wait":
      validateSessionAndTab(params, errors);
      requireString(params, "handoff_id", errors);
      optionalNumber(params, "timeout_s", errors, { min: 1, integer: true });
      break;
    case "handoff.complete":
      requireString(params, "handoff_id", errors);
      optionalChoice(params, "outcome", ["returned", "cancelled"], errors);
      break;
    case "brand.policy.add_origin":
    case "brand.policy.remove_origin":
      requireString(params, "brand", errors);
      requireString(params, "pattern", errors);
      optionalChoice(params, "list", ["navigate_allow", "frame_allow"], errors);
      break;
    case "page.evaluate":
      validateSessionAndTab(params, errors, { tab: true });
      requireString(params, "expression", errors);
      if (params.frame_ref != null && !parseFrameRef(params.frame_ref)) {
        errors.push("frame_ref must be a frame-qualified element reference");
      }
      if (params.args != null && !isObject(params.args)) {
        errors.push("args must be an object");
      } else if (params.args?.ref != null && !parseFrameRef(params.args.ref)) {
        errors.push("args.ref must be a frame-qualified element reference");
      }
      optionalChoice(params, "world", ["isolated", "page"], errors);
      optionalNumber(params, "timeout_ms", errors, { min: 50, max: 30000, integer: true });
      optionalNumber(params, "max_result_bytes", errors, { min: 64, max: 262144, integer: true });
      break;
    case "downloads.list":
      requireString(params, "session_id", errors);
      optionalNumber(params, "since_gen", errors, { min: 0, integer: true });
      break;
    case "downloads.read":
      requireString(params, "session_id", errors);
      requireString(params, "id", errors);
      optionalNumber(params, "max_bytes", errors, { min: 1, max: 524288, integer: true });
      break;
    case "brand.create":
      requireString(params, "name", errors);
      optionalString(params, "template", errors);
      optionalString(params, "color", errors);
      optionalString(params, "icon", errors);
      for (const objKey of ["agent", "network", "locale", "privacy"]) {
        if (params[objKey] != null && !isObject(params[objKey])) {
          errors.push(`${objKey} must be an object`);
        }
      }
      break;
    case "brand.update":
      requireString(params, "brand", errors);
      if (!isObject(params.patch)) {
        errors.push("patch must be an object");
      }
      break;
    case "brand.clone":
      requireString(params, "from", errors);
      requireString(params, "name", errors);
      optionalBoolean(params, "copy_cookies", errors);
      if (params.provenance_ack != null && !isObject(params.provenance_ack)) {
        errors.push("provenance_ack must be an object");
      }
      break;
    case "brand.delete":
      requireString(params, "brand", errors);
      requireString(params, "confirm", errors);
      break;
    case "brand.export":
      requireString(params, "brand", errors);
      requireString(params, "path", errors);
      if (params.include != null && (!Array.isArray(params.include) ||
          params.include.some(k => !["config", "cookies", "storage"].includes(k)))) {
        errors.push("include must be an array of config, cookies, storage");
      }
      if (params.origins != null && (!Array.isArray(params.origins) || params.origins.some(o => typeof o !== "string"))) {
        errors.push("origins must be an array of strings");
      }
      break;
    case "brand.import":
      requireString(params, "path", errors);
      optionalString(params, "rename", errors);
      if (params.provenance_ack != null && !isObject(params.provenance_ack)) {
        errors.push("provenance_ack must be an object");
      }
      break;
    case "brand.cookies.export":
      requireString(params, "brand", errors);
      requireString(params, "path", errors);
      optionalChoice(params, "format", ["json", "netscape"], errors);
      if (params.domains != null && (!Array.isArray(params.domains) || params.domains.some(d => typeof d !== "string"))) {
        errors.push("domains must be an array of strings");
      }
      break;
    case "brand.cookies.import":
      requireString(params, "brand", errors);
      requireString(params, "path", errors);
      optionalChoice(params, "format", ["json", "netscape", "chrome-json"], errors);
      optionalBoolean(params, "overwrite", errors);
      optionalBoolean(params, "persist_session_cookies", errors);
      if (params.provenance_ack != null && !isObject(params.provenance_ack)) {
        errors.push("provenance_ack must be an object");
      }
      break;
    case "brand.storage.export":
      requireString(params, "brand", errors);
      requireString(params, "path", errors);
      if (!Array.isArray(params.origins) || !params.origins.length || params.origins.some(o => typeof o !== "string")) {
        errors.push("origins must be a non-empty array of strings");
      }
      break;
    case "brand.storage.import":
      requireString(params, "brand", errors);
      requireString(params, "path", errors);
      optionalBoolean(params, "overwrite", errors);
      if (params.provenance_ack != null && !isObject(params.provenance_ack)) {
        errors.push("provenance_ack must be an object");
      }
      break;
    case "catalog.backup":
      optionalString(params, "path", errors);
      break;
    case "catalog.restore":
      requireString(params, "path", errors);
      break;
    default: {
      if (!isRpcMethod(method)) {
        errors.push(`unknown method: ${String(method)}`);
        break;
      }
      const meta = CONTRACT_METHOD_META[method];
      if (meta?.session) {
        requireString(params, "session_id", errors);
      }
      for (const reqKey of meta?.required ?? []) {
        if (params[reqKey] == null || params[reqKey] === "") {
          errors.push(`${reqKey} is required`);
        }
      }
      break;
    }
  }
  return { ok: errors.length === 0, errors };
}

export function assertRpcParams(method, params = {}) {
  const validation = validateRpcParams(method, params);
  if (!validation.ok) {
    throw new RpcValidationError(validation.errors.join("; "));
  }
  return params;
}

export function makeRpcError(code, message, data = undefined) {
  const error = { code, message: String(message ?? "RPC error") };
  if (data !== undefined) {
    error.data = data;
  }
  return error;
}

export function makeRpcResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}

export function makeRpcErrorResponse(id, code, message, data = undefined) {
  return { jsonrpc: "2.0", id, error: makeRpcError(code, message, data) };
}
