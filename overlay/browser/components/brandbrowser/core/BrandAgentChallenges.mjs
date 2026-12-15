// Passive challenge / CAPTCHA / 2FA / login-wall detector (#33).
// Detection ONLY: reports a structured `{ type, confidence, indicator }` signal so bots can
// invoke `handoff.request` (#13) for human intervention. Never attempts solving or bypass.

const CF_INTERSTITIAL_TITLE_RE = /^(?:just a moment\.{0,3}|attention required!?|checking your browser|please wait\.{0,3}\s*\|\s*cloudflare)/iu;
const SMS_CHALLENGE_RE = /\b(?:verify your phone(?:\s+number)?|enter the (?:sms|text|6-digit|verification) code|we(?:'ve| have)? sent a(?:n sms| text| verification)? code to (?:your phone|\+?\d|\(\d)|confirm your phone number)\b/iu;
const OTP_NAME_RE = /(?:^|[_-])(?:otp|totp|mfa|2fa|two[_-]?factor|verification[_-]?code|auth[_-]?code|security[_-]?code)(?:$|[_-])/iu;
const SKIP_TEXT_TAGS = new Set(["script", "style", "noscript", "template"]);
const VISIBLE_TEXT_NODE_CEILING = 2000;

function hostMatches(host, base) {
  return host === base || host.endsWith(`.${base}`);
}

function parseIframeHostPath(raw) {
  try {
    const u = new URL(String(raw ?? ""));
    if (u.protocol !== "http:" && u.protocol !== "https:") {
      return null;
    }
    return {
      host: u.hostname.toLowerCase(),
      path: u.pathname.toLowerCase(),
      search: u.search,
    };
  } catch {
    return null;
  }
}

function markerActive(value) {
  if (!value) {
    return false;
  }
  if (typeof value === "object") {
    if (value.passive || value.invisible || value.v3 || value.badge) {
      return false;
    }
    if (value.visible === false || value.hidden === true) {
      return false;
    }
    if (Object.hasOwn(value, "active")) {
      return Boolean(value.active);
    }
  }
  return true;
}

function markerPresent(value) {
  if (!value) {
    return false;
  }
  if (typeof value === "object" && Object.hasOwn(value, "present")) {
    return Boolean(value.present);
  }
  return true;
}

function headerLookup(headers, wantedName) {
  if (!headers) {
    return "";
  }
  const wanted = wantedName.toLowerCase();
  const normalize = value => Array.isArray(value) ? value.join(",") : String(value ?? "");
  try {
    if (headers instanceof Map) {
      for (const [key, value] of headers.entries()) {
        if (String(key ?? "").toLowerCase() === wanted) {
          return normalize(value);
        }
      }
      return "";
    }
    if (Array.isArray(headers)) {
      for (const pair of headers) {
        if (Array.isArray(pair) && String(pair[0] ?? "").toLowerCase() === wanted) {
          return normalize(pair[1]);
        }
        if (pair && typeof pair === "object" && String(pair.name ?? pair.key ?? "").toLowerCase() === wanted) {
          return normalize(pair.value);
        }
      }
      return "";
    }
    if (typeof headers === "object") {
      for (const [key, value] of Object.entries(headers)) {
        if (key.toLowerCase() === wanted) {
          return normalize(value);
        }
      }
    }
  } catch {
    return "";
  }
  return "";
}

function detectHeaderChallenge(headers) {
  const cfMitigated = headerLookup(headers, "cf-mitigated").toLowerCase();
  if (/\bchallenge\b/iu.test(cfMitigated)) {
    return Object.freeze({ type: "cf_interstitial", confidence: 0.93, indicator: "cf_mitigated_header" });
  }
  const wafAction = headerLookup(headers, "x-amzn-waf-action").toLowerCase();
  if (/(?:challenge|captcha)/iu.test(wafAction)) {
    return Object.freeze({ type: "aws_waf", confidence: 0.95, indicator: "awswaf_header" });
  }
  return null;
}

const VENDOR_CHALLENGE_RULES = Object.freeze([
  Object.freeze({
    type: "arkose",
    confidence: 0.94,
    indicator: "arkose_widget",
    hosts: Object.freeze(["arkoselabs.com", "funcaptcha.com"]),
    markerKeys: Object.freeze(["arkose", "funcaptcha", "funCaptcha", "arkoseLabs"]),
  }),
  Object.freeze({
    type: "geetest",
    confidence: 0.94,
    indicator: "geetest_widget",
    hosts: Object.freeze(["geetest.com"]),
    markerKeys: Object.freeze(["geetest", "geeTest"]),
  }),
  Object.freeze({
    type: "aws_waf",
    confidence: 0.94,
    indicator: "aws_waf_widget",
    hosts: Object.freeze(["awswaf.com"]),
    markerKeys: Object.freeze(["awsWaf", "aws_waf", "awswaf"]),
  }),
  Object.freeze({
    type: "altcha",
    confidence: 0.92,
    indicator: "altcha_widget",
    hosts: Object.freeze(["altcha.org"]),
    markerKeys: Object.freeze(["altcha", "altchaWidget"]),
  }),
  Object.freeze({
    type: "datadome",
    confidence: 0.94,
    indicator: "datadome_widget",
    hosts: Object.freeze(["captcha-delivery.com"]),
    markerKeys: Object.freeze(["datadome", "dataDome"]),
  }),
  Object.freeze({
    type: "perimeterx",
    confidence: 0.94,
    indicator: "perimeterx_widget",
    hosts: Object.freeze(["px-captcha.com", "perimeterx.net", "humansecurity.com"]),
    markerKeys: Object.freeze(["perimeterx", "perimeterX", "pxCaptcha", "px_captcha"]),
  }),
  Object.freeze({
    type: "friendly_captcha",
    confidence: 0.94,
    indicator: "friendly_captcha_widget",
    hosts: Object.freeze(["friendlycaptcha.com"]),
    markerKeys: Object.freeze(["friendlyCaptcha", "friendly_captcha", "frcCaptcha"]),
  }),
]);

function detectVendorChallenge(parsedFrames, markers) {
  for (const rule of VENDOR_CHALLENGE_RULES) {
    if (rule.markerKeys.some(key => markerActive(markers?.[key]))) {
      return Object.freeze({ type: rule.type, confidence: rule.confidence, indicator: rule.indicator });
    }
    if (parsedFrames.some(({ host }) => rule.hosts.some(base => hostMatches(host, base)))) {
      return Object.freeze({ type: rule.type, confidence: rule.confidence, indicator: rule.indicator });
    }
  }
  return null;
}

function isRecaptchaFrame({ host, path }) {
  const hostOk = host === "www.google.com"
    || host === "google.com"
    || host === "www.recaptcha.net"
    || host === "recaptcha.net"
    || host === "www.gstatic.com"
    || host === "gstatic.com";
  return hostOk && path.startsWith("/recaptcha");
}

function isPassiveRecaptchaFrame(frame) {
  if (!isRecaptchaFrame(frame) || !frame.path.includes("/anchor")) {
    return false;
  }
  try {
    return new URLSearchParams(String(frame.search ?? "")).get("size")?.toLowerCase() === "invisible";
  } catch {
    return /(?:^|[?&])size=invisible(?:&|$)/iu.test(String(frame.search ?? ""));
  }
}

function recaptchaPassiveDetected(markers) {
  return markerPresent(markers?.recaptchaPassive)
    || markerPresent(markers?.recaptcha_passive)
    || markerPresent(markers?.recaptchaV3Badge)
    || markerPresent(markers?.recaptcha_v3_badge)
    || markerPresent(markers?.v3Badge)
    || (markers?.recaptcha && typeof markers.recaptcha === "object" && !markerActive(markers.recaptcha));
}

function makePassiveRecaptcha() {
  return Object.freeze({
    type: "recaptcha_passive",
    passive: true,
    confidence: 0.25,
    indicator: "recaptcha_v3_badge",
  });
}

/**
 * True when a URL belongs to a known active challenge vendor. The check is
 * host/path based, never query-string based, so spoofed parameters do not match.
 */
export function isChallengeOrigin(url) {
  const parsed = parseIframeHostPath(url);
  if (!parsed) {
    return false;
  }
  if (isRecaptchaFrame(parsed)) {
    return true;
  }
  if (hostMatches(parsed.host, "hcaptcha.com") || parsed.host === "challenges.cloudflare.com") {
    return true;
  }
  return VENDOR_CHALLENGE_RULES.some(rule =>
    rule.hosts.some(base => hostMatches(parsed.host, base)),
  );
}

function elementAttribute(element, name) {
  try {
    return element?.getAttribute?.(name) ?? element?.[name] ?? "";
  } catch {
    return "";
  }
}

function elementMatchesChallenge(element) {
  if (!element || typeof element !== "object") {
    return false;
  }
  const tag = String(element.localName ?? element.tagName ?? "").toLowerCase();
  if (tag === "altcha-widget") {
    return true;
  }
  if ((tag === "iframe" || tag === "frame") && isChallengeOrigin(elementAttribute(element, "src") || element.src)) {
    return true;
  }
  const id = String(element.id ?? elementAttribute(element, "id") ?? "").toLowerCase();
  const rawClassName = typeof element.className === "string"
    ? element.className
    : (typeof element.className?.baseVal === "string" ? element.className.baseVal : elementAttribute(element, "class"));
  const className = String(rawClassName ?? "").toLowerCase();
  if (id === "px-captcha" || id === "aws-waf-token" || id.includes("arkose") || id.includes("funcaptcha")) {
    return true;
  }
  if (
    className.split(/\s+/u).some(cls =>
      cls === "g-recaptcha"
      || cls === "h-captcha"
      || cls === "cf-turnstile"
      || cls === "frc-captcha"
      || cls === "grecaptcha-badge"
      || cls.startsWith("geetest_")
      || cls.includes("datadome")
      || cls.includes("arkose")
      || cls.includes("funcaptcha")
      || cls.includes("hcaptcha"),
    )
  ) {
    return true;
  }
  const selector = ".g-recaptcha, .grecaptcha-badge, .h-captcha, .cf-turnstile, .frc-captcha, #px-captcha, altcha-widget, [class*='geetest_'], [data-sitekey], [data-hcaptcha-widget-id], [data-turnstile-callback], [data-aws-waf]";
  try {
    return Boolean(element.matches?.(selector));
  } catch {
    return false;
  }
}

/**
 * Walks the element, its ancestors, open shadow hosts, and frameElement chain
 * to determine whether an action target belongs to a challenge widget.
 */
export function isElementInsideChallenge(element) {
  const seen = new Set();
  let current = element;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    if (elementMatchesChallenge(current)) {
      return true;
    }
    if (current.nodeType === 9) {
      current = current.defaultView?.frameElement ?? null;
      continue;
    }
    current = current.parentElement
      ?? current.parentNode
      ?? current.host
      ?? current.ownerDocument?.defaultView?.frameElement
      ?? null;
  }
  return false;
}

/**
 * Extract a bounded visible-text sample without copying script/style/noscript/
 * template contents. This intentionally avoids body.textContent, which exposes
 * non-visible script text and can false-positive challenge text detection.
 */
export function extractVisibleTextSample(root, maxChars = 2000) {
  const cap = Math.max(1, Number(maxChars) || 2000);
  const start = root?.nodeType === 9
    ? (root.body ?? root.documentElement ?? null)
    : root;
  if (!start) {
    return "";
  }
  const pieces = [];
  const stack = [start];
  const seen = new Set();
  let visitedNodes = 0;
  let collectedChars = 0;
  while (stack.length && visitedNodes < VISIBLE_TEXT_NODE_CEILING && collectedChars < cap) {
    const node = stack.pop();
    if (!node || typeof node !== "object" || seen.has(node)) {
      continue;
    }
    seen.add(node);
    visitedNodes++;
    const nodeType = Number(node.nodeType ?? 1);
    if (nodeType === 3) {
      const trimmed = String(node.nodeValue ?? node.textContent ?? "").trim();
      if (trimmed) {
        pieces.push(trimmed);
        collectedChars += trimmed.length + 1;
      }
      continue;
    }
    if (nodeType !== 1 && nodeType !== 9 && nodeType !== 11) {
      continue;
    }
    const tag = String(node.localName ?? node.tagName ?? "").toLowerCase();
    if (SKIP_TEXT_TAGS.has(tag)) {
      continue;
    }
    let children = [];
    try {
      if (node.childNodes?.length) {
        children = Array.from(node.childNodes);
      } else if (node.children?.length) {
        children = Array.from(node.children);
      }
    } catch {
      children = [];
    }
    if (!children.length && nodeType === 1) {
      const leafText = String(node.innerText ?? node.textContent ?? "");
      if (leafText.trim()) {
        pieces.push(leafText);
        collectedChars += leafText.length;
      }
      continue;
    }
    for (let i = children.length - 1; i >= 0; i--) {
      stack.push(children[i]);
    }
  }
  let text = pieces.join(" ");
  if (!text.trim()) {
    text = String(start.innerText ?? "");
  }
  if (!text.trim() && !start.childNodes?.length && !start.children?.length) {
    text = String(start.textContent ?? "");
  }
  return text.replace(/\s+/gu, " ").trim().slice(0, cap);
}

/**
 * Pure classifier over bounded DOM signals (unit-testable in Node and callable in Gecko child).
 */
export function detectChallengeFromSignals({
  title = "",
  textSample = "",
  iframeSrcs = [],
  markers = {},
  otpInputs = [],
  webauthnBlocked = false,
  headers = null,
  responseHeaders = null,
  response_headers = null,
  parentHeaders = null,
  parent_headers = null,
  parentResponseHeaders = null,
  includePassive = false,
} = {}) {
  const parsedFrames = Array.isArray(iframeSrcs)
    ? iframeSrcs.map(parseIframeHostPath).filter(Boolean)
    : [];
  const passiveRecaptchaFrame = parsedFrames.some(isPassiveRecaptchaFrame);
  const activeRecaptchaFrame = parsedFrames.some(frame => isRecaptchaFrame(frame) && !isPassiveRecaptchaFrame(frame));
  const passiveRecaptcha = recaptchaPassiveDetected(markers) || passiveRecaptchaFrame;

  // 1. reCAPTCHA. Explicit widgets, anchors, and bframes are active challenges;
  // an invisible v3 badge by itself is passive and never triggers handoff by default.
  if (
    markerActive(markers.recaptcha) ||
    markerActive(markers.recaptchaActive) ||
    markerActive(markers.recaptcha_active) ||
    activeRecaptchaFrame
  ) {
    return Object.freeze({ type: "recaptcha", confidence: 0.95, indicator: "recaptcha_widget" });
  }

  // 2. hCaptcha
  if (
    markerActive(markers.hcaptcha) ||
    parsedFrames.some(({ host }) => host === "hcaptcha.com" || host.endsWith(".hcaptcha.com"))
  ) {
    return Object.freeze({ type: "hcaptcha", confidence: 0.95, indicator: "hcaptcha_widget" });
  }

  // 3. Cloudflare Turnstile
  if (
    markerActive(markers.turnstile) ||
    parsedFrames.some(({ host, path }) =>
      host === "challenges.cloudflare.com" &&
      (path.startsWith("/cdn-cgi/challenge-platform") || path.startsWith("/turnstile")),
    )
  ) {
    return Object.freeze({ type: "turnstile", confidence: 0.95, indicator: "turnstile_widget" });
  }

  // 4. Additional embedded CAPTCHA/challenge vendors.
  const vendor = detectVendorChallenge(parsedFrames, markers);
  if (vendor) {
    return vendor;
  }

  // 5. Parent HTTP challenge headers.
  const headerSignal = detectHeaderChallenge(
    headers
      ?? responseHeaders
      ?? response_headers
      ?? parentHeaders
      ?? parent_headers
      ?? parentResponseHeaders,
  );
  if (headerSignal) {
    return headerSignal;
  }

  // 6. Cloudflare / bot-check interstitial
  const trimmedTitle = String(title ?? "").trim();
  if (markerActive(markers.cfInterstitial) || CF_INTERSTITIAL_TITLE_RE.test(trimmedTitle)) {
    return Object.freeze({ type: "cf_interstitial", confidence: 0.9, indicator: "cf_interstitial" });
  }

  // 7. WebAuthn / passkey challenge
  if (webauthnBlocked || markerActive(markers.passkey)) {
    return Object.freeze({
      type: "passkey",
      confidence: webauthnBlocked ? 0.98 : 0.8,
      indicator: webauthnBlocked ? "webauthn_prompt" : "passkey_ui",
    });
  }

  // 8. One-time-code / 2FA input
  if (Array.isArray(otpInputs) && otpInputs.length) {
    const exactAutocomplete = otpInputs.some(i => String(i?.autocomplete ?? "").toLowerCase().includes("one-time-code"));
    if (exactAutocomplete) {
      return Object.freeze({ type: "otp_input", confidence: 0.92, indicator: "autocomplete_one_time_code" });
    }
    const namedOtp = otpInputs.some(i =>
      OTP_NAME_RE.test(String(i?.name ?? "")) ||
      OTP_NAME_RE.test(String(i?.id ?? "")) ||
      OTP_NAME_RE.test(String(i?.ariaLabel ?? "")),
    );
    if (namedOtp) {
      return Object.freeze({ type: "otp_input", confidence: 0.82, indicator: "otp_field_name" });
    }
  }

  // 9. SMS / phone verification prompt text
  const boundedText = String(textSample ?? "").slice(0, 2000);
  if (boundedText && SMS_CHALLENGE_RE.test(boundedText)) {
    return Object.freeze({ type: "sms", confidence: 0.78, indicator: "sms_verification_text" });
  }

  if (passiveRecaptcha && includePassive) {
    return makePassiveRecaptcha();
  }
  return null;
}

function safeQueryAll(doc, selector) {
  try {
    const found = doc?.querySelectorAll?.(selector);
    if (found && typeof found[Symbol.iterator] === "function") {
      const elements = Array.from(found);
      if (elements.length) {
        return elements;
      }
    } else if (Array.isArray(found) && found.length) {
      return found;
    }
  } catch {
    // Fall through to querySelector for lightweight DOM doubles.
  }
  try {
    const one = doc?.querySelector?.(selector);
    return one ? [one] : [];
  } catch {
    return [];
  }
}

function queryAny(doc, selectors) {
  const out = [];
  for (const selector of selectors) {
    for (const element of safeQueryAll(doc, selector)) {
      if (element && !out.includes(element)) {
        out.push(element);
      }
    }
  }
  return out;
}

function challengeElementVisible(element) {
  if (!element || typeof element !== "object") {
    return false;
  }
  try {
    if (element.hidden || elementAttribute(element, "hidden") != null && elementAttribute(element, "hidden") !== false && elementAttribute(element, "hidden") !== "") {
      return false;
    }
    if (String(elementAttribute(element, "aria-hidden")).toLowerCase() === "true") {
      return false;
    }
    const style = element.style ?? {};
    if (String(style.display ?? "").toLowerCase() === "none" || String(style.visibility ?? "").toLowerCase() === "hidden") {
      return false;
    }
    if (typeof element.getBoundingClientRect === "function") {
      const box = element.getBoundingClientRect();
      if (box && Number(box.width) === 0 && Number(box.height) === 0) {
        return false;
      }
    }
    const view = element.ownerDocument?.defaultView;
    if (typeof view?.getComputedStyle === "function") {
      const computed = view.getComputedStyle(element);
      if (String(computed?.display ?? "").toLowerCase() === "none" || String(computed?.visibility ?? "").toLowerCase() === "hidden") {
        return false;
      }
    }
  } catch {
    // A partially mocked or cross-origin element is treated as visible if it exists.
  }
  return true;
}

function hasMarker(doc, selectors) {
  return queryAny(doc, selectors).length > 0;
}

function recaptchaMarkersInDocument(doc) {
  const widgetCandidates = queryAny(doc, [
    ".g-recaptcha",
    "[data-sitekey][class*='recaptcha']",
  ]);
  let active = false;
  let passive = false;
  for (const element of widgetCandidates) {
    const size = String(elementAttribute(element, "data-size")).toLowerCase();
    const invisible = size === "invisible" || String(elementAttribute(element, "data-badge")).toLowerCase() === "invisible";
    if (!invisible && challengeElementVisible(element)) {
      active = true;
    } else {
      passive = true;
    }
  }
  if (queryAny(doc, [".grecaptcha-badge", "[data-size='invisible'][data-sitekey]"]).length) {
    passive = true;
  }
  return { active, passive };
}

/**
 * Cheap bounded DOM scan in the content actor (~<1ms, zero full-tree walks).
 */
export function detectChallengeInDocument(doc, { webauthnBlocked = false, includePassive = false } = {}) {
  if (!doc) {
    return webauthnBlocked
      ? Object.freeze({ type: "passkey", confidence: 0.98, indicator: "webauthn_prompt" })
      : null;
  }
  try {
    const iframeSrcs = [];
    const iframes = safeQueryAll(doc, "iframe[src]");
    for (let i = 0; i < Math.min(iframes.length, 32); i++) {
      const src = elementAttribute(iframes[i], "src") || iframes[i].src || "";
      if (src) {
        iframeSrcs.push(src);
      }
    }

    const recaptcha = recaptchaMarkersInDocument(doc);
    const markers = {
      recaptcha: recaptcha.active,
      recaptchaPassive: recaptcha.passive,
      hcaptcha: hasMarker(doc, [
        ".h-captcha",
        "[data-hcaptcha-widget-id]",
        "textarea[name='h-captcha-response']",
      ]),
      turnstile: hasMarker(doc, [
        ".cf-turnstile",
        "input[name='cf-turnstile-response']",
        "[data-turnstile-callback]",
      ]),
      arkose: hasMarker(doc, [
        "#arkose",
        "#funcaptcha",
        "[data-arkose]",
        "[data-funcaptcha]",
        ".arkose",
        ".funcaptcha",
        "#arkose-captcha",
        "#arkose_captcha",
        "[class*='arkose']",
        "[class*='funcaptcha']",
      ]),
      geetest: hasMarker(doc, [
        ".geetest_",
        "[class*='geetest_']",
        ".geetest_holder",
        ".geetest_wrap",
        "[data-geetest]",
      ]),
      awsWaf: hasMarker(doc, [
        "#aws-waf-token",
        "input[name='aws-waf-token']",
        "[data-aws-waf]",
        ".aws-waf",
        "[class*='aws-waf']",
      ]),
      altcha: hasMarker(doc, ["altcha-widget"]),
      datadome: hasMarker(doc, [
        "[data-datadome]",
        ".datadome",
        "[class*='datadome']",
        "#datadome",
      ]),
      perimeterx: hasMarker(doc, ["#px-captcha", "[data-px-captcha]"]),
      friendlyCaptcha: hasMarker(doc, [".frc-captcha", "[data-frc-captcha]"]),
      cfInterstitial: hasMarker(doc, [
        "#challenge-running",
        "#cf-challenge-running",
        ".cf-browser-verification",
        "#cf-wrapper",
      ]),
      passkey: false,
    };

    const otpInputs = [];
    const candidates = safeQueryAll(doc,
      "input[autocomplete*='one-time-code' i], input[name*='otp' i], input[name*='totp' i], input[name*='mfa' i], input[name*='2fa' i], input[id*='otp' i], input[id*='totp' i], input[aria-label*='verification code' i]",
    );
    for (let i = 0; i < Math.min(candidates.length, 8); i++) {
      const el = candidates[i];
      const type = String(elementAttribute(el, "type") || "text").toLowerCase();
      if (type === "hidden") {
        continue;
      }
      otpInputs.push({
        autocomplete: elementAttribute(el, "autocomplete") || "",
        name: elementAttribute(el, "name") || "",
        id: elementAttribute(el, "id") || "",
        ariaLabel: elementAttribute(el, "aria-label") || "",
      });
    }

    // Only read text sample if higher-confidence markers did not already match.
    const quick = detectChallengeFromSignals({
      title: doc.title ?? "",
      iframeSrcs,
      markers,
      otpInputs,
      webauthnBlocked,
      includePassive,
    });
    if (quick && !quick.passive) {
      return quick;
    }

    const textSample = extractVisibleTextSample(doc.body ?? doc.documentElement ?? doc, 2000);
    return detectChallengeFromSignals({
      title: doc.title ?? "",
      textSample,
      iframeSrcs,
      markers,
      otpInputs,
      webauthnBlocked,
      includePassive,
    }) ?? (quick?.passive ? quick : null);
  } catch {
    return null;
  }
}

/**
 * Combine bounded per-frame signal objects. Active challenges win in document
 * order; passive reCAPTCHA is returned only when includePassive is true.
 */
export function detectChallengeFromFrames(frameSignalsList, { includePassive = false } = {}) {
  const frames = Array.isArray(frameSignalsList) ? frameSignalsList : [];
  let passive = null;
  for (const signals of frames) {
    if (!signals || typeof signals !== "object") {
      continue;
    }
    const detected = detectChallengeFromSignals({ ...signals, includePassive: true });
    if (!detected) {
      continue;
    }
    if (!detected.passive) {
      return detected;
    }
    passive ||= detected;
  }
  return includePassive ? passive : null;
}
