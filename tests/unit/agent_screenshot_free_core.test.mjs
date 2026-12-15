import test from "node:test";
import assert from "node:assert/strict";

import {
  detectChallengeFromFrames,
  detectChallengeFromSignals,
  detectChallengeInDocument,
  extractVisibleTextSample,
  isChallengeOrigin,
  isElementInsideChallenge,
} from "../../overlay/browser/components/brandbrowser/core/BrandAgentChallenges.mjs";
import {
  CONSENT_VENDOR_RULES,
  classifyActionEffects,
  classifyPage,
  isSuccessNotice,
  sanitizeNetworkPath,
} from "../../overlay/browser/components/brandbrowser/core/BrandAgentPageClassifier.mjs";
import {
  TabNetworkRing,
} from "../../overlay/browser/components/brandbrowser/core/BrandAgentObservers.mjs";
import {
  computeKeyedDiff,
  flattenRefLines,
  formatCompactForms,
  formatCompactLine,
  processSnapshotTree,
} from "../../overlay/browser/components/brandbrowser/core/BrandAgentSnapshot.mjs";

function textNode(text) {
  return { nodeType: 3, nodeValue: text, textContent: text };
}

function elementNode(tag, children = [], attrs = {}) {
  const element = {
    nodeType: 1,
    localName: tag,
    tagName: tag.toUpperCase(),
    childNodes: children,
    children: children.filter(child => child.nodeType === 1),
    className: attrs.class ?? "",
    id: attrs.id ?? "",
    hidden: Boolean(attrs.hidden),
    style: attrs.style ?? {},
    getAttribute(name) {
      return attrs[name] ?? null;
    },
  };
  for (const child of children) {
    if (child && typeof child === "object") {
      child.parentElement = element;
      child.parentNode = element;
      child.ownerDocument = element.ownerDocument;
    }
  }
  return element;
}

function documentWithBody(body) {
  const doc = {
    nodeType: 9,
    title: "Fixture",
    body,
    documentElement: body,
    querySelectorAll() { return []; },
    querySelector() { return null; },
    defaultView: {
      getComputedStyle() { return { display: "block", visibility: "visible" }; },
    },
  };
  const attach = node => {
    if (node && typeof node === "object") {
      node.ownerDocument = doc;
      for (const child of node.childNodes ?? []) {
        attach(child);
      }
    }
  };
  attach(body);
  return doc;
}

test("challenge detection covers active and passive reCAPTCHA distinctly", () => {
  for (const src of [
    "https://www.google.com/recaptcha/api2/anchor?k=abc",
    "https://www.google.com/recaptcha/api2/bframe?k=abc",
    "https://www.recaptcha.net/recaptcha/enterprise/anchor?k=abc",
  ]) {
    assert.equal(detectChallengeFromSignals({ iframeSrcs: [src] })?.type, "recaptcha", src);
  }
  assert.equal(detectChallengeFromSignals({ markers: { recaptcha: true } })?.type, "recaptcha");

  assert.equal(detectChallengeFromSignals({ markers: { recaptcha_v3_badge: true } }), null);
  assert.deepEqual(
    detectChallengeFromSignals({ markers: { recaptcha_v3_badge: true }, includePassive: true }),
    { type: "recaptcha_passive", passive: true, confidence: 0.25, indicator: "recaptcha_v3_badge" },
  );

  const invisibleAnchor = "https://www.google.com/recaptcha/api2/anchor?k=abc&size=invisible";
  assert.equal(detectChallengeFromSignals({ iframeSrcs: [invisibleAnchor] }), null);
  assert.equal(
    detectChallengeFromSignals({ iframeSrcs: [invisibleAnchor], includePassive: true })?.type,
    "recaptcha_passive",
  );
  assert.equal(
    detectChallengeFromSignals({ iframeSrcs: ["https://www.google.com/recaptcha/api2/bframe?k=abc&size=invisible"] })?.type,
    "recaptcha",
    "size=invisible only makes anchor iframes passive; bframe remains active",
  );

  const passiveBadge = {};
  const doc = {
    title: "Dashboard",
    querySelectorAll(selector) {
      if (selector === ".grecaptcha-badge") {
        return [passiveBadge];
      }
      return [];
    },
    querySelector(selector) {
      return selector === ".grecaptcha-badge" ? passiveBadge : null;
    },
    body: elementNode("body", [textNode("Welcome")]),
  };
  documentWithBody(doc.body);
  assert.equal(detectChallengeInDocument(doc), null);
  assert.equal(detectChallengeInDocument(doc, { includePassive: true })?.type, "recaptcha_passive");
  assert.equal(detectChallengeInDocument(doc, { includePassive: false }), null);
});

test("challenge detection covers Arkose, GeeTest, AWS WAF, Altcha, DataDome, PerimeterX and Friendly Captcha", () => {
  const frameCases = [
    ["https://client-api.arkoselabs.com/fc/gc", "arkose"],
    ["https://api.funcaptcha.com/fc/gc", "arkose"],
    ["https://static.geetest.com/static/js/gt.js", "geetest"],
    ["https://token.awswaf.com/captcha.js", "aws_waf"],
    ["https://captcha-delivery.com/captcha/check.js", "datadome"],
  ];
  for (const [src, type] of frameCases) {
    assert.equal(detectChallengeFromSignals({ iframeSrcs: [src] })?.type, type, src);
    assert.equal(isChallengeOrigin(src), true, src);
  }
  const markerCases = [
    [{ arkose: true }, "arkose"],
    [{ geetest: true }, "geetest"],
    [{ awsWaf: true }, "aws_waf"],
    [{ altcha: true }, "altcha"],
    [{ datadome: true }, "datadome"],
    [{ perimeterx: true }, "perimeterx"],
    [{ friendlyCaptcha: true }, "friendly_captcha"],
  ];
  for (const [markers, type] of markerCases) {
    assert.equal(detectChallengeFromSignals({ markers })?.type, type, JSON.stringify(markers));
  }

  const domCases = [
    ["altcha-widget", "altcha"],
    ["#px-captcha", "perimeterx"],
    [".frc-captcha", "friendly_captcha"],
    ["[class*='geetest_']", "geetest"],
  ];
  for (const [selector, type] of domCases) {
    const markerElement = selector === "altcha-widget"
      ? elementNode("altcha-widget")
      : elementNode("div", [], {
        id: selector === "#px-captcha" ? "px-captcha" : "",
        class: selector === ".frc-captcha" ? "frc-captcha" : selector.includes("geetest") ? "geetest_holder" : "",
      });
    const doc = {
      title: "Checkout",
      querySelectorAll(sel) { return sel === selector ? [markerElement] : []; },
      querySelector(sel) { return sel === selector ? markerElement : null; },
      body: elementNode("body", [textNode("Checkout")]),
    };
    documentWithBody(doc.body);
    assert.equal(detectChallengeInDocument(doc)?.type, type, selector);
  }

  assert.equal(isChallengeOrigin("https://evil.example/frame?src=arkoselabs.com"), false);
});

test("challenge detection reads parent challenge headers and scans all frames", () => {
  assert.equal(
    detectChallengeFromSignals({ headers: { "cf-mitigated": "challenge" } })?.indicator,
    "cf_mitigated_header",
  );
  assert.equal(
    detectChallengeFromSignals({ headers: new Map([["x-amzn-waf-action", "captcha"]]) })?.type,
    "aws_waf",
  );
  assert.equal(
    detectChallengeFromSignals({ parentHeaders: [["x-amzn-waf-action", "challenge"]] })?.type,
    "aws_waf",
  );
  assert.equal(detectChallengeFromFrames([{}, { iframeSrcs: ["https://newassets.hcaptcha.com/captcha/v1/frame.html"] }])?.type, "hcaptcha");
  assert.equal(detectChallengeFromFrames([{ markers: { recaptcha_v3_badge: true } }]), null);
  assert.equal(detectChallengeFromFrames([{ markers: { recaptcha_v3_badge: true } }], { includePassive: true })?.type, "recaptcha_passive");
});

test("visible text sampling skips script, style, noscript and template content", () => {
  const script = elementNode("script", [textNode("verify your phone number")]);
  const style = elementNode("style", [textNode("enter the verification code")]);
  const noscript = elementNode("noscript", [textNode("confirm your phone number")]);
  const template = elementNode("template", [textNode("we sent a code to your phone")]);
  const visible = elementNode("div", [textNode("Account dashboard")]);
  const body = elementNode("body", [script, style, noscript, template, visible]);
  const doc = documentWithBody(body);
  assert.equal(extractVisibleTextSample(body), "Account dashboard");
  assert.equal(detectChallengeInDocument(doc), null);
});

test("isElementInsideChallenge recognizes nested widgets and challenge frames", () => {
  const button = elementNode("button", [textNode("Submit")]);
  const container = elementNode("div", [button], { id: "px-captcha" });
  documentWithBody(elementNode("body", [container]));
  assert.equal(isElementInsideChallenge(button), true);

  const outside = elementNode("button", [textNode("Outside")]);
  documentWithBody(elementNode("body", [outside]));
  assert.equal(isElementInsideChallenge(outside), false);

  const challengeFrame = elementNode("iframe", [], { src: "https://client-api.arkoselabs.com/fc/gc" });
  assert.equal(isElementInsideChallenge(challengeFrame), true);
});

test("consent vendor table covers at least fifteen platforms with action selectors", () => {
  assert.ok(CONSENT_VENDOR_RULES.length >= 15);
  for (const rule of CONSENT_VENDOR_RULES) {
    assert.ok(rule.id, "rule id");
    assert.ok(Array.isArray(rule.detect) && rule.detect.length, `${rule.id} detect`);
    assert.ok(Array.isArray(rule.accept) && rule.accept.length, `${rule.id} accept`);
    assert.ok(Array.isArray(rule.reject) && rule.reject.length, `${rule.id} reject`);
    assert.ok(Array.isArray(rule.close) && rule.close.length, `${rule.id} close`);
  }
  for (const id of ["onetrust", "cookiebot", "didomi", "quantcast", "usercentrics", "sourcepoint", "trustarc", "osano", "klaro", "complianz", "cookieyes", "borlabs", "termly", "civic", "generic"]) {
    assert.ok(CONSENT_VENDOR_RULES.some(rule => rule.id === id), id);
  }
});

test("classifyPage covers every page kind and human handoff reasons", () => {
  const cases = [
    [{ cookie_banner: { accept_ref: "@e1", reject_ref: "@e2", close_ref: "@e3", vendor: "onetrust" } }, "cookie_banner"],
    [{ captcha: true }, "captcha"],
    [{ bot_challenge: true }, "bot_challenge"],
    [{ challenge: { type: "recaptcha_passive", confidence: 0.25, indicator: "recaptcha_v3_badge" } }, "captcha_passive"],
    [{ otp: true }, "2fa"],
    [{ passkey: true }, "passkey"],
    [{ login_wall: true }, "login_wall"],
    [{ signup_form: true }, "signup_form"],
    [{ form: true }, "form"],
    [{ check_email: true }, "check_email"],
    [{ success: true }, "success"],
    [{ errors: ["Request failed"] }, "error"],
    [{ http_status: 429 }, "rate_limit"],
    [{ neterror: true }, "neterror"],
    [{ modal_blocking: { blocking: true, ref: "@e8" } }, "modal_blocking"],
    [{}, "content"],
  ];
  for (const [signals, expected] of cases) {
    const result = classifyPage(signals);
    assert.equal(result.kind, expected, `${expected}: ${JSON.stringify(result)}`);
    assert.ok(result.kinds.some(label => label.kind === expected), `${expected} present in kinds`);
  }

  const consent = classifyPage({ cookie_banner: { accept_ref: "@e1", reject_ref: "@e2", close_ref: "@e3", vendor: "onetrust" } });
  assert.equal(consent.consent_refs.accept, "@e1");
  assert.equal(consent.consent_refs.reject, "@e2");
  assert.equal(consent.consent_refs.close, "@e3");
  assert.equal(consent.needs_human, false);

  const captcha = classifyPage({ iframeSrcs: ["https://www.google.com/recaptcha/api2/anchor?k=x"] });
  assert.equal(captcha.kind, "captcha");
  assert.equal(captcha.needs_human, true);
  assert.equal(captcha.human_reason, "captcha");
  assert.equal(captcha.challenge?.type, "recaptcha");

  const passive = classifyPage({ markers: { recaptcha_v3_badge: true } });
  assert.equal(passive.kind, "captcha_passive");
  assert.equal(passive.needs_human, false);
  assert.equal(passive.challenge, null);

  assert.equal(classifyPage({ passkey: true }).human_reason, "passkey");
  assert.equal(classifyPage({ challenge: { type: "sms", confidence: 0.8 } }).human_reason, "2fa_sms");
  assert.equal(classifyPage({ login_wall: true }).human_reason, "login");
});

test("classifyActionEffects implements verdict precedence and next recommendations", () => {
  const full = {
    challenge: { type: "hcaptcha", confidence: 0.9 },
    opened: [{ ref: "@e1", role: "dialog" }],
    navigated: true,
    new_tabs: [{ tab_id: "t2" }],
    invalid: [{ ref: "@e2", message: "Required" }],
    errors: ["Failed"],
    notices: ["Saved successfully"],
    downloads: [{ id: "d1" }],
    dom_changed: true,
    pending: true,
  };
  assert.equal(classifyActionEffects(full).verdict, "challenge_appeared");
  assert.equal(classifyActionEffects({ ...full, challenge: null }).verdict, "dialog_opened");
  assert.equal(classifyActionEffects({ ...full, challenge: null, opened: [] }).verdict, "navigated");
  assert.equal(classifyActionEffects({ ...full, challenge: null, opened: [], navigated: false }).verdict, "new_tab");
  assert.equal(classifyActionEffects({ ...full, challenge: null, opened: [], navigated: false, new_tabs: [] }).verdict, "validation_error");
  assert.equal(classifyActionEffects({ ...full, challenge: null, opened: [], navigated: false, new_tabs: [], invalid: [] }).verdict, "error_message");
  assert.equal(classifyActionEffects({ notices: ["Saved successfully"] }).verdict, "success_message");
  assert.equal(classifyActionEffects({ downloads: [{ id: "d" }] }).verdict, "download");
  assert.equal(classifyActionEffects({ dom_changed: true }).verdict, "dom_changed");
  assert.equal(classifyActionEffects({ pending_requests: 1 }).verdict, "pending");
  assert.equal(classifyActionEffects({}).verdict, "nothing_changed");
  assert.equal(classifyActionEffects({ challenge: { type: "recaptcha_passive", passive: true } }).verdict, "nothing_changed");
  assert.equal(classifyActionEffects({ challenge: { type: "hcaptcha" } }).next, "request_human_handoff");
});

test("success notices cover real confirmations and reject negated notices", () => {
  for (const notice of [
    "Listing submitted successfully!",
    "Profile created",
    "Listing updated",
    "Changes published",
    "Email verified",
    "Payment received",
    "Optional field not provided. Listing submitted successfully!",
  ]) {
    assert.equal(isSuccessNotice(notice), true, notice);
    assert.equal(classifyActionEffects({ notices: [notice] }).verdict, "success_message", notice);
    assert.equal(classifyPage({ messages: [notice] }).kind, "success", notice);
  }
  for (const notice of [
    "Form not submitted",
    "Failed to save",
    "Could not be saved",
    "Unable to complete request",
    "Changes weren't saved",
    "Failed to complete",
  ]) {
    assert.equal(isSuccessNotice(notice), false, notice);
    assert.equal(classifyActionEffects({ notices: [notice] }).verdict, "nothing_changed", notice);
    assert.ok(!classifyPage({ messages: [notice] }).kinds.some(label => label.kind === "success"), notice);
  }
});

test("classifyPage uses strict clause-local success phrases in page text", () => {
  for (const text of [
    "Last updated 2026",
    "Complete the form below",
    "Payment was not successfully processed",
  ]) {
    assert.equal(classifyPage({ text }).kind, "content", text);
  }
  assert.equal(
    classifyPage({ text: "Do not close this window. Thank you for your order!" }).kind,
    "success",
  );
});

test("classifyActionEffects scrubs sensitive values of four or more characters", () => {
  const result = classifyActionEffects({
    errors: ["Password hunter2 failed for token abc"],
    notices: [" hunter2 was not accepted "],
    fields: [{ name: "password", value: "hunter2" }, { name: "otp", value: "abc" }],
  });
  assert.equal(result.verdict, "error_message");
  assert.ok(!JSON.stringify(result).includes("hunter2"));
  assert.ok(result.errors[0].includes("[REDACTED]"));
  assert.ok(result.notices[0].includes("[REDACTED]"));
  assert.ok(result.errors[0].includes("abc"), "values shorter than four characters are not scrubbed by this reducer");
});

test("sanitizeNetworkPath returns only pathnames", () => {
  assert.equal(sanitizeNetworkPath("https://example.com/api/items?q=secret#frag"), "/api/items");
  assert.equal(sanitizeNetworkPath("https://example.com?x=1"), "/");
  assert.equal(sanitizeNetworkPath("/local/path?x=1#y"), "/local/path");
});

test("TabNetworkRing completionSeq and completedSince expose HTTP 422 completions with path-only URLs", () => {
  const ring = new TabNetworkRing();
  assert.equal(ring.completionSeq, 0);

  const before = ring.completionSeq;
  const post = ring.recordRequestStart({ key: "post", method: "POST", url: "https://api.example.com/submit?token=secret#frag", type: "xhr", now: 100 });
  ring.recordFinished({ key: "post", status: 422, now: 140 });
  assert.equal(ring.completionSeq, 1);

  const completed = ring.completedSince(before);
  assert.equal(completed.length, 1);
  assert.deepEqual(completed[0], {
    id: post.id,
    method: "POST",
    path: "/submit",
    status: 422,
    type: "xhr",
  });
  assert.equal(JSON.stringify(completed).includes("token=secret"), false);
  assert.equal(ring.completedSince(ring.completionSeq).length, 0);

  const get = ring.recordRequestStart({ key: "get", method: "GET", url: "https://api.example.com/list", type: "fetch", now: 150 });
  ring.recordFinished({ key: "get", status: 200, now: 160 });
  const put = ring.recordRequestStart({ key: "put", method: "PUT", url: "https://api.example.com/update", type: "fetch", now: 170 });
  ring.recordFinished({ key: "put", status: 200, now: 180 });
  const prioritized = ring.completedSince(before).map(entry => entry.id);
  assert.deepEqual(prioritized, [post.id, put.id, get.id], "non-2xx first, then mutating methods, then other methods");

  ring.recordBlocked({ url: "https://api.example.com/blocked?q=1", reason: "origin_not_allowed", type: "document", now: 190 });
  assert.equal(ring.completionSeq, 4);
  assert.equal(ring.completedSince(3)[0].error, "origin_not_allowed");
});

test("TabNetworkRing in-flight filtering excludes background types while preserving legacy numeric count", () => {
  const ring = new TabNetworkRing();
  ring.recordRequestStart({ key: "doc", url: "https://example.com/doc", type: "document", now: 1 });
  ring.recordRequestStart({ key: "img", url: "https://example.com/pixel.png", type: "image", now: 2 });
  ring.recordRequestStart({ key: "beacon", url: "https://example.com/beacon", type: "beacon", now: 3 });
  assert.equal(ring.inFlightCount, 3, "legacy numeric accessor remains compatible");
  assert.equal(ring.countInFlight(), 1);
  assert.equal(ring.countInFlight({ excludeBackground: false }), 3);
  assert.equal(ring.countInFlight({ excludeBackground: false, startedAfterGen: 2 }), 1);
  assert.equal(ring.countInFlight({ startedAfterGen: 1 }), 0);
});

test("interactive-only snapshots retain disabled controls and prioritize control candidates", () => {
  const root = {
    role: "document",
    children: [
      { role: "button", ref: "@e1", name: "Disabled save", control: true, interactive: false, disabled: true, children: [] },
      { role: "text", ref: "@e2", text: "Plain copy", children: [] },
      { role: "button", ref: "@e3", name: "Enabled save", interactive: true, children: [] },
    ],
  };
  const processed = processSnapshotTree(root, { interactiveOnly: true, maxNodes: 10 });
  const serialized = JSON.stringify(processed.tree);
  assert.ok(serialized.includes("Disabled save"));
  assert.ok(serialized.includes("Enabled save"));
  assert.ok(!serialized.includes("Plain copy"));

  const budgeted = processSnapshotTree(root, { interactiveOnly: true, maxNodes: 1 });
  assert.ok(JSON.stringify(budgeted.tree).includes("Disabled save"), "control=true is prioritized even when disabled");
});

test("compact lines emit sparse states and keyed diffs react to required and invalid changes", () => {
  assert.equal(
    formatCompactLine({ ref: "@e1", role: "button", name: "Go", disabled: true }),
    '@e1 [button] "Go" disabled',
    "legacy sparse nodes remain unchanged",
  );
  assert.equal(
    formatCompactLine({
      ref: "@e2",
      role: "checkbox",
      name: "Terms",
      checked: false,
      required: true,
      readonly: true,
      invalid: true,
      disabled: true,
      pressed: true,
      expanded: false,
      cov: "@e9",
      offscreen: true,
      upload: "@e7",
      native: "@e8",
      accept: ".png,.jpg",
      options_count: 4,
    }),
    '@e2 [checkbox] "Terms" required readonly invalid unchecked disabled pressed collapsed cov=@e9 offscreen upload=@e7 native=@e8 accept=.png,.jpg options=4',
  );
  assert.ok(formatCompactLine({ role: "radio", checked: "mixed" }).includes("mixed"));
  assert.ok(formatCompactLine({ role: "switch", checked: false }).includes("unchecked"));

  const before = {
    role: "document",
    children: [{ ref: "@e1", role: "textbox", name: "Email", interactive: true, children: [] }],
  };
  const requiredAfter = {
    role: "document",
    children: [{ ref: "@e1", role: "textbox", name: "Email", interactive: true, required: true, children: [] }],
  };
  const invalidAfter = {
    role: "document",
    children: [{ ref: "@e1", role: "textbox", name: "Email", interactive: true, invalid: true, children: [] }],
  };
  const beforeMap = flattenRefLines(before);
  for (const next of [requiredAfter, invalidAfter]) {
    const diff = computeKeyedDiff(beforeMap, flattenRefLines(next));
    assert.equal(diff.unchanged, false);
    assert.equal(diff.changes.length, 1);
    assert.equal(diff.changes[0].op, "update");
  }
  assert.ok(computeKeyedDiff(beforeMap, flattenRefLines(requiredAfter)).changes[0].line.includes("required"));
  assert.ok(computeKeyedDiff(beforeMap, flattenRefLines(invalidAfter)).changes[0].line.includes("invalid"));
});

test("formatCompactForms renders grouped compact fields with states and no sensitive values", () => {
  const compact = formatCompactForms({
    forms: [
      {
        ref: "@e10",
        name: "Signup",
        submit_ref: "@e30",
        fields: [
          { ref: "@e11", tag: "input", type: "email", label: "Email", required: true, invalid: true, value: "person@example.com" },
          { ref: "@e12", tag: "input", type: "password", label: "Password", sensitive: true, value: "hunter2" },
          { ref: "@e13", tag: "input", type: "checkbox", label: "Terms", checked: false, disabled: true },
          { ref: "@e14", tag: "select", label: "Plan", options: [{ label: "Free" }, { label: "Pro" }] },
          { ref: "@e15", tag: "input", type: "file", label: "Avatar", accept: ".png,.jpg", upload: "@e16" },
        ],
      },
    ],
  });
  const lines = compact.split("\n");
  assert.equal(lines[0], 'form @e10 "Signup" fields=5 submit=@e30');
  assert.ok(lines[1].includes('@e11 [textbox] type=email "Email"'));
  assert.ok(lines[1].includes("required"));
  assert.ok(lines[1].includes("invalid"));
  assert.ok(lines[3].includes("unchecked"));
  assert.ok(lines[3].includes("disabled"));
  assert.ok(lines[4].includes("options=2"));
  assert.ok(lines[5].includes("accept=.png,.jpg"));
  assert.ok(lines[5].includes("upload=@e16"));
  assert.ok(!compact.includes("hunter2"));
});

test("classifyActionEffects ignores explicit false flags", () => {
  for (const input of [
    { new_tab: false },
    { download: false },
    { invalid: false },
    { pending_dialogs: false },
    { pending_requests: false },
  ]) {
    assert.equal(classifyActionEffects(input).verdict, "nothing_changed", JSON.stringify(input));
  }
});

test("classifyActionEffects scrubs only value keys from object-shaped sensitive fields", () => {
  const result = classifyActionEffects({
    sensitive_fields: [{
      ref: "@e4",
      id: "password-field",
      name: "password",
      label: "Password",
      placeholder: "Password",
      type: "password",
      value: "hunter2",
    }],
    errors: ["Password hunter2 failed"],
    notices: ["Password accepted hunter2"],
  });
  assert.equal(result.errors[0], "Password [REDACTED] failed");
  assert.equal(result.notices[0], "Password accepted [REDACTED]");
  assert.ok(!JSON.stringify(result).includes("hunter2"));

  const camel = classifyActionEffects({
    sensitiveFields: [{ label: "One time code", sensitive_value: "789012" }],
    errors: ["One time code 789012 failed"],
  });
  assert.equal(camel.errors[0], "One time code [REDACTED] failed");
});

test("formatCompactLine never coerces null, empty, or boolean options counts", () => {
  for (const options_count of [null, "", false, true]) {
    const line = formatCompactLine({ ref: "@e1", role: "combobox", name: "Plan", options_count });
    assert.ok(!line.includes("options="), `${JSON.stringify(options_count)} in ${line}`);
  }
  assert.ok(formatCompactLine({ role: "combobox", options_count: 0 }).includes("options=0"));
  assert.ok(formatCompactLine({ role: "combobox", optionsCount: 4 }).includes("options=4"));
});

test("consent refs ignore top-level id but accept consent-specific id", () => {
  const topLevel = classifyPage({
    id: "top-level-page-id",
    cookie_banner: { accept_ref: "@e1", visible: true },
  });
  assert.equal(topLevel.consent_refs.vendor, undefined);

  const consentSpecific = classifyPage({
    id: "top-level-page-id",
    cookie_banner: { id: "onetrust", accept_ref: "@e1", visible: true },
  });
  assert.equal(consentSpecific.consent_refs.vendor, "onetrust");
});

test("classifyPage forwards visible text aliases and parent response headers", () => {
  for (const key of ["visible_text", "visibleText", "body_text", "bodyText"]) {
    assert.equal(
      classifyPage({ [key]: "Please verify your phone number to continue." }).kind,
      "2fa",
      key,
    );
  }
  for (const key of ["response_headers", "parent_headers", "parentResponseHeaders"]) {
    assert.equal(
      classifyPage({ [key]: { "x-amzn-waf-action": "captcha" } }).kind,
      "bot_challenge",
      key,
    );
  }
});

test("completedSince honors excludeBackground and limit", () => {
  const ring = new TabNetworkRing();
  const image = ring.recordRequestStart({ key: "img", url: "https://example.com/pixel.png", type: "image", now: 10 });
  ring.recordFinished({ key: "img", status: 200, now: 20 });
  const xhr = ring.recordRequestStart({ key: "xhr", method: "POST", url: "https://example.com/api", type: "xhr", now: 30 });
  ring.recordFinished({ key: "xhr", status: 200, now: 40 });

  assert.deepEqual(ring.completedSince(0).map(entry => entry.id), [xhr.id]);
  assert.deepEqual(ring.completedSince(0, { excludeBackground: false }).map(entry => entry.id), [xhr.id, image.id]);
  assert.equal(ring.completedSince(0, { excludeBackground: false, limit: 1 }).length, 1);
});

test("interactive-only snapshots retain unnamed disabled custom control groups", () => {
  const processed = processSnapshotTree({
    role: "document",
    children: [
      { role: "group", ref: "@e9", control: true, disabled: true, children: [] },
    ],
  }, { interactiveOnly: true, maxNodes: 10 });
  assert.ok(JSON.stringify(processed.tree).includes("@e9"));
});

test("visible text sampling enforces character cap and node ceiling", () => {
  const manyTextNodes = Array.from({ length: 2300 }, (_, index) => textNode(`word${index}`));
  const body = elementNode("body", manyTextNodes);
  const capped = extractVisibleTextSample(body, 20);
  assert.equal(capped.length, 20);

  const sample = extractVisibleTextSample(body, 100000);
  assert.ok(sample.includes("word1998"));
  assert.ok(!sample.includes("word1999"));
});
