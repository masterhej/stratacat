// Structured, non-regex origin allowlist parser & matcher for Stratacat agent automation (#10).
// Supports exact origins, optional path prefixes, subdomain wildcards (https://*.example.com,
// *.example.com), curated third-party KNOWN_EMBEDS (subframe-only, NEVER DOM-accessible), and
// strict public-suffix wildcard guards.

import {
  CONTRACT_KNOWN_EMBED_PATTERNS,
  CONTRACT_MULTI_LABEL_PUBLIC_SUFFIXES,
} from "./BrandAgentContract.generated.mjs";

const MULTI_LABEL_PUBLIC_SUFFIXES = new Set(CONTRACT_MULTI_LABEL_PUBLIC_SUFFIXES);

/**
 * Curated subframe-only embed patterns enabled when `allow_known_embeds: true`.
 * Security invariant: these patterns permit iframe rendering (`TYPE_SUBDOCUMENT`),
 * NEVER top-level navigation and NEVER agent DOM refs or `page.evaluate`.
 */
export const KNOWN_EMBED_PATTERNS = CONTRACT_KNOWN_EMBED_PATTERNS;

const VALID_DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const IPV4_LIKE_RE = /^\d+(?:\.\d+){1,3}$/u;

function hasForbiddenChars(str) {
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) {
      return true;
    }
    const ch = str[i];
    if (ch === "\\" || ch === "@" || ch === "?" || ch === "#") {
      return true;
    }
  }
  return false;
}

function defaultPortForScheme(scheme) {
  if (scheme === "https:") return "443";
  if (scheme === "http:") return "80";
  return "";
}

function normalizePort(portStr, scheme) {
  if (!portStr) {
    return "";
  }
  if (!/^\d{1,5}$/u.test(portStr)) {
    return null;
  }
  const num = Number(portStr);
  if (!Number.isInteger(num) || num < 1 || num > 65535) {
    return null;
  }
  const canonical = String(num);
  if (scheme !== "*" && canonical === defaultPortForScheme(scheme)) {
    return "";
  }
  return canonical;
}

function isValidWildcardHost(base) {
  if (!base || base.length > 253 || base.startsWith(".") || base.endsWith(".")) {
    return false;
  }
  if (base.includes("[") || base.includes("]") || base.includes(":") || IPV4_LIKE_RE.test(base)) {
    return false;
  }
  const labels = base.split(".");
  // Require at least two labels (reject bare TLD wildcards like *.com or *.localhost).
  if (labels.length < 2) {
    return false;
  }
  for (const label of labels) {
    if (!VALID_DNS_LABEL_RE.test(label)) {
      return false;
    }
  }
  // Reject all-numeric final label (partial/obfuscated IPv4).
  if (/^\d+$/u.test(labels[labels.length - 1])) {
    return false;
  }
  return labels.length !== 2 || labels[1].length >= 2;
}

function isPublicSuffix(base) {
  if (MULTI_LABEL_PUBLIC_SUFFIXES.has(base)) {
    return true;
  }
  // Gecko's authoritative list also includes private, multi-tenant suffixes.
  try {
    const suffix = globalThis.Services?.eTLD?.getPublicSuffixFromHost(base);
    return String(suffix ?? "").toLowerCase() === base;
  } catch {
    // Unknown host or unavailable service. The static guard still applies.
    return false;
  }
}

function normalizePathPrefix(rawPath) {
  if (!rawPath || rawPath === "/" || rawPath === "/*") {
    return { pathPrefix: "", boundaryRequired: false, rawSuffix: "" };
  }
  if (!rawPath.startsWith("/")) {
    return null;
  }
  // Require explicit prefix indicator (trailing '/' or trailing '*') so accidental
  // pasted page URLs like "https://a.example/upload" are rejected rather than treated
  // as directory prefixes.
  if (!rawPath.endsWith("/") && !rawPath.endsWith("*")) {
    return null;
  }
  // Reject traversal segments or embedded wildcards anywhere except a single trailing '*'.
  const starIdx = rawPath.indexOf("*");
  let wildcardSuffix = false;
  let core = rawPath;
  if (starIdx !== -1) {
    if (starIdx !== rawPath.length - 1) {
      return null;
    }
    wildcardSuffix = true;
    core = rawPath.slice(0, -1);
  }
  const segments = core.split("/");
  for (const seg of segments) {
    if (seg === "." || seg === "..") {
      return null;
    }
    const decoded = (() => {
      try {
        return decodeURIComponent(seg);
      } catch {
        return null;
      }
    })();
    if (decoded === null || decoded === "." || decoded === ".." || decoded.includes("/") || decoded.includes("\\")) {
      return null;
    }
  }
  if (!core || core === "/") {
    return { pathPrefix: "", boundaryRequired: false, rawSuffix: "" };
  }
  // Distinguish directory boundary ("/app/" or "/app/*") vs prefix wildcard ("/export/embed*").
  if (wildcardSuffix && !core.endsWith("/")) {
    return { pathPrefix: core, boundaryRequired: false, rawSuffix: `${core}*` };
  }
  const normalized = core.endsWith("/") ? core.slice(0, -1) : core;
  return {
    pathPrefix: normalized,
    boundaryRequired: true,
    rawSuffix: wildcardSuffix ? `${normalized}/*` : `${normalized}/`,
  };
}

function validPattern(rule) {
  return { ok: true, rule: Object.freeze(rule), canonical: rule.canonical };
}

/** Validate and parse once so mutations and matching enforce the same rules. */
export function validateOriginPattern(pattern) {
  const reject = (code, reason) => ({ ok: false, pattern, reason, code });
  if (typeof pattern !== "string") {
    return reject("invalid_type", "Supply each origin pattern as a string");
  }
  const trimmed = pattern.trim();
  if (!trimmed) {
    return reject("empty_pattern", "Enter a non-empty origin pattern");
  }
  if (trimmed.length > 512) {
    return reject("pattern_too_long", "Use at most 512 characters per origin pattern");
  }
  if (hasForbiddenChars(trimmed)) {
    return reject("forbidden_character", "Remove whitespace, control characters, backslashes, credentials, queries and fragments");
  }
  if (trimmed === "*") {
    return validPattern({ type: "wildcard_all", canonical: "*" });
  }

  let scheme = "*";
  let rest = trimmed;
  const schemeSep = trimmed.indexOf("://");
  if (schemeSep !== -1) {
    const rawScheme = trimmed.slice(0, schemeSep).toLowerCase();
    if (rawScheme !== "http" && rawScheme !== "https") {
      return reject("invalid_scheme", "Only http:// and https:// schemes are supported");
    }
    scheme = `${rawScheme}:`;
    rest = trimmed.slice(schemeSep + 3);
  } else if (!trimmed.startsWith("*.")) {
    return reject("missing_scheme", "Exact origins must start with http:// or https://");
  }

  const slashIdx = rest.indexOf("/");
  const authority = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
  const rawPath = slashIdx === -1 ? "" : rest.slice(slashIdx);
  if (!authority) {
    return reject("missing_host", "Include a host after the scheme");
  }
  const pathInfo = normalizePathPrefix(rawPath);
  if (!pathInfo) {
    return reject("invalid_path_prefix", "Invalid path prefix. End it with / or * and remove traversal segments, encoded separators and embedded wildcards");
  }

  if (authority.startsWith("*.")) {
    const hostPort = authority.slice(2);
    const colonIdx = hostPort.lastIndexOf(":");
    const baseDomain = (colonIdx === -1 ? hostPort : hostPort.slice(0, colonIdx)).toLowerCase();
    if (!isValidWildcardHost(baseDomain)) {
      return reject("invalid_wildcard_base", "Use *. followed by a valid domain with at least two labels, such as *.example.com");
    }
    if (isPublicSuffix(baseDomain)) {
      return reject("public_suffix",
        `Wildcard base domain "${baseDomain}" is a public suffix (Public Suffix List); use an exact origin such as "https://${baseDomain}" instead`);
    }
    const port = normalizePort(colonIdx === -1 ? "" : hostPort.slice(colonIdx + 1), scheme);
    if (port === null) {
      return reject("invalid_port", "Use a numeric port from 1 to 65535");
    }
    const schemePrefix = scheme === "*" ? "" : `${scheme}//`;
    const portPart = port ? `:${port}` : "";
    return validPattern({
      type: "subdomain",
      scheme,
      baseDomain,
      port,
      pathPrefix: pathInfo.pathPrefix,
      boundaryRequired: Boolean(pathInfo.boundaryRequired),
      canonical: `${schemePrefix}*.${baseDomain}${portPart}${pathInfo.rawSuffix}`,
    });
  }

  if (authority.includes("*")) {
    return reject("invalid_wildcard", "Place a single wildcard at the start of the host, such as *.example.com");
  }
  let parsed;
  try {
    parsed = new URL(`${scheme}//${authority}`);
  } catch {
    return reject("invalid_origin", "Use a valid host and optional numeric port, such as https://example.com:8443");
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname ||
      parsed.username || parsed.password) {
    return reject("invalid_origin", "Use an HTTP or HTTPS origin without credentials");
  }
  return validPattern({
    type: "exact",
    scheme: parsed.protocol,
    hostname: parsed.hostname.toLowerCase(),
    port: parsed.port,
    origin: parsed.origin,
    pathPrefix: pathInfo.pathPrefix,
    boundaryRequired: Boolean(pathInfo.boundaryRequired),
    canonical: `${parsed.origin}${pathInfo.rawSuffix}`,
  });
}

export function validateOriginPatterns(patterns = []) {
  if (!Array.isArray(patterns)) {
    return {
      ok: false,
      patterns: [],
      invalid: [{ pattern: patterns, reason: "Supply an array of origin patterns", code: "invalid_list" }],
    };
  }
  const canonical = new Set();
  const invalid = [];
  for (const pattern of patterns) {
    const result = validateOriginPattern(pattern);
    if (result.ok) {
      canonical.add(result.canonical);
    } else {
      invalid.push({ pattern, reason: result.reason, code: result.code });
    }
  }
  return invalid.length
    ? { ok: false, patterns: [...canonical], invalid }
    : { ok: true, patterns: [...canonical] };
}

export function parseOriginPattern(pattern) {
  return validateOriginPattern(pattern).rule ?? null;
}

export function normalizeOriginPattern(pattern) {
  return validateOriginPattern(pattern).canonical ?? null;
}

export function normalizeOriginPatterns(patterns = []) {
  return validateOriginPatterns(patterns).patterns;
}

function pathMatchesRule(pathname, rule) {
  if (!rule.pathPrefix) {
    return true;
  }
  if (!rule.boundaryRequired) {
    return pathname.startsWith(rule.pathPrefix);
  }
  return pathname === rule.pathPrefix || pathname.startsWith(`${rule.pathPrefix}/`);
}

function urlMatchesParsedRule(url, rule) {
  if (!rule) {
    return false;
  }
  if (rule.type === "wildcard_all") {
    return true;
  }
  if (rule.scheme !== "*" && url.protocol !== rule.scheme) {
    return false;
  }
  const urlHost = url.hostname.toLowerCase();
  const urlPort = url.port; // Already empty for default port of http/https in WHATWG URL.
  if (rule.port) {
    const effectiveUrlPort = urlPort || defaultPortForScheme(url.protocol);
    if (effectiveUrlPort !== rule.port) {
      return false;
    }
  } else if (rule.type === "exact" || rule.scheme !== "*") {
    if (urlPort !== "") {
      return false;
    }
  } else if (urlPort !== "") {
    // Bare `*.example.com` without explicit port only matches default ports (80/443).
    return false;
  }

  if (rule.type === "exact") {
    if (urlHost !== rule.hostname) {
      return false;
    }
    return pathMatchesRule(url.pathname, rule);
  }

  if (rule.type === "subdomain") {
    // Must be a strict subdomain label boundary: `a.example.com`, `a.b.example.com`,
    // NEVER `evil-example.com`, NEVER `example.com.evil.com`, NEVER bare apex `example.com`.
    const suffix = `.${rule.baseDomain}`;
    if (!urlHost.endsWith(suffix) || urlHost.length <= suffix.length) {
      return false;
    }
    return pathMatchesRule(url.pathname, rule);
  }

  return false;
}

const PARSED_KNOWN_EMBEDS = Object.freeze(
  KNOWN_EMBED_PATTERNS.map(parseOriginPattern).filter(Boolean),
);

function parseNavigableUrl(value) {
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

export function isUrlAllowedByPatterns(value, patterns = []) {
  const url = parseNavigableUrl(value);
  if (!url) {
    return false;
  }
  if (url.href === "about:blank") {
    return true;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return false;
  }
  if (!Array.isArray(patterns) || !patterns.length) {
    return false;
  }
  for (const raw of patterns) {
    const rule = typeof raw === "string" ? parseOriginPattern(raw) : raw;
    if (rule && urlMatchesParsedRule(url, rule)) {
      return true;
    }
  }
  return false;
}

function collectActiveExtraOrigins(policy, now = Date.now()) {
  if (!Array.isArray(policy?.extraOrigins) || !policy.extraOrigins.length) {
    return [];
  }
  if (policy.extraOriginsExpiresAt != null && now >= policy.extraOriginsExpiresAt) {
    return [];
  }
  return policy.extraOrigins;
}

/**
 * Evaluate top-level navigation and agent DOM access policy (`navigate_allow` + active
 * session-only `extra_origins` + `sharedOrigins`). Never grants access via `frame_allow`
 * or `KNOWN_EMBEDS`.
 */
export function isNavigationAllowed(value, policy = {}, now = Date.now()) {
  const navPatterns = [
    ...(Array.isArray(policy?.navigateAllow) ? policy.navigateAllow : Array.isArray(policy?.origins) ? policy.origins : []),
    ...collectActiveExtraOrigins(policy, now),
    ...(Array.isArray(policy?.sharedOrigins) ? policy.sharedOrigins : []),
  ];
  return isUrlAllowedByPatterns(value, navPatterns);
}

/**
 * Evaluate subframe load policy (`TYPE_SUBDOCUMENT`): allows anything in `navigate_allow`,
 * active `extra_origins`, `frame_allow`, or curated `KNOWN_EMBEDS` when `allowKnownEmbeds !== false`.
 */
export function isSubframeAllowed(value, policy = {}, now = Date.now()) {
  if (isNavigationAllowed(value, policy, now)) {
    return true;
  }
  const framePatterns = Array.isArray(policy?.frameAllow) ? policy.frameAllow : [];
  if (framePatterns.length && isUrlAllowedByPatterns(value, framePatterns)) {
    return true;
  }
  if (policy?.allowKnownEmbeds !== false) {
    return isUrlAllowedByPatterns(value, PARSED_KNOWN_EMBEDS);
  }
  return false;
}

// A srcdoc load inherits the embedding principal. DOM access is checked separately.
export function isAllowedSrcdocSubframe(value, policy = {}, info = null, now = Date.now()) {
  if (String(value ?? "").trim().toLowerCase() !== "about:srcdoc") {
    return false;
  }
  const principal = info?.triggeringPrincipal ?? info?.loadingPrincipal ?? null;
  if (!principal || principal.isSystemPrincipal || principal.isNullPrincipal ||
      principal.originAttributes?.privateBrowsingId) {
    return false;
  }
  const origin = String(principal.originNoSuffix ?? "");
  return /^https?:\/\//iu.test(origin) && isSubframeAllowed(origin, policy, now);
}

/**
 * Agent DOM refs and `page.evaluate` are strictly limited to `navigate_allow` (and active
 * session origins / shared tab origin). Third-party `KNOWN_EMBEDS` and `frame_allow`-only
 * iframes render for the human/page but are NEVER readable or scriptable by the agent.
 */
export function isDomAccessAllowed(value, policy = {}, now = Date.now()) {
  return isNavigationAllowed(value, policy, now);
}

/**
 * Permit Gecko's system-triggered internal HTTP error page (empty-body 4xx/5xx)
 * ONLY when triggered by the system principal for a top-level failed HTTP(S) URL
 * that itself satisfies the session navigation allowlist.
 */
export function isAllowedSystemErrorPage(value, policy = {}, info = null, now = Date.now()) {
  if (!info?.triggeringPrincipal?.isSystemPrincipal) {
    return false;
  }
  const raw = String(value ?? "");
  if (!/^about:neterror\?/iu.test(raw)) {
    return false;
  }
  try {
    const parsed = new URL(raw);
    const errType = parsed.searchParams.get("e");
    if (errType !== "httpErrorPage" && errType !== "serverError") {
      return false;
    }
    const failedUrl = parsed.searchParams.get("u") ?? "";
    if (!/^https?:\/\//iu.test(failedUrl)) {
      return false;
    }
    return isNavigationAllowed(failedUrl, policy, now);
  } catch {
    return false;
  }
}

function ruleCoversRule(parent, child) {
  if (!parent || !child) {
    return false;
  }
  if (parent.type === "wildcard_all") {
    return true;
  }
  if (child.type === "wildcard_all") {
    return false;
  }
  if (parent.scheme !== "*" && parent.scheme !== child.scheme) {
    return false;
  }
  if (parent.port !== child.port) {
    if (!(parent.port === "" && child.port === "")) {
      return false;
    }
  }
  // Path narrowing check: child path must be at least as specific as parent path.
  if (parent.pathPrefix) {
    if (!child.pathPrefix || !pathMatchesRule(child.pathPrefix, parent)) {
      return false;
    }
    if (parent.boundaryRequired && !child.boundaryRequired && child.pathPrefix === parent.pathPrefix) {
      return false;
    }
  }
  if (parent.type === "exact") {
    return child.type === "exact" && parent.hostname === child.hostname;
  }
  if (parent.type === "subdomain") {
    const suffix = `.${parent.baseDomain}`;
    if (child.type === "exact") {
      return child.hostname.endsWith(suffix) && child.hostname.length > suffix.length;
    }
    if (child.type === "subdomain") {
      return child.baseDomain === parent.baseDomain || child.baseDomain.endsWith(suffix);
    }
  }
  return false;
}

/**
 * Intersect requested session patterns against the brand's policy so a session can
 * only narrow (never widen) a brand's `navigate_allow` rules.
 */
export function intersectOriginPolicies(brandPatterns = [], requestedPatterns = null) {
  const normalizedBrand = normalizeOriginPatterns(brandPatterns);
  if (!Array.isArray(requestedPatterns) || !requestedPatterns.length) {
    return normalizedBrand;
  }
  const parsedBrand = normalizedBrand.map(parseOriginPattern).filter(Boolean);
  const out = [];
  const seen = new Set();
  for (const reqRaw of requestedPatterns) {
    const reqRule = parseOriginPattern(reqRaw);
    if (!reqRule) {
      continue;
    }
    if (parsedBrand.some(parent => ruleCoversRule(parent, reqRule)) && !seen.has(reqRule.canonical)) {
      seen.add(reqRule.canonical);
      out.push(reqRule.canonical);
    }
  }
  return out;
}
