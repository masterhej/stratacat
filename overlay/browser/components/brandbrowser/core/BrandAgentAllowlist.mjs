// Structured, non-regex origin allowlist parser & matcher for Stratacat agent automation (#10).
// Supports exact origins, optional path prefixes, subdomain wildcards (https://*.example.com,
// *.example.com), curated third-party KNOWN_EMBEDS (subframe-only, NEVER DOM-accessible), and
// strict public-suffix wildcard guards.

const MULTI_LABEL_PUBLIC_SUFFIXES = new Set([
  "co.uk", "org.uk", "ac.uk", "gov.uk", "me.uk", "net.uk", "nhs.uk", "police.uk", "sch.uk",
  "com.au", "net.au", "org.au", "edu.au", "gov.au", "asn.au", "id.au",
  "co.jp", "ne.jp", "or.jp", "ac.jp", "go.jp", "ed.jp", "gr.jp",
  "com.br", "net.br", "org.br", "gov.br", "edu.br",
  "com.cn", "net.cn", "org.cn", "gov.cn", "edu.cn",
  "co.in", "net.in", "org.in", "gov.in", "ac.in", "firm.in", "gen.in", "ind.in",
  "co.nz", "net.nz", "org.nz", "govt.nz", "ac.nz",
  "com.mx", "org.mx", "gob.mx", "edu.mx",
  "com.sg", "net.sg", "org.sg", "gov.sg", "edu.sg",
  "co.kr", "or.kr", "ne.kr", "go.kr", "ac.kr",
  "com.tw", "org.tw", "net.tw", "gov.tw", "edu.tw",
  "com.hk", "org.hk", "net.hk", "gov.hk", "edu.hk",
  "co.za", "org.za", "net.za", "gov.za", "ac.za",
  "com.tr", "org.tr", "net.tr", "gov.tr", "edu.tr",
  "com.ar", "org.ar", "gob.ar", "edu.ar",
  "com.ua", "org.ua", "net.ua", "gov.ua",
  "com.pl", "net.pl", "org.pl", "gov.pl",
  "co.il", "org.il", "gov.il", "ac.il",
  "co.id", "or.id", "go.id", "ac.id",
  "com.my", "net.my", "org.my", "gov.my",
  "com.ph", "org.ph", "gov.ph",
  "com.vn", "org.vn", "gov.vn",
  "com.co", "org.co", "gov.co",
  "co.th", "or.th", "go.th", "ac.th",
  // Shared multi-tenant hosting suffixes (PSL private section): never allow wildcarding all tenants.
  "github.io", "gitlab.io", "pages.dev", "workers.dev", "vercel.app", "netlify.app",
  "herokuapp.com", "appspot.com", "amazonaws.com", "cloudfront.net", "azurewebsites.net",
  "firebaseapp.com", "web.app", "fly.dev", "onrender.com", "ngrok.io", "ngrok-free.app",
  "trycloudflare.com", "blogspot.com", "wordpress.com", "tumblr.com", "shopify.com",
  "myshopify.com", "s3.amazonaws.com", "storage.googleapis.com",
]);

/**
 * Curated subframe-only embed patterns enabled when `allow_known_embeds: true`.
 * Security invariant: these patterns permit iframe rendering (`TYPE_SUBDOCUMENT`),
 * NEVER top-level navigation and NEVER agent DOM refs or `page.evaluate`.
 */
export const KNOWN_EMBED_PATTERNS = Object.freeze([
  // reCAPTCHA
  "https://www.google.com/recaptcha/*",
  "https://www.recaptcha.net/recaptcha/*",
  "https://www.gstatic.com/recaptcha/*",
  // hCaptcha
  "https://hcaptcha.com/*",
  "https://*.hcaptcha.com/*",
  // Cloudflare Turnstile
  "https://challenges.cloudflare.com/*",
  // Stripe Elements & 3DS
  "https://js.stripe.com/*",
  "https://hooks.stripe.com/*",
  "https://m.stripe.network/*",
  "https://checkout.stripe.com/*",
  // OAuth / SSO sign-in frames
  "https://accounts.google.com/*",
  "https://appleid.apple.com/*",
  "https://login.microsoftonline.com/*",
  "https://login.live.com/*",
  // Maps & Video embeds
  "https://maps.google.com/*",
  "https://www.google.com/maps/*",
  "https://www.openstreetmap.org/export/embed*",
  "https://www.youtube.com/embed/*",
  "https://www.youtube-nocookie.com/embed/*",
  "https://player.vimeo.com/video/*",
]);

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

function validateWildcardBaseDomain(base) {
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
  // Reject known 2-label / multi-label public suffixes & multi-tenant hosting suffixes.
  if (MULTI_LABEL_PUBLIC_SUFFIXES.has(base)) {
    return false;
  }
  // In Gecko, also consult the authoritative Mozilla Public Suffix List (Services.eTLD) (#10).
  try {
    const eTLD = globalThis.Services?.eTLD;
    if (eTLD && typeof eTLD.getPublicSuffixFromHost === "function") {
      const publicSuffix = String(eTLD.getPublicSuffixFromHost(base) ?? "").toLowerCase();
      if (publicSuffix && publicSuffix === base) {
        return false;
      }
    }
  } catch {
    // Unknown or invalid host in eTLD service: fall through to label validation.
  }
  if (labels.length === 2 && labels[1].length < 2) {
    return false;
  }
  return true;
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

/**
 * Parse a structured allowlist rule without backtracking regexes.
 * Returns a frozen rule object or `null` when invalid/unsafe.
 */
export function parseOriginPattern(pattern) {
  if (typeof pattern !== "string") {
    return null;
  }
  const trimmed = pattern.trim();
  if (!trimmed || trimmed.length > 512 || hasForbiddenChars(trimmed)) {
    return null;
  }
  if (trimmed === "*") {
    return Object.freeze({ type: "wildcard_all", canonical: "*" });
  }

  let scheme = "*";
  let rest = trimmed;
  const schemeSep = trimmed.indexOf("://");
  if (schemeSep !== -1) {
    const rawScheme = trimmed.slice(0, schemeSep).toLowerCase();
    if (rawScheme !== "http" && rawScheme !== "https") {
      return null;
    }
    scheme = `${rawScheme}:`;
    rest = trimmed.slice(schemeSep + 3);
  } else if (trimmed.includes(":") && !trimmed.startsWith("*.")) {
    // Reject non-http(s) schemes like javascript:, file:, data:, about:, chrome:, mailto:
    return null;
  }

  if (!rest) {
    return null;
  }

  // Split authority and optional path.
  const slashIdx = rest.indexOf("/");
  const authority = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
  const rawPath = slashIdx === -1 ? "" : rest.slice(slashIdx);
  if (!authority) {
    return null;
  }

  // Subdomain wildcard pattern: `*.example.com[:port][/path]` or `https://*.example.com[:port][/path]`.
  if (authority.startsWith("*.")) {
    const hostPort = authority.slice(2);
    if (!hostPort || hostPort.includes("*")) {
      return null;
    }
    let baseDomain = hostPort;
    let portStr = "";
    const colonIdx = hostPort.lastIndexOf(":");
    if (colonIdx !== -1) {
      baseDomain = hostPort.slice(0, colonIdx);
      portStr = hostPort.slice(colonIdx + 1);
    }
    baseDomain = baseDomain.toLowerCase();
    if (!validateWildcardBaseDomain(baseDomain)) {
      return null;
    }
    const port = normalizePort(portStr, scheme);
    if (port === null) {
      return null;
    }
    const pathInfo = normalizePathPrefix(rawPath);
    if (!pathInfo) {
      return null;
    }
    const schemePrefix = scheme === "*" ? "" : `${scheme}//`;
    const portPart = port ? `:${port}` : "";
    return Object.freeze({
      type: "subdomain",
      scheme,
      baseDomain,
      port,
      pathPrefix: pathInfo.pathPrefix,
      boundaryRequired: Boolean(pathInfo.boundaryRequired),
      canonical: `${schemePrefix}*.${baseDomain}${portPart}${pathInfo.rawSuffix}`,
    });
  }

  // Exact origin (with optional path prefix). Must have explicit http:// or https:// scheme
  // and no wildcards in authority.
  if (scheme === "*" || authority.includes("*")) {
    return null;
  }
  let parsed;
  try {
    parsed = new URL(`${scheme}//${authority}`);
  } catch {
    return null;
  }
  if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !parsed.hostname) {
    return null;
  }
  // Ensure parsing did not silently accept userinfo or extra junk.
  if (parsed.username || parsed.password) {
    return null;
  }
  const pathInfo = normalizePathPrefix(rawPath);
  if (!pathInfo) {
    return null;
  }
  return Object.freeze({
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

export function normalizeOriginPattern(pattern) {
  return parseOriginPattern(pattern)?.canonical ?? null;
}

export function normalizeOriginPatterns(patterns = []) {
  if (!Array.isArray(patterns)) {
    return [];
  }
  const out = [];
  const seen = new Set();
  for (const item of patterns) {
    const canonical = normalizeOriginPattern(item);
    if (canonical && !seen.has(canonical)) {
      seen.add(canonical);
      out.push(canonical);
    }
  }
  return out;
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

/**
 * Agent DOM refs and `page.evaluate` are strictly limited to `navigate_allow` (and active
 * session origins / shared tab origin). Third-party `KNOWN_EMBEDS` and `frame_allow`-only
 * iframes render for the human/page but are NEVER readable or scriptable by the agent.
 */
export function isDomAccessAllowed(value, policy = {}, now = Date.now()) {
  return isNavigationAllowed(value, policy, now);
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
