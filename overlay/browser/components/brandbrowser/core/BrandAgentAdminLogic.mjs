// Pure management, cookie/storage codec, VPN provenance guard, session override
// normalization, eval redaction, backup rotation, and trace helpers for
// Stratacat Agent v1.2 Wave 7 (#11, #14, #23, #30, #36, #48, #49, #51).

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const encoder = new TextEncoder();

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
  const merged = safeDeepMerge(templateObj ?? {}, overridesObj ?? {});
  // Preserve explicit brand name over any template label.
  if (overridesObj?.name) {
    merged.name = String(overridesObj.name);
  }
  return merged;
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
    out.network_summary = {
      total: Number(raw.network_summary.total) || 0,
      errors: Number(raw.network_summary.errors) || 0,
      in_flight: Number(raw.network_summary.in_flight) || 0,
    };
  }
  return out;
}
