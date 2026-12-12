// Passive challenge / CAPTCHA / 2FA / login-wall detector (#33).
// Detection ONLY: reports a structured `{ type, confidence, indicator }` signal so bots can
// invoke `handoff.request` (#13) for human intervention. Never attempts solving or bypass.

const CF_INTERSTITIAL_TITLE_RE = /^(?:just a moment\.{0,3}|attention required!?|checking your browser|please wait\.{0,3}\s*\|\s*cloudflare)/iu;
const SMS_CHALLENGE_RE = /\b(?:verify your phone(?:\s+number)?|enter the (?:sms|text|6-digit|verification) code|we(?:'ve| have)? sent a(?:n sms| text| verification)? code to (?:your phone|\+?\d|\(\d)|confirm your phone number)\b/iu;
const OTP_NAME_RE = /(?:^|[_-])(?:otp|totp|mfa|2fa|two[_-]?factor|verification[_-]?code|auth[_-]?code|security[_-]?code)(?:$|[_-])/iu;

function parseIframeHostPath(raw) {
  try {
    const u = new URL(String(raw ?? ""));
    if (u.protocol !== "http:" && u.protocol !== "https:") {
      return null;
    }
    return {
      host: u.hostname.toLowerCase(),
      path: u.pathname.toLowerCase(),
    };
  } catch {
    return null;
  }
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
} = {}) {
  const parsedFrames = Array.isArray(iframeSrcs)
    ? iframeSrcs.map(parseIframeHostPath).filter(Boolean)
    : [];

  // 1. reCAPTCHA
  if (
    markers.recaptcha ||
    parsedFrames.some(({ host, path }) =>
      ((host === "www.google.com" || host === "google.com" || host === "www.recaptcha.net" || host === "recaptcha.net" || host === "www.gstatic.com") &&
        path.startsWith("/recaptcha")),
    )
  ) {
    return Object.freeze({ type: "recaptcha", confidence: 0.95, indicator: "recaptcha_widget" });
  }

  // 2. hCaptcha
  if (
    markers.hcaptcha ||
    parsedFrames.some(({ host }) => host === "hcaptcha.com" || host.endsWith(".hcaptcha.com"))
  ) {
    return Object.freeze({ type: "hcaptcha", confidence: 0.95, indicator: "hcaptcha_widget" });
  }

  // 3. Cloudflare Turnstile
  if (
    markers.turnstile ||
    parsedFrames.some(({ host, path }) =>
      host === "challenges.cloudflare.com" &&
      (path.startsWith("/cdn-cgi/challenge-platform") || path.startsWith("/turnstile")),
    )
  ) {
    return Object.freeze({ type: "turnstile", confidence: 0.95, indicator: "turnstile_widget" });
  }

  // 4. Cloudflare / bot-check interstitial
  const trimmedTitle = String(title ?? "").trim();
  if (markers.cfInterstitial || CF_INTERSTITIAL_TITLE_RE.test(trimmedTitle)) {
    return Object.freeze({ type: "cf_interstitial", confidence: 0.9, indicator: "cf_interstitial" });
  }

  // 5. WebAuthn / passkey challenge
  if (webauthnBlocked || markers.passkey) {
    return Object.freeze({
      type: "passkey",
      confidence: webauthnBlocked ? 0.98 : 0.8,
      indicator: webauthnBlocked ? "webauthn_prompt" : "passkey_ui",
    });
  }

  // 6. One-time-code / 2FA input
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

  // 7. SMS / phone verification prompt text
  const boundedText = String(textSample ?? "").slice(0, 2000);
  if (boundedText && SMS_CHALLENGE_RE.test(boundedText)) {
    return Object.freeze({ type: "sms", confidence: 0.78, indicator: "sms_verification_text" });
  }

  return null;
}

/**
 * Cheap bounded DOM scan in the content actor (~<1ms, zero full-tree walks).
 */
export function detectChallengeInDocument(doc, { webauthnBlocked = false } = {}) {
  if (!doc) {
    return webauthnBlocked
      ? Object.freeze({ type: "passkey", confidence: 0.98, indicator: "webauthn_prompt" })
      : null;
  }
  try {
    const iframeSrcs = [];
    const iframes = doc.querySelectorAll?.("iframe[src]") ?? [];
    for (let i = 0; i < Math.min(iframes.length, 32); i++) {
      const src = iframes[i].getAttribute?.("src") || iframes[i].src || "";
      if (src) {
        iframeSrcs.push(src);
      }
    }

    const markers = {
      recaptcha: Boolean(
        doc.querySelector?.(
          ".g-recaptcha, [data-sitekey][class*='recaptcha'], #g-recaptcha-response, textarea[name='g-recaptcha-response']",
        ),
      ),
      hcaptcha: Boolean(
        doc.querySelector?.(
          ".h-captcha, [data-hcaptcha-widget-id], textarea[name='h-captcha-response']",
        ),
      ),
      turnstile: Boolean(
        doc.querySelector?.(
          ".cf-turnstile, input[name='cf-turnstile-response'], [data-turnstile-callback]",
        ),
      ),
      cfInterstitial: Boolean(
        doc.querySelector?.("#challenge-running, #cf-challenge-running, .cf-browser-verification, #cf-wrapper"),
      ),
      passkey: false,
    };

    const otpInputs = [];
    const candidates = doc.querySelectorAll?.(
      "input[autocomplete*='one-time-code' i], input[name*='otp' i], input[name*='totp' i], input[name*='mfa' i], input[name*='2fa' i], input[id*='otp' i], input[id*='totp' i], input[aria-label*='verification code' i]",
    ) ?? [];
    for (let i = 0; i < Math.min(candidates.length, 8); i++) {
      const el = candidates[i];
      const type = String(el.getAttribute?.("type") ?? "text").toLowerCase();
      if (type === "hidden") {
        continue;
      }
      otpInputs.push({
        autocomplete: el.getAttribute?.("autocomplete") ?? "",
        name: el.getAttribute?.("name") ?? "",
        id: el.getAttribute?.("id") ?? "",
        ariaLabel: el.getAttribute?.("aria-label") ?? "",
      });
    }

    // Only read text sample if higher-confidence markers did not already match.
    const quick = detectChallengeFromSignals({
      title: doc.title ?? "",
      iframeSrcs,
      markers,
      otpInputs,
      webauthnBlocked,
    });
    if (quick) {
      return quick;
    }

    const textSample = String(doc.body?.textContent ?? "").slice(0, 2000);
    return detectChallengeFromSignals({
      title: doc.title ?? "",
      textSample,
      iframeSrcs,
      markers,
      otpInputs,
      webauthnBlocked,
    });
  } catch {
    return null;
  }
}
