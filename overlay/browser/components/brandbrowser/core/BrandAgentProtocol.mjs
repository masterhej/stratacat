import {
  CONTRACT_CONTROL_LANE_METHODS,
  CONTRACT_ERROR_CATALOG,
  CONTRACT_METHOD_META,
  CONTRACT_METHOD_SCHEMAS,
  CONTRACT_OBSERVER_LANE_METHODS,
  CONTRACT_PROTOCOL_VERSION,
  CONTRACT_RPC_METHODS,
  CONTRACT_SERVER_VERSION,
  lookupErrorMeta as lookupContractErrorMeta,
} from "./BrandAgentContract.generated.mjs";
import {
  KNOWN_EMBED_PATTERNS,
  intersectOriginPolicies,
  isAllowedSrcdocSubframe,
  isAllowedSystemErrorPage,
  isDomAccessAllowed,
  isNavigationAllowed,
  isSubframeAllowed,
  isUrlAllowedByPatterns,
  normalizeOriginPattern,
  normalizeOriginPatterns,
  parseOriginPattern,
  validateOriginPattern,
  validateOriginPatterns,
} from "./BrandAgentAllowlist.mjs";

export {
  KNOWN_EMBED_PATTERNS,
  intersectOriginPolicies,
  isAllowedSrcdocSubframe,
  isAllowedSystemErrorPage,
  isDomAccessAllowed,
  isNavigationAllowed,
  isSubframeAllowed,
  isUrlAllowedByPatterns,
  normalizeOriginPattern,
  normalizeOriginPatterns,
  parseOriginPattern,
  validateOriginPattern,
  validateOriginPatterns,
};

export const AGENT_PROTOCOL_VERSION = CONTRACT_PROTOCOL_VERSION;
export const AGENT_SERVER_VERSION = CONTRACT_SERVER_VERSION;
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

// Check every supplied alias before callers select the preferred spelling.
export function validatePolicyOriginFields(policy = {}) {
  const src = policy && typeof policy === "object" ? policy : {};
  const fields = {};
  for (const field of ["allowedOrigins", "navigate_allow", "frameOrigins", "frame_allow"]) {
    if (src[field] === undefined) {
      continue;
    }
    const result = validateOriginPatterns(src[field]);
    if (!result.ok) {
      const { invalid } = result;
      const { pattern, reason } = invalid[0];
      const entry = typeof pattern === "string" ? ` "${pattern}"` : "";
      const message = `Invalid ${field} pattern${entry}. ${reason}`;
      return { ok: false, field, invalid, message };
    }
    fields[field] = result.patterns;
  }
  return { ok: true, fields };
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

const ALLOW_EMPTY_REQUIRED_STRINGS = new Set([
  "input.fill:text",
  "input.insert_text:text",
]);

const BATCH_PARAMETERS = new Map(Object.entries({
  click: ["ref", "x", "y", "button", "click_count", "modifiers"],
  hover: ["ref", "x", "y", "steps", "modifiers"],
  drag: ["from_ref", "from_x", "from_y", "to_ref", "to_x", "to_y", "steps", "button", "modifiers"],
  scroll: ["ref", "x", "y", "delta_x", "delta_y", "modifiers"],
  fill: ["ref", "text", "clear", "mode", "delay_ms", "press_sequentially"],
  insert_text: ["ref", "text"],
  press_key: ["ref", "key", "modifiers"],
  select_option: ["ref", "value", "values", "label", "index"],
  set: ["ref", "text", "value", "label", "values", "index", "checked", "date", "clear", "mode"],
  upload_file: ["ref", "path", "paths", "asset_ids", "drop"],
  fill_secret: ["ref", "refs", "slot", "field", "submit"],
  fill_credential: ["cred", "username_ref", "password_ref", "submit"],
  generate_password: ["password_ref", "confirm_ref", "username_ref", "username", "request_id", "length", "submit"],
  wait_for: [
    "ref", "selector", "state", "text", "in", "url", "url_pattern", "match",
    "value", "load", "dialog", "new_tab", "download", "network_idle_ms", "any_of", "timeout_ms",
  ],
}));

function validateSchemaProperty(key, value, spec, errors, { allowEmptyString = false } = {}) {
  if (value === null || value === undefined) {
    return;
  }
  if (key === "modifiers" && Number.isSafeInteger(value)) {
    return;
  }
  const expectedType = spec?.type;
  if (expectedType === "string") {
    if (typeof value !== "string") {
      errors.push(`${key} must be a string`);
      return;
    }
    if (spec.enum && !spec.enum.includes(value)) {
      errors.push(`${key} must be one of ${spec.enum.join(", ")}`);
    }
    return;
  }
  if (expectedType === "boolean") {
    if (typeof value !== "boolean") {
      errors.push(`${key} must be a boolean`);
    }
    return;
  }
  if (expectedType === "integer" || expectedType === "number") {
    const isInt = expectedType === "integer";
    if (
      typeof value !== "number" ||
      !Number.isFinite(value) ||
      (isInt && !Number.isSafeInteger(value))
    ) {
      errors.push(`${key} must be a${isInt ? "n integer" : " number"}`);
      return;
    }
    if (spec.minimum !== undefined && value < spec.minimum) {
      errors.push(`${key} must be >= ${spec.minimum}`);
    }
    if (spec.maximum !== undefined && value > spec.maximum) {
      errors.push(`${key} must be <= ${spec.maximum}`);
    }
    return;
  }
  if (expectedType === "array") {
    if (!Array.isArray(value)) {
      errors.push(`${key} must be an array`);
      return;
    }
    if (spec.minItems !== undefined && value.length < spec.minItems) {
      errors.push(`${key} must contain at least ${spec.minItems} item(s)`);
    }
    if (spec.maxItems !== undefined && value.length > spec.maxItems) {
      errors.push(`${key} cannot exceed ${spec.maxItems} item(s)`);
    }
    if (spec.items) {
      for (let i = 0; i < value.length; i++) {
        validateSchemaProperty(`${key}[${i}]`, value[i], spec.items, errors, { allowEmptyString });
      }
    }
    return;
  }
  if (expectedType === "object") {
    if (!isObject(value)) {
      errors.push(`${key} must be an object`);
      return;
    }
    if (Array.isArray(spec.required)) {
      for (const reqKey of spec.required) {
        const subVal = value[reqKey];
        if (subVal === null || subVal === undefined || (spec.properties?.[reqKey]?.type === "string" && subVal === "")) {
          errors.push(`${key}.${reqKey} is required`);
        }
      }
    }
    if (spec.properties) {
      for (const [subKey, subSpec] of Object.entries(spec.properties)) {
        if (Object.hasOwn(value, subKey)) {
          validateSchemaProperty(`${key}.${subKey}`, value[subKey], subSpec, errors);
        }
      }
    }
  }
}

function validateSetBatchStep(params, errors) {
  const stepProperties = CONTRACT_METHOD_SCHEMAS["input.batch"]?.properties?.steps?.items?.properties ?? {};
  for (const [key, value] of Object.entries(params)) {
    validateSchemaProperty(key, value, stepProperties[key] ?? {}, errors);
  }
  if (!parseFrameRef(params.ref)) {
    errors.push("set requires a frame-qualified element reference");
  }
  if ([
    params.text, params.value, params.label, params.values, params.index,
    params.checked, params.date, params.clear,
  ].every(value => value == null)) {
    errors.push("set requires a value, label, index, checked state, date, or clear instruction");
  }
}

function validateBatchStep(step, target, errors) {
  if (!isObject(step) || typeof step.action !== "string" || !BATCH_PARAMETERS.has(step.action)) {
    errors.push("unsupported batch step");
    return;
  }
  const { action, ...fields } = step;
  let params;
  let ifOk;
  if (Object.hasOwn(fields, "params")) {
    if (!isObject(fields.params) || Object.keys(fields).some(key => key !== "params" && key !== "if_ok")) {
      errors.push(`unexpected parameters for ${action}`);
      return;
    }
    params = { ...fields.params };
    ifOk = fields.if_ok;
  } else {
    params = { ...fields };
  }
  if (Object.hasOwn(params, "if_ok")) {
    if (ifOk !== undefined) {
      errors.push(`duplicate if_ok for ${action}`);
      return;
    }
    ifOk = params.if_ok;
    delete params.if_ok;
  }
  if (ifOk != null && typeof ifOk !== "boolean") {
    errors.push(`if_ok for ${action} must be a boolean`);
  }
  if (Object.keys(params).some(key => !BATCH_PARAMETERS.get(action).includes(key))) {
    errors.push(`unexpected parameters for ${action}`);
    return;
  }
  if (action === "set") {
    validateSetBatchStep(params, errors);
    return;
  }
  if (action === "fill_secret") {
    requireString(params, "slot", errors);
    const hasRef = typeof params.ref === "string" && Boolean(parseFrameRef(params.ref));
    const hasRefs = Array.isArray(params.refs) && params.refs.length > 0 &&
      params.refs.every(r => typeof r === "string" && Boolean(parseFrameRef(r)));
    if (!hasRef && !hasRefs) {
      errors.push("fill_secret requires ref or non-empty refs with frame-qualified element references");
    }
    if (params.field != null && !["password", "username", "totp"].includes(params.field)) {
      errors.push("field must be one of password, username, totp");
    }
    if (params.submit != null && typeof params.submit !== "boolean") {
      errors.push("submit must be a boolean");
    }
    return;
  }
  const method = action === "wait_for"
    ? "page.wait_for"
    : action === "upload_file"
      ? "file.upload"
      : action === "fill_credential"
        ? "credential.fill"
        : action === "generate_password"
          ? "credential.generate_password"
          : "input." + action;
  errors.push(...validateRpcParams(method, { ...params, ...target }).errors);
}

function validateWaitCriteria(params, errors, label = "", depth = 0) {
  const {
    ref, state, text, url, url_pattern, value, selector, network_idle_ms, any_of,
    load, dialog, new_tab, download,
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
  if (params.match != null && !["glob", "regex"].includes(params.match)) {
    errors.push("match must be one of glob, regex");
  }
  if (params.load != null && !["load", "domcontentloaded", "complete", "interactive"].includes(params.load)) {
    errors.push("load must be one of load, domcontentloaded, complete, interactive");
  }
  for (const bKey of ["dialog", "new_tab", "download"]) {
    if (params[bKey] != null && typeof params[bKey] !== "boolean") {
      errors.push(`${bKey} must be a boolean`);
    }
  }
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

function validateFetchSemantic(params, errors) {
  const url = parseUrl(params.url);
  if (!url || !["https:", "http:"].includes(url.protocol) || url.username || url.password) {
    errors.push("url must be an absolute HTTP(S) URL without userinfo");
  }
  if (params.body != null && ["GET", "HEAD"].includes(params.method ?? "GET")) {
    errors.push("GET and HEAD cannot have a body");
  }
  if (params.headers != null && (!isObject(params.headers) || Object.entries(params.headers).some(([name, value]) =>
    !/^[!#$%&'*+.^_`|~a-z0-9-]+$/iu.test(name) ||
    /^(?:cookie2?$|set-cookie2?$|host$|origin$|referer$|proxy-|sec-)/iu.test(name) ||
    typeof value !== "string" || /[\r\n\0]/u.test(value)))) {
    errors.push("invalid fetch headers");
  }
}

const SEMANTIC_VALIDATORS = Object.freeze({
  "session.start"(params, errors) {
    if (params.geo != null && isObject(params.geo)) {
      const lat = params.geo.lat ?? params.geo.latitude;
      const lon = params.geo.lon ?? params.geo.longitude;
      if (!Number.isFinite(lat) || lat < -90 || lat > 90) {
        errors.push("geo.lat must be a number between -90 and 90");
      }
      if (!Number.isFinite(lon) || lon < -180 || lon > 180) {
        errors.push("geo.lon must be a number between -180 and 180");
      }
    }
    if (params.viewport != null && isObject(params.viewport)) {
      const vw = params.viewport.width ?? params.viewport.w;
      const vh = params.viewport.height ?? params.viewport.h;
      if (!Number.isInteger(vw) || vw < 100 || vw > 16384 || !Number.isInteger(vh) || vh < 100 || vh > 16384) {
        errors.push("viewport width and height must be integers between 100 and 16384");
      }
    }
  },
  "tab.navigate"(params, errors) {
    if ((params.action ?? "goto") === "goto") {
      requireString(params, "url", errors);
    }
  },
  "page.find"(params, errors) {
    if (![params.text, params.role, params.name, params.selector].some(v => typeof v === "string" && v.trim().length > 0)) {
      errors.push("page.find requires at least one non-empty text, role, name, or selector");
    }
  },
  "page.fetch": validateFetchSemantic,
  "page.wait_for"(params, errors) {
    validateWaitCriteria(params, errors);
  },
  "page.evaluate"(params, errors) {
    if (params.frame_ref != null && !parseFrameRef(params.frame_ref)) {
      errors.push("frame_ref must be a frame-qualified element reference");
    }
    if (isObject(params.args) && params.args.ref != null && !parseFrameRef(params.args.ref)) {
      errors.push("args.ref must be a frame-qualified element reference");
    }
  },
  "input.click"(params, errors) {
    if (params.ref == null && (!Number.isFinite(params.x) || !Number.isFinite(params.y))) {
      errors.push("a ref or x/y coordinates are required");
    }
  },
  "input.hover"(params, errors) {
    if (params.ref == null && (!Number.isFinite(params.x) || !Number.isFinite(params.y))) {
      errors.push("a ref or x/y coordinates are required");
    }
  },
  "input.scroll"(params, errors) {
    if ((params.x != null || params.y != null) && (!Number.isFinite(params.x) || !Number.isFinite(params.y))) {
      errors.push("scroll coordinates must include finite x and y");
    }
  },
  "input.drag"(params, errors) {
    if (params.from_ref == null && (!Number.isFinite(params.from_x) || !Number.isFinite(params.from_y))) {
      errors.push("from_ref or from_x/from_y are required");
    }
    if (params.to_ref == null && (!Number.isFinite(params.to_x) || !Number.isFinite(params.to_y))) {
      errors.push("to_ref or to_x/to_y are required");
    }
  },
  "input.select_option"(params, errors) {
    if ([params.value, params.label, params.index, params.values].every(v => v == null)) {
      errors.push("option selector is required");
    }
  },
  "input.batch"(params, errors) {
    if (Array.isArray(params.steps)) {
      const target = { session_id: params.session_id, tab_id: params.tab_id };
      for (const step of params.steps) {
        validateBatchStep(step, target, errors);
      }
    }
  },
  "file.upload"(params, errors) {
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
  },
  "brand.create"(params, errors) {
    const hasName = typeof params.name === "string" && params.name.trim().length > 0;
    const hasTemplate = typeof params.template === "string" && params.template.trim().length > 0;
    if (!hasName && !hasTemplate) {
      errors.push("brand.create requires name or template");
    }
  },
  "brand.storage.export"(params, errors) {
    if (Array.isArray(params.origins) && params.origins.some(o => typeof o !== "string" || !o.trim())) {
      errors.push("origins must be an array of non-empty strings");
    }
  },
});

export function validateRpcParams(method, params = {}) {
  const errors = [];
  if (!isObject(params)) {
    return { ok: false, errors: ["params must be an object"] };
  }
  const schema = CONTRACT_METHOD_SCHEMAS[method];
  if (!schema) {
    return { ok: false, errors: [`unknown method: ${String(method)}`] };
  }
  for (const key of ["ref", "scope_ref", "from_ref", "to_ref"]) {
    if (params[key] != null && !parseFrameRef(params[key])) {
      errors.push(`${key} must be a frame-qualified element reference`);
    }
  }
  for (const reqKey of schema.required ?? []) {
    const propSpec = schema.properties?.[reqKey];
    const value = params[reqKey];
    if (value === null || value === undefined) {
      errors.push(`${reqKey} is required`);
      continue;
    }
    if (
      propSpec?.type === "string" &&
      !ALLOW_EMPTY_REQUIRED_STRINGS.has(`${method}:${reqKey}`) &&
      (typeof value !== "string" || !value)
    ) {
      errors.push(`${reqKey} must be a non-empty string`);
    }
  }
  for (const [propKey, propSpec] of Object.entries(schema.properties ?? {})) {
    // Skip raw array-item schema validation for input.batch.steps because
    // validateBatchStep handles both flat and legacy `{ action, params }` forms.
    if (method === "input.batch" && propKey === "steps") {
      const minSteps = propSpec?.minItems ?? 1;
      const maxSteps = propSpec?.maxItems ?? 64;
      if (!Array.isArray(params.steps) || params.steps.length < minSteps || params.steps.length > maxSteps) {
        errors.push(`steps must contain ${minSteps} to ${maxSteps} actions`);
      }
      continue;
    }
    if (Object.hasOwn(params, propKey)) {
      validateSchemaProperty(propKey, params[propKey], propSpec, errors, {
        allowEmptyString: ALLOW_EMPTY_REQUIRED_STRINGS.has(`${method}:${propKey}`),
      });
    }
  }
  const semantic = SEMANTIC_VALIDATORS[method];
  if (semantic) {
    semantic(params, errors);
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
