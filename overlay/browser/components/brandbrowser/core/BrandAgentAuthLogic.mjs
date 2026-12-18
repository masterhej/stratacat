import { CONTRACT_SENSITIVE_KEY_SUBSTRINGS } from "./BrandAgentContract.generated.mjs";

const encoder = new TextEncoder();

export const VALID_CLIENT_SCOPES = Object.freeze(["read", "session", "management"]);

const SENSITIVE_KEY_RE = new RegExp(
  `(?:${CONTRACT_SENSITIVE_KEY_SUBSTRINGS.map(s => s.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join("|")}|^pass$|^username$|^user$)`,
  "iu",
);
const REDACTED_FILL_METHODS = new Set([
  "input.fill",
  "input.insert_text",
  "input.fill_secret",
  "input.fill_http_auth",
  "input.batch_continue",
  "credential.fill",
  "credential.generate_password",
]);

/**
 * Constant-time UTF-8 string comparison. Avoids early-exit length or byte leaks.
 */
export function constantTimeStringEqual(a, b) {
  const bytesA = encoder.encode(String(a ?? ""));
  const bytesB = encoder.encode(String(b ?? ""));
  const maxLen = Math.max(bytesA.length, bytesB.length);
  let diff = bytesA.length ^ bytesB.length;
  for (let i = 0; i < maxLen; i++) {
    const ba = i < bytesA.length ? bytesA[i] : 0;
    const bb = i < bytesB.length ? bytesB[i] : 0;
    diff |= ba ^ bb;
  }
  return diff === 0 && bytesA.length > 0;
}

/**
 * Validate and normalize a per-client ACL token file from
 * `<profileDir>/agent.tokens/<client>.json`.
 */
export function parseClientAclDocument(raw, fallbackClient = "") {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const client = String(raw.client ?? fallbackClient ?? "").trim();
  const token = typeof raw.token === "string" ? raw.token.trim() : "";
  if (!client || token.length < 16) {
    return null;
  }
  if (!Array.isArray(raw.brands) || !raw.brands.length) {
    return null;
  }
  const normalizedBrands = [];
  for (const entry of raw.brands) {
    if (typeof entry !== "string") {
      return null;
    }
    const trimmed = entry.trim();
    if (!trimmed) {
      return null;
    }
    normalizedBrands.push(trimmed);
  }
  if (normalizedBrands.includes("*") && normalizedBrands.length !== 1) {
    return null;
  }
  const brands = [...new Set(normalizedBrands)];
  const scopesRaw = Array.isArray(raw.scopes) && raw.scopes.length ? raw.scopes : ["session"];
  const scopes = [...new Set(scopesRaw.map(s => String(s ?? "").trim().toLowerCase()).filter(s => VALID_CLIENT_SCOPES.includes(s)))];
  if (!scopes.length) {
    return null;
  }
  return Object.freeze({
    client,
    token,
    brands: Object.freeze(brands),
    scopes: Object.freeze(scopes),
  });
}

function deriveAclBrandSlug(name) {
  return String(name ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
}

export function isBrandAllowedByAcl(acl, brand, catalogBrands = null) {
  if (!acl) {
    return true;
  }
  if (Array.isArray(acl.brands) && acl.brands.length === 1 && acl.brands[0] === "*") {
    return true;
  }
  const targetUuidLower = String(brand?.uuid ?? "").toLowerCase();
  const derivedSlug = deriveAclBrandSlug(brand?.name);
  const candidates = new Set(
    [brand?.uuid, brand?.slug, brand?.name, derivedSlug]
      .filter(Boolean)
      .map(v => String(v).toLowerCase()),
  );
  const catalogUuidSet = Array.isArray(catalogBrands)
    ? new Set(catalogBrands.map(b => String(b?.uuid ?? "").toLowerCase()).filter(Boolean))
    : null;
  return acl.brands.some(allowed => {
    const allowedLower = String(allowed ?? "").toLowerCase();
    if (!allowedLower) {
      return false;
    }
    // If the ACL entry is an exact UUID belonging to a known brand in the catalog,
    // bind strictly to that UUID so another brand with the same display name cannot collide.
    if (catalogUuidSet && catalogUuidSet.has(allowedLower)) {
      return Boolean(targetUuidLower) && targetUuidLower === allowedLower;
    }
    return candidates.has(allowedLower);
  });
}

/**
 * Authorize a JSON-RPC method invocation under the 3-tier + client-ACL auth model.
 *
 * Scopes:
 * - pre_auth:    only `auth` and minimal `agent.health`
 * - bootstrap:   only pre_auth + bootstrap methods (`agent.info`, `agent.health`,
 *                `brands.list`, `session.start`, `session.attach`) — CANNOT drive
 *                or stop any session without authenticating with its session_token.
 * - client_acl:  bootstrap methods restricted to `acl.brands`, plus session methods
 *                for sessions owned/attached on this connection when `acl.scopes`
 *                permits (read-only if only "read" scope, full session if "session",
 *                management if "management" AND server management mode is enabled).
 * - session:     only methods for the single bound `sessionId` (never `brands.list`,
 *                `session.start`, or management methods).
 * - management:  all methods including management-tier admin/audit/force_stop.
 */
export function authorizeRpcCall({
  authenticated = false,
  authScope = null,
  sessionId = null,
  ownedSessionIds = null,
  acl = null,
  targetBrandAllowed = true,
  managementEnabled = false,
  method = "",
  params = {},
  methodMeta = null,
  hasValidSessionTokenParam = false,
} = {}) {
  const tier = methodMeta?.auth_tier ?? "session";
  const isReadOnly = Boolean(methodMeta?.read_only);

  if (method === "auth") {
    return { ok: true };
  }
  if (method === "agent.health" && !authenticated) {
    return { ok: true, minimalHealth: true };
  }
  if (!authenticated) {
    return {
      ok: false,
      rpcCode: -32001,
      agentCode: "not_authenticated",
      message: "The first RPC frame must authenticate with a valid token",
    };
  }

  if (tier === "management") {
    if (!managementEnabled) {
      return {
        ok: false,
        rpcCode: -32001,
        agentCode: "management_disabled",
        message: `Method ${method} is disabled because Stratacat was not launched with --agent-management`,
      };
    }
    const allowed =
      authScope === "management" ||
      (authScope === "client_acl" && acl?.scopes?.includes("management"));
    if (!allowed) {
      return {
        ok: false,
        rpcCode: -32001,
        agentCode: "unauthorized_scope",
        message: `Method ${method} requires management scope`,
      };
    }
    return { ok: true };
  }

  if (authScope === "management") {
    if (!managementEnabled) {
      return {
        ok: false,
        rpcCode: -32001,
        agentCode: "management_disabled",
        message: "Management mode has been disabled",
      };
    }
    return { ok: true };
  }

  if (authScope === "session") {
    if (tier === "bootstrap" && method !== "agent.info" && method !== "agent.health") {
      return {
        ok: false,
        rpcCode: -32001,
        agentCode: "session_mismatch",
        message: "This connection is restricted to a single agent session",
      };
    }
    if (methodMeta?.session && params.session_id !== sessionId) {
      return {
        ok: false,
        rpcCode: -32001,
        agentCode: "session_mismatch",
        message: "This connection is restricted to a different agent session",
      };
    }
    return { ok: true };
  }

  if (authScope === "bootstrap") {
    if (tier === "pre_auth" || tier === "bootstrap") {
      return { ok: true };
    }
    // Bootstrap scope cannot drive or stop arbitrary sessions without a matching session_token!
    if (hasValidSessionTokenParam) {
      return { ok: true };
    }
    return {
      ok: false,
      rpcCode: -32001,
      agentCode: "unauthorized",
      message: `Bootstrap scope cannot invoke ${method}; authenticate with the session token`,
    };
  }

  if (authScope === "client_acl") {
    if (tier === "pre_auth" || tier === "bootstrap") {
      return { ok: true };
    }
    if (!acl) {
      return {
        ok: false,
        rpcCode: -32001,
        agentCode: "unauthorized",
        message: "Missing client ACL",
      };
    }
    const targetSid = String(params.session_id ?? "");
    const ownsSession = Boolean(targetSid && (ownedSessionIds?.has?.(targetSid) || hasValidSessionTokenParam));
    if (methodMeta?.session && !ownsSession) {
      return {
        ok: false,
        rpcCode: -32001,
        agentCode: "unauthorized",
        message: `Client ACL ${acl.client} does not hold a token for session ${targetSid}`,
      };
    }
    if (methodMeta?.session && !targetBrandAllowed) {
      return {
        ok: false,
        rpcCode: -32001,
        agentCode: "unauthorized_scope",
        message: `Client ACL ${acl.client} is not authorized for the brand owning session ${targetSid}`,
      };
    }
    if (acl.scopes.includes("session") || acl.scopes.includes("management")) {
      return { ok: true };
    }
    if (acl.scopes.includes("read") && isReadOnly) {
      return { ok: true };
    }
    return {
      ok: false,
      rpcCode: -32001,
      agentCode: "unauthorized_scope",
      message: `Client ACL ${acl.client} lacks write scope for ${method}`,
    };
  }

  return {
    ok: false,
    rpcCode: -32001,
    agentCode: "unauthorized",
    message: "Unauthorized agent connection scope",
  };
}

function redactAuditUrl(rawUrl) {
  const str = String(rawUrl ?? "").trim();
  if (!str) {
    return "";
  }
  try {
    const parsed = new URL(str);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return `${parsed.origin}${parsed.pathname}`;
    }
    return `${parsed.protocol}//${parsed.hostname}${parsed.pathname}`;
  } catch {
    return str.split(/[?#]/u)[0];
  }
}

/**
 * Redact all secret, URL query/userinfo, and input-text values before writing an audit JSONL record (#37).
 */
export function sanitizeAuditEntry({
  ts = new Date().toISOString(),
  session = "",
  client = "",
  brand = "",
  brand_uuid = "",
  brandUuid = "",
  tab = "",
  method = "",
  params = {},
  url = "",
  outcome = "ok",
  ms = 0,
  errorCode = null,
} = {}) {
  const resolvedBrandUuid = String(brand_uuid || brandUuid || "").trim();
  const record = {
    ts: String(ts),
    session: String(session || ""),
    client: String(client || ""),
    brand: String(brand || ""),
    ...(resolvedBrandUuid ? { brand_uuid: resolvedBrandUuid } : {}),
    tab: String(tab || ""),
    method: String(method || ""),
    url: redactAuditUrl(url),
    outcome: String(outcome || "ok"),
    ms: Math.max(0, Math.round(Number(ms) || 0)),
  };
  if (errorCode) {
    record.error_code = String(errorCode);
  }
  if (params && typeof params === "object") {
    if (params.ref) {
      record.target = { ref: String(params.ref) };
    }
    if (REDACTED_FILL_METHODS.has(method)) {
      if (typeof params.text === "string") {
        record.text_len = params.text.length;
      }
      if (typeof params.secret_value === "string") {
        record.text_len = params.secret_value.length;
      }
      if (params.secret_ref) {
        record.secret = `ref:${String(params.secret_ref)}`;
      } else if (params.secret && typeof params.secret === "object" && typeof params.secret.source === "string") {
        record.secret = `ref:inline:${String(params.secret.source)}`;
      }
    }
    if (method === "tab.navigate" || method === "tab.open" || method === "page.fetch") {
      if (params.url && !record.url) {
        record.url = redactAuditUrl(params.url);
      }
    }
    if (method === "handoff.request" && params.reason) {
      record.reason = String(params.reason);
    }
    if (method === "page.evaluate" && typeof params.expression === "string") {
      record.expression = params.expression.slice(0, 512);
    }
    // Never allow any sensitive field name to sneak onto the record (only the
    // sanitized `ref:...` alias marker on `record.secret` is permitted).
    for (const key of Object.keys(record)) {
      if (key === "secret" && typeof record[key] === "string" && record[key].startsWith("ref:")) {
        continue;
      }
      if (SENSITIVE_KEY_RE.test(key)) {
        delete record[key];
      }
    }
  }
  return record;
}

export function auditDateKey(timestampMs = Date.now()) {
  const d = new Date(timestampMs);
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

export function isAuditFileExpired(filename, nowMs = Date.now(), retentionDays = 30) {
  const match = /^(\d{4})-(\d{2})-(\d{2})\.jsonl$/u.exec(String(filename ?? ""));
  if (!match) {
    return false;
  }
  const fileMs = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  if (!Number.isFinite(fileMs)) {
    return false;
  }
  return (nowMs - fileMs) > retentionDays * 86400 * 1000;
}

export function filterAuditEntries(entries, { brand = "", allowedBrands = null, allowedBrandUuids = null, since = null, client = "", method = "", limit = 200 } = {}) {
  const sinceMs = since != null
    ? (typeof since === "number" ? since : Date.parse(String(since)))
    : null;
  const brandLower = String(brand || "").toLowerCase();
  const isWildcardAcl = Array.isArray(allowedBrands) && allowedBrands.length === 1 && allowedBrands[0] === "*";
  const allowedUuidSet = Array.isArray(allowedBrandUuids)
    ? new Set(allowedBrandUuids.map(u => String(u ?? "").toLowerCase()).filter(Boolean))
    : null;
  const allowedBrandSet = Array.isArray(allowedBrands) && !isWildcardAcl
    ? new Set(allowedBrands.map(b => String(b ?? "").toLowerCase()).filter(Boolean))
    : null;
  const clientLower = String(client || "").toLowerCase();
  const methodFilter = String(method || "");
  const cap = Math.max(1, Math.min(2000, Number(limit) || 200));

  const out = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") {
      continue;
    }
    const entryBrandLower = String(entry.brand ?? "").toLowerCase();
    const entryBrandUuidLower = String(entry.brand_uuid ?? "").toLowerCase();
    if (allowedUuidSet || allowedBrandSet) {
      if (entryBrandUuidLower) {
        const uuidAllowed = allowedUuidSet
          ? allowedUuidSet.has(entryBrandUuidLower)
          : Boolean(allowedBrandSet && allowedBrandSet.has(entryBrandUuidLower));
        if (!uuidAllowed) {
          continue;
        }
      } else if (allowedBrandSet) {
        if (!allowedBrandSet.has(entryBrandLower)) {
          continue;
        }
      } else {
        continue;
      }
    }
    if (brandLower && entryBrandLower !== brandLower && entryBrandUuidLower !== brandLower) {
      continue;
    }
    if (clientLower && String(entry.client ?? "").toLowerCase() !== clientLower) {
      continue;
    }
    if (methodFilter && String(entry.method ?? "") !== methodFilter) {
      continue;
    }
    if (sinceMs != null && Number.isFinite(sinceMs)) {
      const entryMs = Date.parse(String(entry.ts ?? ""));
      if (!Number.isFinite(entryMs) || entryMs < sinceMs) {
        continue;
      }
    }
    out.push(entry);
  }
  return out.length > cap ? out.slice(out.length - cap) : out;
}
