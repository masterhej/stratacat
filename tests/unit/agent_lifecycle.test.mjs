import assert from "node:assert/strict";
import crypto from "node:crypto";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadGeckoModule } from "./_helpers/load_gecko_module.mjs";

import {
  AGENT_EPHEMERAL_ATTR,
  AGENT_OWNED_ATTR,
  AdvisoryBrandLockManager,
  MAX_SESSION_TTL_MS,
  MAX_TAB_QUEUE_DEPTH,
  SessionEventRing,
  TabActionQueue,
  computeSessionTimings,
  isAgentEphemeralTabState,
  renewSessionExpiry,
  selectTakeoverCandidate,
  summarizeHolder,
} from "../../overlay/browser/components/brandbrowser/core/BrandAgentLifecycle.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

test("session timings enforce sliding idle TTL and 8-hour hard cap", () => {
  const start = 1_700_000_000_000;
  const timings = computeSessionTimings({ now: start, ttlS: 600, orphanGraceS: 90 });
  assert.equal(timings.expiresAt, start + 600_000);
  assert.equal(timings.hardExpiresAt, start + MAX_SESSION_TTL_MS);
  assert.equal(timings.orphanGraceS, 90);

  const session = { ...timings };
  const renewed = renewSessionExpiry(session, { now: start + 7 * 3600_000, ttlS: 7200 });
  assert.equal(renewed.expiresAt, start + MAX_SESSION_TTL_MS);
  assert.equal(session.lastActivityAt, start + 7 * 3600_000);
});

test("takeover candidate selection respects idle threshold unless forced", () => {
  const now = 1_000_000;
  const active = { id: "s1", createdAt: now - 10_000, lastActivityAt: now - 5_000 };
  const idle = { id: "s2", createdAt: now - 200_000, lastActivityAt: now - 120_000 };
  assert.equal(selectTakeoverCandidate([active], { now, force: false, takeoverIdleMs: 60_000 }), null);
  assert.equal(selectTakeoverCandidate([active], { now, force: true, takeoverIdleMs: 60_000 }), active);
  assert.equal(selectTakeoverCandidate([active, idle], { now, force: false, takeoverIdleMs: 60_000 }), idle);
});

test("TabActionQueue serializes per tab, allows cross-tab parallelism, and enforces depth cap", async () => {
  const qA = new TabActionQueue(3);
  const qB = new TabActionQueue(3);
  const order = [];
  let releaseA1;
  const pA1 = qA.enqueue(() => new Promise(resolve => {
    order.push("A1-start");
    releaseA1 = () => { order.push("A1-end"); resolve("a1"); };
  }));
  const pA2 = qA.enqueue(async () => { order.push("A2"); return "a2"; });
  const pA3 = qA.enqueue(async () => { order.push("A3"); return "a3"; });
  assert.throws(() => qA.enqueue(async () => "overflow"), err => err.agentCode === "queue_full");

  // Independent tab queue runs immediately while tab A is blocked.
  const bRes = await qB.enqueue(async () => { order.push("B1"); return "b1"; });
  assert.equal(bRes, "b1");
  assert.deepEqual(order, ["A1-start", "B1"]);

  releaseA1();
  assert.deepEqual(await Promise.all([pA1, pA2, pA3]), ["a1", "a2", "a3"]);
  assert.deepEqual(order, ["A1-start", "B1", "A1-end", "A2", "A3"]);
  assert.equal(qA.depth, 0);
  assert.equal(MAX_TAB_QUEUE_DEPTH, 32);
});

test("SessionEventRing buffers events, pushes live listeners, and computes action tab deltas", () => {
  let tick = 1000;
  const ring = new SessionEventRing({ maxEntries: 5, now: () => ++tick });
  const pushed = [];
  const off = ring.addListener(ev => pushed.push(ev.type));
  const seq0 = ring.seq;
  ring.emit("tab_opened", { tab_id: "tab-2", opener_tab_id: "tab-1", url: "https://oauth.example" });
  ring.emit("dialog_opened", { tab_id: "tab-1" });
  ring.emit("tab_closed", { tab_id: "tab-2", opener_tab_id: "tab-1", url: "https://oauth.example" });
  off();

  assert.deepEqual(pushed, ["tab_opened", "dialog_opened", "tab_closed"]);
  const delta = ring.tabDeltaSince(seq0);
  assert.deepEqual(delta.newTabs, [{ tab_id: "tab-2", url: "https://oauth.example", opener_tab_id: "tab-1" }]);
  assert.deepEqual(delta.closedTabs, [{ tab_id: "tab-2", url: "https://oauth.example", opener_tab_id: "tab-1" }]);

  const polled = ring.poll({ sinceSeq: 1, limit: 2 });
  assert.equal(polled.events.length, 2);
  assert.equal(polled.events[0].seq, 2);
  assert.equal(polled.next_seq, 3);

  // Payload `type` (e.g., dialog type or prompt type) must never clobber the event's own `type`.
  const autoDlg = ring.emit("dialog_auto_handled", { tab_id: "tab-1", type: "confirm", action: "dismiss" });
  assert.equal(autoDlg.type, "dialog_auto_handled");
  assert.equal(autoDlg.dialog_type, "confirm");
  const blocked = ring.emit("prompt_blocked", { tab_id: "tab-1", type: "http_auth" });
  assert.equal(blocked.type, "prompt_blocked");
  assert.equal(blocked.prompt_type, "http_auth");
});

test("AdvisoryBrandLockManager enforces exclusivity, wait wakeup, renewal, and session cleanup", async () => {
  const locks = new AdvisoryBrandLockManager();
  try {
    const acquired = await locks.acquire({
      brandUuid: "brand-1", name: "gbp-edit", sessionId: "s1",
      holder: { session_id: "s1", client_name: "gbp-bot" }, ttlS: 60,
    });
    assert.equal(acquired.ok, true);

    await assert.rejects(
      locks.acquire({ brandUuid: "brand-1", name: "gbp-edit", sessionId: "s2", ttlS: 60, waitTimeoutS: 0 }),
      err => err.agentCode === "lock_busy" && err.agentData.holder.client_name === "gbp-bot",
    );

    const waiting = locks.acquire({
      brandUuid: "brand-1", name: "gbp-edit", sessionId: "s2",
      holder: { session_id: "s2", client_name: "social-bot" }, ttlS: 60, waitTimeoutS: 5,
    });
    setTimeout(() => locks.releaseAllForSession("s1"), 20);
    const won = await waiting;
    assert.equal(won.ok, true);

    const renewed = locks.renew({ brandUuid: "brand-1", name: "gbp-edit", sessionId: "s2", ttlS: 120 });
    assert.equal(renewed.ok, true);
    assert.equal(locks.listForBrand("brand-1").length, 1);

    locks.release({ brandUuid: "brand-1", name: "gbp-edit", sessionId: "s2" });
    assert.equal(locks.listForBrand("brand-1").length, 0);
  } finally {
    locks.clearAll();
  }
});

test("isAgentEphemeralTabState recognizes both collected flag and DOM attributes", () => {
  assert.equal(isAgentEphemeralTabState({ stratacatAgentEphemeral: true }), true);
  assert.equal(isAgentEphemeralTabState({ attributes: { [AGENT_EPHEMERAL_ATTR]: "1" } }), true);
  assert.equal(isAgentEphemeralTabState({ state: { attributes: { [AGENT_EPHEMERAL_ATTR]: "1" } } }), true);
  assert.equal(isAgentEphemeralTabState({ attributes: { [AGENT_OWNED_ATTR]: "1" } }), false);
  assert.equal(isAgentEphemeralTabState({ entries: [{ url: "https://example.com" }] }), false);
  assert.equal(summarizeHolder(null), null);
});

async function loadAgentManagerHarness({ ensureBrandRootsOverride = null, catalogInitOverride = null, skipInit = false } = {}) {
  const brands = new Map([
    ["brand-a", {
      uuid: "brand-a", name: "TestA", slug: "test-a", userContextId: 10,
      agentAllowed: true, allowedOrigins: ["https://example.com", "https://oauth.example"],
      agentMaxSessions: 3, uploadDir: "/tmp/test-a-uploads", route: { type: "direct" },
    }],
    ["brand-b", {
      uuid: "brand-b", name: "TestB", slug: "test-b", userContextId: 11,
      agentAllowed: true, allowedOrigins: ["https://example.com"],
      agentMaxSessions: 1, uploadDir: "/tmp/test-b-uploads", route: { type: "direct" },
    }],
  ]);

  let nextBcId = 100;
  let managerRef = null;
  const openTabs = [];
  const removedTabs = [];
  const addTabCalls = [];
  const makeFakeTab = ({ url = "about:blank", userContextId = 0, agentJobOwnerId = 0, actorImpl = null } = {}) => {
    const attrs = new Map();
    if (userContextId) attrs.set("usercontextid", String(userContextId));
    if (agentJobOwnerId) {
      attrs.set(AGENT_OWNED_ATTR, "1");
      attrs.set(AGENT_EPHEMERAL_ATTR, "1");
    }
    const bc = {
      id: ++nextBcId,
      agentJobOwnerId: agentJobOwnerId || 0,
      originAttributes: { userContextId, privateBrowsingId: 0 },
      get top() { return bc; },
      currentWindowGlobal: {
        getActor: () => actorImpl ?? {
          async pageState() { return { outcome: "ready", url: browser.currentURI.spec, ready_state: "complete", text: "ok" }; },
          async releaseInput() { return { outcome: "done" }; },
          async performInput() { return { outcome: "done" }; },
        },
      },
    };
    const browser = {
      browsingContext: bc,
      isConnected: true,
      currentURI: { spec: url },
      contentTitle: "Title",
      style: {},
      parentElement: null,
      _brandAgentJobOwnerId: agentJobOwnerId || undefined,
      _brandAgentKeepAlive: Boolean(agentJobOwnerId),
      loadURI(uri) { this.currentURI = { spec: uri.spec }; },
      stop() {},
      mute() { this.audioMuted = true; },
      unmute() { this.audioMuted = false; },
    };
    const tab = {
      isConnected: true,
      closing: false,
      userContextId,
      linkedBrowser: browser,
      ownerDocument: { defaultView: fakeWindow },
      getAttribute(k) { return attrs.get(k) ?? null; },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      removeAttribute(k) { attrs.delete(k); },
      hasAttribute(k) { return attrs.has(k); },
    };
    return tab;
  };

  const fakeWindow = {
    gBrowser: {
      tabs: openTabs,
      addTab(url, opts = {}) {
        addTabCalls.push({ url, opts });
        const tab = makeFakeTab({ url, userContextId: opts.userContextId ?? 0, agentJobOwnerId: opts.agentJobOwnerId ?? 0 });
        openTabs.push(tab);
        // Simulate real Gecko synchronous TabOpen event during gBrowser.addTab!
        managerRef?.handleEvent?.({ type: "TabOpen", target: tab });
        return tab;
      },
      removeTab(tab) {
        tab.closing = true;
        tab.isConnected = false;
        const idx = openTabs.indexOf(tab);
        if (idx >= 0) openTabs.splice(idx, 1);
        removedTabs.push(tab);
      },
    },
    addEventListener() {},
    removeEventListener() {},
    queueMicrotask(fn) { queueMicrotask(fn); },
  };
  // Seed one normal user tab so window starts non-empty unless test empties it.
  openTabs.push(makeFakeTab({ url: "https://home.example", userContextId: 0 }));

  const sharedData = new Map();
  let uuidSeq = 0;
  const { BrandAgentManager: manager } = loadGeckoModule(
    path.join(REPO, "overlay/browser/components/brandbrowser/BrandAgentManager.sys.mjs"),
    {
      "resource:///modules/brandbrowser/BrandCatalog.sys.mjs": {
        BrandCatalog: {
          async init() { if (catalogInitOverride) await catalogInitOverride(); },
          registerStatusProvider: () => () => {},
          subscribe: () => () => {},
          notifyListeners() {},
          getCachedBrand: id => brands.get(id) ?? null,
          getCachedBrands: () => [...brands.values()],
          listBrands: async () => [...brands.values()],
          isDeletionPendingCached: () => false,
        },
      },
      "resource:///modules/brandbrowser/BrandAgentFileBroker.sys.mjs": {
        BrandAgentFileBroker: {
          async init() {},
          setLeaseValidator() {},
          cancelChooserGrants() {},
          async cleanupSession() {},
          async shutdown() {},
        },
      },
      "resource:///modules/brandbrowser/BrandTunnelManager.sys.mjs": {
        BrandTunnelManager: { getTunnelStatus: () => "connected" },
      },
      "resource:///modules/brandbrowser/BrandFileGuard.sys.mjs": {
        ensureBrandDownloadRoot: async () => "/tmp/dl",
        ensureBrandRoots: async uuid => ensureBrandRootsOverride
          ? ensureBrandRootsOverride(uuid)
          : { uploadRoot: brands.get(uuid)?.uploadDir ?? "", downloadRoot: "/tmp/dl" },
        resolveBrandDownloadRoot: () => "/tmp/dl",
        resolveBrandUploadRoot: uuid => brands.get(uuid)?.uploadDir ?? "",
      },
      "resource://gre/modules/FileUtils.sys.mjs": { FileUtils: { File: class {} } },
    },
    {
      Services: {
        appinfo: { OS: "Linux" },
        uuid: { generateUUID: () => ({ toString: () => `{${String(++uuidSeq).padStart(8, "0")}-0000-4000-8000-${String(uuidSeq).padStart(12, "0")}}` }) },
        obs: { addObserver() {}, removeObserver() {}, notifyObservers() {} },
        wm: { getEnumerator: () => [fakeWindow], getMostRecentBrowserWindow: () => fakeWindow },
        prefs: { getIntPref: (_k, def) => def },
        ppmm: { sharedData: { set: (k, v) => sharedData.set(k, v), flush() {} } },
        scriptSecurityManager: { createNullPrincipal: oa => ({ originAttributes: oa }) },
        io: { newURI: spec => ({ spec }) },
        catMan: { addCategoryEntry() {}, deleteCategoryEntry() {} },
        console: { logStringMessage() {} },
      },
      Components: {
        ID: x => x,
        manager: { QueryInterface: () => ({ registerFactory() {}, unregisterFactory() {} }) },
      },
      Ci: { nsIContentPolicy: { TYPE_DOCUMENT: 6, TYPE_SUBDOCUMENT: 7, ACCEPT: 1, REJECT_REQUEST: -1 } },
      Cr: { NS_OK: 0, NS_ERROR_ABORT: 0x80004004 },
      ChromeUtils: {
        defineESModuleGetters(target, map) {
          if (map.BrowserWindowTracker) target.BrowserWindowTracker = { getTopWindow: () => fakeWindow };
          if (map.BrandWindowController) target.BrandWindowController = { forWindow: () => ({ filterTab() {} }) };
        },
        registerWindowActor() {},
        unregisterWindowActor() {},
        generateQI: () => () => ({}),
      },
      IOUtils: {},
    },
  );
  managerRef = manager;
  if (!skipInit) {
    await manager.init();
  }
  return { manager, openTabs, removedTabs, addTabCalls, makeFakeTab, fakeWindow };
}

test("Wave 2 (#1, #8, #9, #29, #32, #34): multi-session isolation, tab hygiene, orphan grace, claim/release, popups", async () => {
  const { manager, openTabs, removedTabs, addTabCalls, makeFakeTab } = await loadAgentManagerHarness();
  try {
    const startTabCount = openTabs.length;

    // #9 + #34: Start 3 concurrent sessions on TestA with holder identity.
    const s1Events = [];
    const s1 = await manager.dispatch("session.start", {
      brand: "TestA", client_name: "gbp-bot", client_id: "bot-1", purpose: "update hours", orphan_grace_s: 1,
    }, { connectionId: "conn-1", sendEvent: ev => s1Events.push(ev) });
    const s2 = await manager.dispatch("session.start", {
      brand: "TestA", client_name: "social-bot", client_id: "bot-2", purpose: "post update",
    }, { connectionId: "conn-2" });
    const s3 = await manager.dispatch("session.start", {
      brand: "TestA", client_name: "dir-bot", client_id: "bot-3", purpose: "check listing",
    }, { connectionId: "conn-3" });

    assert.equal(s1.holder.client_name, "gbp-bot");
    const listedBrands = await manager.dispatch("brands.list", {});
    const brandA = listedBrands.brands.find(b => b.uuid === "brand-a");
    assert.equal(brandA.active_sessions_count, 3);
    assert.equal(brandA.holders.length, 3);
    assert.equal(brandA.holder.client_name, "gbp-bot");

    // 4th session hits max_sessions=3 -> session_exists with holders list.
    await assert.rejects(
      manager.dispatch("session.start", { brand: "TestA", if_busy: "error" }),
      err => err.agentCode === "session_exists" && err.agentData.holders.length === 3,
    );

    // #1 + #9: Open tabs in s1 and s2; verify synchronous agent attributes and cross-session isolation.
    const t1 = await manager.dispatch("tab.open", { session_id: s1.session_id, url: "https://example.com" });
    const t2 = await manager.dispatch("tab.open", { session_id: s2.session_id, url: "https://example.com" });
    assert.equal(addTabCalls[0].opts.agentJobOwnerId, s1.job_owner_id);
    assert.equal(openTabs[openTabs.length - 1].getAttribute(AGENT_OWNED_ATTR), "1");
    assert.equal(openTabs[openTabs.length - 1].getAttribute(AGENT_EPHEMERAL_ATTR), "1");

    // Cross-session access fails with tab_not_owned (not tab_not_found).
    await assert.rejects(
      manager.dispatch("tab.navigate", { session_id: s1.session_id, tab_id: t2.tab_id, url: "https://example.com" }),
      err => err.agentCode === "tab_not_owned",
    );

    // #9: Release t2 to brand pool and claim from s3.
    const rel = await manager.dispatch("tab.release", { session_id: s2.session_id, tab_id: t2.tab_id, to: "brand" });
    assert.equal(rel.released_to, "brand");
    const withPool = await manager.dispatch("tab.list", { session_id: s3.session_id, include_pool: true });
    assert.ok(withPool.tabs.some(t => t.tab_id === t2.tab_id && t.state === "pool"));
    const claimed = await manager.dispatch("tab.claim", { session_id: s3.session_id, tab_id: t2.tab_id });
    assert.equal(claimed.ok, true);

    // #32: Simulate popup opened during an action -> new_tabs delta + opener_tab_id + events.poll.
    const s1TabRec = manager._sessions.get(s1.session_id).tabs.get(t1.tab_id);
    const popupTab = makeFakeTab({ url: "https://oauth.example/consent", userContextId: 10 });
    popupTab.linkedBrowser.browsingContext.opener = s1TabRec.browser.browsingContext;
    openTabs.push(popupTab);
    const popupRec = manager.registerOpenedPopupTab(popupTab);
    assert.equal(popupRec.openerTabId, t1.tab_id);
    assert.ok(s1Events.some(e => e.type === "tab_opened" && e.opener_tab_id === t1.tab_id));
    const polled = await manager.dispatch("events.poll", { session_id: s1.session_id, since_seq: 0 });
    assert.ok(polled.events.some(e => e.type === "tab_opened" && e.tab_id === popupRec.id));

    // #8: Heartbeat & renew work and slide expiry.
    const hb = await manager.dispatch("session.heartbeat", { session_id: s1.session_id });
    assert.equal(hb.ok, true);
    const rn = await manager.dispatch("session.renew", { session_id: s1.session_id, ttl_s: 1200 });
    assert.ok(rn.expires_at >= hb.expires_at);

    // #8: Connection drop starts orphan timer; attach cancels it.
    manager.onConnectionClosed("conn-1");
    assert.equal(manager.sessionStatus(s1.session_id).connected, false);
    assert.ok(manager.sessionStatus(s1.session_id).orphan_deadline_at > Date.now());
    const attached = await manager.dispatch("session.attach", {
      session_id: s1.session_id, session_token: s1.session_token,
    }, { connectionId: "conn-1b" });
    assert.equal(attached.connected, true);
    assert.equal(attached.orphan_deadline_at, null);

    // #1 + #9: Stopping s1 closes s1's tab AND popup, leaving s3's claimed tab untouched!
    const stopRes = await manager.dispatch("session.stop", { session_id: s1.session_id, keep_tabs: "none" });
    assert.equal(stopRes.closed_tabs, 2);
    assert.equal(openTabs.length, startTabCount + 1); // Only s3's tab remains!

    // #8: if_busy: "wait" on brand-b (max_sessions=1) wakes immediately when holder stops.
    const b1 = await manager.dispatch("session.start", { brand: "TestB", client_name: "first" });
    const b2Promise = manager.dispatch("session.start", {
      brand: "TestB", client_name: "second", if_busy: "wait", wait_timeout_s: 5,
    });
    setTimeout(() => manager.dispatch("session.stop", { session_id: b1.session_id }), 25);
    const b2 = await b2Promise;
    assert.equal(b2.holder.client_name, "second");

    // #8: if_busy: "takeover" with force:true takes over b2 cleanly.
    const b3 = await manager.dispatch("session.start", {
      brand: "TestB", client_name: "third", if_busy: "takeover", force: true,
    });
    assert.equal(b3.holder.client_name, "third");
    assert.throws(() => manager.sessionStatus(b2.session_id), err => err.agentCode === "session_not_found");

    // Clean stop returns open tab count back to exact starting baseline!
    await manager.dispatch("session.stop", { session_id: s2.session_id });
    await manager.dispatch("session.stop", { session_id: s3.session_id });
    await manager.dispatch("session.stop", { session_id: b3.session_id });
    assert.equal(openTabs.length, startTabCount);

    // #1: Startup sweep closes stray restored ephemeral agent tabs even if it's the sole tab in the window.
    openTabs.length = 0;
    const stray = makeFakeTab({ url: "https://httpbin.org/anything/leak", userContextId: 10 });
    stray.setAttribute(AGENT_EPHEMERAL_ATTR, "1");
    openTabs.push(stray);
    manager._sweepStrayAgentTabs(stray.ownerDocument.defaultView);
    assert.equal(stray.closing, true);
    assert.equal(openTabs.length, 1); // Placeholder about:blank inserted before closing sole tab!
    assert.equal(openTabs[0].linkedBrowser.currentURI.spec, "about:blank");
    assert.ok(removedTabs.includes(stray));
  } finally {
    await manager.shutdown();
  }
});


test("Wave 2 (#1): _releaseTabInput caps hung content actor calls at 500ms", async () => {
  const { manager } = await loadAgentManagerHarness();
  try {
    const s = await manager.dispatch("session.start", { brand: "TestA" });
    const tab = await manager.dispatch("tab.open", { session_id: s.session_id, url: "https://example.com" });
    const session = manager._sessions.get(s.session_id);
    const rec = session.tabs.get(tab.tab_id);
    rec.browser.browsingContext.currentWindowGlobal.getActor = () => ({
      releaseInput: () => new Promise(() => {}), // never resolves!
    });
    const t0 = Date.now();
    await manager.dispatch("session.stop", { session_id: s.session_id });
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 2000, `session.stop hung for ${elapsed}ms on unresponsive actor`);
  } finally {
    await manager.shutdown();
  }
});


test("Wave 2 (#29): observer-lane wait_for runs concurrently across tabs and cancels on tab close", async () => {
  const { manager } = await loadAgentManagerHarness();
  try {
    const s = await manager.dispatch("session.start", { brand: "TestA" });
    const t1 = await manager.dispatch("tab.open", { session_id: s.session_id, url: "https://example.com" });
    const t2 = await manager.dispatch("tab.open", { session_id: s.session_id, url: "https://example.com" });
    const t3 = await manager.dispatch("tab.open", { session_id: s.session_id, url: "https://example.com" });
    const session = manager._sessions.get(s.session_id);
    for (const id of [t1.tab_id, t2.tab_id, t3.tab_id]) {
      const rec = session.tabs.get(id);
      rec.browser.browsingContext.currentWindowGlobal.getActor = () => ({
        async pageState() { return { outcome: "ready", url: "https://example.com", ready_state: "loading", text: "" }; },
        async releaseInput() { return { outcome: "done" }; },
      });
    }

    // 3 concurrent 350ms wait_for calls must run in parallel (~350ms total, not 1050ms).
    const t0 = Date.now();
    const res = await Promise.all([
      manager.dispatch("page.wait_for", { session_id: s.session_id, tab_id: t1.tab_id, state: "load", timeout_ms: 350 }),
      manager.dispatch("page.wait_for", { session_id: s.session_id, tab_id: t2.tab_id, state: "load", timeout_ms: 350 }),
      manager.dispatch("page.wait_for", { session_id: s.session_id, tab_id: t3.tab_id, state: "load", timeout_ms: 350 }),
    ]);
    const elapsed = Date.now() - t0;
    assert.deepEqual(res.map(r => r.outcome), ["timeout", "timeout", "timeout"]);
    assert.ok(elapsed < 850, `3 parallel 350ms wait_for calls took ${elapsed}ms (serialized!)`);

    // Closing a tab cancels an in-flight wait_for immediately (not waiting 10s).
    const cancelStart = Date.now();
    const longWait = manager.dispatch("page.wait_for", {
      session_id: s.session_id, tab_id: t1.tab_id, state: "complete", timeout_ms: 10000,
    });
    setTimeout(() => manager.dispatch("tab.close", { session_id: s.session_id, tab_id: t1.tab_id }), 30);
    await assert.rejects(longWait, err => err.agentCode === "lease_revoked" || err.agentCode === "tab_not_found");
    assert.ok(Date.now() - cancelStart < 1000, "wait_for did not cancel promptly when tab closed");
  } finally {
    await manager.shutdown();
  }
});


test("Wave 2 review regressions: no openTab double-register, force_stop auth, concurrent start cap, handoff popup", async () => {
  const { manager, openTabs, makeFakeTab } = await loadAgentManagerHarness();
  try {
    // Concurrent startSession on max_sessions=1 brand must not exceed cap.
    const results = await Promise.allSettled([
      manager.dispatch("session.start", { brand: "TestB", client_name: "race-1" }),
      manager.dispatch("session.start", { brand: "TestB", client_name: "race-2" }),
    ]);
    const ok = results.filter(r => r.status === "fulfilled");
    const err = results.filter(r => r.status === "rejected");
    assert.equal(ok.length, 1);
    assert.equal(err.length, 1);
    assert.equal(err[0].reason.agentCode, "session_exists");

    const s = ok[0].value;
    // Synchronous TabOpen inside gBrowser.addTab must NOT double-register ghost TabRecords!
    const t = await manager.dispatch("tab.open", { session_id: s.session_id, url: "https://example.com" });
    assert.equal(manager._sessions.get(s.session_id).tabs.size, 1);
    const pollRes = await manager.dispatch("events.poll", { session_id: s.session_id, since_seq: 0 });
    assert.equal(pollRes.events.length, 0);

    // Non-management callers cannot call session.force_stop.
    await assert.rejects(
      manager.dispatch("session.force_stop", { target_session_id: s.session_id }, { authScope: "session" }),
      err => err.agentCode === "unauthorized_scope",
    );

    // Human OAuth popup opened while tab is in handoff must NOT be closed.
    await manager.dispatch("handoff.request", { session_id: s.session_id, tab_id: t.tab_id, reason: "login" });
    const rec = manager._sessions.get(s.session_id).tabs.get(t.tab_id);
    assert.equal(rec.state, "handoff");
    const oauthPopup = makeFakeTab({ url: "https://oauth.example/authorize", userContextId: 11 });
    oauthPopup.linkedBrowser.browsingContext.opener = rec.browser.browsingContext;
    openTabs.push(oauthPopup);
    assert.equal(manager.registerOpenedPopupTab(oauthPopup), null);
    assert.equal(oauthPopup.closing, false);
    assert.equal(oauthPopup.getAttribute(AGENT_EPHEMERAL_ATTR), null);
  } finally {
    await manager.shutdown();
  }
});

test("Phase R1b regressions: init retry, ensureBrandRoots hard fail (#4), brands.list bootstrap redaction (#16), events.poll aliases, recovery maxSessions, shutdown settles handoff.wait & clears timers", async () => {
  // 1. Rejected init() clears _initPromise so subsequent retry succeeds.
  let initAttempts = 0;
  const retryHarness = await loadAgentManagerHarness({
    skipInit: true,
    catalogInitOverride: async () => {
      initAttempts++;
      if (initAttempts === 1) throw new Error("transient catalog init failure");
    },
  });
  try {
    await assert.rejects(() => retryHarness.manager.init(), /transient catalog init failure/);
    assert.equal(retryHarness.manager._initPromise, null, "failed _initPromise must be cleared");
    await retryHarness.manager.init();
    assert.equal(retryHarness.manager._initialized, true);
    assert.equal(initAttempts, 2);
  } finally {
    await retryHarness.manager.shutdown();
  }

  // 2. ensureBrandRoots failure during session.start is NEVER swallowed (#4).
  const rootFailHarness = await loadAgentManagerHarness({
    ensureBrandRootsOverride: async () => { throw new Error("disk full on brand roots"); },
  });
  try {
    await assert.rejects(
      () => rootFailHarness.manager.dispatch("session.start", { brand: "TestA" }),
      err => err.agentCode === "upload_root_missing" && /disk full/.test(err.message),
    );
    assert.equal(rootFailHarness.manager._sessions.size, 0, "no broken session leaked when ensureBrandRoots fails");
  } finally {
    await rootFailHarness.manager.shutdown();
  }

  // 3. brands.list hides holder.session_id on bootstrap/unowned queries (#16), exposes on management;
  //    events.poll accepts BOTH { since, max_events } AND { since_seq, limit };
  //    attachSession enforces brand maxSessions on crash recovery;
  //    shutdown() settles pending handoff.wait cleanly & clears all timers.
  const { manager } = await loadAgentManagerHarness();
  try {
    const s = await manager.dispatch("session.start", {
      brand: "TestB", client_name: "ops-bot", client_id: "ops-1", purpose: "audit",
    }, { connectionId: "conn-audit" });

    const bootstrapList = await manager.dispatch("brands.list", {}, { authScope: "bootstrap" });
    const unownedList = await manager.dispatch("brands.list", {});
    const mgmtList = await manager.dispatch("brands.list", {}, { authScope: "management" });
    for (const res of [bootstrapList, unownedList]) {
      const b = res.brands.find(x => x.uuid === "brand-b");
      assert.equal(b.holder.client_name, "ops-bot");
      assert.equal("session_id" in b.holder, false, "holder.session_id must be hidden on bootstrap/unowned queries");
      assert.equal("session_id" in b.holders[0], false, "holders[*].session_id must be hidden on bootstrap/unowned queries");
    }
    const bMgmt = mgmtList.brands.find(x => x.uuid === "brand-b");
    assert.equal(bMgmt.holder.session_id, s.session_id, "management scope exposes holder.session_id");

    // events.poll supports BOTH { since, max_events } AND { since_seq, limit }
    const sess = manager._sessions.get(s.session_id);
    sess.events.emit("tab_opened", { tab_id: "ev-1", url: "https://example.com/1" });
    sess.events.emit("tab_opened", { tab_id: "ev-2", url: "https://example.com/2" });
    sess.events.emit("tab_opened", { tab_id: "ev-3", url: "https://example.com/3" });
    const legacyPoll = await manager.dispatch("events.poll", { session_id: s.session_id, since: 0, max_events: 2 });
    assert.equal(legacyPoll.events.length, 2);
    assert.equal(legacyPoll.events[0].tab_id, "ev-1");
    const modernPoll = await manager.dispatch("events.poll", { session_id: s.session_id, since_seq: legacyPoll.next_seq, limit: 2 });
    assert.equal(modernPoll.events.length, 1);
    assert.equal(modernPoll.events[0].tab_id, "ev-3");

    // attachSession enforces brand maxSessions=1 on recovery when brand is already at capacity.
    manager._recoveredSessions.set("rec-over-cap", {
      id: "rec-over-cap",
      brandUuid: "brand-b",
      brandName: "TestB",
      userContextId: 11,
      tokenHash: "unused",
      expiresAt: Date.now() + 60_000,
      hardExpiresAt: Date.now() + 3600_000,
      ttlMs: 60_000,
      allowedOrigins: ["https://example.com"],
      requestedOriginPatterns: ["https://example.com"],
      requestedNarrowOrigins: false,
      lastTabs: [],
    });
    // Force exact tokenHash match using SHA-256 of session_token
    manager._recoveredSessions.get("rec-over-cap").tokenHash = crypto.createHash("sha256").update(s.session_token).digest("hex");
    await assert.rejects(
      () => manager.attachSession({ session_id: "rec-over-cap", session_token: s.session_token }),
      err => err.agentCode === "session_exists",
      "recovery attachSession must enforce brand maxSessions",
    );

    // shutdown() settles pending handoff.wait promises immediately & clears all timers!
    const tab = await manager.dispatch("tab.open", { session_id: s.session_id, url: "about:blank" });
    const req = await manager.dispatch("handoff.request", {
      session_id: s.session_id, tab_id: tab.tab_id, reason: "review", timeout_s: 300,
    });
    const waitPromise = manager.dispatch("handoff.wait", {
      session_id: s.session_id, handoff_id: req.handoff_id, timeout_s: 300,
    });
    // Also trigger orphan timer before shutdown to ensure shutdown clears it too.
    manager.onConnectionClosed("conn-audit");
    const t0 = Date.now();
    await manager.shutdown();
    const waitResult = await waitPromise;
    assert.equal(waitResult.status, "cancelled", "shutdown must settle pending handoff.wait");
    assert.ok(Date.now() - t0 < 1000, "shutdown settled handoff.wait promptly without waiting for 300s timer");
    assert.equal(manager._sessions.size, 0);
    assert.equal(manager._handoffs.size, 0);
  } finally {
    await manager.shutdown();
  }
});
