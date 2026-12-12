import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  TabConsoleRing,
  TabNavigationTracker,
  TabNetworkRing,
  formatBlockAttribution,
  matchGlob,
  matchUrlPattern,
  normalizeDialogPolicy,
  nsResultName,
  parseWwwAuthenticate,
  redactBodySecrets,
  redactHeaders,
  resolveDialogPolicyDecision,
} from "../../overlay/browser/components/brandbrowser/core/BrandAgentObservers.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");

test("Wave 3 observers: dialog policy, glob/regex matching, redaction, WWW-Authenticate, block attribution", () => {
  const def = normalizeDialogPolicy();
  assert.deepEqual(def, { alert: "report", confirm: "report", beforeunload: "report", prompt: "report" });
  assert.deepEqual(resolveDialogPolicyDecision(def, "alert"), { auto: false, accept: false });

  const autoPol = normalizeDialogPolicy({ alert: "accept", confirm: "dismiss", beforeunload: "accept" });
  assert.deepEqual(resolveDialogPolicyDecision(autoPol, "alert"), { auto: true, accept: true });
  assert.deepEqual(resolveDialogPolicyDecision(autoPol, "confirm"), { auto: true, accept: false });
  assert.deepEqual(resolveDialogPolicyDecision(autoPol, "prompt"), { auto: false, accept: false });
  assert.deepEqual(resolveDialogPolicyDecision(def, "beforeunload", "accept"), { auto: true, accept: true });
  assert.deepEqual(resolveDialogPolicyDecision(autoPol, "beforeunload", "report"), { auto: false, accept: false });

  assert.equal(matchGlob("https://api.example.com/v1/items", "*/v1/*"), true);
  assert.equal(matchGlob("https://api.example.com/v2/items", "*/v1/*"), false);
  // Pathological backtracking input completes instantly in linear time.
  const t0 = Date.now();
  assert.equal(matchGlob("a".repeat(200) + "b", "*a*a*a*a*a*a*a*a*a*c"), false);
  assert.ok(Date.now() - t0 < 50);

  assert.equal(matchUrlPattern("https://biz.example.com/dashboard/42", "https://biz.example.com/dashboard*", "glob"), true);
  assert.equal(matchUrlPattern("https://biz.example.com/dashboard/42", "dashboard/\\d+$", "regex"), true);

  assert.deepEqual(parseWwwAuthenticate('Basic realm="Restricted Area", charset="UTF-8"'), {
    authType: "basic",
    realm: "Restricted Area",
  });

  const hdrs = redactHeaders([
    ["Authorization", "Bearer super-secret-token"],
    ["Cookie", "sid=12345"],
    ["Set-Cookie", "sid=67890; HttpOnly"],
    ["Content-Type", "application/json"],
  ]);
  assert.equal(hdrs.authorization, "[REDACTED]");
  assert.equal(hdrs.cookie, "[REDACTED]");
  assert.equal(hdrs["set-cookie"], "[REDACTED]");
  assert.equal(hdrs["content-type"], "application/json");

  assert.equal(
    redactBodySecrets("user=alice&password=MySecret123&city=Austin", "application/x-www-form-urlencoded"),
    "user=alice&password=[REDACTED]&city=Austin",
  );
  const jsonRedacted = JSON.parse(redactBodySecrets(
    JSON.stringify({ user: "alice", api_key: "sk-123", nested: { secret: "xyz", ok: true } }),
    "application/json",
  ));
  assert.equal(jsonRedacted.api_key, "[REDACTED]");
  assert.equal(jsonRedacted.nested.secret, "[REDACTED]");
  assert.equal(jsonRedacted.user, "alice");

  const attr = formatBlockAttribution({ url: "https://evil.example/steal", stage: "redirect" });
  assert.equal(attr.origin, "https://evil.example");
  assert.equal(attr.reason, "origin_not_allowed");
  assert.equal(attr.stage, "redirect");
  assert.match(attr.hint, /https:\/\/evil\.example/);
  assert.equal(nsResultName(0x804b001e), "NS_ERROR_UNKNOWN_HOST");
});

test("Wave 3 observers: TabNetworkRing (500 cap, 2 MiB body cap, idle tracking) & TabConsoleRing (200 cap)", () => {
  const net = new TabNetworkRing({ maxEntries: 15, maxCaptureBytes: 120 });
  net.addCaptureRule({ urlGlob: "*/api/*", maxBodyBytes: 80 });
  assert.deepEqual(net.listCaptureRules(), ["*/api/*"]);

  const e1 = net.recordRequestStart({
    key: "k1",
    method: "POST",
    url: "https://example.com/api/login",
    type: "fetch",
    requestHeaders: [["Authorization", "Bearer tok"], ["X-Trace", "1"]],
    now: 1000,
  });
  assert.equal(net.inFlightCount, 1);
  assert.equal(net.idleDurationMs(1200), 0);

  net.recordResponse({ key: "k1", status: 200, mime: "application/json", now: 1050 });
  net.recordResponseBody(e1.id, JSON.stringify({ ok: true, token: "secret-tok" }), { mime: "application/json" });
  net.recordFinished({ key: "k1", status: 200, bytes: 42, now: 1100 });
  assert.equal(net.inFlightCount, 0);
  assert.equal(net.idleDurationMs(1650), 550);

  const body = net.getBody(e1.id, { maxBytes: 1000 });
  assert.ok(body);
  assert.equal(body.body.includes("secret-tok"), false);
  assert.equal(body.body.includes("[REDACTED]"), true);

  // Evict oldest captured body when exceeding 120-byte capture cap.
  const e2 = net.recordRequestStart({ key: "k2", method: "GET", url: "https://example.com/api/big", type: "xhr", now: 1200 });
  net.recordResponseBody(e2.id, "x".repeat(95), { mime: "text/plain" });
  assert.equal(net.getBody(e1.id), null);
  assert.equal(net.getBody(e2.id).body.length, 95);

  // Filter by method, glob, and types.
  const q = net.query({ sinceGen: 0, filter: { url_glob: "*/api/*", method: "POST", types: ["fetch"] } });
  assert.equal(q.entries.length, 1);
  assert.equal(q.entries[0].request_headers.authorization, "[REDACTED]");

  // Console ring enforces 200 cap (here 12) and level filter.
  const con = new TabConsoleRing({ maxEntries: 12 });
  for (let i = 0; i < 20; i++) {
    con.push({ level: i % 3 === 0 ? "error" : "log", text: `msg-${i}` });
  }
  const all = con.query({ sinceGen: 0, maxEntries: 50 });
  assert.equal(all.entries.length, 12);
  const errs = con.query({ sinceGen: 0, levels: ["error"] });
  assert.ok(errs.entries.every(e => e.level === "error"));
});

test("Wave 3 observers: TabNavigationTracker milestones", () => {
  const tracker = new TabNavigationTracker({ requestedUrl: "https://example.com/a", waitUntil: "networkidle" });
  const net = new TabNetworkRing();
  assert.equal(tracker.isMilestoneReached(net, 1000, 500), false);
  tracker.noteRedirect("https://example.com/b");
  tracker.noteResponseStatus(200);
  tracker.noteCommit("https://example.com/b");
  tracker.noteDomContentLoaded("https://example.com/b", "Page B");
  tracker.noteLoad("https://example.com/b", "Page B");
  net.recordRequestStart({ key: "r1", url: "https://example.com/xhr", now: 1000 });
  assert.equal(tracker.isMilestoneReached(net, 1200, 500), false);
  net.recordFinished({ key: "r1", status: 200, now: 1200 });
  assert.equal(tracker.isMilestoneReached(net, 1400, 500), false);
  assert.equal(tracker.isMilestoneReached(net, 1750, 500), true);
  const res = tracker.buildResult();
  assert.equal(res.outcome, "loaded");
  assert.equal(res.http_status, 200);
  assert.deepEqual(res.redirects, ["https://example.com/b"]);
});

async function loadWave3ManagerHarness() {
  const srcPath = path.join(REPO_ROOT, "overlay/browser/components/brandbrowser/BrandAgentManager.sys.mjs");
  const lifecycleUrl = new URL("../../overlay/browser/components/brandbrowser/core/BrandAgentLifecycle.mjs", import.meta.url).href;
  const observersUrl = new URL("../../overlay/browser/components/brandbrowser/core/BrandAgentObservers.mjs", import.meta.url).href;
  const authLogicUrl = new URL("../../overlay/browser/components/brandbrowser/core/BrandAgentAuthLogic.mjs", import.meta.url).href;
  const adminLogicUrl = new URL("../../overlay/browser/components/brandbrowser/core/BrandAgentAdminLogic.mjs", import.meta.url).href;
  const protocolUrl = new URL("../../overlay/browser/components/brandbrowser/core/BrandAgentProtocol.mjs", import.meta.url).href;

  let code = fs.readFileSync(srcPath, "utf8");
  code = code.replace(/import\s*\{[^}]*\}\s*from\s*"resource:\/\/gre\/modules\/Timer\.sys\.mjs";/u, "");
  code = code.replace(/import\s*\{[^}]*\}\s*from\s*"resource:\/\/\/modules\/brandbrowser\/BrandCatalog\.sys\.mjs";/u, "const { BrandCatalog } = globalThis.__MOCKS__;");
  code = code.replace(/import\s*\{[^}]*\}\s*from\s*"resource:\/\/\/modules\/brandbrowser\/core\/BrandSchema\.mjs";/u, "const MIN_USER_CONTEXT_ID = 10;");
  code = code.replace(/import\s*\{[^}]*\}\s*from\s*"resource:\/\/gre\/modules\/FileUtils\.sys\.mjs";/u, "const FileUtils = {};");
  code = code.replace(/import\s*\{[^}]*\}\s*from\s*"resource:\/\/\/modules\/brandbrowser\/BrandAgentFileBroker\.sys\.mjs";/u, "const { BrandAgentFileBroker } = globalThis.__MOCKS__;");
  code = code.replace(/import\s*\{[^}]*\}\s*from\s*"resource:\/\/\/modules\/brandbrowser\/BrandTunnelManager\.sys\.mjs";/u, "const { BrandTunnelManager } = globalThis.__MOCKS__;");
  code = code.replace(/import\s*\{[^}]*\}\s*from\s*"resource:\/\/\/modules\/brandbrowser\/BrandFileGuard\.sys\.mjs";/u, "const { ensureBrandDownloadRoot, ensureBrandRoots, resolveBrandDownloadRoot, resolveBrandUploadRoot } = globalThis.__MOCKS__;");
  code = code.replace(/"resource:\/\/\/modules\/brandbrowser\/core\/BrandAgentLifecycle\.mjs"/gu, JSON.stringify(lifecycleUrl));
  code = code.replace(/"resource:\/\/\/modules\/brandbrowser\/core\/BrandAgentObservers\.mjs"/gu, JSON.stringify(observersUrl));
  code = code.replace(/"resource:\/\/\/modules\/brandbrowser\/core\/BrandAgentAuthLogic\.mjs"/gu, JSON.stringify(authLogicUrl));
  code = code.replace(/"resource:\/\/\/modules\/brandbrowser\/core\/BrandAgentAdminLogic\.mjs"/gu, JSON.stringify(adminLogicUrl));
  code = code.replace(/"resource:\/\/\/modules\/brandbrowser\/core\/BrandAgentProtocol\.mjs"/gu, JSON.stringify(protocolUrl));

  let uuidCounter = 0;
  let nextBcId = 500;
  const openTabs = [];
  const authIdentities = [];
  const brandA = {
    uuid: "brand-a",
    name: "TestA",
    slug: "test-a",
    userContextId: 10,
    agentAllowed: true,
    agentMaxSessions: 4,
    agentPermissions: { geolocation: "allow" },
    allowedOrigins: ["https://example.com", "https://httpbin.org"],
    archived: false,
    deletionState: null,
    route: { type: "direct" },
  };
  const brands = new Map([[brandA.uuid, brandA]]);

  const makeMockTab = ({ url = "about:blank", userContextId = 10, agentJobOwnerId = 0 } = {}) => {
    const attrs = new Map();
    const progressListeners = new Set();
    const eventListeners = new Map();
    const bc = {
      id: nextBcId++,
      agentJobOwnerId,
      originAttributes: { userContextId, privateBrowsingId: 0 },
      currentWindowGlobal: { getActor: () => tab._actor },
      sessionHistory: { index: 0, count: 1, getEntryAtIndex: () => ({ URI: { spec: browser.currentURI.spec } }) },
    };
    bc.top = bc;
    const browser = {
      isConnected: true,
      currentURI: { spec: url },
      contentTitle: "Title",
      browsingContext: bc,
      style: {},
      parentElement: { style: {} },
      addProgressListener(l) { progressListeners.add(l); },
      removeProgressListener(l) { progressListeners.delete(l); },
      addEventListener(type, fn) {
        if (!eventListeners.has(type)) {
          eventListeners.set(type, new Set());
        }
        eventListeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        eventListeners.get(type)?.delete(fn);
      },
      loadURI(uri) {
        browser._lastLoadedUri = uri.spec;
        browser._onLoadUri?.(uri.spec);
      },
      reload() {
        browser._onLoadUri?.(browser.currentURI.spec);
      },
      goBack() {},
      goForward() {},
      stop() {},
      _emitLocation(spec) {
        browser.currentURI = { spec };
        for (const l of progressListeners) {
          l.onLocationChange({ isTopLevel: true }, null, { spec });
        }
      },
      _emitDomContentLoaded(spec, title = "Loaded") {
        browser.currentURI = { spec };
        browser.contentTitle = title;
        for (const fn of eventListeners.get("DOMContentLoaded") ?? []) {
          fn({});
        }
      },
      _emitLoadStop(spec, status = 0, title = "Loaded") {
        if (spec) {
          browser.currentURI = { spec };
        }
        if (title) {
          browser.contentTitle = title;
        }
        for (const l of progressListeners) {
          l.onStateChange({ isTopLevel: true }, null, 0x10 | 0x80000, status);
        }
      },
    };
    const tab = {
      isConnected: true,
      closing: false,
      userContextId,
      linkedBrowser: browser,
      ownerGlobal: fakeWindow,
      _actor: {
        performInput: async () => ({ outcome: "done" }),
        pageState: async () => ({ outcome: "ready", url: browser.currentURI.spec, title: browser.contentTitle, ready_state: "complete", text: "Hello" }),
        matchSelector: async () => ({ outcome: "ready", matched: false, url: browser.currentURI.spec, title: browser.contentTitle }),
        fetchPage: async (p) => ({ outcome: "done", url: p.url, status: 200, content_type: "application/json", body: '{"ok":true}', json: { ok: true }, truncated: false }),
        cancelFetch: async () => {},
        releaseInput: async () => ({ outcome: "done" }),
      },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      removeAttribute(k) { attrs.delete(k); },
    };
    return tab;
  };

  const fakeWindow = {
    addEventListener() {},
    removeEventListener() {},
    queueMicrotask: fn => queueMicrotask(fn),
    gBrowser: {
      get tabs() { return openTabs; },
      addTab(uri, opts = {}) {
        const t = makeMockTab({ url: uri, userContextId: opts.userContextId ?? 0, agentJobOwnerId: opts.agentJobOwnerId ?? 0 });
        openTabs.push(t);
        return t;
      },
      removeTab(tab) {
        tab.closing = true;
        tab.isConnected = false;
        const i = openTabs.indexOf(tab);
        if (i >= 0) {
          openTabs.splice(i, 1);
        }
      },
      showTab() {},
    },
  };

  globalThis.Ci = {
    nsIContentPolicy: { TYPE_DOCUMENT: 6, TYPE_SUBDOCUMENT: 7, TYPE_XMLHTTPREQUEST: 11, TYPE_FETCH: 34, ACCEPT: 1, REJECT_REQUEST: -2 },
    nsIChannel: {},
    nsIHttpChannel: {},
    nsIIdentChannel: {},
    nsITraceableChannel: {},
    nsIPropertyBag2: {},
    nsIWebProgressListener: { STATE_STOP: 0x10, STATE_IS_WINDOW: 0x80000, STATE_IS_NETWORK: 0x40000 },
    nsIWebProgress: { NOTIFY_STATE_WINDOW: 1, NOTIFY_STATE_NETWORK: 2, NOTIFY_LOCATION: 4 },
    nsIHttpAuthManager: {},
  };
  globalThis.Cr = { NS_OK: 0, NS_ERROR_ABORT: 0x80004004 };
  globalThis.Cc = {
    "@mozilla.org/network/http-auth-manager;1": {
      getService() {
        return {
          setAuthIdentity(scheme, host, port, authType, realm, reqPath, domain, user, pass, isPrivate, principal) {
            authIdentities.push({ scheme, host, port, authType, realm, path: reqPath, user, pass, uci: principal.originAttributes.userContextId });
          },
        };
      },
    },
  };
  globalThis.Components = {
    ID: x => x,
    isSuccessCode: code => (Number(code) >>> 0) === 0,
    manager: { QueryInterface: () => ({ registerFactory() {}, unregisterFactory() {} }) },
  };
  globalThis.ChromeUtils = {
    defineESModuleGetters(obj) {
      obj.BrowserWindowTracker = { getTopWindow: () => fakeWindow };
      obj.BrandWindowController = { forWindow: () => ({ filterTab() {} }) };
    },
    generateQI: () => () => {},
    registerWindowActor() {},
    unregisterWindowActor() {},
  };
  globalThis.Services = {
    uuid: { generateUUID: () => ({ toString: () => `{${(++uuidCounter).toString(16).padStart(8, "0")}-0000-0000-0000-000000000000}` }) },
    obs: { addObserver() {}, removeObserver() {}, notifyObservers() {} },
    wm: { getEnumerator: () => [fakeWindow], getMostRecentBrowserWindow: () => fakeWindow },
    catMan: { addCategoryEntry() {}, deleteCategoryEntry() {} },
    ppmm: { sharedData: { set() {}, flush() {} } },
    prefs: { getIntPref: (_k, d) => d },
    io: { newURI: spec => ({ spec }) },
    scriptSecurityManager: {
      createNullPrincipal: attrs => ({ originAttributes: attrs }),
      createContentPrincipal: (uri, attrs) => ({ URI: uri, originAttributes: attrs }),
    },
    console: { logStringMessage() {} },
  };
  globalThis.__MOCKS__ = {
    BrandCatalog: {
      init: async () => {},
      listBrands: async () => Array.from(brands.values()),
      getCachedBrand: u => brands.get(u) ?? null,
      getCachedBrands: () => Array.from(brands.values()),
      getCachedBrandByContextId: uci => Array.from(brands.values()).find(b => b.userContextId === uci) ?? null,
      isDeletionPendingCached: () => false,
      registerStatusProvider: () => () => {},
      subscribe: () => () => {},
      notifyListeners() {},
    },
    BrandAgentFileBroker: { init: async () => {}, shutdown: async () => {}, setLeaseValidator() {}, cancelChooserGrants() {}, cleanupSession: async () => {} },
    BrandTunnelManager: { getTunnelStatus: () => "connected" },
    ensureBrandRoots: async u => ({ uploadRoot: `/tmp/roots/${u}/upload`, downloadRoot: `/tmp/roots/${u}/download` }),
    ensureBrandDownloadRoot: async u => `/tmp/roots/${u}/download`,
    resolveBrandDownloadRoot: u => `/tmp/roots/${u}/download`,
    resolveBrandUploadRoot: u => `/tmp/roots/${u}/upload`,
  };

  const dataUrl = `data:text/javascript;base64,${Buffer.from(code, "utf8").toString("base64")}`;
  const mod = await import(dataUrl);
  await mod.BrandAgentManager.init();
  return { manager: mod.BrandAgentManager, openTabs, authIdentities };
}

test("Wave 3 (#2, #25): click dialog racing returns <200ms, handle_dialog unwinds, dialog_policy & beforeunload override work", async () => {
  const { manager } = await loadWave3ManagerHarness();
  try {
    // 1. Default dialog_policy: "report" -> click that opens alert resolves immediately instead of hanging!
    const s = await manager.dispatch("session.start", { brand: "TestA" });
    const opened = await manager.dispatch("tab.open", { session_id: s.session_id, url: "about:blank" });
    const rec = manager._sessions.get(s.session_id).tabs.get(opened.tab_id);

    let alertPromptResolved = null;
    rec.tab._actor.performInput = async () => {
      // Simulate content process invoking PromptParent while inside click handler.
      const promptResult = await manager.handleIncomingPrompt(rec.browser.browsingContext, {
        promptType: "alert",
        text: "Saved!",
      });
      alertPromptResolved = promptResult;
      return { outcome: "done" };
    };

    const start = Date.now();
    const clicked = await manager.dispatch("input.click", { session_id: s.session_id, tab_id: opened.tab_id, x: 10, y: 10 });
    assert.ok(Date.now() - start < 200, "click hung instead of racing dialog_opened");
    assert.equal(clicked.outcome, "dialog_opened");
    assert.equal(clicked.dialog.type, "alert");
    assert.equal(clicked.dialog.message, "Saved!");

    // dialog.handle resolves the alert and unwinds suspendedAction cleanly!
    const handled = await manager.dispatch("dialog.handle", {
      session_id: s.session_id,
      tab_id: opened.tab_id,
      accept: true,
    });
    assert.equal(handled.ok, true);
    assert.equal(alertPromptResolved?.ok, true);
    assert.equal(rec.suspendedAction, null);

    // Next click works immediately on the unlocked queue.
    rec.tab._actor.performInput = async () => ({ outcome: "done" });
    const nextClick = await manager.dispatch("input.click", { session_id: s.session_id, tab_id: opened.tab_id, x: 20, y: 20 });
    assert.equal(nextClick.outcome, "done");

    // 2. beforeunload default ("report") vs per-call beforeunload: "accept" (#25).
    rec.browser._onLoadUri = spec => {
      queueMicrotask(async () => {
        const allow = await manager.handleBeforeUnload(rec.browser.browsingContext);
        if (allow) {
          rec.browser._emitLocation(spec);
          rec.browser._emitLoadStop(spec, 0, "Next Page");
        }
      });
    };
    const navBlocked = await manager.dispatch("tab.navigate", {
      session_id: s.session_id,
      tab_id: opened.tab_id,
      url: "https://example.com/next",
    });
    assert.equal(navBlocked.outcome, "dialog_opened");
    assert.equal(navBlocked.dialog.type, "beforeunload");
    await manager.dispatch("dialog.handle", { session_id: s.session_id, tab_id: opened.tab_id, accept: false });

    const navAccepted = await manager.dispatch("tab.navigate", {
      session_id: s.session_id,
      tab_id: opened.tab_id,
      url: "https://example.com/next",
      beforeunload: "accept",
    });
    assert.equal(navAccepted.outcome, "loaded");
    assert.equal(navAccepted.url, "https://example.com/next");
    assert.equal(navAccepted.dialog_auto_handled.type, "beforeunload");
    assert.equal(navAccepted.dialog_auto_handled.action, "accept");

    // 3. Session dialog_policy auto-accept alert & auto-dismiss confirm.
    const s2 = await manager.dispatch("session.start", {
      brand: "TestA",
      dialog_policy: { alert: "accept", confirm: "dismiss" },
    });
    const t2 = await manager.dispatch("tab.open", { session_id: s2.session_id, url: "about:blank" });
    const rec2 = manager._sessions.get(s2.session_id).tabs.get(t2.tab_id);
    let confirmRes = null;
    rec2.tab._actor.performInput = async () => {
      confirmRes = await manager.handleIncomingPrompt(rec2.browser.browsingContext, {
        promptType: "confirm",
        text: "Delete item?",
      });
      return { outcome: "done" };
    };
    const c2 = await manager.dispatch("input.click", { session_id: s2.session_id, tab_id: t2.tab_id, x: 5, y: 5 });
    assert.equal(c2.outcome, "done");
    assert.equal(confirmRes.ok, false);
    assert.equal(c2.dialog_auto_handled.type, "confirm");
    assert.equal(c2.dialog_auto_handled.action, "dismiss");
  } finally {
    await manager.shutdown();
  }
});

test("Wave 3 (#5, #3, #43, #31, #46): load waits, HTTP status/redirects/blocks/net_error, raw fetch, network & console logs", async () => {
  const { manager } = await loadWave3ManagerHarness();
  try {
    const s = await manager.dispatch("session.start", { brand: "TestA" });
    const t = await manager.dispatch("tab.open", { session_id: s.session_id, url: "about:blank" });
    const rec = manager._sessions.get(s.session_id).tabs.get(t.tab_id);

    // 1. Navigate with redirect + 404 status.
    rec.browser._onLoadUri = spec => {
      queueMicrotask(() => {
        const ch1 = {
          channelId: 101,
          URI: { spec },
          requestMethod: "GET",
          loadInfo: { externalContentPolicyType: 6, targetBrowsingContext: rec.browser.browsingContext },
          cancel() {},
        };
        const ch2 = {
          channelId: 102,
          URI: { spec: "https://httpbin.org/status/404" },
          requestMethod: "GET",
          responseStatus: 404,
          contentType: "text/plain",
          contentLength: 0,
          status: 0,
          loadInfo: { externalContentPolicyType: 6, targetBrowsingContext: rec.browser.browsingContext },
          cancel() {},
        };
        manager.observe(ch1, "http-on-modify-request", null);
        manager.asyncOnChannelRedirect(ch1, ch2, 0, { onRedirectVerifyCallback() {} });
        manager.observe(ch2, "http-on-modify-request", null);
        manager.observe(ch2, "http-on-examine-response", null);
        manager.observe(ch2, "http-on-stop-request", null);
        rec.browser._emitLocation(ch2.URI.spec);
        rec.browser._emitLoadStop(ch2.URI.spec, 0, "404 Not Found");
      });
    };
    const nav404 = await manager.dispatch("tab.navigate", {
      session_id: s.session_id,
      tab_id: t.tab_id,
      url: "https://httpbin.org/redirect-to",
    });
    assert.equal(nav404.outcome, "loaded");
    assert.equal(nav404.http_status, 404);
    assert.deepEqual(nav404.redirects, ["https://httpbin.org/status/404"]);
    assert.equal(nav404.url, "https://httpbin.org/status/404");

    // 2. Redirect to disallowed origin returns outcome:"blocked" with URL + reason + stage.
    rec.browser._onLoadUri = spec => {
      queueMicrotask(() => {
        const ch1 = {
          channelId: 103,
          URI: { spec },
          requestMethod: "GET",
          loadInfo: { externalContentPolicyType: 6, targetBrowsingContext: rec.browser.browsingContext },
          cancel() {},
        };
        const chEvil = {
          channelId: 104,
          URI: { spec: "https://evil.org/phish" },
          loadInfo: { externalContentPolicyType: 6, targetBrowsingContext: rec.browser.browsingContext },
          cancel() {},
        };
        manager.observe(ch1, "http-on-modify-request", null);
        let verifyRes = null;
        manager.asyncOnChannelRedirect(ch1, chEvil, 0, { onRedirectVerifyCallback(r) { verifyRes = r; } });
        assert.equal(verifyRes, globalThis.Cr.NS_ERROR_ABORT);
      });
    };
    const navBlocked = await manager.dispatch("tab.navigate", {
      session_id: s.session_id,
      tab_id: t.tab_id,
      url: "https://httpbin.org/redirect-to?url=https://evil.org/phish",
    });
    assert.equal(navBlocked.outcome, "blocked");
    assert.equal(navBlocked.blocked.url, "https://evil.org/phish");
    assert.equal(navBlocked.blocked.reason, "origin_not_allowed");
    assert.equal(navBlocked.blocked.stage, "redirect");

    // 3. Network error (NS_ERROR_UNKNOWN_HOST).
    rec.browser._onLoadUri = () => {
      queueMicrotask(() => {
        rec.browser._emitLoadStop("about:neterror", 0x804b001e, "Server Not Found");
      });
    };
    const navErr = await manager.dispatch("tab.navigate", {
      session_id: s.session_id,
      tab_id: t.tab_id,
      url: "https://example.com/nx",
    });
    assert.equal(navErr.outcome, "error");
    assert.equal(navErr.net_error, "NS_ERROR_UNKNOWN_HOST");

    // 4. page.fetch raw mode (#3) & blocked attribution (#43).
    const rawJson = await manager.dispatch("page.fetch", {
      session_id: s.session_id,
      tab_id: t.tab_id,
      url: "https://httpbin.org/json",
      format: "raw",
    });
    assert.equal(rawJson.outcome, "done");
    assert.equal(rawJson.content_type, "application/json");
    assert.deepEqual(rawJson.json, { ok: true });

    const fetchBlocked = await manager.dispatch("page.fetch", {
      session_id: s.session_id,
      tab_id: t.tab_id,
      url: "https://evil.org/api",
    });
    assert.equal(fetchBlocked.outcome, "blocked");
    assert.equal(fetchBlocked.url, "https://evil.org/api");
    assert.equal(fetchBlocked.reason, "origin_not_allowed");

    // 5. network.log / network.capture / network.body (#31) & console.log (#46).
    const cap = await manager.dispatch("network.capture", {
      session_id: s.session_id,
      tab_id: t.tab_id,
      url_glob: "*/api/*",
    });
    assert.deepEqual(cap.rules, ["*/api/*"]);
    const apiEntry = rec.network.recordRequestStart({ key: "api1", method: "POST", url: "https://httpbin.org/api/post", type: "fetch" });
    rec.network.recordResponse({ key: "api1", status: 200, mime: "application/json" });
    rec.network.recordResponseBody(apiEntry.id, '{"echo":"ok","password":"hidden"}', { mime: "application/json" });
    rec.network.recordFinished({ key: "api1", status: 200 });

    const netLog = await manager.dispatch("network.log", {
      session_id: s.session_id,
      tab_id: t.tab_id,
      filter: { method: "POST", url_glob: "*/api/*" },
    });
    assert.equal(netLog.entries.length, 1);
    assert.equal(netLog.entries[0].status, 200);

    const netBody = await manager.dispatch("network.body", {
      session_id: s.session_id,
      tab_id: t.tab_id,
      id: apiEntry.id,
    });
    assert.equal(netBody.body.includes("hidden"), false);
    assert.equal(netBody.body.includes("[REDACTED]"), true);

    manager.noteConsoleEvent(rec.browser.browsingContext, { level: "warn", text: "Deprecation notice" });
    manager.noteConsoleEvent(rec.browser.browsingContext, { level: "error", text: "ReferenceError: boom" });
    const conLog = await manager.dispatch("console.log", {
      session_id: s.session_id,
      tab_id: t.tab_id,
      levels: ["error"],
    });
    assert.equal(conLog.entries.length, 1);
    assert.equal(conLog.entries[0].text, "ReferenceError: boom");
  } finally {
    await manager.shutdown();
  }
});

test("Wave 3 (#26, #15): WebAuthn/permission/HTTP auth prompts + fill_http_auth + any_of wait_for", async () => {
  const { manager, authIdentities } = await loadWave3ManagerHarness();
  try {
    const s = await manager.dispatch("session.start", { brand: "TestA" });
    const t = await manager.dispatch("tab.open", { session_id: s.session_id, url: "about:blank" });
    const rec = manager._sessions.get(s.session_id).tabs.get(t.tab_id);
    rec.browser.currentURI = { spec: "https://httpbin.org/basic-auth/u/p" };

    // 1. Permission prompt honors brand policy (geolocation=allow, notifications=deny -> prompt_blocked).
    assert.equal(manager.handlePermissionPrompt({
      browsingContext: rec.browser.browsingContext,
      permissionKey: "geo",
      principal: { originNoSuffix: "https://httpbin.org" },
    }), "allow");
    assert.equal(manager.handlePermissionPrompt({
      browsingContext: rec.browser.browsingContext,
      permissionKey: "desktop-notification",
      principal: { originNoSuffix: "https://httpbin.org" },
    }), "deny");
    assert.equal(manager.sessionStatus(s.session_id).blocked_prompts[0].type, "permission");
    assert.equal(manager.sessionStatus(s.session_id).blocked_prompts[0].detail, "notifications");

    // 2. WebAuthn interrupts in-flight wait_for with outcome:"prompt_blocked".
    const waiting = manager.dispatch("page.wait_for", {
      session_id: s.session_id,
      tab_id: t.tab_id,
      selector: "#never-appears",
      timeout_ms: 5000,
    });
    setTimeout(() => {
      manager.observe({ browsingContext: rec.browser.browsingContext }, "brandbrowser-agent-webauthn", "passkey");
    }, 20);
    const waitRes = await waiting;
    assert.equal(waitRes.outcome, "prompt_blocked");
    assert.equal(waitRes.prompt.type, "webauthn");

    // 3. HTTP 401 + brandbrowser-agent-auth + input.fill_http_auth seeds nsIHttpAuthManager and reloads to 200!
    const ch401 = {
      channelId: 201,
      URI: { spec: "https://httpbin.org/basic-auth/u/p" },
      requestMethod: "GET",
      responseStatus: 401,
      contentType: "text/plain",
      getResponseHeader: h => h.toLowerCase() === "www-authenticate" ? 'Basic realm="Fake Realm"' : "",
      loadInfo: { externalContentPolicyType: 6, targetBrowsingContext: rec.browser.browsingContext },
    };
    manager.observe(ch401, "http-on-examine-response", null);
    manager.observe({ browsingContext: rec.browser.browsingContext, proxy: false }, "brandbrowser-agent-auth", null);
    assert.ok(manager.sessionStatus(s.session_id).blocked_prompts.some(p => p.type === "http_auth"));

    rec.browser._onLoadUri = spec => {
      queueMicrotask(() => {
        const ch200 = {
          channelId: 202,
          URI: { spec },
          responseStatus: 200,
          contentType: "application/json",
          status: 0,
          loadInfo: { externalContentPolicyType: 6, targetBrowsingContext: rec.browser.browsingContext },
        };
        manager.observe(ch200, "http-on-examine-response", null);
        manager.observe(ch200, "http-on-stop-request", null);
        rec.browser._emitLoadStop(spec, 0, "Authenticated");
      });
    };
    const filledAuth = await manager.dispatch("input.fill_http_auth", {
      session_id: s.session_id,
      tab_id: t.tab_id,
      username: "u",
      password: "p",
    });
    assert.equal(filledAuth.ok, true);
    assert.equal(filledAuth.outcome, "done");
    assert.equal(filledAuth.http_status, 200);
    assert.equal(authIdentities.length, 1);
    assert.equal(authIdentities[0].realm, "Fake Realm");
    assert.equal(authIdentities[0].uci, 10);

    // 4. any_of wait_for matches selector (minting ref without prior snapshot), url glob, and network_idle_ms!
    let polls = 0;
    rec.tab._actor.matchSelector = async ({ selector }) => {
      polls++;
      if (selector === 'role=button[name="Continue"]' && polls >= 2) {
        return { outcome: "ready", matched: true, ref: "@f0e7", url: rec.browser.currentURI.spec, title: "OK" };
      }
      return { outcome: "ready", matched: false, url: rec.browser.currentURI.spec, title: "OK" };
    };
    const anyRes = await manager.dispatch("page.wait_for", {
      session_id: s.session_id,
      tab_id: t.tab_id,
      timeout_ms: 2000,
      any_of: [
        { url: "https://never.example/*" },
        { selector: 'role=button[name="Continue"]', state: "visible" },
      ],
    });
    assert.equal(anyRes.outcome, "matched");
    assert.equal(anyRes.matched_index, 1);
    assert.equal(anyRes.ref, "@f0e7");

    // network_idle_ms resolves once in-flight request completes and idle window elapses.
    rec.network.recordRequestStart({ key: "idle-req", url: "https://httpbin.org/delay", type: "fetch" });
    setTimeout(() => rec.network.recordFinished({ key: "idle-req", status: 200 }), 40);
    const idleWait = await manager.dispatch("page.wait_for", {
      session_id: s.session_id,
      tab_id: t.tab_id,
      network_idle_ms: 80,
      timeout_ms: 2000,
    });
    assert.equal(idleWait.outcome, "matched");
    assert.ok(idleWait.elapsed_ms >= 100);
  } finally {
    await manager.shutdown();
  }
});

test("Wave 3 (#2): BrandAgentChild click/drag always clears _heldMouseButtons in finally", () => {
  const synthSource = fs.readFileSync(
    path.join(REPO_ROOT, "overlay/browser/components/brandbrowser/actors/child/AgentInputSynthesizer.sys.mjs"),
    "utf8",
  );
  const finallyMatches = synthSource.match(/finally\s*\{\s*this\._heldMouseButtons\s*&=\s*~buttons;/gu) ?? [];
  assert.equal(finallyMatches.length, 2, "both click() and drag() must release _heldMouseButtons in finally");
});

test("Wave 3 review regressions: truncated JSON redaction, inFlight eviction, about:blank filter, download wait, scheme block, auth scoping", async () => {
  // 1. Truncated JSON still redacts secrets via regex fallback.
  const partialJson = '{"user":"alice","password":"SuperSecretValue","api_key":"sk-trunc';
  const scrubbed = redactBodySecrets(partialJson, "application/json");
  assert.equal(scrubbed.includes("SuperSecretValue"), false);
  assert.equal(scrubbed.includes("sk-trunc"), false);
  assert.ok(scrubbed.includes('"[REDACTED]"'));

  // 2. Evicting an entry from TabNetworkRing removes it from _inFlight so networkidle cannot hang.
  const smallNet = new TabNetworkRing({ maxEntries: 10 });
  smallNet.recordRequestStart({ key: "stale-sse", url: "https://example.com/events", type: "xhr", now: 100 });
  assert.equal(smallNet.inFlightCount, 1);
  for (let i = 0; i < 12; i++) {
    smallNet.recordRequestStart({ key: `r${i}`, url: `https://example.com/${i}`, type: "fetch", now: 200 + i });
    smallNet.recordFinished({ key: `r${i}`, status: 200, now: 201 + i });
  }
  assert.equal(smallNet.inFlightCount, 0);

  // 3. TabNavigationTracker ignores initial about:blank events when navigating to an HTTP(S) URL.
  const nav = new TabNavigationTracker({ requestedUrl: "https://example.com/app", waitUntil: "load" });
  nav.noteCommit("about:blank");
  nav.noteDomContentLoaded("about:blank", "");
  nav.noteLoad("about:blank", "");
  assert.equal(nav.committed, false);
  assert.equal(nav.loaded, false);
  nav.noteDomContentLoaded("https://example.com/app", "App");
  assert.equal(nav.domContentLoaded, true);
  assert.equal(nav.loaded, false);

  const { manager } = await loadWave3ManagerHarness();
  try {
    const s = await manager.dispatch("session.start", { brand: "TestA" });
    const t = await manager.dispatch("tab.open", { session_id: s.session_id, url: "about:blank" });
    const rec = manager._sessions.get(s.session_id).tabs.get(t.tab_id);
    const session = manager._sessions.get(s.session_id);

    // 4. Subresource 401 does not populate pendingAuthChallenge.
    manager.observe({
      channelId: 301,
      URI: { spec: "https://thirdparty.example/pixel.png" },
      responseStatus: 401,
      contentType: "image/png",
      loadInfo: { externalContentPolicyType: 34, targetBrowsingContext: rec.browser.browsingContext },
    }, "http-on-examine-response", null);
    assert.equal(rec.pendingAuthChallenge, null);

    // 5. PromptParent auth observer does not duplicate handleIncomingAuth blocked_prompts entry.
    const beforePrompts = session.blockedPrompts.length;
    manager.observe(rec.browser.browsingContext, "brandbrowser-agent-auth", "promptUserAndPass");
    const authPromise = manager.handleIncomingAuth(rec.browser.browsingContext, { promptType: "promptUserAndPass" });
    assert.equal(session.blockedPrompts.length, beforePrompts + 1);
    const resolvedAuth = await manager.dispatch("input.fill_http_auth", {
      session_id: s.session_id,
      tab_id: t.tab_id,
      cancel: true,
    });
    assert.equal(resolvedAuth.outcome, "cancelled");
    assert.equal((await authPromise).ok, false);

    // 6. wait_for({ download: true }) matches SessionEventRing download_completed event.
    const dlWait = manager.dispatch("page.wait_for", {
      session_id: s.session_id,
      tab_id: t.tab_id,
      any_of: [{ download: true }],
      timeout_ms: 2000,
    });
    setTimeout(() => {
      session.events.emit("download_completed", { tab_id: t.tab_id, filename: "report.csv" });
    }, 20);
    const dlRes = await dlWait;
    assert.equal(dlRes.outcome, "matched");
    assert.equal(dlRes.download.filename, "report.csv");

    // 7. Already-pending dialog before wait_for starts immediately returns dialog_opened.
    const pendingDialog = manager.handleIncomingPrompt(rec.browser.browsingContext, {
      promptType: "alert",
      text: "Already open",
    });
    const waitWithOpenDialog = await manager.dispatch("page.wait_for", {
      session_id: s.session_id,
      tab_id: t.tab_id,
      selector: "#never",
      timeout_ms: 2000,
    });
    assert.equal(waitWithOpenDialog.outcome, "dialog_opened");
    assert.equal(waitWithOpenDialog.dialog.message, "Already open");
    await manager.dispatch("dialog.handle", { session_id: s.session_id, tab_id: t.tab_id, accept: true });
    await pendingDialog;

    // 8. Non-HTTP scheme redirect reports reason:"scheme".
    rec.browser._onLoadUri = spec => {
      queueMicrotask(() => {
        const ch1 = {
          channelId: 305,
          URI: { spec },
          requestMethod: "GET",
          loadInfo: { externalContentPolicyType: 6, targetBrowsingContext: rec.browser.browsingContext },
          cancel() {},
        };
        const chFile = {
          channelId: 306,
          URI: { spec: "file:///etc/passwd" },
          loadInfo: { externalContentPolicyType: 6, targetBrowsingContext: rec.browser.browsingContext },
          cancel() {},
        };
        manager.observe(ch1, "http-on-modify-request", null);
        manager.asyncOnChannelRedirect(ch1, chFile, 0, { onRedirectVerifyCallback() {} });
      });
    };
    const fileNav = await manager.dispatch("tab.navigate", {
      session_id: s.session_id,
      tab_id: t.tab_id,
      url: "https://example.com/redir-file",
    });
    assert.equal(fileNav.outcome, "blocked");
    assert.equal(fileNav.blocked.reason, "scheme");

    // 9. e10s noteDomContentLoaded resolves wait_until:"domcontentloaded".
    rec.browser._onLoadUri = spec => {
      queueMicrotask(() => {
        manager.noteDomContentLoaded(rec.browser.browsingContext, { url: spec, title: "DCL Ready" });
      });
    };
    const dclNav = await manager.dispatch("tab.navigate", {
      session_id: s.session_id,
      tab_id: t.tab_id,
      url: "https://example.com/dcl",
      wait_until: "domcontentloaded",
    });
    assert.equal(dclNav.outcome, "loaded");
    assert.equal(dclNav.title, "DCL Ready");
  } finally {
    await manager.shutdown();
  }
});
