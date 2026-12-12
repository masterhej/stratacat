// Pure management, cookie/storage codec, VPN provenance guard, session override
// normalization, eval redaction, backup rotation, and trace helpers for
// Stratacat Agent v1.2 Wave 7 (#11, #14, #23, #30, #36, #48, #49, #51).

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const encoder = new TextEncoder();
const IDB_TAG_KEY = "__stratacat_idb_type__";
const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export const VALID_STORAGE_KINDS = Object.freeze(["localStorage", "indexedDB"]);
const VALID_NATIVE_ROUTE_TYPES = Object.freeze(["direct", "socks5", "http", "wireguard", "openvpn"]);
const VALID_PROXY_TYPES = Object.freeze(["socks5", "http"]);
const TYPED_ARRAY_CTORS = Object.freeze({
  Int8Array,
  Uint8Array,
  Uint8ClampedArray,
  Int16Array,
  Uint16Array,
  Int32Array,
  Uint32Array,
  Float32Array,
  Float64Array,
  BigInt64Array,
  BigUint64Array,
  DataView,
});

function invalidParamsError(message, details = {}) {
  const err = new Error(message);
  err.agentCode = "invalid_params";
  err.rpcCode = -32602;
  Object.assign(err, details);
  return err;
}

/**
 * Derive a normalized URL/lookup slug from a brand display name.
 */
export function normalizedBrandSlug(name) {
  const raw = String(name ?? "").trim();
  if (!raw) {
    return "";
  }
  return raw
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .replace(/-{2,}/gu, "-");
}

function bytesToBase64(bytes) {
  const arr = bytes instanceof Uint8Array
    ? bytes
    : new Uint8Array(bytes.buffer, bytes.byteOffset ?? 0, bytes.byteLength);
  let out = "";
  for (let i = 0; i < arr.length; i += 3) {
    const b0 = arr[i];
    const has1 = i + 1 < arr.length;
    const has2 = i + 2 < arr.length;
    const b1 = has1 ? arr[i + 1] : 0;
    const b2 = has2 ? arr[i + 2] : 0;
    const triplet = (b0 << 16) | (b1 << 8) | b2;
    out += BASE64_ALPHABET[(triplet >>> 18) & 0x3f];
    out += BASE64_ALPHABET[(triplet >>> 12) & 0x3f];
    out += has1 ? BASE64_ALPHABET[(triplet >>> 6) & 0x3f] : "=";
    out += has2 ? BASE64_ALPHABET[triplet & 0x3f] : "=";
  }
  return out;
}

function base64ToBytes(b64) {
  const clean = String(b64 ?? "").replace(/\s+/gu, "");
  if (!clean) {
    return new Uint8Array(0);
  }
  if (clean.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/u.test(clean)) {
    throw invalidParamsError("Invalid base64 payload in structured storage value");
  }
  const len = clean.length;
  let pad = 0;
  if (clean.endsWith("==")) pad = 2;
  else if (clean.endsWith("=")) pad = 1;
  const outLen = Math.max(0, Math.floor((len * 3) / 4) - pad);
  const out = new Uint8Array(outLen);
  let outIdx = 0;
  for (let i = 0; i < len; i += 4) {
    const c0 = BASE64_ALPHABET.indexOf(clean[i]);
    const c1 = BASE64_ALPHABET.indexOf(clean[i + 1]);
    const c2 = clean[i + 2] === "=" ? 0 : BASE64_ALPHABET.indexOf(clean[i + 2]);
    const c3 = clean[i + 3] === "=" ? 0 : BASE64_ALPHABET.indexOf(clean[i + 3]);
    if (c0 < 0 || c1 < 0 || c2 < 0 || c3 < 0) {
      throw invalidParamsError("Invalid base64 payload in structured storage value");
    }
    const triplet = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    if (outIdx < outLen) out[outIdx++] = (triplet >>> 16) & 0xff;
    if (outIdx < outLen) out[outIdx++] = (triplet >>> 8) & 0xff;
    if (outIdx < outLen) out[outIdx++] = triplet & 0xff;
  }
  return out;
}

export const MOBILE_DEVICE_DEFAULTS = Object.freeze({
  viewport: Object.freeze({ width: 390, height: 844 }),
  dpr: 3,
  touch: true,
  maxTouchPoints: 5,
  userAgent:
    "Mozilla/5.0 (Android 14; Mobile; rv:136.0) Gecko/136.0 Firefox/136.0",
});

export const DESKTOP_DEVICE_DEFAULTS = Object.freeze({
  viewport: Object.freeze({ width: 1280, height: 800 }),
  dpr: 1,
  touch: false,
  maxTouchPoints: 0,
  userAgent: "",
});

/**
 * Validate a brand template leaf name (#49).
 */
export function validateTemplateName(name) {
  const s = String(name ?? "").trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/u.test(s) || s.includes("..")) {
    return null;
  }
  return s;
}

/**
 * Safe recursive merge that blocks prototype pollution keys (#11, #49).
 */
export function safeDeepMerge(base, override) {
  if (!base || typeof base !== "object" || Array.isArray(base)) {
    base = {};
  }
  const out = {};
  for (const [k, v] of Object.entries(base)) {
    if (UNSAFE_KEYS.has(k)) continue;
    out[k] = v && typeof v === "object" && !Array.isArray(v)
      ? safeDeepMerge(v, {})
      : Array.isArray(v)
        ? [...v]
        : v;
  }
  if (!override || typeof override !== "object" || Array.isArray(override)) {
    return out;
  }
  for (const [k, v] of Object.entries(override)) {
    if (UNSAFE_KEYS.has(k) || v === undefined) continue;
    if (v && typeof v === "object" && !Array.isArray(v) && out[k] && typeof out[k] === "object" && !Array.isArray(out[k])) {
      out[k] = safeDeepMerge(out[k], v);
    } else if (v && typeof v === "object" && !Array.isArray(v)) {
      out[k] = safeDeepMerge({}, v);
    } else if (Array.isArray(v)) {
      out[k] = [...v];
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Merge a loaded template JSON with explicit brand.create overrides (#49).
 */
export function mergeBrandTemplate(templateObj, overridesObj) {
  const templateName = typeof templateObj?.name === "string" ? templateObj.name.trim() : "";
  const overrideName = typeof overridesObj?.name === "string" ? overridesObj.name.trim() : "";
  const merged = safeDeepMerge(templateObj ?? {}, overridesObj ?? {});
  // Preserve explicit non-empty brand name over template name; otherwise retain template name.
  if (overrideName) {
    merged.name = overrideName;
  } else if (templateName) {
    merged.name = templateName;
  }
  // Keep aliased max_sessions / max_sessions_per_brand coherent when overrides specify one.
  const overrideAgent = overridesObj?.agent;
  if (overrideAgent && typeof overrideAgent === "object" && merged.agent && typeof merged.agent === "object") {
    if (overrideAgent.max_sessions_per_brand !== undefined && overrideAgent.max_sessions === undefined) {
      merged.agent.max_sessions = overrideAgent.max_sessions_per_brand;
    } else if (overrideAgent.max_sessions !== undefined && overrideAgent.max_sessions_per_brand === undefined) {
      merged.agent.max_sessions_per_brand = overrideAgent.max_sessions;
    }
  }
  return merged;
}

function parseProxyPort(rawPort) {
  if (typeof rawPort === "number") {
    if (Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535) {
      return rawPort;
    }
    return null;
  }
  if (typeof rawPort === "string" && /^\d{1,5}$/u.test(rawPort.trim())) {
    const n = Number(rawPort.trim());
    if (Number.isInteger(n) && n >= 1 && n <= 65535) {
      return n;
    }
  }
  return null;
}

function normalizeProxyType(rawType) {
  if (typeof rawType !== "string") {
    return null;
  }
  const clean = rawType.trim().toLowerCase().replace(/-/gu, "_");
  if (clean === "socks5" || clean === "socks" || clean === "socks5h") {
    return "socks5";
  }
  if (clean === "http" || clean === "http_proxy" || clean === "https_proxy") {
    return "http";
  }
  return null;
}

function sanitizeRouteExtras(obj, skipKeys) {
  const out = {};
  for (const [k, v] of Object.entries(obj ?? {})) {
    if (UNSAFE_KEYS.has(k) || skipKeys.has(k) || v === undefined) {
      continue;
    }
    out[k] = v && typeof v === "object" && !Array.isArray(v)
      ? safeDeepMerge({}, v)
      : Array.isArray(v)
        ? [...v]
        : v;
  }
  return out;
}

function compileProxyFields(proxyObj, fallbackFailClosed = undefined) {
  if (!proxyObj || typeof proxyObj !== "object" || Array.isArray(proxyObj)) {
    throw invalidParamsError("network.proxy must be an object");
  }
  const type = normalizeProxyType(proxyObj.type);
  if (!type || !VALID_PROXY_TYPES.includes(type)) {
    throw invalidParamsError(
      `Unsupported proxy type "${String(proxyObj.type ?? "")}"; expected "socks5" or "http"`,
    );
  }
  const host = String(proxyObj.host ?? proxyObj.hostname ?? "").trim();
  if (!host || host.length > 255 || /[\s\r\n\0/\\]/u.test(host)) {
    throw invalidParamsError("Proxy route requires a valid non-empty host");
  }
  const port = parseProxyPort(proxyObj.port);
  if (port == null) {
    throw invalidParamsError("Proxy route requires an integer port between 1 and 65535");
  }
  const compiled = {
    type,
    host,
    port,
    failClosed: (proxyObj.failClosed ?? fallbackFailClosed) !== false,
  };
  if (proxyObj.username !== undefined && proxyObj.username !== null) {
    if (typeof proxyObj.username !== "string" || /[\r\n\0]/u.test(proxyObj.username)) {
      throw invalidParamsError("Proxy username must be a valid string");
    }
    compiled.username = proxyObj.username;
  }
  if (proxyObj.password !== undefined && proxyObj.password !== null) {
    if (typeof proxyObj.password !== "string" || /[\r\n\0]/u.test(proxyObj.password)) {
      throw invalidParamsError("Proxy password must be a valid string");
    }
    compiled.password = proxyObj.password;
  }
  const extras = sanitizeRouteExtras(
    proxyObj,
    new Set(["type", "host", "hostname", "port", "username", "password", "failClosed", "routeId", "route_id"]),
  );
  return { ...extras, ...compiled };
}

/**
 * Compile schema network DSL or native BrandCatalog route object into a
 * validated native BrandCatalog route object (#11).
 */
export function compileBrandNetworkSpec(network) {
  if (network === undefined || network === null) {
    return { type: "direct" };
  }
  if (typeof network !== "object" || Array.isArray(network)) {
    throw invalidParamsError("network must be an object");
  }

  const hasRouteDsl = network.route !== undefined && network.route !== null;
  const hasProxyDsl = network.proxy !== undefined && network.proxy !== null;
  const hasNativeType = network.type !== undefined && network.type !== null;

  if (hasRouteDsl) {
    if (typeof network.route !== "string") {
      throw invalidParamsError("network.route must be a string");
    }
    const routeStr = network.route.trim();
    if (!routeStr) {
      throw invalidParamsError("network.route must not be empty");
    }
    if (routeStr.toLowerCase() === "direct") {
      if (hasProxyDsl) {
        throw invalidParamsError("network.route='direct' cannot be combined with network.proxy");
      }
      if (hasNativeType && String(network.type).trim().toLowerCase() !== "direct") {
        throw invalidParamsError("network.route='direct' conflicts with network.type");
      }
      return { type: "direct" };
    }
    const vpnMatch = /^vpn:([a-zA-Z0-9][a-zA-Z0-9_.-]{0,127})$/u.exec(routeStr);
    if (!vpnMatch) {
      throw invalidParamsError(
        `Unknown network route "${routeStr}"; expected "direct" or "vpn:<id>"`,
      );
    }
    const routeId = vpnMatch[1];
    if (hasProxyDsl) {
      const compiledProxy = compileProxyFields(network.proxy, network.failClosed);
      return {
        ...compiledProxy,
        id: routeId,
      };
    }
    let tunnelType = "wireguard";
    if (hasNativeType) {
      const rawType = String(network.type).trim().toLowerCase().replace(/-/gu, "_");
      if (rawType === "wireguard" || rawType === "wire_guard") {
        tunnelType = "wireguard";
      } else if (rawType === "openvpn" || rawType === "open_vpn") {
        tunnelType = "openvpn";
      } else {
        throw invalidParamsError(
          `Unsupported VPN route type "${String(network.type)}"; expected "wireguard" or "openvpn"`,
        );
      }
    } else if (network.openvpn) {
      tunnelType = "openvpn";
    }
    const extras = sanitizeRouteExtras(
      network,
      new Set(["route", "type", "id", "routeId", "route_id", "failClosed", "proxy", "openvpn"]),
    );
    const compiledTunnel = {
      ...extras,
      type: tunnelType,
      id: routeId,
      failClosed: network.failClosed !== false,
    };
    if (!compiledTunnel.configId && /^[a-f0-9]{64}$/iu.test(routeId)) {
      compiledTunnel.configId = routeId.toLowerCase();
    }
    return compiledTunnel;
  }

  if (hasProxyDsl) {
    const proxySpec = hasNativeType && network.proxy.type === undefined
      ? { ...network.proxy, type: network.type }
      : network.proxy;
    const compiledProxy = compileProxyFields(proxySpec, network.failClosed);
    const outerExtras = sanitizeRouteExtras(
      network,
      new Set(["proxy", "route", "type", "routeId", "route_id", "failClosed"]),
    );
    return { ...outerExtras, ...compiledProxy };
  }

  if (hasNativeType) {
    if (typeof network.type !== "string") {
      throw invalidParamsError("network.type must be a string");
    }
    const cleanType = network.type.trim().toLowerCase().replace(/-/gu, "_");
    const normalizedType = cleanType === "socks" || cleanType === "socks5h"
      ? "socks5"
      : cleanType === "http_proxy" || cleanType === "https_proxy"
        ? "http"
        : cleanType === "wire_guard"
          ? "wireguard"
          : cleanType === "open_vpn"
            ? "openvpn"
            : cleanType;
    if (!VALID_NATIVE_ROUTE_TYPES.includes(normalizedType)) {
      throw invalidParamsError(
        `Unsupported network type "${network.type}"; expected one of ${VALID_NATIVE_ROUTE_TYPES.join(", ")}`,
      );
    }
    if (normalizedType === "direct") {
      return { type: "direct" };
    }
    if (normalizedType === "socks5" || normalizedType === "http") {
      return compileProxyFields({ ...network, type: normalizedType }, network.failClosed);
    }
    const extras = sanitizeRouteExtras(network, new Set(["type", "routeId", "route_id", "failClosed"]));
    return {
      ...extras,
      type: normalizedType,
      failClosed: network.failClosed !== false,
    };
  }

  throw invalidParamsError("network must specify route, proxy, or type");
}

/**
 * Validate and normalize storage export/import kinds (#14).
 */
export function normalizeStorageKinds(rawKinds, defaultKinds = VALID_STORAGE_KINDS) {
  if (rawKinds === undefined || rawKinds === null) {
    return [...defaultKinds];
  }
  if (!Array.isArray(rawKinds) || rawKinds.length === 0) {
    throw invalidParamsError(
      `kinds must be a non-empty array of ${VALID_STORAGE_KINDS.join(", ")}`,
    );
  }
  const seen = new Set();
  const out = [];
  for (const item of rawKinds) {
    if (typeof item !== "string" || !VALID_STORAGE_KINDS.includes(item)) {
      throw invalidParamsError(
        `Unsupported storage kind "${String(item ?? "")}"; expected one of ${VALID_STORAGE_KINDS.join(", ")}`,
      );
    }
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

/**
 * Sanitize an origin string into Firefox's exact QuotaManager directory leaf prefix (#14).
 */
export function sanitizeOriginForQuotaDir(origin) {
  return String(origin ?? "").replace(/[\x00-\x24/:*?"<>|\\]/gu, "+");
}

/**
 * Encode a structured JS/IndexedDB value (Date, Uint8Array, ArrayBuffer,
 * RegExp, Map, Set, BigInt, non-finite Number, plain JSON) into a JSON-safe
 * tagged representation. Works safely across Gecko compartments / Node vm realms.
 */
export function encodeStructuredValue(value, depth = 0, seen = new WeakSet()) {
  if (depth > 64) {
    throw invalidParamsError("IndexedDB value exceeds maximum nesting depth");
  }
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return value;
  }
  if (value === undefined) {
    return { [IDB_TAG_KEY]: "Undefined" };
  }
  if (typeof value === "number") {
    if (Number.isFinite(value)) {
      return value;
    }
    if (Number.isNaN(value)) {
      return { [IDB_TAG_KEY]: "Number", value: "NaN" };
    }
    return { [IDB_TAG_KEY]: "Number", value: value > 0 ? "Infinity" : "-Infinity" };
  }
  if (typeof value === "bigint") {
    return { [IDB_TAG_KEY]: "BigInt", value: value.toString() };
  }
  if (typeof value !== "object") {
    return null;
  }

  const tag = Object.prototype.toString.call(value);
  if (tag === "[object Date]") {
    const ms = Number(value.getTime());
    return { [IDB_TAG_KEY]: "Date", value: Number.isNaN(ms) ? null : value.toISOString() };
  }
  if (tag === "[object RegExp]") {
    return { [IDB_TAG_KEY]: "RegExp", source: String(value.source ?? ""), flags: String(value.flags ?? "") };
  }
  if (tag === "[object ArrayBuffer]") {
    return { [IDB_TAG_KEY]: "ArrayBuffer", base64: bytesToBase64(new Uint8Array(value)) };
  }
  if (tag === "[object Blob]" || tag === "[object File]") {
    throw invalidParamsError("IndexedDB Blob/File values are not supported for JSON storage export");
  }
  if (tag === "[object Uint8Array]") {
    return { [IDB_TAG_KEY]: "Uint8Array", base64: bytesToBase64(value) };
  }
  if (ArrayBuffer.isView(value)) {
    const viewName = tag.slice(8, -1);
    const viewBytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    if (Object.hasOwn(TYPED_ARRAY_CTORS, viewName)) {
      return { [IDB_TAG_KEY]: "TypedArray", ctor: viewName, base64: bytesToBase64(viewBytes) };
    }
    return { [IDB_TAG_KEY]: "Uint8Array", base64: bytesToBase64(viewBytes) };
  }

  if (seen.has(value)) {
    throw invalidParamsError("Circular reference in IndexedDB structured value is not supported");
  }
  seen.add(value);
  try {
    if (tag === "[object Map]") {
      const entries = [];
      for (const [k, v] of value.entries()) {
        entries.push([
          encodeStructuredValue(k, depth + 1, seen),
          encodeStructuredValue(v, depth + 1, seen),
        ]);
      }
      return { [IDB_TAG_KEY]: "Map", entries };
    }
    if (tag === "[object Set]") {
      const values = [];
      for (const item of value.values()) {
        values.push(encodeStructuredValue(item, depth + 1, seen));
      }
      return { [IDB_TAG_KEY]: "Set", values };
    }
    if (Array.isArray(value)) {
      return value.map(item => encodeStructuredValue(item, depth + 1, seen));
    }
    if (Object.hasOwn(value, IDB_TAG_KEY)) {
      const entries = [];
      for (const [k, v] of Object.entries(value)) {
        if (UNSAFE_KEYS.has(k)) continue;
        entries.push([k, encodeStructuredValue(v, depth + 1, seen)]);
      }
      return { [IDB_TAG_KEY]: "Object", entries };
    }
    const obj = {};
    for (const [k, v] of Object.entries(value)) {
      if (UNSAFE_KEYS.has(k)) continue;
      obj[k] = encodeStructuredValue(v, depth + 1, seen);
    }
    return obj;
  } finally {
    seen.delete(value);
  }
}

/**
 * Decode a JSON-safe tagged value produced by encodeStructuredValue().
 */
export function decodeStructuredValue(encoded, depth = 0) {
  if (depth > 64) {
    throw invalidParamsError("IndexedDB encoded value exceeds maximum nesting depth");
  }
  if (encoded === null || encoded === undefined || typeof encoded !== "object") {
    return encoded;
  }
  if (Array.isArray(encoded)) {
    return encoded.map(item => decodeStructuredValue(item, depth + 1));
  }
  if (Object.hasOwn(encoded, IDB_TAG_KEY)) {
    const kind = encoded[IDB_TAG_KEY];
    switch (kind) {
      case "Undefined":
        return undefined;
      case "Number":
        if (encoded.value === "NaN") return Number.NaN;
        if (encoded.value === "Infinity") return Number.POSITIVE_INFINITY;
        if (encoded.value === "-Infinity") return Number.NEGATIVE_INFINITY;
        return Number(encoded.value);
      case "BigInt":
        try {
          return BigInt(String(encoded.value ?? "0"));
        } catch {
          throw invalidParamsError("Invalid BigInt value in IndexedDB import");
        }
      case "Date":
        return encoded.value === null ? new Date(Number.NaN) : new Date(String(encoded.value));
      case "RegExp":
        try {
          return new RegExp(String(encoded.source ?? ""), String(encoded.flags ?? ""));
        } catch {
          throw invalidParamsError("Invalid RegExp value in IndexedDB import");
        }
      case "ArrayBuffer": {
        const bytes = base64ToBytes(encoded.base64);
        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      }
      case "Uint8Array":
        return base64ToBytes(encoded.base64);
      case "TypedArray": {
        const ctorName = String(encoded.ctor ?? "");
        if (!Object.hasOwn(TYPED_ARRAY_CTORS, ctorName)) {
          throw invalidParamsError(`Unsupported TypedArray constructor "${ctorName}" in IndexedDB import`);
        }
        const Ctor = TYPED_ARRAY_CTORS[ctorName];
        const bytes = base64ToBytes(encoded.base64);
        const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        if (Ctor.BYTES_PER_ELEMENT && buf.byteLength % Ctor.BYTES_PER_ELEMENT !== 0) {
          throw invalidParamsError(`Misaligned byte length for ${ctorName} in IndexedDB import`);
        }
        return new Ctor(buf);
      }
      case "Map": {
        const map = new Map();
        for (const pair of Array.isArray(encoded.entries) ? encoded.entries : []) {
          if (Array.isArray(pair) && pair.length >= 2) {
            map.set(
              decodeStructuredValue(pair[0], depth + 1),
              decodeStructuredValue(pair[1], depth + 1),
            );
          }
        }
        return map;
      }
      case "Set": {
        const set = new Set();
        for (const item of Array.isArray(encoded.values) ? encoded.values : []) {
          set.add(decodeStructuredValue(item, depth + 1));
        }
        return set;
      }
      case "Object": {
        const obj = {};
        for (const pair of Array.isArray(encoded.entries) ? encoded.entries : []) {
          if (Array.isArray(pair) && pair.length >= 2) {
            const k = String(pair[0]);
            if (UNSAFE_KEYS.has(k)) continue;
            obj[k] = decodeStructuredValue(pair[1], depth + 1);
          }
        }
        return obj;
      }
      default:
        break;
    }
  }
  const obj = {};
  for (const [k, v] of Object.entries(encoded)) {
    if (UNSAFE_KEYS.has(k)) continue;
    obj[k] = decodeStructuredValue(v, depth + 1);
  }
  return obj;
}

/**
 * Check whether a cookie host matches any domain filter glob (#14).
 * Supports exact domains ("yelp.com", ".yelp.com") and wildcard prefixes ("*.yelp.com").
 */
export function domainMatchesGlobs(host, globs) {
  if (!Array.isArray(globs) || !globs.length) {
    return true;
  }
  const normalizedHost = String(host ?? "").trim().toLowerCase().replace(/^\.+/u, "");
  if (!normalizedHost) {
    return false;
  }
  for (const raw of globs) {
    const pattern = String(raw ?? "").trim().toLowerCase();
    if (!pattern) continue;
    if (pattern === "*") {
      return true;
    }
    if (pattern.startsWith("*.")) {
      const suffix = pattern.slice(2);
      if (normalizedHost === suffix || normalizedHost.endsWith("." + suffix)) {
        return true;
      }
      continue;
    }
    const clean = pattern.replace(/^\.+/u, "");
    if (normalizedHost === clean || (pattern.startsWith(".") && normalizedHost.endsWith("." + clean))) {
      return true;
    }
  }
  return false;
}

function normalizeSameSite(raw) {
  if (raw === 2 || /^strict$/iu.test(String(raw ?? ""))) return 2; // SAMESITE_STRICT
  if (raw === 1 || /^lax$/iu.test(String(raw ?? ""))) return 1;    // SAMESITE_LAX
  if (raw === 0 || /^none$/iu.test(String(raw ?? ""))) return 0;   // SAMESITE_NONE
  return 1; // Default Lax
}

export function sameSiteLabel(code) {
  if (code === 2) return "Strict";
  if (code === 0) return "None";
  return "Lax";
}

/**
 * Normalize a cookie object from JSON, Netscape, or Chrome CDP format (#14).
 */
export function normalizeCookieRecord(raw, { persistSessionCookies = false, nowMs = Date.now() } = {}) {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const host = String(raw.host ?? raw.domain ?? "").trim();
  const name = String(raw.name ?? "");
  const value = String(raw.value ?? "");
  if (!host || !name || /[\r\n\0]/u.test(host) || /[\r\n\0]/u.test(name) || /[\r\n\0]/u.test(value)) {
    return null;
  }
  const path = String(raw.path ?? "/").trim() || "/";
  const isSecure = Boolean(raw.isSecure ?? raw.secure);
  const isHttpOnly = Boolean(raw.isHttpOnly ?? raw.httpOnly);

  let rawExpiry = raw.expiry ?? raw.expires ?? raw.expirationDate ?? 0;
  let numericExpiry = Number(rawExpiry);
  if (!Number.isFinite(numericExpiry) || numericExpiry < 0) {
    numericExpiry = 0;
  }
  // Convert seconds vs milliseconds: Firefox Services.cookies.add takes epoch SECONDS
  // (Gecko 128+: nsICookieManager.addNative expects seconds, or ms depending on API; we store epoch seconds).
  let expirySec = numericExpiry > 1e11 ? Math.floor(numericExpiry / 1000) : Math.floor(numericExpiry);
  let isSession = raw.isSession != null
    ? Boolean(raw.isSession)
    : raw.session != null
      ? Boolean(raw.session)
      : expirySec <= 0;

  if (isSession && persistSessionCookies) {
    isSession = false;
    expirySec = Math.floor(nowMs / 1000) + 30 * 24 * 3600;
  }
  if (!isSession && expirySec <= 0) {
    expirySec = Math.floor(nowMs / 1000) + 30 * 24 * 3600;
  }

  return {
    host,
    path,
    name,
    value,
    isSecure,
    isHttpOnly,
    isSession,
    expiry: isSession ? 0 : expirySec,
    sameSite: normalizeSameSite(raw.sameSite),
  };
}

/**
 * Parse Netscape cookies.txt (including #HttpOnly_ prefix) (#14).
 */
export function parseNetscapeCookies(text, options = {}) {
  const cookies = [];
  for (const rawLine of String(text ?? "").split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let isHttpOnly = false;
    let line = trimmed;
    if (line.startsWith("#HttpOnly_")) {
      isHttpOnly = true;
      line = line.slice("#HttpOnly_".length);
    } else if (line.startsWith("#")) {
      continue;
    }
    const parts = line.split("\t");
    if (parts.length < 7) continue;
    const [domain, , cookiePath, secureFlag, expiryStr, name, ...valueRest] = parts;
    const value = valueRest.join("\t");
    const rec = normalizeCookieRecord(
      {
        host: domain,
        path: cookiePath || "/",
        isSecure: /^true$/iu.test(secureFlag),
        isHttpOnly,
        expiry: Number(expiryStr) || 0,
        isSession: (Number(expiryStr) || 0) <= 0,
        name,
        value,
      },
      options,
    );
    if (rec) {
      cookies.push(rec);
    }
  }
  return cookies;
}

/**
 * Format normalized cookies to Netscape cookies.txt (#14).
 */
export function formatNetscapeCookies(cookies) {
  const lines = [
    "# Netscape HTTP Cookie File",
    "# Exported by Stratacat Agent Management API",
  ];
  for (const c of cookies ?? []) {
    const host = String(c.host ?? "").replace(/[\t\r\n]/gu, "");
    const includeSub = host.startsWith(".") ? "TRUE" : "FALSE";
    const prefix = c.isHttpOnly ? "#HttpOnly_" : "";
    const p = String(c.path ?? "/").replace(/[\t\r\n]/gu, "");
    const sec = c.isSecure ? "TRUE" : "FALSE";
    const exp = c.isSession ? 0 : Math.max(0, Math.floor(Number(c.expiry) || 0));
    const name = String(c.name ?? "").replace(/[\t\r\n]/gu, "");
    const val = String(c.value ?? "").replace(/[\t\r\n]/gu, "");
    if (!host || !name) continue;
    lines.push(`${prefix}${host}\t${includeSub}\t${p}\t${sec}\t${exp}\t${name}\t${val}`);
  }
  return lines.join("\n") + "\n";
}

/**
 * Parse Chrome CDP Network.getAllCookies JSON or native Stratacat cookie JSON (#14).
 */
export function parseChromeJsonCookies(input, options = {}) {
  const parsed = typeof input === "string" ? JSON.parse(input) : input;
  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.cookies)
      ? parsed.cookies
      : [];
  const out = [];
  for (const item of list) {
    const rec = normalizeCookieRecord(item, options);
    if (rec) {
      out.push(rec);
    }
  }
  return out;
}

/**
 * Enforce VPN provenance safety rules on cookie/storage/brand import (#14, #11).
 *
 * Rules:
 * 1. If the target brand context is currently VPN kill-switch blocked, ALWAYS fail closed.
 * 2. If the target brand uses a VPN route (or has VPN provenance activity), OR if the
 *    imported bundle declares a different route/provenance than the target, require an
 *    explicit provenance_ack matching the target brand (or confirmed:true with matching
 *    target provenance).
 */
export function checkVpnProvenanceForImport({
  targetBrand,
  sourceProvenance = null,
  provenanceAck = null,
  isContextBlocked = false,
} = {}) {
  if (isContextBlocked) {
    return {
      ok: false,
      code: "vpn_blocked",
      reason: "Target brand VPN kill switch is currently blocking traffic; refusing cookie/storage import",
    };
  }
  const targetRouteType = String(targetBrand?.route?.type ?? "direct").toLowerCase();
  const targetIsVpn = targetRouteType !== "direct";
  const targetHasVpnActivity = Boolean(
    targetBrand?.vpnProvenance?.vpnBoundSince ||
    targetBrand?.vpnProvenance?.hasVpnActivity,
  );
  const sourceRouteType = sourceProvenance?.routeType
    ? String(sourceProvenance.routeType).toLowerCase()
    : null;
  const sourceHadVpn = Boolean(
    sourceProvenance?.vpnBoundSince ||
    sourceProvenance?.hasVpnActivity ||
    (sourceRouteType && sourceRouteType !== "direct"),
  );

  const requiresAck =
    targetIsVpn ||
    targetHasVpnActivity ||
    sourceHadVpn ||
    (sourceRouteType != null && sourceRouteType !== targetRouteType);

  if (!requiresAck) {
    return { ok: true, requiresAck: false };
  }

  const ack = provenanceAck && typeof provenanceAck === "object" ? provenanceAck : null;
  const ackBrand = String(ack?.confirmed_brand_name ?? ack?.brand ?? "").trim();
  const brandMatches = Boolean(
    ackBrand &&
    ((targetBrand?.name && ackBrand === targetBrand.name) ||
      (targetBrand?.uuid && ackBrand === targetBrand.uuid)),
  );
  const expectedRevision = targetBrand?.vpnProvenance?.policyRevision ?? null;
  const ackRevision = ack?.expected_revision ?? ack?.policy_revision;
  const revisionMatches = expectedRevision == null
    ? true
    : (ackRevision != null && Number.isInteger(Number(ackRevision)) && Number(ackRevision) === Number(expectedRevision));
  const ackAction = String(ack?.action ?? "").trim();
  const ackConfirmed = ack?.acknowledged === true || ack?.confirmed === true || Boolean(ackAction);
  const ackMatchesBrand = Boolean(
    ack &&
    ackConfirmed &&
    brandMatches &&
    revisionMatches,
  );

  if (!ackMatchesBrand) {
    return {
      ok: false,
      code: "vpn_provenance_mismatch",
      reason: targetIsVpn || targetHasVpnActivity
        ? "Importing cookies or storage into a VPN-routed brand requires explicit provenance_ack"
        : "Importing VPN-provenance cookies or storage into a direct brand requires explicit provenance_ack",
      details: {
        target_brand: targetBrand?.uuid ?? "",
        target_route: targetRouteType,
        target_has_vpn_activity: targetHasVpnActivity,
        source_route: sourceRouteType,
        policy_revision: targetBrand?.vpnProvenance?.policyRevision ?? null,
      },
    };
  }
  return { ok: true, requiresAck: true };
}

/**
 * Normalize and validate per-session overrides (#48).
 */
export function normalizeSessionOverrides(raw = {}, brandLocale = null) {
  const merged = safeDeepMerge(brandLocale ?? {}, raw ?? {});
  const out = {
    geo: null,
    timezone: null,
    acceptLanguage: null,
    viewport: null,
    device: null,
    userAgent: null,
    dpr: null,
    touch: false,
    maxTouchPoints: 0,
  };

  if (merged.device != null) {
    const dev = String(merged.device).toLowerCase();
    if (dev !== "mobile" && dev !== "desktop") {
      throw new RangeError(`device must be "desktop" or "mobile"`);
    }
    out.device = dev;
    const preset = dev === "mobile" ? MOBILE_DEVICE_DEFAULTS : DESKTOP_DEVICE_DEFAULTS;
    out.viewport = { ...preset.viewport };
    out.dpr = preset.dpr;
    out.touch = preset.touch;
    out.maxTouchPoints = preset.maxTouchPoints;
    if (preset.userAgent) {
      out.userAgent = preset.userAgent;
    }
  }

  if (merged.viewport && typeof merged.viewport === "object") {
    const w = Number(merged.viewport.width ?? merged.viewport.w);
    const h = Number(merged.viewport.height ?? merged.viewport.h);
    if (!Number.isInteger(w) || w < 100 || w > 16384 || !Number.isInteger(h) || h < 100 || h > 16384) {
      throw new RangeError("viewport width and height must be integers between 100 and 16384");
    }
    out.viewport = { width: w, height: h };
  }

  if (merged.geo && typeof merged.geo === "object") {
    const lat = Number(merged.geo.lat ?? merged.geo.latitude);
    const lon = Number(merged.geo.lon ?? merged.geo.longitude);
    const acc = merged.geo.accuracy != null ? Number(merged.geo.accuracy) : 25;
    if (!Number.isFinite(lat) || lat < -90 || lat > 90) {
      throw new RangeError("geo.lat must be a number between -90 and 90");
    }
    if (!Number.isFinite(lon) || lon < -180 || lon > 180) {
      throw new RangeError("geo.lon must be a number between -180 and 180");
    }
    if (!Number.isFinite(acc) || acc < 1 || acc > 100000) {
      throw new RangeError("geo.accuracy must be a number between 1 and 100000");
    }
    out.geo = { latitude: lat, longitude: lon, accuracy: acc };
  }

  if (merged.timezone != null && String(merged.timezone).trim() !== "") {
    const tz = String(merged.timezone).trim();
    if (!/^[A-Za-z0-9_/+.-]{1,64}$/u.test(tz)) {
      throw new RangeError("timezone must be a valid IANA timezone identifier");
    }
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: tz });
    } catch {
      throw new RangeError(`unknown IANA timezone: ${tz}`);
    }
    out.timezone = tz;
  }

  const rawLang = merged.accept_language ?? merged.acceptLanguage;
  if (rawLang != null && String(rawLang).trim() !== "") {
    const lang = String(rawLang).trim();
    if (lang.length > 256 || /[\r\n\0]/u.test(lang)) {
      throw new RangeError("accept_language contains invalid characters");
    }
    out.acceptLanguage = lang;
  }

  const rawUa = merged.user_agent ?? merged.userAgent;
  if (rawUa != null && String(rawUa).trim() !== "") {
    const ua = String(rawUa).trim();
    if (ua.length > 512 || /[\r\n\0]/u.test(ua)) {
      throw new RangeError("user_agent contains invalid characters");
    }
    out.userAgent = ua;
  }

  return out;
}

/**
 * Recursively scrub sensitive string values from page.evaluate results (#30).
 */
function expandSecretPatterns(secrets) {
  const out = new Set();
  for (const s of Array.isArray(secrets) ? secrets : []) {
    if (typeof s !== "string" || s.length < 3) continue;
    out.add(s);
    if (s.length >= 4 && typeof btoa === "function") {
      try {
        const b64 = btoa(s);
        if (b64 && b64.length >= 6) out.add(b64);
      } catch {}
    }
  }
  return Array.from(out);
}

function scrubString(str, patterns) {
  let out = str;
  for (const secret of patterns) {
    if (out.includes(secret)) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  return out;
}

export function scrubSensitiveStringsFromValue(value, secrets = [], depth = 0, seen = new WeakSet()) {
  if (depth > 32) {
    return "[max-depth]";
  }
  const activeSecrets = depth === 0 ? expandSecretPatterns(secrets) : secrets;

  if (typeof value === "string") {
    return scrubString(value, activeSecrets);
  }
  if (value === null || value === undefined || typeof value === "boolean" || typeof value === "number") {
    return typeof value === "number" && !Number.isFinite(value) ? null : value;
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (typeof value !== "object") {
    return undefined;
  }
  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map(item => scrubSensitiveStringsFromValue(item, activeSecrets, depth + 1, seen));
  }
  const obj = {};
  for (const [k, v] of Object.entries(value)) {
    if (UNSAFE_KEYS.has(k)) continue;
    const cleanKey = scrubString(k, activeSecrets);
    if (UNSAFE_KEYS.has(cleanKey)) continue;
    const cleaned = scrubSensitiveStringsFromValue(v, activeSecrets, depth + 1, seen);
    if (cleaned !== undefined) {
      obj[cleanKey] = cleaned;
    }
  }
  return obj;
}

/**
 * Enforce max_result_bytes cap on JSON-serializable page.evaluate outputs (#30).
 */
export function truncateEvalResult(value, maxResultBytes = 20000) {
  const cap = Number.isInteger(maxResultBytes) && maxResultBytes >= 64 ? Math.min(maxResultBytes, 262144) : 20000;
  let serialized;
  try {
    serialized = JSON.stringify(value);
  } catch {
    return { value: null, truncated: false, non_serializable: true };
  }
  if (serialized === undefined) {
    return { value: null, truncated: false };
  }
  const totalBytes = encoder.encode(serialized).byteLength;
  if (totalBytes <= cap) {
    return { value, truncated: false, bytes: totalBytes };
  }
  if (typeof value === "string") {
    let preview = value.slice(0, Math.max(16, cap - 16));
    while (encoder.encode(JSON.stringify(preview)).byteLength > cap && preview.length > 0) {
      preview = preview.slice(0, Math.floor(preview.length * 0.75));
    }
    return { value: preview, truncated: true, total_bytes: totalBytes };
  }
  if (Array.isArray(value)) {
    const kept = [];
    for (const item of value) {
      kept.push(item);
      if (encoder.encode(JSON.stringify(kept)).byteLength > cap) {
        kept.pop();
        break;
      }
    }
    return { value: kept, truncated: true, total_bytes: totalBytes, total_items: value.length };
  }
  let preview = serialized.slice(0, Math.max(16, cap - 32));
  while (encoder.encode(JSON.stringify(preview)).byteLength > cap && preview.length > 0) {
    preview = preview.slice(0, Math.floor(preview.length * 0.75));
  }
  return { value: preview, truncated: true, total_bytes: totalBytes };
}

/**
 * Select daily catalog backup filenames beyond maxKeep (default 7) for pruning (#36).
 */
export function selectBackupsToPrune(filenames, maxKeep = 7) {
  const keep = Math.max(1, Math.floor(Number(maxKeep) || 7));
  const daily = (filenames ?? [])
    .map(name => String(name ?? ""))
    .filter(name => /^brands-\d{4}-\d{2}-\d{2}\.sqlite$/u.test(name))
    .sort()
    .reverse();
  return daily.slice(keep);
}

/**
 * Sanitize an action trace event before appending to trace.jsonl (#51).
 * Never stores fill text, secrets, tokens, or cookie values.
 */
export function sanitizeTraceEvent(raw = {}) {
  const out = {
    ts: raw.ts ?? new Date().toISOString(),
    method: String(raw.method ?? ""),
    tab_id: raw.tab_id != null ? String(raw.tab_id) : null,
    url: raw.url != null ? String(raw.url).split(/[?#]/u)[0] : "",
    outcome: String(raw.outcome ?? "ok"),
    ms: Number.isFinite(Number(raw.ms)) ? Math.max(0, Math.round(Number(raw.ms))) : 0,
  };
  if (raw.ref) {
    out.ref = String(raw.ref);
  }
  if (raw.error_code) {
    out.error_code = String(raw.error_code);
  }
  if (raw.detail) {
    out.detail = String(raw.detail).slice(0, 240);
  }
  if (raw.error_screenshot) {
    out.error_screenshot = String(raw.error_screenshot);
  }
  if (raw.snapshot_lines != null) {
    out.snapshot_lines = String(raw.snapshot_lines).slice(0, 4096);
  }
  if (raw.network_summary && typeof raw.network_summary === "object") {
    const ns = raw.network_summary;
    const safeCount = val => {
      const n = Number(val);
      return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0;
    };
    const total = safeCount(ns.total ?? ns.total_requests);
    const errors = safeCount(ns.errors ?? ns.failed_requests);
    const inFlight = safeCount(ns.in_flight);
    const capturedBodies = safeCount(ns.captured_bodies);
    out.network_summary = {
      total,
      errors,
      total_requests: total,
      failed_requests: errors,
      in_flight: inFlight,
      captured_bodies: capturedBodies,
    };
  }
  return out;
}
