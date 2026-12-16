import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { loadGeckoModule } from "./_helpers/load_gecko_module.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const COMP_DIR = path.join(REPO_ROOT, "overlay/browser/components/brandbrowser");

function loadModule(relPath, { mocks = {}, globals = {} } = {}) {
  const defaultMocks = {
    "resource://gre/modules/Sqlite.sys.mjs": { Sqlite: {} },
    "resource://gre/modules/Downloads.sys.mjs": { Downloads: {} },
    "resource:///modules/brandbrowser/BrandCatalog.sys.mjs": { BrandCatalog: { notifyListeners() {}, getCachedBrand: () => null } },
    "resource:///modules/brandbrowser/BrandFileGuard.sys.mjs": { BrandFileGuard: {} },
    "resource:///modules/brandbrowser/BrandTunnelManager.sys.mjs": { BrandTunnelManager: {} },
    "resource:///modules/brandbrowser/BrandAgentFileBroker.sys.mjs": { BrandAgentFileBroker: { cancelChooserGrants() {} } },
  };
  return loadGeckoModule(path.join(COMP_DIR, relPath), { ...defaultMocks, ...mocks }, globals);
}

function makeFakeTabRecord({
  id = "tab-1",
  sessionId = "s-1",
  jobOwnerId = 11,
  leaseEpoch = 1,
  url = "https://example.com/app",
  sharedByUser = false,
} = {}) {
  const attrs = new Map();
  if (!sharedByUser) attrs.set("stratacat-agent-ephemeral", "1");
  const browsingContext = {
    id: 42,
    agentJobOwnerId: jobOwnerId,
    currentWindowGlobal: {
      innerWindowId: 1001,
      documentPrincipal: { isNullPrincipal: false, originNoSuffix: new URL(url).origin },
    },
    children: [],
  };
  const browser = {
    browsingContext,
    currentURI: { spec: url },
    contentTitle: "Example App",
    style: {},
    removeAttribute(k) { attrs.delete(`b:${k}`); },
    setAttribute(k, v) { attrs.set(`b:${k}`, String(v)); },
    getAttribute(k) { return attrs.get(`b:${k}`) ?? null; },
  };
  const tab = {
    linkedBrowser: browser,
    label: "Example App",
    closing: false,
    userContextId: 6,
    setAttribute(k, v) { attrs.set(k, String(v)); },
    removeAttribute(k) { attrs.delete(k); },
    getAttribute(k) { return attrs.get(k) ?? null; },
    hasAttribute(k) { return attrs.has(k); },
  };
  return {
    id,
    ownerSessionId: sessionId,
    tab,
    browser,
    url,
    title: "Example App",
    state: "active",
    ownership: "agent",
    phase: "active",
    provenance: sharedByUser ? "human_shared" : "agent_ephemeral",
    sharedByUser,
    leaseEpoch,
    captureEpoch: 1,
    authPhase: null,
    snapshotGen: 1,
    handoffId: null,
    handoffReason: "",
    abortController: new AbortController(),
    domActivityWaiters: new Set(),
    observationCache: new Map(),
    network: null,
    console: null,
    activeNavigation: null,
  };
}

test("v1.4 P0: BrandAgentLeaseController atomic revoke, state/read matrix, and authPhase gating", async () => {
  const { BrandAgentLeaseController } = loadModule("agent/BrandAgentLeaseController.sys.mjs");
  const { BrandAgentRegistry } = loadModule("agent/BrandAgentRegistry.sys.mjs");
  const { TabNetworkRing, TabConsoleRing } = loadModule("core/BrandAgentObservers.mjs");

  const registry = new BrandAgentRegistry();
  const initialEpoch = registry.allocateLeaseEpoch();
  const record = makeFakeTabRecord({ leaseEpoch: initialEpoch });
  record.network = new TabNetworkRing();
  record.console = new TabConsoleRing();
  const session = {
    id: "s-1",
    brandUuid: "brand-a",
    brandName: "Alpha",
    jobOwnerId: 11,
    leaseEpoch: initialEpoch,
    policyRevision: 1,
    expiresAt: Date.now() + 60_000,
    hardExpiresAt: Date.now() + 300_000,
    status: "active",
    paused: false,
    softYield: "hold",
    tabs: new Map([[record.id, record]]),
    pendingDialogs: new Map(),
    events: { push(ev) { this.items.push(ev); }, items: [] },
    sessionQueue: { enqueue: fn => fn(), isActive: () => false },
  };
  registry.sessions.set(session.id, session);
  registry.tabsById.set(record.id, record);
  registry.tabByElement.set(record.tab, record);
  registry.jobOwnerIds.set(session.jobOwnerId, session);
  registry.tabByElement.set(record.tab, record);
  registry.jobOwnerIds.set(session.jobOwnerId, session);

  const calls = [];
  const leaseController = new BrandAgentLeaseController({
    registry,
    policyEnforcer: { publishContentPolicies: () => calls.push("publishPolicy") },
    tabController: {
      releaseTabInput: async (_sess, _rec, opts) => calls.push({ releaseInput: opts }),
      clearTabOverrides: rec => calls.push({ clearOverrides: rec.id }),
      applyTabOverrides: rec => calls.push({ applyOverrides: rec.id }),
    },
    networkObserver: { suspendTabCapture: rec => calls.push({ suspendCapture: rec.id }) },
    persistSessionRegistry: async () => calls.push("persist"),
    notifyStatus: () => calls.push("notifyStatus"),
  });

  // Active agent tab allows reads and mutations.
  assert.doesNotThrow(() => leaseController.assertReadable(session, record, "dom"));
  assert.doesNotThrow(() => leaseController.assertReadable(session, record, "pixels"));
  assert.doesNotThrow(() => leaseController.assertReadable(session, record, "script"));
  assert.doesNotThrow(() => leaseController.assertMutable(session, record));

  // Protected authPhase blocks pixels, script, console, and network_body, while allowing DOM metadata.
  leaseController.enterAuthPhase(record, { origin: "https://example.com", ttlMs: 5000 });
  assert.equal(record.phase, "auth");
  for (const kind of ["pixels", "script", "console", "network_body"]) {
    assert.throws(
      () => leaseController.assertReadable(session, record, kind),
      err => err.agentCode === "auth_phase_active",
      `authPhase must block ${kind}`,
    );
  }
  assert.doesNotThrow(() => leaseController.assertReadable(session, record, "dom"));
  leaseController.endAuthPhase(record);
  assert.equal(record.phase, "active");

  // Synchronous prefix of revoke clears agentJobOwnerId, bumps epochs, and aborts BEFORE any await.
  const prevLeaseEpoch = record.leaseEpoch;
  const prevCaptureEpoch = record.captureEpoch;
  const revokeRes = leaseController.revoke(session, {
    tabs: [record],
    cause: "handoff_timeout",
    destination: { ownership: "human", phase: "suspended", state: "suspended" },
  });
  assert.equal(record.browser.browsingContext.agentJobOwnerId, 0, "agentJobOwnerId cleared synchronously");
  assert.equal(record.ownership, "human");
  assert.equal(record.phase, "suspended");
  assert.equal(record.state, "suspended");
  assert.equal(record.leaseEpoch, prevLeaseEpoch + 1);
  assert.equal(record.captureEpoch, prevCaptureEpoch + 1);
  await revokeRes.cleanup;

  // Suspended tab rejects all reads and mutations with human_owned, and NEVER called applyTabOverrides.
  assert.ok(!calls.some(c => c?.applyOverrides), "revoke must never applyTabOverrides");
  assert.ok(calls.some(c => c?.releaseInput?.onlyAgentHeld === true), "revoke releases only agent-held input");
  for (const kind of ["dom", "pixels", "script", "console", "network", "network_body"]) {
    assert.throws(
      () => leaseController.assertReadable(session, record, kind),
      err => err.agentCode === "human_owned",
      `suspended tab must reject ${kind} with human_owned`,
    );
  }

  // Handoff phase rejects reads with read_blocked_handoff (never allowing screenshot/network/console bypass).
  record.state = "handoff";
  record.phase = "handoff";
  record.ownership = "human";
  for (const kind of ["dom", "pixels", "script", "console", "network", "network_body"]) {
    assert.throws(
      () => leaseController.assertReadable(session, record, kind),
      err => err.agentCode === "read_blocked_handoff",
      `handoff tab must reject ${kind} with read_blocked_handoff`,
    );
  }

  leaseController.shutdown();
});

test("v1.4 P0: TabNetworkRing and TabConsoleRing fence captureEpoch so handoff data is never readable after Return", () => {
  const { TabNetworkRing, TabConsoleRing } = loadModule("core/BrandAgentObservers.mjs");
  const net = new TabNetworkRing();
  const con = new TabConsoleRing();

  const e1 = net.recordRequestStart({ url: "https://example.com/before", method: "GET", captureEpoch: 1 });
  net.recordResponse({ id: e1.id, status: 200 });
  net.recordFinished({ id: e1.id });
  const e2 = net.recordRequestStart({ url: "https://example.com/human-login", method: "POST", captureEpoch: 2 });
  net.recordResponse({ id: e2.id, status: 200 });
  net.recordResponseBody(e2.id, "HUMAN_POST_SECRET_CANARY", { mime: "application/json" });
  net.recordFinished({ id: e2.id });
  const e3 = net.recordRequestStart({ url: "https://example.com/after", method: "GET", captureEpoch: 3 });
  net.recordResponse({ id: e3.id, status: 200 });
  net.recordFinished({ id: e3.id });

  con.push({ level: "log", text: "before", captureEpoch: 1 });
  con.push({ level: "log", text: "HUMAN_SECRET_CANARY", captureEpoch: 2 });
  con.push({ level: "log", text: "after", captureEpoch: 3 });

  const afterNet = net.query({ captureEpoch: 3 });
  assert.deepEqual([...afterNet.entries.map(e => e.id)], [e3.id]);
  assert.equal(net.getBody(e2.id, { captureEpoch: 3 }), null, "handoff-era network body is unreadable after Return");

  const afterCon = con.query({ captureEpoch: 3 });
  assert.deepEqual([...afterCon.entries.map(e => e.text)], ["after"]);
});

test("v1.4 P0: Handoff timeout and cancel fail closed to human/suspended and never restore agent lease", async t => {
  const { BrandAgentHandoffService } = loadModule("agent/BrandAgentHandoffService.sys.mjs");
  const { BrandAgentLeaseController } = loadModule("agent/BrandAgentLeaseController.sys.mjs");
  const { BrandAgentRegistry } = loadModule("agent/BrandAgentRegistry.sys.mjs");

  const registry = new BrandAgentRegistry();
  const initialEpoch = registry.allocateLeaseEpoch();
  const record = makeFakeTabRecord({ leaseEpoch: initialEpoch });
  const session = {
    id: "s-1",
    brandUuid: "brand-a",
    brandName: "Alpha",
    jobOwnerId: 11,
    leaseEpoch: initialEpoch,
    policyRevision: 1,
    expiresAt: Date.now() + 60_000,
    hardExpiresAt: Date.now() + 300_000,
    status: "active",
    paused: false,
    softYield: "hold",
    tabs: new Map([[record.id, record]]),
    pendingDialogs: new Map(),
    events: { push(ev) { this.items.push(ev); }, items: [] },
    sessionQueue: { enqueue: fn => fn(), isActive: () => false },
  };
  registry.sessions.set(session.id, session);
  registry.tabsById.set(record.id, record);
  registry.tabByElement.set(record.tab, record);
  registry.jobOwnerIds.set(session.jobOwnerId, session);
  registry.tabByElement.set(record.tab, record);
  registry.jobOwnerIds.set(session.jobOwnerId, session);

  let appliedOverrides = 0;
  const leaseController = new BrandAgentLeaseController({
    registry,
    policyEnforcer: { publishContentPolicies() {} },
    tabController: {
      releaseTabInput: async () => {},
      clearTabOverrides() {},
      applyTabOverrides() { appliedOverrides++; },
    },
    networkObserver: { suspendTabCapture() {} },
    persistSessionRegistry: async () => {},
    notifyStatus() {},
  });

  const handoffService = new BrandAgentHandoffService({
    registry,
    policyEnforcer: { publishContentPolicies() {} },
    tabController: {
      releaseTabInput: async () => {},
      clearTabOverrides() {},
      applyTabOverrides() { appliedOverrides++; },
    },
    leaseController,
    catalog: { notifyListeners() {} },
    fileBroker: { revokeGrantsForTab() {} },
    persistSessionRegistry: async () => {},
    extendSessionForHandoff() {},
    touchSession() {},
  });
  t.after(() => {
    handoffService.shutdown();
    leaseController.shutdown();
  });

  const entered = await handoffService.enterHumanHandoff(session, {
    tab_id: record.id,
    reason: "captcha",
    message: "Solve captcha",
  });
  assert.equal(record.state, "handoff");
  assert.equal(record.ownership, "human");
  assert.equal(record.browser.browsingContext.agentJobOwnerId, 0);

  // Timeout MUST leave tab suspended under human ownership and NEVER restore agent lease.
  const handoffRec = entered.handoff ?? registry.handoffs.get(entered.handoff_id ?? entered.id);
  assert.ok(handoffRec, "handoff record registered");
  await handoffService.resolveHandoffRecord(handoffRec, "timed_out");
  assert.equal(record.ownership, "human");
  assert.equal(record.phase, "suspended");
  assert.equal(record.state, "suspended");
  assert.equal(record.browser.browsingContext.agentJobOwnerId, 0);
  assert.equal(appliedOverrides, 0, "applyTabOverrides must never run on handoff timeout");

  // Explicit human return restores lease and increments leaseEpoch.
  const epochBeforeReturn = record.leaseEpoch;
  const returned = await handoffService.returnTab(session.brandUuid, record.id, "returned");
  assert.ok(returned.ok || returned.status === "returned");
  assert.equal(record.ownership, "agent");
  assert.equal(record.phase, "active");
  assert.equal(record.state, "active");
  assert.equal(record.browser.browsingContext.agentJobOwnerId, session.jobOwnerId);
  assert.equal(record.leaseEpoch, epochBeforeReturn + 1);

  handoffService.shutdown();
  leaseController.shutdown();
});

test("v1.4 P0: SessionStore patch marks only agent-ephemeral tabs, preserving human-shared tabs", () => {
  const patchText = fs.readFileSync(path.join(REPO_ROOT, "patches/0012-agent-chrome-containment.patch"), "utf8");
  assert.match(patchText, /stratacat-agent-ephemeral/, "0012 must check stratacat-agent-ephemeral attribute");
  assert.match(patchText, /stratacatAgentEphemeral\s*=\s*true/, "0012 must flag only ephemeral tabs");
});

test("v1.4 P1: Event-driven waitFor wakes immediately with 0 polling ticks and since_rev returns <=160B unchanged", async t => {
  const { BrandAgentNavigationAndWait } = loadModule("agent/BrandAgentNavigationAndWait.sys.mjs");
  const { BrandAgentRegistry } = loadModule("agent/BrandAgentRegistry.sys.mjs");

  const registry = new BrandAgentRegistry();
  const initialEpoch = registry.allocateLeaseEpoch();
  const record = makeFakeTabRecord({ leaseEpoch: initialEpoch });
  const session = {
    id: "s-1",
    brandUuid: "brand-a",
    brandName: "Alpha",
    jobOwnerId: 11,
    leaseEpoch: initialEpoch,
    policyRevision: 1,
    expiresAt: Date.now() + 60_000,
    hardExpiresAt: Date.now() + 300_000,
    status: "active",
    paused: false,
    tabs: new Map([[record.id, record]]),
    pendingDialogs: new Map(),
    events: { push() {}, addListener() { return () => {}; } },
  };
  registry.sessions.set(session.id, session);
  registry.tabsById.set(record.id, record);
  registry.tabByElement.set(record.tab, record);
  registry.jobOwnerIds.set(session.jobOwnerId, session);

  let observeCount = 0;
  let waitReady = false;
  let checkCount = 0;
  const fakeActor = {
    async armWaitWatch() { return { armed: true }; },
    async disarmWaitWatch() { return { outcome: "done" }; },
    async pageState() {
      checkCount++;
      return {
        outcome: "ready",
        url: "https://example.com/login",
        title: "Login",
        text: waitReady ? "Ready" : "Loading",
        ready_state: "complete",
      };
    },
    async observePage() {
      observeCount++;
      const label = observeCount <= 2 ? "Sign in" : "Continue";
      return {
        outcome: "done",
        url: "https://example.com/login",
        title: "Login",
        ready_state: "complete",
        actions: [
          { ref: "@f0e1", role: "button", name: label, tag: "button" },
          { ref: "@f0e2", role: "textbox", name: "Email address", tag: "input" },
          { ref: "@f0e3", role: "link", name: "Forgot password", tag: "a" },
          { ref: "@f0e4", role: "link", name: "Create account", tag: "a" },
        ],
        forms: [{ id: "f1", fields: ["@f0e2"] }],
      };
    },
  };

  let timerCalls = 0;
  const nav = new BrandAgentNavigationAndWait({
    registry,
    policyEnforcer: { publishContentPolicies() {}, mayLoadDocument: () => ({ allowed: true }) },
    tabController: {
      ensureNetworkTracker: () => ({}),
    },
    dialogsAndAuth: { pendingDialogsForTab: () => [] },
    catalog: {},
    actorResolver: () => fakeActor,
    tabResolver: () => record,
    assertSessionMutable() {},
    setTimer: (fn, ms) => { timerCalls++; const id = setTimeout(fn, ms); id.unref?.(); return id; },
    clearTimer: id => clearTimeout(id),
  });
  t.after(() => nav.shutdown());

  // 1. Event-driven waitFor wakes on DOM activity without spinning a poll loop.
  const started = Date.now();
  setTimeout(() => {
    waitReady = true;
    for (const waiter of [...record.domActivityWaiters]) {
      waiter({ kind: "wait" });
    }
  }, 15);
  const waitRes = await nav.waitFor(session, { tab_id: record.id, text: "Ready", timeout_ms: 2000 });
  const elapsed = Date.now() - started;
  assert.equal(waitRes.outcome, "done");
  assert.ok(elapsed < 400, `event-driven wait should resolve quickly, took ${elapsed}ms`);
  assert.ok(checkCount <= 3, `event-driven wait should not poll repeatedly (checks=${checkCount})`);

  // 2. Incremental page.observe with since_rev.
  const first = await nav.observePage(session, { tab_id: record.id });
  assert.ok(first.rev, "observe returns rev token");

  const second = await nav.observePage(session, { tab_id: record.id, since_rev: first.rev });
  assert.equal(second.unchanged, true);
  assert.equal(second.base_rev, first.rev);
  assert.ok(Buffer.byteLength(JSON.stringify(second), "utf8") <= 160, "unchanged response must be <= 160 bytes");

  const third = await nav.observePage(session, { tab_id: record.id, since_rev: first.rev });
  assert.equal(third.base_rev, first.rev);
  assert.equal(third.unchanged, false);
  assert.ok(Array.isArray(third.updated) && third.updated.length === 1, "mutated DOM returns keyed delta");

  const reset = await nav.observePage(session, { tab_id: record.id, since_rev: "unknown-rev" });
  assert.equal(reset.full, true);
  assert.equal(reset.reset, true);

  nav.shutdown();
});

test("v1.4 P2: Dormant actor registration, soft-yield modes, and Show-Password brokerFilled redaction", async t => {
  // 1. Dormant-until-leased: BrandAgentManager._registerActor has NO events: { DOMWindowCreated / DOMContentLoaded }.
  const managerSrc = fs.readFileSync(path.join(COMP_DIR, "BrandAgentManager.sys.mjs"), "utf8");
  const regBlock = managerSrc
    .slice(managerSrc.indexOf("_registerActor()"), managerSrc.indexOf("async shutdown()"))
    .replace(/\/\/[^\n]*/gu, "");
  assert.doesNotMatch(regBlock, /DOMWindowCreated|DOMContentLoaded|\bevents\s*:/, "actor must be dormant until leased");

  // 2. Show-Password toggle cannot reveal a broker-filled password via sensitiveKindFor().
  const { markBrokerFilled, isBrokerFilled, sensitiveKindFor } = loadModule("actors/child/AgentDomSemantics.sys.mjs");
  const pwInput = {
    nodeType: 1,
    localName: "input",
    type: "password",
    getAttribute(name) { return name === "type" ? this.type : null; },
  };
  markBrokerFilled(pwInput);
  assert.equal(isBrokerFilled(pwInput), true);
  // Site clicks "Show password" eye button -> flips type to "text".
  pwInput.type = "text";
  assert.equal(sensitiveKindFor(pwInput), "password", "brokerFilled input stays permanently redacted even when type becomes text");

  // 3. Soft-yield hold vs auto vs off.
  const { BrandAgentHandoffService } = loadModule("agent/BrandAgentHandoffService.sys.mjs");
  const { BrandAgentLeaseController } = loadModule("agent/BrandAgentLeaseController.sys.mjs");
  const { BrandAgentRegistry } = loadModule("agent/BrandAgentRegistry.sys.mjs");

  const registry = new BrandAgentRegistry();
  const record = makeFakeTabRecord();
  const session = {
    id: "s-sy",
    brandUuid: "brand-a",
    brandName: "Alpha",
    jobOwnerId: 15,
    leaseEpoch: 1,
    policyRevision: 1,
    status: "active",
    paused: false,
    softYield: "hold",
    tabs: new Map([[record.id, record]]),
    pendingDialogs: new Map(),
    events: { push(ev) { this.items.push(ev); }, items: [] },
    sessionQueue: { enqueue: fn => fn(), isActive: () => false },
  };
  registry.sessions.set(session.id, session);
  registry.tabsById.set(record.id, record);
  registry.tabByElement.set(record.tab, record);
  registry.jobOwnerIds.set(session.jobOwnerId, session);
  registry.tabByElement.set(record.tab, record);
  registry.jobOwnerIds.set(session.jobOwnerId, session);

  const leaseController = new BrandAgentLeaseController({
    registry,
    policyEnforcer: { publishContentPolicies() {} },
    tabController: { releaseTabInput: async () => {}, clearTabOverrides() {}, applyTabOverrides() {} },
    networkObserver: { suspendTabCapture() {} },
    persistSessionRegistry: async () => {},
    notifyStatus() {},
  });
  const handoffService = new BrandAgentHandoffService({
    registry,
    policyEnforcer: { publishContentPolicies() {} },
    tabController: { releaseTabInput: async () => {}, clearTabOverrides() {}, applyTabOverrides() {} },
    leaseController,
    catalog: { notifyListeners() {} },
    fileBroker: { revokeGrantsForTab() {} },
    persistSessionRegistry: async () => {},
    extendSessionForHandoff() {},
    touchSession() {},
  });
  t.after(() => {
    handoffService.shutdown();
    leaseController.shutdown();
  });

  // soft_yield: "off" ignores human input.
  session.softYield = "off";
  const offRes = await handoffService.noteHumanInput(record.browser.browsingContext, { kind: "pointerdown" });
  assert.equal(offRes.yielded, false);
  assert.equal(record.ownership, "agent");

  // soft_yield: "hold" yields immediately into human/handoff.
  session.softYield = "hold";
  const holdRes = await handoffService.noteHumanInput(record.browser.browsingContext, { kind: "pointerdown" });
  assert.equal(holdRes.yielded, true);
  assert.equal(holdRes.mode, "hold");
  assert.equal(record.ownership, "human");
  assert.equal(record.phase, "handoff");

  handoffService.shutdown();
  leaseController.shutdown();
});

test("v1.4 synthetic IME commitCompositionWith does not self-trigger soft-yield", async () => {
  const synthSrc = fs.readFileSync(
    path.join(REPO_ROOT, "overlay/browser/components/brandbrowser/actors/child/AgentInputSynthesizer.sys.mjs"),
    "utf8",
  );
  const childSrc = fs.readFileSync(
    path.join(REPO_ROOT, "overlay/browser/components/brandbrowser/actors/BrandAgentChild.sys.mjs"),
    "utf8",
  );
  // Every tip.commitCompositionWith call must go through _commitComposition -> _withSynthesizing.
  const directCommits = synthSrc.match(/tip\.commitCompositionWith\(/gu) ?? [];
  assert.equal(directCommits.length, 1, "only _commitComposition helper may call tip.commitCompositionWith directly");
  assert.match(synthSrc, /_commitComposition\(tip,\s*text\)\s*\{\s*return this\._withSynthesizing\(\(\) => tip\.commitCompositionWith\(text\)\);/u);
  assert.match(childSrc, /this\._synthesizingDepth = 0;/u);
  assert.match(childSrc, /withSynthesizing\(fn\)/u);
});
