// Pure page-kind and action-effect classifiers for screenshot-free agent browsing.
// These helpers consume bounded, already-sanitized signals and require no Gecko globals.

import { detectChallengeFromSignals } from "./BrandAgentChallenges.mjs";

function freezeRule(id, name, detect, accept, reject, close) {
  return Object.freeze({
    id,
    name,
    detect: Object.freeze([...detect]),
    accept: Object.freeze([...accept]),
    reject: Object.freeze([...reject]),
    close: Object.freeze([...close]),
  });
}

export const CONSENT_VENDOR_RULES = Object.freeze([
  freezeRule(
    "onetrust",
    "OneTrust",
    ["#onetrust-consent-sdk", "#onetrust-banner-sdk", ".onetrust-pc-dark-filter"],
    ["#onetrust-accept-btn-handler", ".onetrust-accept-btn-handler", "button[aria-label*='Accept' i]"],
    ["#onetrust-reject-all-handler", ".onetrust-reject-all-handler", "button[aria-label*='Reject' i]"],
    [".onetrust-close-btn-handler", "#onetrust-close-btn-container button", ".ot-close-icon"],
  ),
  freezeRule(
    "cookiebot",
    "Cookiebot",
    ["#CybotCookiebotDialog", "#CybotCookiebotDialogBody", "[data-cookieconsent]"],
    ["#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll", "#CybotCookiebotDialogBodyButtonAccept", ".CybotCookiebotDialogBodyButton"],
    ["#CybotCookiebotDialogBodyLevelButtonLevelOptinDecline", "#CybotCookiebotDialogBodyButtonDecline"],
    [".CybotCookiebotBannerCloseButton", "#CybotCookiebotDialogCloseButton"],
  ),
  freezeRule(
    "didomi",
    "Didomi",
    [".didomi-popup-container", "#didomi-host", ".didomi-consent-popup"],
    ["#didomi-notice-agree-button", ".didomi-button-accept", "button[data-action='agree']"],
    [".didomi-button-reject", "#didomi-notice-disagree-button", "button[data-action='disagree']"],
    [".didomi-close-button", ".didomi-popup-close"],
  ),
  freezeRule(
    "quantcast",
    "Quantcast Choice",
    [".qc-cmp2-container", ".qc-cmp2-main", "#qc-cmp2-ui"],
    [".qc-cmp2-summary-buttons button[mode='primary']", "button[aria-label*='Accept' i]"],
    [".qc-cmp2-summary-buttons button[mode='secondary']", "button[aria-label*='Reject' i]"],
    [".qc-cmp2-close-button", ".qc-cmp2-close"],
  ),
  freezeRule(
    "usercentrics",
    "Usercentrics",
    ["#usercentrics-root", "[data-usercentrics]", ".uc-banner"],
    ["[data-testid='uc-accept-all-button']", "#uc-btn-accept-banner", ".uc-accept-all"],
    ["[data-testid='uc-deny-all-button']", "#uc-btn-deny-banner", ".uc-deny-all"],
    ["[data-testid='uc-close-button']", ".uc-close", ".uc-banner-close"],
  ),
  freezeRule(
    "sourcepoint",
    "Sourcepoint",
    [".sp-message-container", ".sp-message-open", "iframe[id^='sp_message_iframe']"],
    ["button[title='Accept all']", "button[aria-label*='Accept' i]", ".sp-choice-type-accept"],
    ["button[title='Reject all']", "button[aria-label*='Reject' i]", ".sp-choice-type-reject"],
    [".sp-close-button", "button[title='Close']", ".sp-message-close"],
  ),
  freezeRule(
    "trustarc",
    "TrustArc",
    ["#truste-consent-track", ".truste-banner", "#truste-consent-content"],
    [".truste-cookie-button", "#truste-consent-required", "a.truste-cookie-link"],
    [".truste-cookie-reject", "#truste-consent-reject"],
    [".truste-banner-close", "#truste-consent-close", ".truste-close"],
  ),
  freezeRule(
    "osano",
    "Osano",
    [".osano-cm-window", ".osano-cm-dialog", "#osano-cm"],
    [".osano-cm-accept-all", ".osano-cm-save", "button[data-type='accept']"],
    [".osano-cm-deny-all", ".osano-cm-reject-all", "button[data-type='reject']"],
    [".osano-cm-close", ".osano-cm-dialog__close"],
  ),
  freezeRule(
    "klaro",
    "Klaro",
    [".klaro .cookie-modal", ".klaro .cookie-notice", "#klaro"],
    [".cm-btn-success", ".klaro .cm-btn-accept-all", "button[data-action='accept']"],
    [".cm-btn-decline", ".klaro .cm-btn-decline", "button[data-action='decline']"],
    [".cm-btn-close", ".klaro .cm-close"],
  ),
  freezeRule(
    "complianz",
    "Complianz",
    [".cmplz-cookiebanner", ".cmplz-banner", "#cmplz-cookiebanner-container"],
    [".cmplz-accept", ".cmplz-btn.accept", "button[data-service='accept']"],
    [".cmplz-deny", ".cmplz-btn.deny", "button[data-service='deny']"],
    [".cmplz-close", ".cmplz-close-banner"],
  ),
  freezeRule(
    "cookieyes",
    "CookieYes",
    [".cky-consent-container", ".cky-banner", "#cky-consent"],
    [".cky-btn-accept", ".cky-btn.cky-btn-accept", "button[data-cky-action='accept']"],
    [".cky-btn-reject", ".cky-btn.cky-btn-reject", "button[data-cky-action='reject']"],
    [".cky-btn-close", ".cky-close", "button[data-cky-action='close']"],
  ),
  freezeRule(
    "borlabs",
    "Borlabs Cookie",
    [".brlb-cookie-box", "#BorlabsCookieBox", ".brlb-cookie-banner"],
    ["[data-cookie-accept-all]", ".cookie-accept-all", "#brlb-accept-all"],
    ["[data-cookie-refuse]", ".cookie-refuse", "#brlb-reject-all"],
    [".brlb-close", ".borlabs-cookie-close"],
  ),
  freezeRule(
    "termly",
    "Termly",
    [".termly-consent-banner", "#termly-consent-banner", ".termly-cookie-banner"],
    [".termly-accept-cookies", "[data-termly-action='accept']", ".t-cookie-accept"],
    [".termly-reject-cookies", "[data-termly-action='reject']", ".t-cookie-reject"],
    [".termly-close", "[data-termly-action='close']"],
  ),
  freezeRule(
    "civic",
    "Civic Cookie Control",
    ["#ccc", ".ccc-banner", "#civic-cookie-control"],
    [".ccc-accept", ".ccc-accept-all", "button[data-civic-action='accept']"],
    [".ccc-reject", ".ccc-reject-all", "button[data-civic-action='reject']"],
    [".ccc-close", ".ccc-close-button"],
  ),
  freezeRule(
    "iubenda",
    "iubenda",
    ["#iubenda-cs-banner", ".iubenda-cs-container", "#iubenda-cs-overlay"],
    [".iubenda-cs-accept-btn", ".iubenda-cs-customize-btn[data-iubenda-action='accept']"],
    [".iubenda-cs-reject-btn", ".iubenda-cs-reject"],
    [".iubenda-cs-close-button", ".iubenda-cs-close"],
  ),
  freezeRule(
    "generic",
    "Generic cookie banner",
    ["[id*='cookie' i][role='dialog']", "[class*='cookie' i][role='dialog']", "[aria-label*='cookie' i]"],
    ["button[aria-label*='accept' i]", "[data-action='accept']", ".accept-cookies"],
    ["button[aria-label*='reject' i]", "[data-action='reject']", ".reject-cookies"],
    ["button[aria-label*='close' i]", "[data-action='close']", ".cookie-close"],
  ),
]);

const ACTIVE_CAPTCHA_TYPES = new Set([
  "recaptcha",
  "hcaptcha",
  "turnstile",
  "arkose",
  "funcaptcha",
  "geetest",
  "altcha",
  "datadome",
  "perimeterx",
  "friendly_captcha",
]);
const BOT_CHALLENGE_TYPES = new Set(["cf_interstitial", "aws_waf"]);
const OTP_CHALLENGE_TYPES = new Set(["otp_input", "sms"]);

function firstDefined(object, keys) {
  for (const key of keys) {
    if (object && object[key] !== undefined && object[key] !== null) {
      return object[key];
    }
  }
  return undefined;
}

function asArray(value) {
  if (value === undefined || value === null) {
    return [];
  }
  return Array.isArray(value) ? value : [value];
}

function combinedText(signals) {
  return [
    signals.title,
    signals.text,
    signals.textSample,
    signals.visible_text,
    signals.visibleText,
    signals.body_text,
    signals.bodyText,
  ].filter(value => typeof value === "string" && value).join("\n").slice(0, 12000);
}

function numberOrNull(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function normalizeConsentRefs(signals) {
  const raw = signals.consent
    ?? signals.cookie_banner
    ?? signals.cookieBanner
    ?? signals.cookieBannerInfo
    ?? null;
  const supplied = signals.consent_refs ?? signals.consentRefs ?? null;
  const out = {};
  const copy = (targetKey, ...keys) => {
    for (const source of [raw, supplied, signals]) {
      if (!source || typeof source !== "object") {
        continue;
      }
      const sourceKeys = source === signals ? keys.filter(key => key !== "id") : keys;
      const value = firstDefined(source, sourceKeys);
      if (value !== undefined && value !== null && value !== "") {
        out[targetKey] = value;
        return;
      }
    }
  };
  copy("vendor", "vendor", "vendor_id", "vendorId", "consent_vendor", "consentVendor", "id");
  copy("accept", "accept", "accept_ref", "acceptRef");
  copy("reject", "reject", "reject_ref", "rejectRef");
  copy("close", "close", "close_ref", "closeRef", "dismiss", "dismiss_ref", "dismissRef");
  return { raw, refs: out };
}

function consentVisible(signals, rawConsent) {
  if (rawConsent === true) {
    return true;
  }
  if (rawConsent && typeof rawConsent === "object") {
    if (rawConsent.visible === false || rawConsent.present === false) {
      return false;
    }
    return true;
  }
  return Boolean(
    signals.cookie_banner
      ?? signals.cookieBanner
      ?? signals.cookie_banner_visible
      ?? signals.cookieBannerVisible
      ?? signals.consent_banner
      ?? signals.consentBanner
      ?? signals.consent_vendor
      ?? signals.consentVendor
      ?? (signals.consent_refs && typeof signals.consent_refs === "object" && Object.keys(signals.consent_refs).length ? true : undefined)
      ?? (signals.consentRefs && typeof signals.consentRefs === "object" && Object.keys(signals.consentRefs).length ? true : undefined),
  );
}

function addLabel(labels, kind, confidence, refs = undefined) {
  const existing = labels.get(kind);
  const normalizedRefs = asArray(refs).filter(value => value !== undefined && value !== null && value !== "");
  if (existing) {
    existing.confidence = Math.max(existing.confidence, confidence);
    if (normalizedRefs.length) {
      existing.refs = [...new Set([...(existing.refs ?? []), ...normalizedRefs])];
    }
    return;
  }
  const label = { kind, confidence };
  if (normalizedRefs.length) {
    label.refs = [...new Set(normalizedRefs)];
  }
  labels.set(kind, label);
}

const KIND_RANK = Object.freeze({
  captcha: 100,
  bot_challenge: 99,
  passkey: 98,
  "2fa": 97,
  neterror: 96,
  rate_limit: 95,
  login_wall: 90,
  modal_blocking: 87,
  cookie_banner: 86,
  error: 85,
  signup_form: 75,
  form: 70,
  check_email: 65,
  success: 60,
  captcha_passive: 40,
  content: 1,
});

function sortLabels(labels) {
  return Array.from(labels.values()).sort((a, b) =>
    (KIND_RANK[b.kind] ?? 0) - (KIND_RANK[a.kind] ?? 0)
    || b.confidence - a.confidence
    || a.kind.localeCompare(b.kind),
  );
}

const SUCCESS_NOTICE_RE = /\b(?:success|succeeded|successfully|submitted|complete|completed|thank you|confirmed|saved|sent|created|updated|published|verified|received)\b/iu;
const NEGATED_NOTICE_RE = /\b(?:not|never|failed|unable|cannot|can['\u2019]t|couldn['\u2019]t|wasn['\u2019]t|weren['\u2019]t|isn['\u2019]t|hasn['\u2019]t|haven['\u2019]t|didn['\u2019]t|won['\u2019]t|error)\b/iu;
const PAGE_SUCCESS_RE = /\b(?:successfully|thank you|order confirmed|submission received)\b/iu;

function clauseSuccess(clause, pattern) {
  const success = pattern.exec(clause);
  return Boolean(success && !NEGATED_NOTICE_RE.test(clause.slice(0, success.index)));
}

export function isSuccessNotice(message) {
  return String(message ?? "").split(/[.!?\n;]+/u).some(clause => clauseSuccess(clause, SUCCESS_NOTICE_RE));
}

function hasSuccessPhrase(text) {
  return String(text ?? "").split(/[.!?\n;]+/u).some(clause => clauseSuccess(clause, PAGE_SUCCESS_RE));
}

/**
 * Multi-label page classifier. `signals` is deliberately duck-typed so parent,
 * child, and tests can provide bounded observations without sharing DOM objects.
 */
export function classifyPage(signals = {}) {
  const labels = new Map();
  const text = combinedText(signals);
  const lowerText = text.toLowerCase();
  const status = numberOrNull(firstDefined(signals, ["http_status", "httpStatus", "status"]));
  const netError = firstDefined(signals, ["net_error", "netError", "error_name", "errorName"]);
  const url = String(signals.url ?? signals.final_url ?? signals.finalUrl ?? "");

  let detected = signals.challenge
    ?? detectChallengeFromSignals({
      title: signals.title ?? "",
      textSample: firstDefined(signals, ["textSample", "text", "visible_text", "visibleText", "body_text", "bodyText"]) ?? "",
      iframeSrcs: signals.iframeSrcs ?? signals.iframe_srcs ?? [],
      markers: signals.markers ?? {},
      otpInputs: signals.otpInputs ?? signals.otp_inputs ?? [],
      webauthnBlocked: Boolean(signals.webauthnBlocked ?? signals.webauthn_blocked),
      headers: firstDefined(signals, ["headers", "response_headers", "responseHeaders", "parent_headers", "parentHeaders", "parentResponseHeaders"]) ?? null,
      includePassive: true,
    });
  if (!detected && signals.passive_challenge) {
    detected = signals.passive_challenge;
  }
  const passiveChallenge = detected && (detected.passive === true || detected.type === "recaptcha_passive")
    ? { ...detected, passive: true }
    : null;
  const activeChallenge = detected && !passiveChallenge ? detected : null;

  let captchaHuman = false;
  let passkeyHuman = false;
  let twoFactorHuman = null;
  if (activeChallenge) {
    if (ACTIVE_CAPTCHA_TYPES.has(activeChallenge.type) || signals.captcha === true) {
      addLabel(labels, "captcha", Math.max(0.9, Number(activeChallenge.confidence) || 0.9));
      captchaHuman = true;
    } else if (BOT_CHALLENGE_TYPES.has(activeChallenge.type) || signals.bot_challenge === true) {
      addLabel(labels, "bot_challenge", Math.max(0.88, Number(activeChallenge.confidence) || 0.88));
      captchaHuman = true;
    } else if (activeChallenge.type === "passkey") {
      addLabel(labels, "passkey", Math.max(0.9, Number(activeChallenge.confidence) || 0.9));
      passkeyHuman = true;
    } else if (OTP_CHALLENGE_TYPES.has(activeChallenge.type)) {
      addLabel(labels, "2fa", Math.max(0.82, Number(activeChallenge.confidence) || 0.82), activeChallenge.ref ? [activeChallenge.ref] : undefined);
      twoFactorHuman = activeChallenge.type === "sms" ? "2fa_sms" : "2fa_app";
    } else {
      addLabel(labels, "bot_challenge", Math.max(0.75, Number(activeChallenge.confidence) || 0.75));
      captchaHuman = true;
    }
  } else if (signals.captcha === true) {
    addLabel(labels, "captcha", 0.9);
    captchaHuman = true;
  } else if (signals.bot_challenge === true || signals.botChallenge === true) {
    addLabel(labels, "bot_challenge", 0.88);
    captchaHuman = true;
  }

  if (passiveChallenge) {
    addLabel(labels, "captcha_passive", 0.25);
  }

  if (!passkeyHuman && (signals.passkey === true || signals.webauthnBlocked === true || signals.webauthn_blocked === true)) {
    addLabel(labels, "passkey", 0.9);
    passkeyHuman = true;
  }
  if (!twoFactorHuman && (signals["2fa"] === true || signals.two_factor === true || signals.twoFactor === true || signals.otp === true || signals.otp_input === true || signals.otpInput === true)) {
    addLabel(labels, "2fa", 0.85);
    twoFactorHuman = signals.otp_channel === "sms" || signals.otpChannel === "sms" ? "2fa_sms" : "2fa_app";
  }

  const { raw: rawConsent, refs: consentRefs } = normalizeConsentRefs(signals);
  if (consentVisible(signals, rawConsent)) {
    addLabel(labels, "cookie_banner", 0.86, [consentRefs.accept, consentRefs.reject, consentRefs.close].filter(Boolean));
  }

  const forms = asArray(signals.forms).filter(Boolean);
  const formCount = forms.length || Number(signals.form_count ?? signals.formCount ?? 0) || 0;
  const hasForm = formCount > 0 || signals.form === true || signals.has_form === true || signals.hasForm === true;
  const formRefs = forms.map(form => form?.ref ?? form?.form_ref ?? form?.formRef).filter(Boolean);

  if (signals.neterror === true || signals.net_error === true || netError || url.startsWith("about:neterror")) {
    addLabel(labels, "neterror", 0.96);
  }
  if (status === 429 || signals.rate_limit === true || signals.rateLimit === true || /\b(?:rate limit|rate-limited|too many requests)\b/iu.test(lowerText)) {
    addLabel(labels, "rate_limit", 0.94);
  }

  if (signals.login_wall === true || signals.loginWall === true || signals.auth_wall === true || signals.authWall === true ||
      /\b(?:sign in|log in|login)\s+to\s+(?:continue|access|view)\b/iu.test(lowerText)) {
    addLabel(labels, "login_wall", 0.86, formRefs);
  }

  if (signals.signup_form === true || signals.signupForm === true ||
      (hasForm && /\b(?:sign up|create (?:an )?account|register|join now)\b/iu.test(lowerText))) {
    addLabel(labels, "signup_form", 0.74, formRefs);
  }
  if (hasForm) {
    addLabel(labels, "form", 0.68, formRefs);
  }

  if (signals.check_email === true || signals.checkEmail === true ||
      /\b(?:check your (?:email|inbox)|verify your email|confirmation link|magic link (?:was |has been )?sent)\b/iu.test(lowerText)) {
    addLabel(labels, "check_email", 0.78);
  }

  const messages = asArray(signals.messages ?? signals.notices).filter(value => typeof value === "string");
  if (signals.success === true || signals.success_message || messages.some(isSuccessNotice) || hasSuccessPhrase(text)) {
    addLabel(labels, "success", 0.68);
  }

  const errors = asArray(signals.errors).filter(value => typeof value === "string" && value);
  if (signals.error === true || errors.length || /\b(?:error occurred|something went wrong|request failed|access denied|forbidden)\b/iu.test(lowerText)) {
    addLabel(labels, "error", 0.78);
  }

  const modal = signals.modal ?? signals.modal_blocking ?? signals.modalBlocking ?? null;
  if (modal === true || (modal && typeof modal === "object" && modal.blocking !== false) || signals.modal_open === true || signals.modalOpen === true) {
    const modalRefs = modal && typeof modal === "object" ? [modal.ref, modal.dismiss_ref, modal.dismissRef].filter(Boolean) : [];
    addLabel(labels, "modal_blocking", 0.8, modalRefs);
  }

  addLabel(labels, "content", signals.content === false ? 0.05 : 0.2);

  const kinds = sortLabels(labels);
  const primary = kinds[0]?.kind ?? "content";
  const loginHuman = kinds.some(label => label.kind === "login_wall");
  const needsHuman = Boolean(captchaHuman || passkeyHuman || twoFactorHuman || loginHuman);
  const humanReason = captchaHuman
    ? "captcha"
    : passkeyHuman
      ? "passkey"
      : twoFactorHuman || (loginHuman ? "login" : null);

  return {
    kind: primary,
    kinds,
    needs_human: needsHuman,
    human_reason: needsHuman ? humanReason : null,
    challenge: activeChallenge ?? null,
    consent_refs: consentRefs,
  };
}

function networkPathFallback(raw) {
  return String(raw ?? "").split("#", 1)[0].split("?", 1)[0];
}

/** Return only the URL pathname, never query string or fragment. */
export function sanitizeNetworkPath(rawUrl) {
  const raw = String(rawUrl ?? "");
  if (!raw) {
    return "";
  }
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.pathname || "/";
    }
    return networkPathFallback(raw);
  } catch {
    return networkPathFallback(raw);
  }
}

const SENSITIVE_KEY_RE = /(?:passw|pwd|secret|token|api[-_]?key|cvv|cvc|ssn|otp|2fa|auth[-_]?code|cc[-_]?|card[-_]?)/iu;

function isSensitiveValueKey(key) {
  const normalized = String(key ?? "").toLowerCase().replace(/[-_]/gu, "");
  return normalized === "value" || normalized === "sensitivevalue";
}

function collectSensitiveLeaves(value, out, force = false, depth = 0, seen = new Set(), strictObjectValues = false) {
  if (value === undefined || value === null || depth > 5) {
    return;
  }
  if (typeof value === "string" || typeof value === "number") {
    const text = String(value);
    if (force && text.length >= 4) {
      out.add(text);
    }
    return;
  }
  if (typeof value !== "object" || seen.has(value)) {
    return;
  }
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      collectSensitiveLeaves(item, out, force, depth + 1, seen, strictObjectValues);
    }
    return;
  }
  if (force && strictObjectValues) {
    for (const [key, child] of Object.entries(value)) {
      if (!isSensitiveValueKey(key)) {
        continue;
      }
      if (typeof child === "string" || typeof child === "number") {
        const text = String(child);
        if (text.length >= 4) {
          out.add(text);
        }
      } else {
        collectSensitiveLeaves(child, out, true, depth + 1, seen, false);
      }
    }
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    const sensitiveKey = force || SENSITIVE_KEY_RE.test(key) || key === "value" && (
      value.sensitive === true
      || value.sensitive_kind
      || value.sensitiveKind
      || String(value.type ?? "").toLowerCase() === "password"
      || SENSITIVE_KEY_RE.test(String(value.name ?? value.id ?? value.autocomplete ?? ""))
    );
    if ((typeof child === "string" || typeof child === "number") && sensitiveKey) {
      const text = String(child);
      if (text.length >= 4) {
        out.add(text);
      }
    } else {
      collectSensitiveLeaves(child, out, force && key !== "message" && key !== "error" && key !== "notice", depth + 1, seen);
    }
  }
}

function sensitiveValuesFromInput(input) {
  const out = new Set();
  for (const key of [
    "sensitive_values",
    "sensitiveValues",
    "secrets",
    "secret_values",
    "secretValues",
    "active_sensitive_values",
    "activeSensitiveValues",
  ]) {
    if (input[key] !== undefined) {
      collectSensitiveLeaves(input[key], out, true);
    }
  }
  for (const key of ["sensitive_fields", "sensitiveFields"]) {
    if (input[key] !== undefined) {
      collectSensitiveLeaves(input[key], out, true, 0, new Set(), true);
    }
  }
  for (const key of ["fields", "controls", "form_values", "formValues", "invalid", "validation_errors"]) {
    if (input[key] !== undefined) {
      collectSensitiveLeaves(input[key], out, false);
    }
  }
  for (const [key, value] of Object.entries(input)) {
    if ((typeof value === "string" || typeof value === "number") && SENSITIVE_KEY_RE.test(key) && String(value).length >= 4) {
      out.add(String(value));
    }
  }
  return Array.from(out).filter(value => value.length >= 4).sort((a, b) => b.length - a.length);
}

function scrubSensitiveText(value, secrets) {
  let text = String(value ?? "");
  for (const secret of secrets) {
    if (!secret || secret.length < 4 || !text.includes(secret)) {
      continue;
    }
    text = text.split(secret).join("[REDACTED]");
  }
  return text;
}

function scrubList(value, secrets) {
  return asArray(value)
    .filter(item => item !== undefined && item !== null)
    .map(item => scrubSensitiveText(item, secrets));
}

function truthyFirst(input, keys) {
  return keys.some(key => Boolean(input[key]));
}

function nonEmptyArrayFirst(input, keys) {
  for (const key of keys) {
    const values = asArray(input[key]).filter(value => value !== undefined && value !== null && value !== "" && value !== false);
    if (values.length) {
      return values;
    }
  }
  return [];
}

const NEXT_BY_VERDICT = Object.freeze({
  challenge_appeared: "request_human_handoff",
  dialog_opened: "handle_dialog",
  navigated: "observe_page",
  new_tab: "focus_new_tab",
  validation_error: "correct_invalid_fields",
  error_message: "inspect_error",
  success_message: "continue",
  download: "inspect_download",
  dom_changed: "observe_page",
  pending: "wait",
  nothing_changed: "reassess_action",
});

/**
 * Deterministic action-effect reducer. Sensitive values of four or more
 * characters are removed from every returned notice and error string.
 */
export function classifyActionEffects(input = {}) {
  const secrets = sensitiveValuesFromInput(input);
  const errors = scrubList(input.errors ?? input.error_messages ?? input.errorMessages, secrets).filter(Boolean);
  const notices = scrubList(input.notices ?? input.messages ?? input.success_messages ?? input.successMessages, secrets).filter(Boolean);
  const invalid = nonEmptyArrayFirst(input, ["invalid", "validation_errors", "validationErrors"]);
  const newTabs = nonEmptyArrayFirst(input, ["new_tabs", "newTabs", "new_tab", "newTab"]);
  const downloads = nonEmptyArrayFirst(input, ["downloads", "download"]);
  const opened = nonEmptyArrayFirst(input, ["opened"]);
  const pendingDialogs = nonEmptyArrayFirst(input, ["pending_dialogs", "pendingDialogs", "dialogs"]);

  const explicitChallenge = input.challenge ?? input.detected_challenge ?? input.detectedChallenge ?? null;
  const activeChallenge = explicitChallenge && explicitChallenge.passive !== true && explicitChallenge.type !== "recaptcha_passive"
    ? explicitChallenge
    : null;
  const challengeAppeared = truthyFirst(input, ["challenge_appeared", "challengeAppeared"]) || Boolean(activeChallenge);
  const dialogOpened = truthyFirst(input, ["dialog_opened", "dialogOpened"])
    || pendingDialogs.length > 0
    || opened.some(item => ["dialog", "alertdialog"].includes(String(item?.role ?? "").toLowerCase()));
  const navigated = truthyFirst(input, ["navigated", "url_changed", "urlChanged"])
    || (input.from_url !== undefined && input.to_url !== undefined && input.from_url !== input.to_url)
    || (input.fromUrl !== undefined && input.toUrl !== undefined && input.fromUrl !== input.toUrl);
  const validationError = invalid.length > 0 || truthyFirst(input, ["validation_error", "validationError"]);
  const successMessage = truthyFirst(input, ["success", "success_message_present", "successMessage"])
    || typeof input.success_message === "string" && input.success_message.length > 0
    || typeof input.successMessage === "string" && input.successMessage.length > 0
    || notices.some(isSuccessNotice);
  const download = downloads.length > 0 || truthyFirst(input, ["download_started", "downloadStarted", "downloaded"]);
  const domChanged = truthyFirst(input, ["dom_changed", "domChanged", "gen_changed", "genChanged", "snapshot_changed", "snapshotChanged"])
    || (input.before_gen !== undefined && input.after_gen !== undefined && input.before_gen !== input.after_gen)
    || (input.beforeGen !== undefined && input.afterGen !== undefined && input.beforeGen !== input.afterGen);
  const pendingRequestCount = input.pending_requests ?? input.pendingRequests ?? 0;
  const pendingRequestItems = nonEmptyArrayFirst(input, ["pending_requests", "pendingRequests"]);
  const pending = truthyFirst(input, ["pending"])
    || (typeof pendingRequestCount === "number" && pendingRequestCount > 0)
    || (typeof pendingRequestCount !== "number" && pendingRequestItems.length > 0);

  const serverValidationFailure = Boolean(input.server_validation_error || input.serverValidationError)
    || (input.url_changed === false && (validationError || errors.length > 0))
    || (input.urlChanged === false && (validationError || errors.length > 0));

  let verdict = "nothing_changed";
  if (challengeAppeared) {
    verdict = "challenge_appeared";
  } else if (dialogOpened) {
    verdict = "dialog_opened";
  } else if (serverValidationFailure && validationError) {
    verdict = "validation_error";
  } else if (serverValidationFailure && errors.length > 0) {
    verdict = "error_message";
  } else if (navigated) {
    verdict = "navigated";
  } else if (newTabs.length > 0) {
    verdict = "new_tab";
  } else if (validationError) {
    verdict = "validation_error";
  } else if (errors.length > 0) {
    verdict = "error_message";
  } else if (successMessage) {
    verdict = "success_message";
  } else if (download) {
    verdict = "download";
  } else if (domChanged) {
    verdict = "dom_changed";
  } else if (pending) {
    verdict = "pending";
  }

  return {
    verdict,
    next: NEXT_BY_VERDICT[verdict],
    errors,
    notices,
    ...(activeChallenge ? { challenge: activeChallenge } : {}),
  };
}
