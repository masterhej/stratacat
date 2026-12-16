import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { loadGeckoModule } from "./_helpers/load_gecko_module.mjs";

import {
  KNOWN_EMBED_PATTERNS,
  intersectOriginPolicies,
  isDomAccessAllowed,
  isNavigationAllowed,
  isSubframeAllowed,
  isUrlAllowedByPatterns,
  normalizeOriginPattern,
  normalizeOriginPatterns,
  parseOriginPattern,
} from "../../overlay/browser/components/brandbrowser/core/BrandAgentAllowlist.mjs";
import {
  detectChallengeFromSignals,
  detectChallengeInDocument,
} from "../../overlay/browser/components/brandbrowser/core/BrandAgentChallenges.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

test("Wave 5 (#10): structured wildcard, path prefix, PSL guard, and KNOWN_EMBEDS DOM isolation", () => {
  // Valid patterns
  assert.equal(normalizeOriginPattern("https://*.httpbin.org"), "https://*.httpbin.org");
  assert.equal(normalizeOriginPattern("*.example.com"), "*.example.com");
  assert.equal(normalizeOriginPattern("https://example.com:443/"), "https://example.com");
  assert.equal(normalizeOriginPattern("https://example.com/app/*"), "https://example.com/app/*");
  assert.equal(normalizeOriginPattern("https://example.com/admin/"), "https://example.com/admin/");
  assert.equal(normalizeOriginPattern("*"), "*");

  // Public suffix, smuggling, partial label, and scheme rejections
  for (const bad of [
    "*.com", "*.org", "*.io", "*.co.uk", "*.com.au", "*.github.io", "*.vercel.app",
    "*.amazonaws.com", "*.cloudfront.net", "*.trycloudflare.com", "*.localhost",
    "*.*.example.com", "foo*.example.com", "*foo.example.com",
    "https://*.127.0.0.1", "https://*.[::1]",
    "javascript:alert(1)", "file:///etc/passwd", "data:text/html,hi", "chrome://browser/",
    "https://user:pass@example.com", "https://example.com\\@evil.com",
    "https://example.com/app/../secret/", "https://example.com/app/?q=1",
    "https://example.com/app/#hash", "https://example.com/upload",
  ]) {
    assert.equal(parseOriginPattern(bad), null, `expected rejection for pattern: ${bad}`);
  }

  // Subdomain wildcard matching
  const subPolicy = { navigateAllow: ["https://*.httpbin.org"], frameAllow: [], allowKnownEmbeds: true };
  assert.equal(isNavigationAllowed("https://www.httpbin.org/get", subPolicy), true);
  assert.equal(isNavigationAllowed("https://a.b.httpbin.org/get", subPolicy), true);
  assert.equal(isNavigationAllowed("http://www.httpbin.org/get", subPolicy), false); // scheme mismatch
  assert.equal(isNavigationAllowed("https://httpbin.org/get", subPolicy), false); // apex not matched by *.
  assert.equal(isNavigationAllowed("https://evil-httpbin.org/get", subPolicy), false);
  assert.equal(isNavigationAllowed("https://www.httpbin.org.evil.com/get", subPolicy), false);

  // Path prefix boundary safety
  const pathPolicy = { navigateAllow: ["https://example.com/app/*"] };
  assert.equal(isNavigationAllowed("https://example.com/app", pathPolicy), true);
  assert.equal(isNavigationAllowed("https://example.com/app/", pathPolicy), true);
  assert.equal(isNavigationAllowed("https://example.com/app/settings", pathPolicy), true);
  assert.equal(isNavigationAllowed("https://example.com/app-evil", pathPolicy), false);
  assert.equal(isNavigationAllowed("https://example.com/other", pathPolicy), false);
  assert.equal(isNavigationAllowed("https://example.com/app/../other", pathPolicy), false);

  // Security invariant: KNOWN_EMBEDS allow subframe load ONLY, NEVER top-level nav or DOM access!
  const embedPolicy = {
    navigateAllow: ["https://shop.example.com"],
    frameAllow: ["https://widgets.partner.org"],
    allowKnownEmbeds: true,
  };
  for (const embedUrl of [
    "https://www.google.com/recaptcha/api2/anchor",
    "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile",
    "https://js.stripe.com/v3/elements-inner-card.html",
    "https://accounts.google.com/gsi/iframe/select",
    "https://widgets.partner.org/embed",
  ]) {
    assert.equal(isSubframeAllowed(embedUrl, embedPolicy), true, `subframe should load: ${embedUrl}`);
    assert.equal(isNavigationAllowed(embedUrl, embedPolicy), false, `top-level nav must deny: ${embedUrl}`);
    assert.equal(isDomAccessAllowed(embedUrl, embedPolicy), false, `DOM access must deny: ${embedUrl}`);
  }
  assert.equal(
    isSubframeAllowed("https://www.google.com/recaptcha/api2/anchor", { ...embedPolicy, allowKnownEmbeds: false }),
    false,
  );
  assert.ok(KNOWN_EMBED_PATTERNS.length >= 10);

  // Wildcard narrowing intersection
  assert.deepEqual(
    intersectOriginPolicies(["https://*.example.com"], ["https://app.example.com", "https://evil.org"]),
    ["https://app.example.com"],
  );
  assert.deepEqual(
    intersectOriginPolicies(["https://app.example.com"], ["https://*.example.com"]),
    [],
  );

  // Extra origins TTL expiry
  const now = 1_700_000_000_000;
  const withExtra = {
    navigateAllow: ["https://app.example.com"],
    extraOrigins: ["https://cdn.example.com"],
    extraOriginsExpiresAt: now + 5000,
  };
  assert.equal(isNavigationAllowed("https://cdn.example.com/file", withExtra, now + 1000), true);
  assert.equal(isNavigationAllowed("https://cdn.example.com/file", withExtra, now + 5000), false);
});

test("Wave 5 (#10): 10,000-URL allowlist fuzz test (zero bypasses, zero hangs)", () => {
  // Deterministic PRNG (Mulberry32) for reproducible CI fuzzing.
  let seed = 0x51a7aca7;
  const rand = () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = arr => arr[Math.floor(rand() * arr.length)];

  const policy = {
    navigateAllow: normalizeOriginPatterns([
      "https://*.trusted.example",
      "https://exact.example/portal/*",
    ]),
    frameAllow: normalizeOriginPatterns(["https://frames.trusted.example"]),
    allowKnownEmbeds: true,
  };

  const schemes = ["https", "http", "javascript", "file", "data", "ftp", "chrome", "about", "blob"];
  const subs = ["", "a", "www", "sub.deep", "evil", "trusted", "portal"];
  const hosts = [
    "trusted.example", "exact.example", "evil.com", "trusted.example.evil.com",
    "not-trusted.example", "127.0.0.1", "[::1]", "google.com", "challenges.cloudflare.com",
  ];
  const ports = ["", ":443", ":80", ":8443", ":8080"];
  const paths = ["/", "/portal", "/portal/", "/portal/ok", "/portal-evil", "/portal/../admin", "/recaptcha/api2", "/other"];
  const userinfos = ["", "user@", "https://app.trusted.example@"];

  const startMs = Date.now();
  let navAllowed = 0;
  let subAllowed = 0;

  for (let i = 0; i < 10_000; i++) {
    const scheme = pick(schemes);
    const sub = pick(subs);
    const baseHost = pick(hosts);
    const host = (sub && !baseHost.startsWith("[") && !/^\d/.test(baseHost)) ? `${sub}.${baseHost}` : baseHost;
    const url = `${scheme}://${pick(userinfos)}${host}${pick(ports)}${pick(paths)}`;

    const nav = isNavigationAllowed(url, policy);
    const subf = isSubframeAllowed(url, policy);
    const dom = isDomAccessAllowed(url, policy);

    // Invariant 1: DOM access is ALWAYS strictly equal to top-level navigation policy.
    assert.equal(dom, nav, `DOM/nav mismatch on ${url}`);
    // Invariant 2: Every nav-allowed URL is also subframe-allowed.
    if (nav) {
      assert.equal(subf, true, `nav-allowed must be subframe-allowed on ${url}`);
      navAllowed++;
    }
    if (subf) {
      subAllowed++;
    }
    // Invariant 3: Non-http(s) URLs (except exact about:blank) are ALWAYS denied.
    if (scheme !== "http" && scheme !== "https") {
      assert.equal(nav, false, `non-http(s) nav bypass on ${url}`);
      assert.equal(subf, false, `non-http(s) subframe bypass on ${url}`);
    }
    // Invariant 4: evil.com, not-trusted.example, and exact.example outside /portal/ NEVER get nav/DOM access.
    if (nav) {
      const parsed = new URL(url);
      assert.equal(parsed.protocol, "https:");
      const h = parsed.hostname.toLowerCase();
      assert.ok(
        h.endsWith(".trusted.example") || (h === "exact.example" && (parsed.pathname === "/portal" || parsed.pathname.startsWith("/portal/"))),
        `unexpected allow on ${url}`,
      );
    }
  }
  const elapsedMs = Date.now() - startMs;
  assert.ok(navAllowed > 0 && subAllowed >= navAllowed, "fuzz corpus should exercise both allowed and denied paths");
  assert.ok(elapsedMs < 3000, `10k URL fuzz took ${elapsedMs}ms (expected < 3000ms linear time)`);
});

test("Wave 5 (#33): passive challenge detection covers captcha, interstitial, OTP, passkey, SMS, and plain pages", () => {
  assert.equal(
    detectChallengeFromSignals({ iframeSrcs: ["https://www.google.com/recaptcha/api2/anchor?k=abc"] })?.type,
    "recaptcha",
  );
  assert.equal(
    detectChallengeFromSignals({ iframeSrcs: ["https://newassets.hcaptcha.com/captcha/v1/frame.html"] })?.type,
    "hcaptcha",
  );
  assert.equal(
    detectChallengeFromSignals({ iframeSrcs: ["https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/g/turnstile"] })?.type,
    "turnstile",
  );
  assert.equal(
    detectChallengeFromSignals({ title: "Just a moment..." })?.type,
    "cf_interstitial",
  );
  assert.equal(
    detectChallengeFromSignals({ otpInputs: [{ autocomplete: "one-time-code" }] })?.type,
    "otp_input",
  );
  assert.equal(
    detectChallengeFromSignals({ webauthnBlocked: true })?.type,
    "passkey",
  );
  assert.equal(
    detectChallengeFromSignals({ textSample: "Please verify your phone number to continue." })?.type,
    "sms",
  );
  assert.equal(
    detectChallengeFromSignals({ title: "Welcome to Acme Dashboard", textSample: "Hello world!" }),
    null,
  );
  // Query-parameter spoof must NOT false-positive as hCaptcha (#16).
  assert.equal(
    detectChallengeFromSignals({ iframeSrcs: ["https://evil.example/frame?ref=hcaptcha.com"] }),
    null,
  );

  // Document wrapper test with fake g-recaptcha marker
  const fakeDoc = {
    title: "Sign in",
    querySelectorAll: sel => sel.includes("iframe") ? [{ getAttribute: () => "https://www.google.com/recaptcha/api2/bframe" }] : [],
    querySelector: sel => sel.includes(".g-recaptcha") ? {} : null,
    body: { innerText: "Sign in" },
  };
  assert.equal(detectChallengeInDocument(fakeDoc)?.type, "recaptcha");
});

function loadManagerWave5Harness({ isHeadless = false } = {}) {
  const brand = {
    uuid: "brand-w5",
    name: "Acme",
    slug: "acme",
    userContextId: 6,
    agentAllowed: true,
    allowedOrigins: ["https://*.example.com"],
    frameOrigins: [],
    allowKnownEmbeds: true,
    allowSessionOrigins: false,
    uploadDir: "/tmp/upload-w5",
    route: { type: "direct" },
  };
  const catalogListeners = new Set();
  const observedEvents = [];
  const webhookPosts = [];
  const alertsShown = [];
  const prefs = {
    "stratacat.agent.handoff.webhook": "https://hooks.internal.example/notify",
    "stratacat.agent.handoff.vncUrl": "https://vnc.internal.example/view",
  };
  let sharedPolicies = null;

  const win = {
    focusCalled: 0,
    focus() { this.focusCalled++; },
    gBrowser: {
      selectedTab: null,
      tabs: [],
      showTab(tab) { tab.hidden = false; },
    },
  };

  const tabEl = {
    isConnected: true,
    closing: false,
    ownerDocument: { defaultView: win },
    label: "Captcha Page",
    attrs: new Map([["usercontextid", "6"]]),
    getAttribute(k) { return this.attrs.get(k) ?? null; },
    setAttribute(k, v) { this.attrs.set(k, String(v)); },
    removeAttribute(k) { this.attrs.delete(k); },
    linkedBrowser: null,
  };
  const globalWindow = {
    browsingContext: null,
    documentPrincipal: {
      isSystemPrincipal: false,
      isNullPrincipal: false,
      originAttributes: { userContextId: 6, privateBrowsingId: 0 },
      originNoSuffix: "https://app.example.com",
    },
    documentURI: { spec: "https://app.example.com/login" },
    drawSnapshot: async () => ({ width: 100, height: 100, close() {} }),
  };
  const browsingContext = {
    id: 501,
    browserId: 501,
    agentJobOwnerId: 0,
    originAttributes: { userContextId: 6, privateBrowsingId: 0 },
    currentWindowGlobal: globalWindow,
    top: null,
  };
  browsingContext.top = browsingContext;
  globalWindow.browsingContext = browsingContext;

  const browserEl = {
    isConnected: true,
    browsingContext,
    currentURI: { spec: "https://app.example.com/login" },
    contentTitle: "Captcha Page",
    style: {},
    audioMuted: false,
  };
  tabEl.linkedBrowser = browserEl;
  win.gBrowser.tabs.push(tabEl);

  const { BrandAgentManager: manager } = loadGeckoModule(
    path.join(REPO_ROOT, "overlay/browser/components/brandbrowser/BrandAgentManager.sys.mjs"),
    {
      "resource://gre/modules/FileUtils.sys.mjs": { FileUtils: { File: class {} } },
      "resource:///modules/brandbrowser/BrandCatalog.sys.mjs": {
        BrandCatalog: {
          init: async () => {},
          subscribe: fn => { catalogListeners.add(fn); return () => catalogListeners.delete(fn); },
          registerStatusProvider: () => () => {},
          notifyListeners: topic => { for (const fn of catalogListeners) fn(topic); },
          getCachedBrands: () => [brand],
          getCachedBrand: id => (id === brand.uuid ? brand : null),
          getCachedBrandByName: name => (String(name).toLowerCase() === brand.name.toLowerCase() ? brand : null),
          listBrands: async () => [brand],
          isDeletionPendingCached: () => false,
          setBrandAgentPolicy: async (_uuid, patch) => {
            if (patch.allowedOrigins !== undefined) brand.allowedOrigins = [...patch.allowedOrigins];
            if (patch.frameOrigins !== undefined) brand.frameOrigins = [...patch.frameOrigins];
            return {
              agentAllowed: brand.agentAllowed,
              allowedOrigins: [...brand.allowedOrigins],
              frameOrigins: [...brand.frameOrigins],
            };
          },
        },
      },
      "resource:///modules/brandbrowser/BrandAgentFileBroker.sys.mjs": {
        BrandAgentFileBroker: {
          init: async () => {},
          shutdown: async () => {},
          setLeaseValidator() {},
          cancelChooserGrants() {},
          cleanupSession: async () => {},
        },
      },
      "resource:///modules/brandbrowser/BrandTunnelManager.sys.mjs": {
        BrandTunnelManager: { getTunnelStatus: () => "connected" },
      },
      "resource:///modules/brandbrowser/BrandFileGuard.sys.mjs": {
        ensureBrandDownloadRoot: async () => "/tmp/download-w5",
        ensureBrandRoots: async () => ({ uploadRoot: "/tmp/upload-w5", downloadRoot: "/tmp/download-w5" }),
        resolveBrandDownloadRoot: () => "/tmp/download-w5",
        resolveBrandUploadRoot: () => "/tmp/upload-w5",
      },
    },
    {
      fetch: async (url, init) => {
        webhookPosts.push({ url, body: JSON.parse(init.body) });
        return { ok: true, status: 200 };
      },
      Cc: {
        "@mozilla.org/alerts-service;1": {
          getService: () => ({
            showAlertNotification: (...args) => alertsShown.push(args),
          }),
        },
        "@mozilla.org/gfx/info;1": {
          getService: () => ({ isHeadless }),
        },
      },
      Ci: {
        nsIAlertsService: {},
        nsIGfxInfo: {},
        nsIContentPolicy: { TYPE_DOCUMENT: 6, TYPE_SUBDOCUMENT: 7, ACCEPT: 1, REJECT_REQUEST: -1 },
      },
      Cr: { NS_OK: 0, NS_ERROR_ABORT: 1 },
      ChromeUtils: {
        generateQI: () => () => {},
        defineESModuleGetters: target => {
          target.BrandWindowController = {
            forWindow: () => ({ switchBrand: () => true, filterTab() {} }),
          };
        },
      },
      Services: {
        appinfo: { OS: "Linux" },
        uuid: {
          generateUUID: () => ({ toString: () => `{${globalThis.crypto.randomUUID()}}` }),
        },
        prefs: {
          getStringPref: (k, d) => (k in prefs ? prefs[k] : d),
          getIntPref: (_k, d) => d,
          getBoolPref: (_k, d) => d,
        },
        obs: {
          addObserver() {},
          removeObserver() {},
          notifyObservers: (_subj, topic, data) => observedEvents.push({ topic, data: data ? JSON.parse(data) : null }),
        },
        ppmm: {
          sharedData: {
            set: (_k, v) => { sharedPolicies = v; },
            flush() {},
          },
        },
        wm: { getEnumerator: () => [win], getMostRecentBrowserWindow: () => win },
        console: { logStringMessage() {} },
      },
    },
  );
  manager._initialized = true;
  return {
    manager,
    brand,
    tabEl,
    browserEl,
    browsingContext,
    observedEvents,
    webhookPosts,
    alertsShown,
    win,
    getSharedPolicies: () => sharedPolicies,
  };
}

test("Wave 5 (#10, #13, #34): extra_origins gating, live policy add/remove, bidirectional handoff, and live overview", async () => {
  const h = loadManagerWave5Harness();
  const { manager, brand, tabEl, browserEl, browsingContext, observedEvents, webhookPosts, alertsShown } = h;
  try {

  // 1. extra_origins rejected when brand.allowSessionOrigins is false (#10).
  await assert.rejects(
    () => manager.dispatch("session.start", {
      brand: "Acme",
      extra_origins: ["https://extra.partner.org"],
    }),
    err => err.agentCode === "unauthorized_scope",
  );

  // 2. Enable allowSessionOrigins -> extra_origins + extra_ttl work on session.start!
  brand.allowSessionOrigins = true;
  const started = await manager.dispatch("session.start", {
    brand: "Acme",
    extra_origins: ["https://extra.partner.org", "https://extra.partner.org"],
    extra_ttl: 120,
    client_name: "gbp-bot",
    purpose: "verify listing",
  });
  const session = manager._sessions.get(started.session_id);
  assert.deepEqual([...session.extraOrigins], ["https://extra.partner.org"]);
  assert.ok(session.extraOriginsExpiresAt > Date.now());

  // Attach a tab record to the session so we can test policy, handoff, and live overview.
  browsingContext.agentJobOwnerId = session.jobOwnerId;
  browserEl._brandAgentJobOwnerId = session.jobOwnerId;
  const tabRecord = manager._createTabRecord(session, {
    tab: tabEl,
    browser: browserEl,
    window: h.win,
    viewport: { width: 1280, height: 800 },
    url: "https://app.example.com/login",
  });
  tabRecord.snapshotGen = 5;

  // 3. Live brand.policy.add_origin immediately updates running session without killing it (#10).
  const added = await manager.dispatch("brand.policy.add_origin", {
    brand: "Acme",
    pattern: "https://*.newpartner.org",
    list: "navigate_allow",
  }, { authScope: "management" });
  assert.equal(added.ok, true);
  assert.equal(added.updated_sessions, 1);
  assert.ok(session.allowedOrigins.includes("https://*.newpartner.org"));
  assert.ok(h.getSharedPolicies().get(session.jobOwnerId).origins.includes("https://*.newpartner.org"));

  // Check _mayLoadDocument allows reCAPTCHA subframe while isWindowAuthorized denies DOM access inside reCAPTCHA!
  const recaptchaUri = { spec: "https://www.google.com/recaptcha/api2/anchor" };
  assert.equal(
    manager._mayLoadDocument(recaptchaUri, { externalContentPolicyType: 7, targetBrowsingContext: browsingContext }),
    true,
  );
  assert.equal(
    manager._mayLoadDocument(recaptchaUri, { externalContentPolicyType: 6, targetBrowsingContext: browsingContext }),
    false,
  );
  const recaptchaGlobal = {
    browsingContext,
    documentPrincipal: {
      isSystemPrincipal: false,
      isNullPrincipal: false,
      originAttributes: { userContextId: 6, privateBrowsingId: 0 },
      originNoSuffix: "https://www.google.com",
    },
    documentURI: recaptchaUri,
  };
  assert.equal(manager.isWindowAuthorized(recaptchaGlobal), false);

  // 4. Non-blocking handoff.request -> notifies observers, OS alert, webhook with VNC URL (#13).
  const reqRes = await manager.dispatch("handoff.request", {
    session_id: session.id,
    tab_id: tabRecord.id,
    reason: "captcha",
    message: "Please solve the reCAPTCHA",
    timeout_s: 30,
  });
  assert.equal(reqRes.ok, true);
  assert.equal(reqRes.status, "pending");
  assert.ok(reqRes.handoff_id);
  assert.equal(browsingContext.agentJobOwnerId, 0); // Released containment for human!
  assert.ok(observedEvents.some(e => e.topic === "brandbrowser-agent-handoff-requested" && e.data.handoff_id === reqRes.handoff_id));
  assert.equal(alertsShown.length, 1);
  // Wait a microtask for async webhook POST
  await new Promise(r => setTimeout(r, 10));
  assert.equal(webhookPosts.length, 1);
  assert.equal(webhookPosts[0].body.handoff_id, reqRes.handoff_id);
  assert.equal(webhookPosts[0].body.vnc_url, "https://vnc.internal.example/view");

  // 5. While handoff is pending: mutating input.click fails with handoff_pending; session.status & overview succeed!
  await assert.rejects(
    () => manager.dispatch("input.click", { session_id: session.id, tab_id: tabRecord.id, ref: "@f0e1" }),
    err => err.agentCode === "handoff_pending",
  );
  const st = await manager.dispatch("session.status", { session_id: session.id });
  assert.equal(st.status, "handoff");
  assert.equal(st.handoff.handoff_id, reqRes.handoff_id);

  // Live overview (#34) exposes sessions, holders, and pending handoffs.
  const overview = manager.getLiveOverview();
  assert.equal(overview.sessions.length, 1);
  assert.equal(overview.sessions[0].holder.client_name, "gbp-bot");
  assert.equal(overview.handoffs.length, 1);
  assert.equal(overview.handoffs[0].handoff_id, reqRes.handoff_id);

  // 6. handoff.wait resolves immediately (<50ms) when handoff.complete returns the tab,
  // restoring agentJobOwnerId AND bumping leaseEpoch + snapshotGen!
  const epochBefore = tabRecord.leaseEpoch ?? session.leaseEpoch;
  const genBefore = tabRecord.snapshotGen;
  const waitPromise = manager.dispatch("handoff.wait", {
    session_id: session.id,
    handoff_id: reqRes.handoff_id,
    timeout_s: 10,
  });
  const t0 = Date.now();
  const completed = await manager.dispatch("handoff.complete", {
    handoff_id: reqRes.handoff_id,
    outcome: "returned",
  }, { authScope: "management" });
  assert.equal(completed.status, "returned");
  const waited = await waitPromise;
  assert.equal(waited.status, "returned");
  assert.ok(Date.now() - t0 < 500);
  assert.equal(browsingContext.agentJobOwnerId, session.jobOwnerId);
  assert.ok(tabRecord.leaseEpoch > epochBefore);
  assert.ok(tabRecord.snapshotGen > genBefore);
  assert.equal(session.status, "active");

  // 7. Non-destructive UI takeover pauses into handoff with agentJobOwnerId=0 and can Return to Bot!
  const took = await manager.takeOverBrandAgent(brand.uuid, tabRecord.id, h.win);
  assert.equal(took.ok, true);
  assert.equal(took.agent, "handoff");
  assert.equal(browsingContext.agentJobOwnerId, 0);
  assert.ok(manager._sessions.has(session.id));
  const ret = manager.returnBrandAgentHandoff(brand.uuid, tabRecord.id, "returned");
  assert.equal(ret.ok, true);
  assert.equal(ret.status, "returned");
  assert.equal(browsingContext.agentJobOwnerId, session.jobOwnerId);

  // 8. Handoff timeout fails closed (v1.4 G1): tab stays human-owned/suspended until explicit return!
  const shortReq = await manager.dispatch("handoff.request", {
    session_id: session.id,
    tab_id: tabRecord.id,
    reason: "2fa_sms",
    timeout_s: 1,
  });
  const timedOut = await manager.dispatch("handoff.wait", {
    session_id: session.id,
    handoff_id: shortReq.handoff_id,
    timeout_s: 5,
  });
  assert.equal(timedOut.status, "timed_out");
  assert.equal(browsingContext.agentJobOwnerId, 0);
  assert.equal(tabRecord.state, "suspended");
  assert.equal(tabRecord.ownership, "human");
  const returnedAfterTimeout = manager.returnTab(session.id, tabRecord.id);
  assert.equal(returnedAfterTimeout.ok, true);
  assert.equal(browsingContext.agentJobOwnerId, session.jobOwnerId);
  assert.equal(tabRecord.state, "active");
  assert.equal(session.status, "active");

  // 9. Path-prefixed navigate_allow passes isWindowAuthorized (review finding #1).
  await manager.dispatch("brand.policy.add_origin", {
    brand: "Acme",
    pattern: "https://portal.scoped.org/app/*",
    list: "navigate_allow",
  }, { authScope: "management" });
  const scopedGlobal = {
    browsingContext,
    documentPrincipal: {
      isSystemPrincipal: false,
      isNullPrincipal: false,
      originAttributes: { userContextId: 6, privateBrowsingId: 0 },
      originNoSuffix: "https://portal.scoped.org",
    },
    documentURI: { spec: "https://portal.scoped.org/app/home" },
  };
  const prevGlobal = browsingContext.currentWindowGlobal;
  browsingContext.currentWindowGlobal = scopedGlobal;
  assert.equal(manager.isWindowAuthorized(scopedGlobal), true);
  browsingContext.currentWindowGlobal = prevGlobal;

  // 10. brand.policy.remove_origin updates live session without killing it (review finding #3).
  await manager.dispatch("brand.policy.remove_origin", {
    brand: "Acme",
    pattern: "https://portal.scoped.org/app/*",
    list: "navigate_allow",
  }, { authScope: "management" });
  assert.equal(session.status, "active");
  assert.equal(session.allowedOrigins.includes("https://portal.scoped.org/app/*"), false);

  // 11. Closing a tab during handoff cancels pending handoff and unwedges session (review finding #5).
  const closeReq = await manager.dispatch("handoff.request", {
    session_id: session.id,
    tab_id: tabRecord.id,
    reason: "login",
    timeout_s: 30,
  });
  const closeWait = manager.dispatch("handoff.wait", {
    session_id: session.id,
    handoff_id: closeReq.handoff_id,
    timeout_s: 5,
  });
  manager._noteTabClosed(tabEl);
  const closeResolved = await closeWait;
  assert.equal(closeResolved.status, "cancelled");
  assert.equal(session.status, "active");
  assert.equal(manager.getLiveOverview().handoffs.length, 0);

  // 12. pauseSessionById / resumeSessionById toggles target session cleanly (review finding #12).
  assert.equal(manager.pauseSessionById(session.id).status, "paused");
  assert.equal(manager.resumeSessionById(session.id).status, "active");

  await manager.dispatch("session.stop", { session_id: session.id });
  } finally {
    await manager.shutdown();
  }
});

test("Phase R1b: handoff.request enforces strict reason enum and reports headless_unavailable when headless", async () => {
  const h = loadManagerWave5Harness({ isHeadless: true });
  const { manager, tabEl, browserEl, browsingContext } = h;
  try {
    const started = await manager.dispatch("session.start", { brand: "Acme" });
    const session = manager._sessions.get(started.session_id);
    browsingContext.agentJobOwnerId = session.jobOwnerId;
    browserEl._brandAgentJobOwnerId = session.jobOwnerId;
    const tabRecord = manager._createTabRecord(session, {
      tab: tabEl,
      browser: browserEl,
      window: h.win,
      viewport: { width: 1280, height: 800 },
      url: "https://app.example.com/login",
    });

    await assert.rejects(
      () => manager.dispatch("handoff.request", {
        session_id: session.id,
        tab_id: tabRecord.id,
        reason: "invalid_reason_xyz",
      }),
      err => err.agentCode === "invalid_params",
      "strict 8-value reason enum must reject invalid reasons",
    );

    const headlessRes = await manager.dispatch("handoff.request", {
      session_id: session.id,
      tab_id: tabRecord.id,
      reason: "passkey",
      timeout_s: 30,
    });
    assert.equal(headlessRes.ok, true);
    assert.equal(headlessRes.surface, "headless_unavailable");
  } finally {
    await manager.shutdown();
  }
});
