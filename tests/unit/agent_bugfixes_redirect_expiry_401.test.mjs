import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createGeckoModuleLoader } from "./_helpers/load_gecko_module.mjs";
import {
  TabNavigationTracker, isNonFatalNavigationError, nsResultName,
} from "../../overlay/browser/components/brandbrowser/core/BrandAgentObservers.mjs";

const ROOT = "overlay/browser/components/brandbrowser";
const ORIGIN = "https://example.test";
const START = ORIGIN + "/start";
const REDIRECTED = 0x804b0003;
const STOP_NETWORK = 0x40000 | 0x10;
const TOP = { isTopLevel: true };

function gecko(globals = {}) {
  return createGeckoModuleLoader({
    mocks: {
      "resource:///modules/brandbrowser/BrandCatalog.sys.mjs": {
        BrandCatalog: { getCachedBrand: () => ({ agentAllowed: true }) },
      },
      "resource:///modules/brandbrowser/BrandTunnelManager.sys.mjs": { BrandTunnelManager: {} },
      "resource:///modules/brandbrowser/BrandAgentFileBroker.sys.mjs": { BrandAgentFileBroker: {} },
      "resource:///modules/brandbrowser/BrandFileGuard.sys.mjs": {},
      "resource:///modules/brandbrowser/BrandAgentAudit.sys.mjs": { BrandAgentAudit: {} },
    },
    globals: {
      ChromeUtils: { generateQI: () => () => {} },
      Ci: {},
      Cc: { "@mozilla.org/binaryinputstream;1": { createInstance: () => ({ setInputStream() {} }) } },
      Services: { io: { newURI: spec => ({ spec }) }, tm: {}, ppmm: { sharedData: { set() {}, flush() {} } } },
      ...globals,
    },
  });
}

const loader = gecko();
const { BrandAgentSessionService } = loader.load(ROOT + "/agent/BrandAgentSessionService.sys.mjs");
const { BrandAgentNavigationAndWait } = loader.load(ROOT + "/agent/BrandAgentNavigationAndWait.sys.mjs");
const { BrandAgentNetworkObserver } = loader.load(ROOT + "/agent/BrandAgentNetworkObserver.sys.mjs");

function navigation({ open = false } = {}) {
  const { registry, tabController, policyEnforcer, dialogsAndAuth } = new BrandAgentSessionService();
  const session = registry.registerSession({
    id: "s", status: "active", expiresAt: Date.now() + 60000, allowedOrigins: [ORIGIN],
  });
  const network = new BrandAgentNetworkObserver({ registry, policyEnforcer });
  const nav = new BrandAgentNavigationAndWait({ registry, tabController, policyEnforcer, dialogsAndAuth });
  const bc = { id: 1, agentJobOwnerId: session.jobOwnerId };
  const browser = {
    browsingContext: bc,
    currentURI: { spec: open ? "about:blank" : ORIGIN + "/previous" },
    addProgressListener(listener) { this.listener = listener; },
    loadURI(uri) { this.request = uri.spec; },
  };
  const tab = { linkedBrowser: browser };
  const options = { url: START, timeout_ms: 1000 };
  let result;
  if (open) {
    tabController._browserWindow = () => ({ gBrowser: { addTab: () => tab } });
    result = tabController.openTab(session, options);
  } else {
    const record = tabController.createTabRecord(session, { browser, tab });
    result = nav.navigateTab(session, { ...options, tab_id: record.id });
  }
  assert.equal(browser.request, START);
  const [record] = session.tabs.values();
  const tracker = record.activeNavigation;
  let channelId = 0;
  const channel = (url, responseStatus, status = 0) => ({
    channelId: ++channelId, URI: { spec: url }, responseStatus, status, decodedBodySize: 0,
    loadInfo: { targetBrowsingContext: bc, externalContentPolicyType: 6 },
  });
  const progressStop = request => browser.listener.onStateChange(TOP, request, STOP_NETWORK, request.status);
  const commit = url => {
    browser.currentURI = { spec: url };
    browser.listener.onLocationChange(TOP, null, browser.currentURI);
    browser.listener.onStateChange(TOP, null, STOP_NETWORK, 0);
  };
  const commitErrorPage = url => {
    browser.currentURI = { spec: url };
    browser.listener.onLocationChange(TOP, null, browser.currentURI, 0x2);
  };
  return {
    record, tracker, network, channel, progressStop, commit, commitErrorPage, result, policyEnforcer,
    navigate: url => nav.navigateTab(session, { ...options, url, tab_id: record.id }),
    prompt: () => dialogsAndAuth.handleBlockedPromptObserver("brandbrowser-agent-auth", { browsingContext: bc }),
  };
}

test("channel transitions are non-fatal and about:blank cannot replace the pending URL", () => {
  for (const [status, name] of [
    [0x804b0002, "NS_BINDING_ABORTED"], [0x80004004, "NS_ERROR_ABORT"],
    [REDIRECTED, "NS_BINDING_REDIRECTED"], [0x804b0004, "NS_BINDING_RETARGETED"],
    [0x804b0011, "NS_ERROR_NO_CONTENT"],
  ]) {
    assert.equal(nsResultName(status | 0), name);
    assert.equal(isNonFatalNavigationError(name, null), true);
  }
  assert.equal(isNonFatalNavigationError("NS_ERROR_FAILURE", 404), true);
  assert.equal(isNonFatalNavigationError("NS_ERROR_FAILURE", 200), false);
  const tracker = new TabNavigationTracker({ requestedUrl: START });
  const result = () => tracker.buildResult({ fallbackUrl: "about:blank" });
  assert.equal(result().url, START);
  tracker.noteRedirect(ORIGIN + "/next");
  assert.equal(result().url, ORIGIN + "/next");
});

test("response errors require an HTTP error status and honor Gecko result codes", () => {
  const Cr = { NS_ERROR_NET_ERROR_RESPONSE: 0x804b0123, NS_ERROR_NET_EMPTY_RESPONSE: 0x804b0124 };
  const runtime = gecko({ Cr }).load(ROOT + "/core/BrandAgentObservers.mjs");
  for (const [code, name] of [
    [0x804b0023, "NS_ERROR_NET_ERROR_RESPONSE"],
    [0x804b0024, "NS_ERROR_NET_EMPTY_RESPONSE"],
  ]) {
    assert.equal(nsResultName(code | 0), name);
    assert.equal(runtime.nsResultName(Cr[name] | 0), name);
    for (const status of [null, 0, 200, 399, 400, 404, 500]) {
      assert.equal(isNonFatalNavigationError(name, status), status >= 400);
    }
  }
});

for (const codes of [[301], [302], [303], [307], [308], [301, 302, 307, 308]]) {
  test("navigation waits for the final response after " + codes.join(", "), async () => {
    const h = navigation();
    const redirects = [];
    let url = START;
    for (const code of codes) {
      const old = h.channel(url, code, REDIRECTED);
      h.network.onHttpModifyRequest(old);
      h.network.onHttpExamineResponse(old);
      url += "/next";
      redirects.push(url);
      h.policyEnforcer.asyncOnChannelRedirect(old, h.channel(url, 0), 0, {});
      h.network.onHttpStopRequest(old);
      h.progressStop(old);
      assert.equal(h.record.activeNavigation, h.tracker);
      assert.equal(h.tracker.netError, null);
    }
    const final = h.channel(url, 200);
    h.network.onHttpModifyRequest(final);
    h.network.onHttpExamineResponse(final);
    h.network.onHttpStopRequest(final);
    h.commit(url);
    const result = await h.result;
    assert.equal(result.outcome, "loaded");
    assert.equal(result.url, url);
    assert.deepEqual([...result.redirects], redirects);
    assert.equal(result.http_status, 200);
    assert.equal(result.net_error, null);
    assert.ok(h.record.network.query().entries.every(entry => entry.net_error === undefined));
  });
}

for (const [status, code] of [[404, 0x804b0024], [500, 0x804b0023]]) {
  test("empty HTTP " + status + " waits for the error document to commit", async () => {
    const h = navigation({ open: status === 404 });
    const request = h.channel(START, status, code);
    h.network.onHttpModifyRequest(request);
    if (status === 500) {
      h.network.onHttpExamineResponse(request);
      Object.defineProperty(request, "responseStatus", { get() { throw new Error("status unavailable"); } });
    }
    h.progressStop(request);
    h.network.onHttpStopRequest(request);
    assert.equal(h.record.activeNavigation, h.tracker);
    assert.equal(h.tracker.committed, false);
    assert.equal(h.record.network.query().entries[0].net_error, undefined);
    h.commitErrorPage(START);
    const result = await h.result;
    assert.equal(result.outcome, "loaded");
    assert.equal(result.url, START);
    assert.equal(result.http_status, status);
    assert.equal(result.net_error, null);
  });
}

test("a redirected channel without a redirect callback is still clean in network.log", async () => {
  const h = navigation();
  const request = h.channel(START, 302, REDIRECTED);
  h.network.onHttpModifyRequest(request);
  h.network.onHttpStopRequest(request);
  assert.equal(h.record.network.query().entries[0].net_error, undefined);
  h.commit(ORIGIN + "/next");
  assert.equal((await h.result).outcome, "loaded");
});

test("real transport errors survive both stop paths, including after HTTP headers", async () => {
  for (const [code, name] of [
    [0x804b000d, "NS_ERROR_CONNECTION_REFUSED"], [0x804b001e, "NS_ERROR_UNKNOWN_HOST"],
    [0x804b0014, "NS_ERROR_NET_RESET"], [0x804b001f, "NS_ERROR_REDIRECT_LOOP"],
    [0x804b0023, "NS_ERROR_NET_ERROR_RESPONSE"], [0x804b0024, "NS_ERROR_NET_EMPTY_RESPONSE"],
    [0x805a1ff3, "SEC_ERROR_UNKNOWN_ISSUER"], [0x805a2ff4, "SSL_ERROR_BAD_CERT_DOMAIN"],
  ]) {
    for (const progressOnly of [true, false]) {
      const h = navigation();
      const request = h.channel(START, name === "NS_ERROR_NET_RESET" ? 500 : 0, code);
      h.network.onHttpModifyRequest(request);
      h.network.onHttpExamineResponse(request);
      if (progressOnly) {
        h.progressStop(request);
      } else {
        h.network.onHttpStopRequest(request);
        assert.equal(h.record.network.query().entries[0].net_error, name);
      }
      const result = await h.result;
      assert.equal(result.outcome, "error");
      assert.equal(result.net_error, name);
    }
  }
});

for (const open of [true, false]) {
  test((open ? "tab.open" : "tab.navigate") + " reports the blocked redirect target after stop", async () => {
    const h = navigation({ open });
    const old = h.channel(START, 302, REDIRECTED);
    const target = "https://outside.test/";
    h.network.onHttpModifyRequest(old);
    h.policyEnforcer.asyncOnChannelRedirect(old, h.channel(target, 0), 0, {});
    h.network.onHttpStopRequest(old);
    h.progressStop(old);
    const result = await h.result;
    assert.equal(result.outcome, "blocked");
    assert.equal(result.blocked_reason, "origin_not_allowed");
    assert.equal(result.blocked_stage, "redirect");
    assert.equal(result.url, target);
    assert.equal(result.net_error, null);
  });

  test((open ? "tab.open" : "tab.navigate") + " reports the 401 URL before commit", async () => {
    const h = navigation({ open });
    h.record.browser.contentTitle = "Previous document";
    const url = open ? START : ORIGIN + "/protected";
    const request = h.channel(url, 401);
    h.network.onHttpModifyRequest(request);
    h.network.onHttpExamineResponse(request);
    h.prompt();
    const result = await h.result;
    assert.equal(result.outcome, "prompt_blocked");
    assert.equal(result.prompt.type, "http_auth");
    assert.equal(result.http_status, 401);
    assert.equal(result.url, url);
    assert.equal(result.title, "");
  });
}

test("the next navigation ignores the previous 401 channel and clears its challenge", async () => {
  const h = navigation();
  const request = h.channel(START, 401);
  h.network.onHttpExamineResponse(request);
  h.prompt();
  assert.equal((await h.result).outcome, "prompt_blocked");
  const { channelKey } = h.record.pendingAuthChallenge;
  const next = ORIGIN + "/next";
  const result = h.navigate(next);
  assert.equal(h.record.activeNavigation.staleChannelKeys.has(channelKey), true);
  assert.equal(h.record.pendingAuthChallenge, null);
  h.progressStop(request);
  h.prompt();
  assert.equal((await result).url, next);
});

test("blocked prompt URL precedence covers early signals and redirects", async () => {
  for (const open of [true, false]) {
    const early = navigation({ open });
    early.prompt();
    assert.equal((await early.result).url, START);
    assert.equal(early.record.pendingAuthChallenge, null);
    for (const url of [undefined, ORIGIN + "/payload"]) {
      const h = navigation({ open });
      h.tracker.noteRedirect(ORIGIN + "/login");
      if (url) h.record.pendingAuthChallenge = { url: ORIGIN + "/challenge" };
      for (const notify of h.record.promptBlockedWaiters) notify({ type: "http_auth", url });
      assert.equal((await h.result).url, url || ORIGIN + "/login");
    }
  }
});

const expired = { agentCode: "session_expired", rpcCode: -32001 };
const missing = { agentCode: "session_not_found" };
const digest = token => createHash("sha256").update(token).digest("hex");

function connection(t, modules) {
  const { BrandAgentServer: server } = modules.load(ROOT + "/BrandAgentServer.sys.mjs");
  server._listening = {};
  server._enabled = () => true;
  server.authToken = "bootstrap";
  server._lastAclReloadMs = Date.now();
  const stream = { QueryInterface() { return this; }, asyncWait() {}, close() {} };
  server.onSocketAccepted(server._listening, {
    openInputStream: () => stream, openOutputStream: () => stream, close() {},
  });
  const [client] = server._clients;
  t.after(() => client.close());
  return client;
}

test("auth and per-call tokens report expiry even before timer teardown", async t => {
  const modules = gecko();
  const { BrandAgentManager: manager } = modules.load(ROOT + "/BrandAgentManager.sys.mjs");
  const client = connection(t, modules);
  const token = "timed-out-token";
  const session = { id: "timeout", token, status: "active", jobOwnerId: 1, expiresAt: Date.now(), tabs: new Map() };
  manager._sessions.set(session.id, session);
  manager._jobOwnerIds.set(session.jobOwnerId, session);
  await assert.rejects(client._dispatchAuthenticated({ method: "auth", params: { token } }), expired);
  assert.equal(client.authenticated, false);
  assert.equal(manager.isExpiredSessionId(session.id), true);
  assert.equal(manager.isExpiredSessionToken(token), true);
  assert.equal(session.token, null);
  await manager.expireSession(session.id);
  assert.equal(manager._sessions.has(session.id), false);
  assert.throws(() => client._authenticate({ token }), expired);
  assert.throws(() => client._authenticate({ token: "unknown" }), { agentCode: "invalid_token" });
  client._authenticate({ token: "bootstrap" });
  const status = (session_token, session_id = session.id) => client._dispatchAuthenticated({
    method: "session.status", params: { session_id, session_token },
  });
  await assert.rejects(status(token), expired);
  await assert.rejects(status(token, "different"), { agentCode: "invalid_session_token" });
  await assert.rejects(status("unknown"), { agentCode: "invalid_session_token" });
});

test("expiry preserves session identity during drain and after removal for the matching token only", async () => {
  const service = new BrandAgentSessionService({ now: () => 100 });
  const { registry } = service;
  const token = "session-token";
  const session = registry.registerSession({ id: "expired", token, status: "active", expiresAt: 100 });
  const attach = session_token => service.attachSession({ session_id: session.id, session_token });
  assert.throws(() => service.requireSession(session.id), expired);
  assert.equal(session.status, "expired");
  assert.equal(session.stopReason, "expired");
  assert.equal(session.token, null);
  assert.equal(registry.isTerminalSession(session), true);
  assert.throws(() => service.requireSession(session.id), expired);
  await assert.rejects(attach(token), expired);
  await session.stopPromise;
  assert.equal(registry.getSession(session.id), null);
  assert.throws(() => registry.requireSession(session.id), expired);
  assert.throws(() => service.requireSession(session.id), expired);
  await assert.rejects(attach(token), expired);
  await assert.rejects(attach("other-token"), missing);
  registry.recordExpiredSession({ id: "different", token: "other-token" });
  await assert.rejects(attach("other-token"), missing);
  await assert.rejects(service.attachSession({ session_id: "unknown", session_token: token }), missing);
});

test("attach detects elapsed live and terminal sessions without disclosing expiry to wrong tokens", async () => {
  for (const state of [
    { status: "active", expiresAt: 100 },
    { status: "expired", expiresAt: 200 },
    { status: "stopped", stopReason: "expired", expiresAt: 200 },
  ]) {
    const service = new BrandAgentSessionService({ now: () => 100 });
    const session = service.registry.registerSession({ id: "s", token: "correct", ...state });
    const attach = session_token => service.attachSession({ session_id: "s", session_token });
    await assert.rejects(attach("incorrect"), missing);
    await assert.rejects(attach("correct"), expired);
    assert.throws(() => service.requireSession("s"), expired);
    await session.stopPromise;
  }
});

test("session.stop and force_stop leave tokens invalid and session IDs unknown", async t => {
  const modules = gecko();
  const { BrandAgentManager: manager } = modules.load(ROOT + "/BrandAgentManager.sys.mjs");
  const client = connection(t, modules);
  for (const id of ["stop", "force_stop"]) {
    const token = "token-" + id;
    const session = { id, token, jobOwnerId: 1, status: "active", expiresAt: Date.now() + 60000, tabs: new Map() };
    manager._sessions.set(id, session);
    manager._jobOwnerIds.set(1, session);
    assert.equal(manager.sessionForToken(token), session);
    if (id === "stop") {
      await manager.stopSession(id);
    } else {
      await manager.dispatch("session.force_stop", { target_session_id: id }, { authScope: "management" });
    }
    assert.equal(manager.isExpiredSessionToken(token), false);
    assert.equal(manager.isExpiredSessionId(id), false);
    assert.throws(() => client._authenticate({ token }), { agentCode: "invalid_token" });
    assert.throws(() => manager.sessionStatus(id), missing);
    await assert.rejects(manager.attachSession({ session_id: id, session_token: token }), missing);
  }
});

test("auth detects recovered sessions expiring after startup before any attach", async t => {
  let now = 100;
  const sessions = ["first", "second", "live"].map(id => ({
    id, tokenHash: digest("secret-" + id), brandUuid: "brand", expiresAt: id === "live" ? 200 : 101,
  }));
  const modules = gecko({
    Date: class extends Date { static now() { return now; } },
    PathUtils: { profileDir: "profile", join: (...parts) => parts.join("/") },
    IOUtils: { read: async () => new TextEncoder().encode(JSON.stringify({ sessions })) },
  });
  const { BrandAgentManager: manager } = modules.load(ROOT + "/BrandAgentManager.sys.mjs");
  const client = connection(t, modules);
  await manager._loadRecoveredSessions();
  assert.equal(manager._recoveredSessions.size, 3);
  now++;
  await assert.rejects(client._dispatchAuthenticated({ method: "auth", params: { token: "secret-first" } }), expired);
  assert.equal(client.authenticated, false);
  assert.deepEqual([...manager._recoveredSessions.keys()], ["live"]);
  assert.equal(manager.expiredTokenMatchesSession("second", "secret-second"), true);
});

test("recovery preserves expired hashes and detects an idle timeout before attach", async () => {
  let now = 100;
  const sessions = ["past", "pending"].map((id, i) => ({
    id, tokenHash: digest("secret-" + id), brandUuid: "brand", expiresAt: 100 + i,
  }));
  const modules = gecko({
    PathUtils: { profileDir: "profile", join: (...parts) => parts.join("/") },
    IOUtils: { read: async () => new TextEncoder().encode(JSON.stringify({ sessions })) },
  });
  const { BrandAgentSessionService: Service } = modules.load(ROOT + "/agent/BrandAgentSessionService.sys.mjs");
  const service = new Service({ now: () => now });
  await service.loadRecoveredSessions();
  assert.deepEqual([...service.registry.recoveredSessions.keys()], ["pending"]);
  assert.equal(service.registry.isExpiredSessionToken("secret-past"), true);
  now++;
  for (const id of ["past", "pending"]) {
    await assert.rejects(service.attachSession({ session_id: id, session_token: "secret-" + id }), expired);
    await assert.rejects(service.attachSession({ session_id: id, session_token: "other" }), missing);
    assert.throws(() => service.requireSession(id), expired);
  }
  assert.equal(service.registry.recoveredSessions.size, 0);
});

test("the digest and ID indexes retain at most 256 sessions for 24 hours", () => {
  let now = 1000;
  const { registry } = new BrandAgentSessionService({ now: () => now });
  for (let i = 0; i <= 256; i++) {
    registry.recordExpiredSession({ id: String(i), token: "secret-" + i });
  }
  assert.equal(registry.isExpiredSessionId("0"), false);
  assert.equal(registry.isExpiredSessionToken("secret-0"), false);
  assert.equal(registry._expiredById.size, 256);
  assert.equal(registry._expiredByTokenHash.size, 256);
  assert.equal(registry._expiredByTokenHash.get(digest("secret-1")), "1");
  assert.ok(!JSON.stringify([...registry._expiredById]).includes("secret-"));
  now += 86400000 - 1;
  assert.equal(registry.expiredTokenMatchesSession("1", "secret-1"), true);
  now++;
  assert.equal(registry.isExpiredSessionId("1"), false);
  assert.equal(registry.isExpiredSessionToken("secret-1"), false);
  assert.equal(registry.expiredTokenMatchesSession("1", "secret-1"), false);
});

test("system-triggered httpErrorPage and serverError neterror pages are permitted only for allowed origins", () => {
  const { isAllowedSystemErrorPage } = loader.load(ROOT + "/core/BrandAgentProtocol.mjs");
  const policy = { navigateAllow: [ORIGIN] };
  const sysInfo = { triggeringPrincipal: { isSystemPrincipal: true } };
  const pageInfo = { triggeringPrincipal: { isSystemPrincipal: false } };
  const ok404 = `about:neterror?e=httpErrorPage&u=${encodeURIComponent(ORIGIN + "/empty404")}&c=UTF-8`;
  const ok500 = `about:neterror?e=serverError&u=${encodeURIComponent(ORIGIN + "/empty500")}&c=UTF-8`;
  const badOrigin = `about:neterror?e=httpErrorPage&u=${encodeURIComponent("https://outside.test/404")}&c=UTF-8`;
  const badType = `about:neterror?e=dnsNotFound&u=${encodeURIComponent(ORIGIN + "/down")}&c=UTF-8`;
  const nonHttp = `about:neterror?e=httpErrorPage&u=${encodeURIComponent("about:blank")}&c=UTF-8`;
  assert.equal(isAllowedSystemErrorPage(ok404, policy, sysInfo), true);
  assert.equal(isAllowedSystemErrorPage(ok500, policy, sysInfo), true);
  assert.equal(isAllowedSystemErrorPage(ok404, policy, pageInfo), false);
  assert.equal(isAllowedSystemErrorPage(ok404, policy, null), false);
  assert.equal(isAllowedSystemErrorPage(badOrigin, policy, sysInfo), false);
  assert.equal(isAllowedSystemErrorPage(badType, policy, sysInfo), false);
  assert.equal(isAllowedSystemErrorPage(nonHttp, policy, sysInfo), false);
});
