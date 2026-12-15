import test from "node:test";
import assert from "node:assert/strict";
import { gzipSync, gunzipSync } from "node:zlib";
import { createGeckoModuleLoader } from "./_helpers/load_gecko_module.mjs";
import {
  TabNavigationTracker, TabNetworkRing,
} from "../../overlay/browser/components/brandbrowser/core/BrandAgentObservers.mjs";

const ROOT = "overlay/browser/components/brandbrowser";
const ORIGIN = "https://fixture.test";
const PAGE = ORIGIN + "/protected";
const BLANK = "about:blank";
const UNKNOWN = "application/x-unknown-content-type";

function gecko(globals = {}) {
  return createGeckoModuleLoader({
    mocks: {
      "resource:///modules/brandbrowser/BrandCatalog.sys.mjs": {
        BrandCatalog: { getCachedBrand: () => ({ agentAllowed: true }) },
      },
      "resource:///modules/brandbrowser/BrandTunnelManager.sys.mjs": { BrandTunnelManager: {} },
      "resource:///modules/brandbrowser/BrandAgentFileBroker.sys.mjs": { BrandAgentFileBroker: {} },
      "resource:///modules/brandbrowser/BrandFileGuard.sys.mjs": {},
    },
    globals: {
      Ci: {},
      Services: { io: { newURI: spec => ({ spec }) } },
      ...globals,
    },
  });
}

const modules = gecko();

function fixture({ initial = BLANK, open = false, loader = modules, timers = {} } = {}) {
  const { BrandAgentSessionService } = loader.load(ROOT + "/agent/BrandAgentSessionService.sys.mjs");
  const { BrandAgentNetworkObserver } = loader.load(ROOT + "/agent/BrandAgentNetworkObserver.sys.mjs");
  const { BrandAgentNavigationAndWait } = loader.load(ROOT + "/agent/BrandAgentNavigationAndWait.sys.mjs");
  const service = new BrandAgentSessionService(timers);
  const { registry, tabController, dialogsAndAuth, policyEnforcer } = service;
  const session = registry.registerSession({
    id: "s", status: "active", expiresAt: Date.now() + 60000,
    allowedOrigins: [ORIGIN], frameOrigins: [ORIGIN],
  });
  const network = new BrandAgentNetworkObserver({ registry, policyEnforcer });
  const nav = new BrandAgentNavigationAndWait({
    registry, tabController, dialogsAndAuth, policyEnforcer, actorResolver: () => null, ...timers,
  });
  const bc = { id: 1, agentJobOwnerId: session.jobOwnerId };
  const browser = {
    browsingContext: bc,
    currentURI: { spec: initial },
    addProgressListener(listener) { this.listener = listener; },
    loadURI(uri) {
      if (uri.spec === BLANK) this.currentURI = uri;
    },
  };
  const tab = { linkedBrowser: browser };
  tabController._browserWindow = () => ({ gBrowser: { addTab: () => tab } });
  if (!open) tabController.createTabRecord(session, { id: "t", tab, browser, url: initial });
  const params = { session_id: session.id, tab_id: "t" };
  let nextId = 0;
  const channel = (type = 6, fields = {}) => ({
    channelId: ++nextId, URI: { spec: PAGE }, responseStatus: 200, status: 0,
    contentType: UNKNOWN, decodedBodySize: 0, encodedBodySize: 0, contentLength: -1,
    loadInfo: { targetBrowsingContext: bc, externalContentPolicyType: type },
    ...fields,
  });
  return {
    registry, session, tabController, dialogsAndAuth, network, policyEnforcer,
    nav, bc, browser, params, channel,
    get record() { return session.tabs.get("t"); },
    log: () => network.networkLog(params).entries,
    navigate: url => nav.navigateTab(session, { ...params, url, timeout_ms: 1000 }),
    open: url => tabController.openTab(session, { ...params, url, timeout_ms: 1000 }),
    prompt: () => dialogsAndAuth.handleBlockedPromptObserver("brandbrowser-agent-auth", { browsingContext: bc }),
    cancel: () => dialogsAndAuth.fillHttpAuth({ ...params, cancel: true }),
    assertUrl(url) {
      assert.equal(tabController.listTabs(session.id).tabs[0].url, url);
      assert.equal(service.sessionStatus(session.id).tabs[0].url, url);
      assert.equal(service._buildRegistryEntries()[0].tabs[0].url, url);
    },
  };
}

for (const [action, initial] of [["open", BLANK], ["navigate", BLANK], ["navigate", ORIGIN + "/previous"]]) {
  test("401 " + action + " from " + initial + " keeps listing, status and persistence aligned until cancel", async () => {
    const h = fixture({ initial, open: action === "open" });
    const result = h[action](ORIGIN + "/start");
    const ch = h.channel(6, { responseStatus: 401 });
    h.network.onHttpModifyRequest(ch);
    h.network.onHttpExamineResponse(ch);
    h.prompt();
    const blocked = await result;
    assert.equal(blocked.outcome, "prompt_blocked");
    assert.equal(blocked.url, PAGE);
    assert.equal(h.browser.currentURI.spec, initial);
    assert.equal(h.record.url, initial === BLANK ? PAGE : initial);
    h.assertUrl(PAGE);
    assert.equal((await h.cancel()).outcome, "cancelled");
    assert.equal(h.record.pendingAuthChallenge, null);
    assert.equal(h.session.blockedPrompts.length, 0);
    h.assertUrl(initial);
    await assert.rejects(h.cancel(), { agentCode: "auth_prompt_not_found" });
  });
}

test("early prompt remembers an uncommitted target without synthesizing a 401, intentional blank still wins", async () => {
  const h = fixture({ open: true });
  await h.open(BLANK);
  h.assertUrl(BLANK);
  const result = h.navigate(PAGE);
  h.prompt();
  assert.equal((await result).outcome, "prompt_blocked");
  assert.equal(h.record.pendingAuthChallenge, null);
  h.assertUrl(PAGE);
  await h.navigate(BLANK);
  h.assertUrl(BLANK);
});

test("a delayed 401 after an early prompt identifies only the latest document", async () => {
  for (const navigateAway of [false, true]) {
    const h = fixture({ initial: ORIGIN + "/old" });
    const result = h.navigate(PAGE);
    const ch = h.channel(6, { responseStatus: 401 });
    h.network.onHttpModifyRequest(ch);
    h.prompt();
    assert.equal((await result).outcome, "prompt_blocked");
    assert.equal(h.record.pendingAuthChallenge, null);
    if (navigateAway) await h.navigate(BLANK);
    h.network.onHttpExamineResponse(ch);
    h.assertUrl(navigateAway ? BLANK : PAGE);
  }
});

test("incoming auth captures URI, channel or uncommitted target before navigation waiters run", async () => {
  for (const args of [{ uri: PAGE }, { uri: { spec: PAGE } }, { channel: { URI: { spec: PAGE } } }, {}]) {
    const h = fixture({ initial: ORIGIN + "/old" });
    const result = h.navigate(Object.keys(args).length ? ORIGIN + "/start" : PAGE);
    const prompt = h.dialogsAndAuth.handleIncomingAuth(h.bc, args);
    assert.equal((await result).url, PAGE);
    assert.equal(h.record.pendingAuthPrompt.url, PAGE);
    h.assertUrl(PAGE);
    h.record.pendingAuthChallenge = { url: ORIGIN + "/challenge" };
    h.assertUrl(ORIGIN + "/challenge");
    await h.cancel();
    assert.equal((await prompt).ok, false);
    assert.equal(h.record.pendingAuthPrompt, null);
    assert.equal(h.record.pendingAuthChallenge, null);
    h.assertUrl(ORIGIN + "/old");
  }
});

test("a new about:blank navigation dismisses a live auth prompt and its challenge", async () => {
  const h = fixture();
  h.network.onHttpExamineResponse(h.channel(6, { responseStatus: 401 }));
  const prompt = h.dialogsAndAuth.handleIncomingAuth(h.bc);
  assert.equal(h.record.pendingAuthPrompt.url, PAGE);
  await h.navigate(BLANK);
  assert.equal((await prompt).ok, false);
  h.assertUrl(BLANK);
});

function challengedTab() {
  const h = fixture();
  const challenge = h.channel(6, { responseStatus: 401 });
  h.network.onHttpModifyRequest(challenge);
  h.network.onHttpExamineResponse(challenge);
  h.prompt();
  assert.equal(h.record.pendingAuthChallenge.channelKey, challenge.channelId);
  assert.equal(h.session.blockedPrompts.length, 1);
  h.assertUrl(PAGE);
  return { h, challenge };
}

function commit(h, request, spec) {
  h.browser.currentURI = { spec };
  h.browser.listener.onLocationChange({ isTopLevel: true }, request, h.browser.currentURI);
}

test("a page-initiated 200 clears only this tab's auth after the 401 commits its own body", () => {
  const { h, challenge } = challengedTab();
  const pending = h.record.pendingAuthChallenge;
  commit(h, { channelId: challenge.channelId }, PAGE);
  h.network.onHttpStopRequest(challenge);
  assert.equal(h.record.pendingAuthChallenge, pending);
  assert.equal(h.session.blockedPrompts.length, 1);
  const unrelated = [{ type: "permission", tab_id: "t" }, { type: "http_auth", tab_id: "other" }];
  h.session.blockedPrompts.push(...unrelated);
  let notifications = 0;
  h.network._notifyStatus = () => notifications++;
  for (const ch of [h.channel(7), h.channel(6, { responseStatus: 407 })]) {
    h.network.onHttpExamineResponse(ch);
    assert.equal(h.record.pendingAuthChallenge, pending);
  }
  const next = h.channel(6, { URI: { spec: ORIGIN + "/next" } });
  h.network.onHttpModifyRequest(next);
  h.network.onHttpExamineResponse(next);
  assert.equal(h.record.pendingAuthChallenge, null);
  assert.deepEqual([...h.session.blockedPrompts], unrelated);
  assert.equal(notifications, 1);
  commit(h, next, next.URI.spec);
  h.assertUrl(next.URI.spec);
});

test("a top-level commit without an examine notification clears stale auth and resolves the prompt", async () => {
  const { h } = challengedTab();
  const prompt = h.dialogsAndAuth.handleIncomingAuth(h.bc, { uri: PAGE });
  commit(h, null, BLANK);
  commit(h, null, PAGE);
  h.browser.listener.onLocationChange({ isTopLevel: false }, h.channel(7), { spec: ORIGIN });
  assert.ok(h.record.pendingAuthChallenge);
  commit(h, null, ORIGIN + "/committed");
  assert.equal(h.record.pendingAuthChallenge, null);
  assert.equal(h.record.pendingAuthPrompt, null);
  assert.equal((await prompt).ok, false);
  assert.equal(h.session.blockedPrompts.length, 0);
  h.assertUrl(ORIGIN + "/committed");
});

test("a new document channel supersedes a challenge even at the same URL", () => {
  const { h } = challengedTab();
  commit(h, h.channel(), PAGE);
  assert.equal(h.record.pendingAuthChallenge, null);
  assert.equal(h.session.blockedPrompts.length, 0);
});

test("tab.navigate clears blocked prompts for a challenge without a live prompt", async () => {
  const { h } = challengedTab();
  assert.equal(h.record.pendingAuthPrompt, null);
  await h.navigate(BLANK);
  assert.equal(h.record.pendingAuthChallenge, null);
  assert.equal(h.session.blockedPrompts.length, 0);
  h.assertUrl(BLANK);
});

test("cancel clears a remembered auth URL when currentURI is unavailable", async () => {
  const { h } = challengedTab();
  h.browser.currentURI = null;
  h.record.url = PAGE;
  await h.cancel();
  h.assertUrl(BLANK);
});

for (const [name, type, fields, expected] of [
  ["uncompressed fixture", 6, { encodedBodySize: 471, contentLength: 471, transferSize: 753 }, 471],
  ["chunked script", 2, { encodedBodySize: 729, transferSize: 998 }, 729],
  ["compressed", 11, { decodedBodySize: 2100, encodedBodySize: 331, contentLength: 331 }, 2100],
  ["cached", 6, { encodedBodySize: 781, transferSize: 0 }, 781],
  ["length before transfer", 34, { contentLength: 503, transferSize: 702 }, 503],
  ["invalid sizes", 11, { decodedBodySize: Infinity, encodedBodySize: 1.5, transferSize: 96 }, 96],
  ["no body", 6, {}, 0],
]) {
  test("network.log body size for " + name, () => {
    const h = fixture();
    const ch = h.channel(type);
    h.network.observe(ch, "http-on-modify-request");
    h.network.observe(ch, name === "cached" ? "http-on-examine-cached-response" : "http-on-examine-response");
    Object.assign(ch, fields);
    h.network.observe(ch, "http-on-stop-request");
    assert.equal(h.log()[0].bytes, expected);
  });
}

test("throwing XPCOM getters fall through independently to encoded size and mixed-case headers", () => {
  const h = fixture();
  for (const encoded of [347, 0]) {
    const ch = h.channel(2, {
      encodedBodySize: encoded, transferSize: 900,
      visitResponseHeaders(visitor) {
        visitor.visitHeader("cOnTent-Length", " 231 ");
        visitor.visitHeader("CONTENT-TYPE", " Text/JavaScript; charset=utf-8");
      },
    });
    for (const key of ["contentType", "decodedBodySize", "contentLength"]) {
      Object.defineProperty(ch, key, { get() { throw new Error("not available"); } });
    }
    h.network.onHttpModifyRequest(ch);
    h.network.onHttpExamineResponse(ch);
    h.network.onHttpStopRequest(ch);
    assert.equal(h.log().at(-1).bytes, encoded || 231);
    assert.equal(h.log().at(-1).mime, "text/javascript");
  }
});

test("304 merged headers upgrade the entry once and survive unknown stop metadata", () => {
  const h = fixture();
  const ch = h.channel(6, { responseStatus: 304 });
  let tees = 0;
  h.network.installResponseBodyTee = () => { tees++; return true; };
  h.network.networkCapture({ ...h.params, url_glob: ORIGIN + "/*" });
  h.network.onHttpModifyRequest(ch);
  h.network.onHttpExamineResponse(ch);
  ch.contentType = "TEXT/HTML; charset=UTF-8";
  ch.contentLength = 885;
  h.network.observe(ch, "http-on-examine-merged-response");
  assert.equal(h.log()[0].bytes, 885);
  assert.equal(h.log()[0].mime, "text/html");
  ch.contentType = UNKNOWN;
  ch.contentLength = 0;
  h.network.onHttpStopRequest(ch);
  assert.equal(tees, 1);
  assert.equal(h.log().length, 1);
  assert.equal(h.log()[0].bytes, 885);
  assert.equal(h.log()[0].mime, "text/html");
});

test("sniffed MIME and cached body size become available at stop after a 304", () => {
  const h = fixture();
  const ch = h.channel(6, { responseStatus: 304 });
  h.network.onHttpModifyRequest(ch);
  h.network.onHttpExamineResponse(ch);
  h.network.observe(ch, "http-on-examine-merged-response");
  ch.encodedBodySize = 1528;
  ch.contentType = "Application/XHTML+XML; charset=UTF-8";
  h.network.onHttpStopRequest(ch);
  assert.equal(h.log()[0].mime, "application/xhtml+xml");
  assert.equal(h.log()[0].bytes, 1528);
});

test("documentContentType is only used for the matching top-level document", () => {
  const h = fixture({ initial: PAGE });
  h.browser.documentContentType = "Text/HTML; charset=ascii";
  for (const [type, spec, mime] of [[6, PAGE, "text/html"], [7, PAGE, ""], [2, PAGE, ""], [6, ORIGIN, ""]]) {
    const ch = h.channel(type, { URI: { spec } });
    h.network.onHttpModifyRequest(ch);
    h.network.onHttpExamineResponse(ch);
    h.network.onHttpStopRequest(ch);
    assert.equal(h.log().at(-1).mime, mime);
  }
});

test("the ring only upgrades unknown MIME and never erases positive sizes", () => {
  const ring = new TabNetworkRing();
  const key = 1;
  const entry = ring.recordRequestStart({ key });
  ring.recordResponse({ key, bytes: 62, mime: "text/html" });
  ring.recordResponse({ key, bytes: 0, mime: UNKNOWN });
  ring.recordFinished({ key, bytes: 0, mime: "" });
  assert.equal(entry.bytes, 62);
  assert.equal(entry.mime, "text/html");
  const next = ring.recordRequestStart({ key });
  ring.recordResponse({ key, mime: UNKNOWN });
  ring.recordFinished({ key, mime: "text/plain" });
  assert.equal(next.mime, "text/plain");
});

function captureFixture({ maxBodyBytes = 65536, status = 200 } = {}) {
  const loader = gecko({
    Ci: {
      nsITraceableChannel: {}, nsIStorageStream: {}, nsIBinaryOutputStream: {},
      nsIEncodedChannel: {}, nsIStreamConverterService: {},
    },
    Cc: {
      "@mozilla.org/storagestream;1": { createInstance: () => ({
        init() {}, getOutputStream() { return this; },
        newInputStream() { return { readByteArray: () => this.bytes }; },
      }) },
      "@mozilla.org/binaryoutputstream;1": { createInstance: () => ({
        setOutputStream(stream) { this.stream = stream; },
        writeByteArray(bytes) { this.stream.bytes = bytes; },
        close() {},
      }) },
      "@mozilla.org/streamConverters;1": { getService: () => ({
        asyncConvertData(from, to, listener) {
          assert.equal(from, "gzip");
          assert.equal(to, "uncompressed");
          return {
            onDataAvailable(request, stream) {
              const bytes = gunzipSync(Uint8Array.from(stream.readByteArray()));
              listener.onDataAvailable(request, { readByteArray: () => bytes }, 0, bytes.length);
            },
            onStopRequest(request, code) { listener.onStopRequest(request, code); },
          };
        },
      }) },
    },
  });
  const h = fixture({ loader });
  const tees = [];
  const headers = new Map();
  const ch = h.channel(6, {
    responseStatus: status,
    QueryInterface() { return this; },
    visitResponseHeaders(visitor) {
      for (const [name, value] of headers) visitor.visitHeader(name, value);
    },
    setNewListener(listener) {
      const previous = tees.at(-1);
      tees.push(listener);
      return previous ?? {};
    },
  });
  h.network.networkCapture({ ...h.params, url_glob: ORIGIN + "/*", max_body_bytes: maxBodyBytes });
  h.network.onHttpModifyRequest(ch);
  return { h, ch, headers, tees };
}

test("response tee counts the complete stream even when body capture is truncated", async () => {
  const { h, ch, tees } = captureFixture({ maxBodyBytes: 3 });
  h.network.onHttpExamineResponse(ch);
  const [tee] = tees;
  for (const count of [4, 7]) {
    tee.onDataAvailable(ch, { readByteArray: n => new Uint8Array(n) }, 0, count);
  }
  tee.onStopRequest(ch, 0);
  h.network.onHttpStopRequest(ch);
  await Promise.resolve();
  assert.equal(h.log()[0].bytes, 11);
  assert.equal(h.record.network.getBody(h.log()[0].id).truncated, true);
});

const json = JSON.stringify({ message: "café".repeat(60) });
const plain = new TextEncoder().encode(json);
const zipped = gzipSync(plain);

async function deliverBody(tee, ch, bytes) {
  tee.onStartRequest(ch);
  tee.onDataAvailable(ch, { readByteArray: () => bytes }, 0, bytes.byteLength);
  tee.onStopRequest(ch, 0);
  await Promise.resolve();
}

for (const scenario of ["merged 304", "late headers", "already decompressed"]) {
  test("network.capture records decoded gzip bytes and JSON MIME for " + scenario, async () => {
    const merged = scenario === "merged 304";
    const decompressed = scenario === "already decompressed";
    const { h, ch, headers, tees } = captureFixture({ status: merged ? 304 : 200 });
    if (!decompressed) {
      h.network.observe(ch, "http-on-examine-response");
      assert.equal(tees.length, merged ? 0 : 1);
    }
    headers.set("Content-Encoding", "gzip");
    headers.set("Content-Type", "application/json; charset=utf-8");
    ch.encodedBodySize = zipped.byteLength;
    if (merged) {
      h.network.observe(ch, "http-on-examine-merged-response");
      h.network.observe(ch, "http-on-examine-merged-response");
    } else if (decompressed) {
      h.network.onHttpExamineResponse(ch);
      ch.hasContentDecompressed = true;
    }
    assert.equal(tees.length, 1);
    await deliverBody(tees[0], ch, decompressed ? plain : zipped);
    const { id } = h.log()[0];
    assert.equal(h.log()[0].bytes, plain.byteLength);
    assert.equal(h.log()[0].mime, "application/json");
    const body = h.network.networkBody({ ...h.params, id });
    assert.equal(body.capture_status, decompressed ? "captured" : "decompressed");
    assert.equal(body.mime, "application/json");
    assert.equal(body.body, json);
    assert.equal(body.truncated, false);
    h.network.onHttpStopRequest(ch);
    assert.equal(h.log()[0].bytes, plain.byteLength);
  });
}

test("network.capture attaches once per entry on a same-channel auth retry", async () => {
  const { h, ch, tees } = captureFixture({ status: 401 });
  h.network.onHttpExamineResponse(ch);
  ch.responseStatus = 200;
  h.network.onHttpModifyRequest(ch);
  h.network.onHttpExamineResponse(ch);
  h.network.onHttpExamineResponse(ch);
  assert.equal(tees.length, 2);
  await deliverBody(tees[1], ch, plain);
  h.network.onHttpStopRequest(ch);
  const [first, retry] = h.log();
  assert.equal(h.record.network.getBody(first.id), null);
  assert.equal(h.record.network.getBody(retry.id).body, json);
});

async function assertIdle(h) {
  const result = await h.nav.waitFor(h.session, { ...h.params, network_idle_ms: 3, timeout_ms: 300 });
  assert.equal(result.outcome, "matched");
  assert.equal(h.record.network.inFlightCount, 0);
  assert.equal(h.record.network._keyById.size, 0);
  assert.equal(h.registry.inFlightChannels.size, 0);
  assert.equal(h.record.network._idleListeners.size, 0);
}

for (const scenario of ["discarded frame", "discarded document", "swapped document", "paused lease", "failed opening"]) {
  test("network_idle_ms resolves after " + scenario, async () => {
    const h = fixture({ initial: PAGE });
    const frame = scenario === "discarded frame";
    const ch = h.channel(frame ? 7 : 6, { isPending: () => true });
    if (frame) ch.loadInfo.targetBrowsingContext = { id: 3, top: h.bc };
    h.network.onHttpModifyRequest(ch);
    assert.equal(h.record.network.inFlightCount, 1);
    assert.equal(h.registry.findTabForChannelKey(ch.channelId).record, h.record);
    if (scenario === "swapped document") {
      h.browser.browsingContext = { id: 2, agentJobOwnerId: h.session.jobOwnerId };
    } else if (scenario === "paused lease") {
      h.session.paused = true;
      h.registry.isLeaseCurrent = () => false;
    } else {
      ch.loadInfo.targetBrowsingContext = null;
    }
    assert.equal(h.network.findTabForChannel(ch), null);
    if (scenario === "failed opening") {
      ch.status = 0x804b001e;
      delete ch.loadInfo;
      h.network.observe(ch, "http-on-failed-opening-request");
      assert.equal(h.log()[0].net_error, "NS_ERROR_UNKNOWN_HOST");
    } else {
      ch.contentLength = 456;
      h.network.onHttpExamineResponse(ch);
      assert.equal(h.log()[0].bytes, 456);
      h.browser.documentContentType = "text/html";
      ch.encodedBodySize = 345;
      h.network.onHttpStopRequest(ch);
      assert.equal(h.log()[0].bytes, 345);
      assert.equal(h.log()[0].mime, frame ? "" : "text/html");
    }
    assert.equal(h.record.network.inFlightCount, 0);
    await assertIdle(h);
  });
}

for (const allowed of [true, false]) {
  test((allowed ? "allowed" : "blocked") + " redirect cleans up after both contexts are discarded", async () => {
    const h = fixture();
    const old = h.channel(6, { responseStatus: 302, isPending: () => true });
    const target = allowed ? ORIGIN + "/next" : "https://outside.test/";
    const next = h.channel(6, { URI: { spec: target } });
    const tracker = new TabNavigationTracker({ requestedUrl: PAGE });
    h.record.activeNavigation = tracker;
    h.network.onHttpModifyRequest(old);
    old.loadInfo.targetBrowsingContext = null;
    next.loadInfo.targetBrowsingContext = null;
    const results = [];
    h.policyEnforcer.asyncOnChannelRedirect(old, next, 0, {
      onRedirectVerifyCallback(code) { results.push(code); },
    });
    assert.equal(results.length, 1);
    assert.equal(results[0] === 0, allowed);
    if (allowed) {
      assert.equal(h.log()[0].status, 302);
      assert.deepEqual(tracker.redirects, [target]);
    } else {
      assert.equal(h.log()[0].blocked.stage, "redirect");
      assert.equal(tracker.blocked.url, target);
    }
    await assertIdle(h);
  });
}

test("auth retry supersedes the old key and survives a transient isPending false", async () => {
  const h = fixture();
  let pending = false;
  const ch = h.channel(6, { isPending: () => pending });
  const ring = h.record.network;
  h.network.onHttpModifyRequest(ch);
  const old = ring._inFlight.get(ch.channelId);
  h.network.onHttpModifyRequest(ch);
  const retry = ring._inFlight.get(ch.channelId);
  assert.notEqual(old, retry);
  assert.equal(old.finished, true);
  assert.equal(ring._keyById.has(old.id), false);
  assert.equal(ring._keyById.size, 1);
  assert.equal(h.registry.inFlightChannels.size, 1);
  assert.equal(ring.pruneStaleInFlight(retry.started_at + 199), 0);
  pending = true;
  assert.equal(ring.pruneStaleInFlight(retry.started_at + 500), 0);
  pending = false;
  let notifications = 0;
  const off = ring.onActivityChange(() => notifications++);
  const now = retry.started_at + 600;
  assert.equal(ring.pruneStaleInFlight(now), 1);
  off();
  assert.equal(notifications, 1);
  assert.equal(retry.finished, true);
  assert.equal(retry.ms, 600);
  assert.equal(ring.idleDurationMs(now + 7), 7);
  assert.equal(h.registry.inFlightChannels.size, 0);
  // Advance the wait clock to the simulated end of the retry.
  h.nav._now = () => now + 7;
  await assertIdle(h);
});

test("wait_for prunes a silently cancelled channel and waits the full idle window", async () => {
  const h = fixture();
  const ch = h.channel(11, { isPending: () => false });
  h.network.onHttpModifyRequest(ch);
  const entry = h.record.network._inFlight.get(ch.channelId);
  entry.started_at -= 200;
  await assertIdle(h);
  assert.equal(entry.finished, true);
  assert.ok(entry.ms >= 200);
});

test("a synchronous activity listener can prune at modify-request without leaving a registry entry", async () => {
  const h = fixture();
  const ring = h.record.network;
  const off = ring.onActivityChange(() => ring.summary());
  h.network.onHttpModifyRequest(h.channel(2, { status: 0x80004004, isPending: () => false }));
  off();
  assert.equal(h.registry.inFlightChannels.size, 0);
  await assertIdle(h);
});

test("summary prunes failures immediately, keeps pending or inconclusive channels, and handles eviction", () => {
  const h = fixture();
  h.record.network = new TabNetworkRing({ maxEntries: 10 });
  const ring = h.record.network;
  const failed = h.channel(2, { status: 0x80004004, isPending: () => false });
  const live = h.channel(2, { isPending: () => true });
  const unknown = h.channel(2, { isPending() { throw new Error("not ready"); } });
  for (const ch of [failed, live, unknown]) h.network.onHttpModifyRequest(ch);
  assert.equal(ring.summary().in_flight, 2);
  assert.equal(h.registry.findTabForChannelKey(failed.channelId), null);
  assert.equal(ring.pruneStaleInFlight(Date.now() + 10000), 0);
  for (let i = 0; i < 10; i++) h.network.onHttpModifyRequest(h.channel(2));
  assert.equal(h.registry.findTabForChannelKey(live.channelId), null);
  assert.equal(h.registry.inFlightChannels.size, 10);
  ring.clearInFlight();
  assert.equal(h.registry.inFlightChannels.size, 0);
});

test("weak channel loss releases idle waits, including channels without a channelId", async () => {
  let collected = false;
  class TestWeakRef {
    constructor(value) { this.value = value; }
    deref() { return collected ? undefined : this.value; }
  }
  const h = fixture({ loader: gecko({ WeakRef: TestWeakRef }) });
  const anonymous = h.channel(6, { channelId: undefined });
  h.network.onHttpModifyRequest(anonymous);
  h.network.onHttpModifyRequest(h.channel(11));
  assert.equal(h.record.network.inFlightCount, 2);
  assert.equal(h.registry.inFlightChannels.has(anonymous), false);
  assert.equal(h.record.network._inFlight.has(anonymous), false);
  collected = true;
  await assertIdle(h);
});

test("networkidle navigation polls silent channels even with no more observer events", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10000 });
  const h = fixture({ loader: gecko() });
  const tracker = new TabNavigationTracker({ requestedUrl: PAGE, waitUntil: "networkidle" });
  h.record.activeNavigation = tracker;
  const ch = h.channel(2, { isPending: () => false });
  h.network.onHttpModifyRequest(ch);
  const result = h.tabController.awaitNavigation(h.session, h.record, tracker, { timeoutMs: 900 });
  tracker.noteLoad(PAGE);
  t.mock.timers.tick(199);
  assert.equal(h.record.network.inFlightCount, 1);
  t.mock.timers.tick(51);
  assert.equal(h.record.network.inFlightCount, 0);
  t.mock.timers.tick(500);
  assert.equal((await result).outcome, "loaded");
  assert.equal(h.registry.inFlightChannels.size, 0);
  assert.equal(h.record.network._idleListeners.size, 0);
});

test("any_of wakes at the shortest idle window and only credits time up to the deadline", async () => {
  for (const required of [16, 20, 21]) {
    let now = Date.now();
    const delays = [];
    const h = fixture({ timers: {
      now: () => now,
      setTimer(fn, ms) {
        delays.push(ms);
        queueMicrotask(() => { now += ms + 5; fn(); });
        return delays.length;
      },
      clearTimer() {},
    } });
    const ring = h.record.network;
    ring.recordRequestStart({ key: 1, now });
    ring.recordFinished({ key: 1, now });
    const result = await h.nav.waitFor(h.session, {
      ...h.params, any_of: [{ network_idle_ms: 100 }, { network_idle_ms: required }], timeout_ms: 20,
    });
    assert.deepEqual(delays, [Math.min(required, 20)]);
    assert.equal(result.outcome, required <= 20 ? "matched" : "timeout");
    if (required <= 20) assert.equal(result.matched_index, 1);
  }
});

test("tab detach, unregister and registry clear discard outstanding correlations", () => {
  const h = fixture();
  const first = h.record;
  const other = h.registry.registerTab(h.session, { id: "t2", browser: {} });
  h.network.onHttpModifyRequest(h.channel());
  h.registry.trackChannel(88, other, { isDoc: false, policyType: 2 });
  h.tabController.detachTabListeners(first);
  assert.equal(first.network.inFlightCount, 0);
  assert.equal(h.registry.inFlightChannels.size, 1);
  h.registry.trackChannel(99, first, { isDoc: true, policyType: 6 });
  h.registry.unregisterTab(h.session, first);
  assert.equal(h.registry.findTabForChannelKey(99), null);
  assert.equal(h.registry.findTabForChannelKey(88).record, other);
  h.registry.clear();
  assert.equal(h.registry.inFlightChannels.size, 0);
});

test("unregisterSession drops channels of remaining tabs and preserves other sessions", () => {
  const h = fixture();
  h.network.onHttpModifyRequest(h.channel());
  const second = h.registry.registerTab(h.session, { id: "t2" });
  const other = h.registry.registerSession({ id: "other" });
  const unrelated = h.registry.registerTab(other, { id: "unrelated" });
  h.registry.trackChannel(2, second, { isDoc: false, policyType: 2 });
  h.registry.trackChannel(3, unrelated, { isDoc: false, policyType: 2 });
  h.registry.unregisterSession(h.session.id);
  assert.deepEqual([...h.registry.inFlightChannels.keys()], [3]);
});

test("manager dispatch and observer registration include merged and failed-opening topics", () => {
  const loader = gecko();
  const h = fixture({ loader });
  const topics = new Set();
  h.network.registerObservers({
    addObserver(_, topic) { topics.add(topic); },
    removeObserver(_, topic) { topics.delete(topic); },
  });
  assert.ok(topics.has("http-on-examine-merged-response"));
  assert.ok(topics.has("http-on-failed-opening-request"));
  h.network.unregisterObservers();
  assert.equal(topics.size, 0);
  const { BrandAgentManager: manager } = loader.load(ROOT + "/BrandAgentManager.sys.mjs");
  manager._sessions.set(h.session.id, h.session);
  manager._jobOwnerIds.set(h.session.jobOwnerId, h.session);
  const ch = h.channel(2, { encodedBodySize: 813 });
  manager.observe(ch, "http-on-modify-request");
  manager.observe(ch, "http-on-examine-merged-response");
  assert.equal(h.log()[0].bytes, 813);
  ch.loadInfo.targetBrowsingContext = null;
  manager.observe(ch, "http-on-failed-opening-request");
  assert.equal(h.record.network.inFlightCount, 0);
});

test("Fission RemoteWebProgressRequest without channelId preserves pendingAuthChallenge on 401 body commit", async () => {
  const h = fixture({ initial: ORIGIN + "/old" });
  const navPromise = h.navigate(PAGE);
  const ch = h.channel(6, { responseStatus: 401 });
  h.network.onHttpModifyRequest(ch);
  h.network.onHttpExamineResponse(ch);
  h.prompt();
  assert.equal((await navPromise).outcome, "prompt_blocked");
  assert.equal(h.record.pendingAuthChallenge?.url, PAGE);
  // Simulate Fission RemoteWebProgressRequest (implements nsIChannel, not nsIIdentChannel).
  const remoteReq = { URI: { spec: PAGE }, originalURI: { spec: PAGE } };
  h.browser.currentURI = { spec: PAGE };
  h.browser.listener.onLocationChange({ isTopLevel: true }, remoteReq, { spec: PAGE });
  assert.equal(h.record.pendingAuthChallenge?.url, PAGE);
  // Navigating to a different URL without channelId still clears pendingAuthChallenge.
  const otherUrl = ORIGIN + "/other";
  h.browser.currentURI = { spec: otherUrl };
  h.browser.listener.onLocationChange({ isTopLevel: true }, { URI: { spec: otherUrl } }, { spec: otherUrl });
  assert.equal(h.record.pendingAuthChallenge, null);
});

test("stale STATE_STOP from prior 401 load cannot resolve retry navigation before 200 OK finishes", async () => {
  const h = fixture({ initial: BLANK });
  const first = h.navigate(PAGE);
  const ch1 = h.channel(6, { responseStatus: 401 });
  h.network.onHttpModifyRequest(ch1);
  h.network.onHttpExamineResponse(ch1);
  h.prompt();
  assert.equal((await first).outcome, "prompt_blocked");

  // Start retry navigation (like fill-http-auth) while ch1 is still winding down in content.
  const retry = h.navigate(PAGE);
  const STOP_WIN = 0x10 | 0x80000;
  // Stale STATE_STOP arrives before retry even starts its channel.
  h.browser.currentURI = { spec: PAGE };
  h.browser.listener.onStateChange({ isTopLevel: true }, { URI: { spec: PAGE } }, STOP_WIN, 0);

  // Retry channel starts, gets 401, and does same-channel ContinueDoAuthRetry.
  const ch2 = h.channel(6, { responseStatus: 401 });
  h.network.onHttpModifyRequest(ch2);
  h.network.onHttpExamineResponse(ch2);
  assert.equal(h.record.pendingAuthChallenge?.channelKey, ch2.channelId);

  // Stale STATE_STOP arrives mid-retry while ch2 is still pending.
  h.browser.listener.onStateChange({ isTopLevel: true }, { URI: { spec: PAGE } }, STOP_WIN, 0);
  h.tabController.noteDomContentLoaded(h.bc, PAGE, "Stale 401");
  assert.equal(h.record.activeNavigation.loaded, false);

  // Same-channel retry succeeds with 200 OK -> clears pendingAuthChallenge.
  ch2.responseStatus = 200;
  h.network.onHttpModifyRequest(ch2);
  h.network.onHttpExamineResponse(ch2);
  assert.equal(h.record.pendingAuthChallenge, null);
  h.network.onHttpStopRequest(ch2);
  h.browser.listener.onLocationChange({ isTopLevel: true }, { URI: { spec: PAGE } }, { spec: PAGE });
  h.browser.listener.onStateChange({ isTopLevel: true }, { URI: { spec: PAGE } }, STOP_WIN, 0);

  const res = await retry;
  assert.equal(res.outcome, "loaded");
  assert.equal(res.http_status, 200);
  assert.equal(res.url, PAGE);
});

test("pendingDocChannels releases old channel on redirect and ignores stale uncommitted STATE_STOP", async () => {
  const h = fixture({ initial: ORIGIN + "/old" });
  const prev = h.channel(6, { URI: { spec: ORIGIN + "/old" }, responseStatus: 200 });
  h.network.onHttpModifyRequest(prev);
  h.network.onHttpStopRequest(prev);

  const navPromise = h.navigate(ORIGIN + "/r1");
  const ch1 = h.channel(6, { URI: { spec: ORIGIN + "/r1" }, responseStatus: 302 });
  const ch2 = h.channel(6, { URI: { spec: ORIGIN + "/final" }, responseStatus: 200 });
  h.network.onHttpModifyRequest(ch1);
  h.network.onHttpExamineResponse(ch1);
  assert.equal(h.record.activeNavigation.pendingDocChannels.has(ch1.channelId), true);
  h.policyEnforcer.asyncOnChannelRedirect(ch1, ch2, 0, {});
  assert.equal(h.record.activeNavigation.pendingDocChannels.has(ch1.channelId), false);
  h.network.onHttpStopRequest(ch1);
  // Stale STATE_STOP during 302 redirect gap must not resolve before ch2 commits.
  h.browser.currentURI = { spec: ORIGIN + "/old" };
  h.browser.listener.onStateChange({ isTopLevel: true }, null, 0x10 | 0x80000, 0);
  assert.equal(h.record.activeNavigation.loaded, false);
  h.network.onHttpModifyRequest(ch2);
  h.network.onHttpExamineResponse(ch2);
  h.network.onHttpStopRequest(ch2);
  h.browser.currentURI = { spec: ORIGIN + "/final" };
  h.browser.listener.onLocationChange({ isTopLevel: true }, null, { spec: ORIGIN + "/final" });
  h.browser.listener.onStateChange({ isTopLevel: true }, null, 0x10 | 0x80000, 0);
  const res = await navPromise;
  assert.equal(res.outcome, "loaded");
  assert.equal(res.http_status, 200);
  assert.equal(res.url, ORIGIN + "/final");
});

test("redirect middle hops report positive bytes without leaking in-flight entries", () => {
  const h = fixture();
  const urls = [
    ORIGIN + "/redirect/3",
    ORIGIN + "/relative-redirect/2",
    ORIGIN + "/relative-redirect/1",
    ORIGIN + "/get",
  ];
  const first = h.channel(6, {
    URI: { spec: urls[0] }, responseStatus: 302, contentLength: 247, transferSize: 439,
  });
  const second = h.channel(6, {
    URI: { spec: urls[1] }, responseStatus: 302, contentLength: 0, transferSize: 0,
  });
  const third = h.channel(6, {
    URI: { spec: urls[2] }, responseStatus: 302, contentLength: 0, transferSize: 0,
    visitResponseHeaders(visitor) { visitor.visitHeader("location", "/get"); },
  });
  const final = h.channel(6, {
    URI: { spec: urls[3] }, responseStatus: 200, contentLength: 598, transferSize: 790,
  });

  h.network.onHttpModifyRequest(first);
  h.network.onHttpExamineResponse(first);
  h.policyEnforcer.asyncOnChannelRedirect(first, second, 0, {});
  h.network.onHttpStopRequest(first);

  h.network.onHttpModifyRequest(second);
  h.network.onHttpExamineResponse(second);
  h.policyEnforcer.asyncOnChannelRedirect(second, third, 0, {});
  assert.equal(h.record.network.inFlightCount, 0);
  assert.equal(h.registry.inFlightChannels.size, 0);
  second.transferSize = 215;
  h.network.onHttpStopRequest(second);

  h.network.onHttpModifyRequest(third);
  h.network.onHttpExamineResponse(third);
  h.policyEnforcer.asyncOnChannelRedirect(third, final, 0, {});
  h.network.onHttpStopRequest(third);

  h.network.onHttpModifyRequest(final);
  h.network.onHttpExamineResponse(final);
  h.network.onHttpStopRequest(final);

  const entries = h.log();
  assert.equal(entries.length, 4);
  assert.equal(entries.map(entry => entry.status).join(","), "302,302,302,200");
  assert.ok(entries.every(entry => entry.bytes > 0));
  assert.equal(entries[1].bytes, 215);
  assert.equal(entries[2].bytes, 32);
  assert.equal(h.record.network.inFlightCount, 0);
  assert.equal(h.record.network._keyById.size, 0);
  assert.equal(h.registry.inFlightChannels.size, 0);
});

test("discarded redirect context backfills stop transfer size through recent correlation", () => {
  const h = fixture();
  const old = h.channel(6, {
    responseStatus: 302, contentLength: -1, decodedBodySize: 0, encodedBodySize: 0, transferSize: 0,
  });
  const next = h.channel(6, { URI: { spec: ORIGIN + "/next" } });
  h.network.onHttpModifyRequest(old);
  h.network.onHttpExamineResponse(old);
  h.policyEnforcer.asyncOnChannelRedirect(old, next, 0, {});
  old.loadInfo.targetBrowsingContext = null;
  old.transferSize = 215;
  old.contentType = "Text/HTML; charset=utf-8";
  h.network.onHttpStopRequest(old);
  const [entry] = h.log();
  assert.equal(entry.bytes, 215);
  assert.equal(entry.mime, "text/html");
  assert.equal(h.record.network.inFlightCount, 0);
  assert.equal(h.registry.inFlightChannels.size, 0);
});

test("updateEntryMetrics only grows bytes and fills an empty MIME", () => {
  const ring = new TabNetworkRing();
  const entry = ring.recordRequestStart({ key: "metrics" });
  ring.recordFinished({ key: "metrics", bytes: 500 });
  assert.equal(ring.updateEntryMetrics(entry.id, { bytes: 300, mime: "Text/HTML; charset=utf-8" }), entry);
  assert.equal(entry.bytes, 500);
  assert.equal(entry.mime, "text/html");
  ring.updateEntryMetrics(entry.id, { bytes: 700, mime: "text/plain" });
  assert.equal(entry.bytes, 700);
  assert.equal(entry.mime, "text/html");
  ring.updateEntryMetrics(entry.id, { bytes: 700.5, mime: UNKNOWN });
  assert.equal(entry.bytes, 700);
  assert.equal(entry.mime, "text/html");
  assert.equal(ring.updateEntryMetrics("missing", { bytes: 900, mime: "text/plain" }), null);
});

test("recent channel entries remain bounded when stops never arrive", () => {
  const h = fixture();
  let firstKey = null;
  let lastKey = null;
  for (let i = 0; i < 300; i++) {
    const ch = h.channel(2);
    firstKey ??= ch.channelId;
    lastKey = ch.channelId;
    h.network.onHttpModifyRequest(ch);
  }
  assert.equal(h.network._recentChannelEntries.size, 256);
  assert.equal(h.network._recentChannelEntries.has(firstKey), false);
  assert.equal(h.network._recentChannelEntries.has(lastKey), true);
  h.record.network.clearInFlight();
  assert.equal(h.registry.inFlightChannels.size, 0);
});
