import test from "node:test";
import assert from "node:assert/strict";
import { createGeckoModuleLoader } from "./_helpers/load_gecko_module.mjs";
import {
  isAllowedSrcdocSubframe, isNavigationAllowed, isSubframeAllowed,
} from "../../overlay/browser/components/brandbrowser/core/BrandAgentProtocol.mjs";

const ROOT = "overlay/browser/components/brandbrowser/";
const ORIGIN = "https://editor.test";
const FRAME = "https://frame.test";
const SRC = "about:srcdoc";
const cp = { TYPE_DOCUMENT: 6, TYPE_SUBDOCUMENT: 7, ACCEPT: 1, REJECT_REQUEST: -1 };
const loader = createGeckoModuleLoader({
  mocks: {
    "resource:///modules/brandbrowser/BrandCatalog.sys.mjs": { BrandCatalog: {} },
    "resource:///modules/brandbrowser/BrandTunnelManager.sys.mjs": { BrandTunnelManager: {} },
    "resource:///modules/brandbrowser/BrandAgentFileBroker.sys.mjs": { BrandAgentFileBroker: {} },
    "resource:///modules/brandbrowser/BrandFileGuard.sys.mjs": {},
  },
  globals: {
    Ci: { nsIContentPolicy: cp },
    Services: {},
    IOUtils: { read: async () => new Uint8Array([42]) },
  },
});
const { agentContentLoadDecision } = loader.load(ROOT + "actors/child/AgentContentPolicy.sys.mjs");
const { BrandAgentSessionService } = loader.load(ROOT + "agent/BrandAgentSessionService.sys.mjs");
const { BrandAgentHandoffService } = loader.load(ROOT + "agent/BrandAgentHandoffService.sys.mjs");
const { BrandAgentNetworkObserver } = loader.load(ROOT + "agent/BrandAgentNetworkObserver.sys.mjs");
const { BrandAgentArtifactsAndMedia } = loader.load(ROOT + "agent/BrandAgentArtifactsAndMedia.sys.mjs");

function fixture() {
  const timers = new Set();
  const clock = {
    time: Date.now(),
    now: () => clock.time,
    setTimer(fn, ms) {
      const timer = { fn, ms };
      timers.add(timer);
      return timer;
    },
    clearTimer: timer => timers.delete(timer),
  };
  const service = new BrandAgentSessionService(clock);
  const { registry, policyEnforcer, tabController } = service;
  const session = registry.registerSession({
    id: "s", userContextId: 4, status: "active", allowedOrigins: [ORIGIN], frameOrigins: [FRAME],
    createdAt: clock.time, expiresAt: clock.time + 10000, hardExpiresAt: clock.time + 600000,
    idleTtlMs: 10000, stagedAssets: new Map(), uploadRoot: "/upload",
  });
  const top = { id: 1, agentJobOwnerId: session.jobOwnerId };
  top.top = top;
  const browser = { browsingContext: top, currentURI: { spec: ORIGIN } };
  const record = tabController.createTabRecord(session, { id: "t", tab: {}, browser, url: ORIGIN });
  return { clock, timers, service, registry, policyEnforcer, tabController, session, top, record };
}

const principal = { originNoSuffix: ORIGIN, originAttributes: { userContextId: 4 } };

test("srcdoc requires an explicit inherited HTTP(S) origin and honors temporary policy expiry", () => {
  const policy = { extraOrigins: [ORIGIN], extraOriginsExpiresAt: 50 };
  const info = { loadingPrincipal: principal };
  assert.equal(isAllowedSrcdocSubframe(" ABOUT:SRCDOC ", policy, info, 49), true);
  assert.equal(isAllowedSrcdocSubframe(SRC, policy, info, 50), false);
  assert.equal(isAllowedSrcdocSubframe(SRC, { navigateAllow: ["http://editor.test"] },
    { triggeringPrincipal: { originNoSuffix: "http://editor.test" } }), true);
  assert.equal(isNavigationAllowed(SRC, { navigateAllow: ["*"] }), false);
  assert.equal(isSubframeAllowed(SRC, { frameAllow: ["*"] }), false);
  for (const value of ["about:blank", "about:config", "about:srcdoc#x", "about:srcdoc?x", ORIGIN, null]) {
    assert.equal(isAllowedSrcdocSubframe(value, policy, info, 49), false);
  }
});

test("child and parent enforce srcdoc container, principal, top-level and DOM boundaries", async () => {
  const { policyEnforcer, top, session, clock } = fixture();
  const policies = await policyEnforcer.publishContentPolicies();
  const shared = new Map([["BrandBrowser:AgentPolicies", policies]]);
  const child = { id: 2, top };
  const uri = { spec: SRC };
  function check(p, load, dom, context = child, loadingPrincipal = null) {
    const info = {
      targetBrowsingContext: context, externalContentPolicyType: context === top ? 6 : 7,
      triggeringPrincipal: p, loadingPrincipal,
    };
    assert.equal(agentContentLoadDecision(uri, info, shared), load ? cp.ACCEPT : cp.REJECT_REQUEST);
    assert.equal(policyEnforcer.mayLoadDocument(uri, info), load);
    const global = { browsingContext: context, documentPrincipal: p ?? loadingPrincipal, documentURI: uri };
    context.currentWindowGlobal = global;
    assert.equal(policyEnforcer.isWindowAuthorized(global), dom);
    context.currentWindowGlobal = null;
    assert.equal(policyEnforcer.isWindowAuthorized(global), false);
  }
  check(principal, true, true);
  check(null, true, true, child, principal);
  check(principal, false, false, top);
  check(null, false, false);
  check({ ...principal, originNoSuffix: FRAME }, true, false);
  check({ originNoSuffix: ORIGIN }, true, false);
  for (const invalid of [
    { isSystemPrincipal: true }, { isNullPrincipal: true },
    { originAttributes: { userContextId: 4, privateBrowsingId: 1 } },
    { originAttributes: { userContextId: 0 } },
    { originAttributes: { userContextId: 8 } },
    { originNoSuffix: "about:blank" }, { originNoSuffix: "file:///tmp" },
    { originNoSuffix: "https://blocked.test" }, { originNoSuffix: "" },
  ]) {
    check({ ...principal, ...invalid }, false, false, child, principal);
  }
  session.expiresAt = clock.time;
  policies.get(session.jobOwnerId).expiresAt = 0;
  check(principal, false, false);
});

test("srcdoc requires a nonzero container on the published lease", async () => {
  const { policyEnforcer, session, top } = fixture();
  const policies = await policyEnforcer.publishContentPolicies();
  const lease = policies.get(session.jobOwnerId);
  const shared = new Map([["BrandBrowser:AgentPolicies", policies]]);
  const info = {
    targetBrowsingContext: { top }, externalContentPolicyType: cp.TYPE_SUBDOCUMENT,
    triggeringPrincipal: { ...principal, originAttributes: { userContextId: 0 } },
  };
  const uri = { spec: SRC };
  session.userContextId = 0;
  lease.userContextId = 0;
  assert.equal(agentContentLoadDecision(uri, info, shared), cp.REJECT_REQUEST);
  assert.equal(policyEnforcer.mayLoadDocument(uri, info), false);
  const global = {
    browsingContext: info.targetBrowsingContext, documentPrincipal: info.triggeringPrincipal, documentURI: uri,
  };
  info.targetBrowsingContext.currentWindowGlobal = global;
  assert.equal(policyEnforcer.isWindowAuthorized(global), false);
  delete lease.userContextId;
  info.triggeringPrincipal = principal;
  assert.equal(agentContentLoadDecision(uri, info, shared), cp.REJECT_REQUEST);
  info.triggeringPrincipal = { originNoSuffix: ORIGIN };
  assert.equal(agentContentLoadDecision(uri, info, shared), cp.REJECT_REQUEST);
});

function networkFixture() {
  const { registry, policyEnforcer, record, top } = fixture();
  const observer = new BrandAgentNetworkObserver({ registry, policyEnforcer });
  let id = 0;
  const start = (type = 6, responseStatus = 200, status = 0) => {
    const channel = {
      channelId: ++id, URI: { spec: ORIGIN }, responseStatus, status,
      loadInfo: { targetBrowsingContext: top, externalContentPolicyType: type },
    };
    observer.onHttpModifyRequest(channel);
    return channel;
  };
  return { observer, record, start };
}

test("document headers are lowercase, limited to challenge signals and replaced on retry or navigation", () => {
  const { observer, record, start } = networkFixture();
  const doc = start(6, 403);
  doc.visitResponseHeaders = visitor => {
    visitor.visitHeader("CF-Mitigated", "challenge");
    visitor.visitHeader("Set-Cookie", "secret");
  };
  doc.getResponseHeader = name => name === "x-amzn-waf-action" ? "captcha" : null;
  observer.onHttpExamineResponse(doc);
  const headers = record.lastDocumentHeaders;
  assert.deepEqual({ ...headers }, { "cf-mitigated": "challenge", "x-amzn-waf-action": "captcha" });
  assert.equal(record.lastHttpStatus, 403);
  for (const type of [7, 11]) {
    const other = start(type, 201, 0x804b000e);
    observer.onHttpExamineResponse(other);
    observer.onHttpStopRequest(other);
    assert.equal(record.lastDocumentHeaders, headers);
    assert.equal(record.lastHttpStatus, 403);
    assert.equal(record.lastNetError, null);
  }
  doc.responseStatus = 200;
  doc.visitResponseHeaders = visitor => visitor.visitHeader("CF-Mitigated", "  ");
  doc.getResponseHeader = () => { throw new Error("missing header"); };
  observer.onHttpExamineResponse(doc);
  assert.notEqual(record.lastDocumentHeaders, headers);
  assert.deepEqual(Object.keys(record.lastDocumentHeaders), []);
  assert.equal(record.lastHttpStatus, 200);
  doc.status = 0x804b000e;
  observer.onHttpStopRequest(doc);
  assert.equal(record.lastNetError, "NS_ERROR_NET_TIMEOUT");
  const next = start(6, 204);
  assert.equal(record.lastDocumentHeaders, null);
  assert.equal(record.lastHttpStatus, null);
  assert.equal(record.lastNetError, null);
  observer.onHttpStopRequest(next);
  assert.equal(record.lastHttpStatus, 204);
});

test("late channels cannot replace current metadata and HTTP transitions are not network failures", () => {
  const { observer, record, start } = networkFixture();
  const old = start(6, 503, 0x804b000e);
  old.getResponseHeader = () => "challenge";
  const doc = start(6, 201);
  observer.onHttpExamineResponse(doc);
  observer.onHttpExamineResponse(old);
  observer.onHttpStopRequest(old);
  assert.equal(record.lastHttpStatus, 201);
  assert.deepEqual(Object.keys(record.lastDocumentHeaders), []);
  assert.equal(record.lastNetError, null);
  observer.onHttpStopRequest(doc);
  for (const [code, status] of [[302, 0x804b0003], [404, 0x804b0024], [500, 0x804b0023]]) {
    record.activeNavigation = {};
    const latest = start(6, code, status);
    record.activeNavigation = null;
    observer.onHttpExamineResponse(latest);
    latest.responseStatus = 0;
    observer.onHttpStopRequest(latest);
    assert.equal(record.lastHttpStatus, code);
    assert.equal(record.lastNetError, null);
  }
});

test("redirected channels sharing an active navigation cannot replace the latest document", () => {
  const { observer, record, start } = networkFixture();
  const statuses = [];
  record.activeNavigation = {
    noteResponseStatus(status) { statuses.push(status); },
    noteNetError(error) { assert.fail(error); },
  };
  const old = start(6, 302, 0x804b000e);
  const latest = start(6, 403);
  latest.getResponseHeader = name => name === "cf-mitigated" ? "challenge" : null;
  observer.onHttpExamineResponse(latest);
  observer.onHttpExamineResponse(old);
  observer.onHttpStopRequest(old);
  assert.deepEqual(statuses, [403]);
  assert.deepEqual({ ...record.lastDocumentHeaders }, { "cf-mitigated": "challenge" });
  assert.equal(record.lastHttpStatus, 403);
  assert.equal(record.lastNetError, null);
  observer.onHttpStopRequest(latest);
});

test("empty HTTP error responses retain the examined status when stop reports zero without a tracker", () => {
  const { observer, record, start } = networkFixture();
  for (const [code, status] of [[404, 0x804b0024], [503, 0x804b0023]]) {
    const doc = start(6, code, status);
    observer.onHttpExamineResponse(doc);
    doc.responseStatus = 0;
    observer.onHttpStopRequest(doc);
    assert.equal(record.lastHttpStatus, code);
    assert.equal(record.lastNetError, null);
  }
});

test("element padding is floored, clamped and clipped, with annotations scaled from the padded origin", async () => {
  const { session, registry, top, record } = fixture();
  let box = { x: 200, y: 150, width: 20, height: 10 };
  let source, outline, closed = 0;
  const context = {
    drawImage: (_, ...args) => { source = args.slice(0, 4); },
    strokeRect: (...args) => { outline = args; },
    measureText: () => ({ width: 12 }), fillText() {}, fillRect() {},
  };
  record.window = { document: { createElementNS: () => ({
    getContext: () => context,
    convertToBlob: async () => ({ arrayBuffer: async () => new ArrayBuffer(1) }),
  }) } };
  top.currentWindowGlobal = {
    browsingContext: top, documentPrincipal: principal, documentURI: { spec: ORIGIN },
    drawSnapshot: async () => ({ width: 500, height: 300, close() { closed++; } }),
  };
  const media = new BrandAgentArtifactsAndMedia({
    registry, actorResolver: () => ({
      inspectRef: async () => ({ outcome: "ready", box, interactive: true }),
    }),
  });
  const shot = options => media.capturePageScreenshot(session, { tab_id: "t", ref: "@e1", ...options });
  const result = await shot({ padding: 10.9, annotate: true, max_width: 20 });
  assert.deepEqual(source, [190, 140, 40, 30]);
  assert.deepEqual([result.width, result.height], [20, 15]);
  assert.deepEqual(outline, [5, 5, 10, 5]);
  await shot({ padding: 999 });
  assert.deepEqual(source, [72, 22, 276, 266]);
  for (const padding of [undefined, -5, "invalid"]) {
    await shot({ padding });
    assert.deepEqual(source, [200, 150, 20, 10]);
  }
  box = { x: 3, y: 4, width: 492, height: 290 };
  await shot({ padding: 10 });
  assert.deepEqual(source, [0, 0, 500, 300]);
  for (box of [
    { x: 200, y: 150, width: 0, height: 0 },
    { x: 550, y: 12, width: 5, height: 5 },
    { x: 700, y: 12, width: 5, height: 5 },
  ]) {
    assert.equal((await shot({ padding: 128 })).outcome, "not_visible");
  }
  await shot({ ref: null, padding: 20 });
  assert.deepEqual(source, [0, 0, 500, 300]);
  assert.equal(closed, 10);
});

function uploadFixture() {
  const { registry, session, record } = fixture();
  record.snapshotGen = 7;
  const calls = [];
  const asset = { asset_id: "a", name: "a.txt", path: "/stage/a", size: 1 };
  session.stagedAssets.set("a", asset);
  const inspected = {
    outcome: "ready", is_file_input: false, browsing_context_id: 3,
    inner_window_id: 20, principal_origin: ORIGIN,
  };
  const target = { outcome: "ready", is_file_input: true, multiple: false, target_ref: "@e2" };
  const actor = {
    inspectRef: async () => inspected,
    async resolveUploadTarget({ ref }, ctx) {
      calls.push("resolve");
      assert.equal(ref, "@e1");
      assert.deepEqual({ ...ctx }, {
        jobOwnerId: session.jobOwnerId, leaseEpoch: record.leaseEpoch, snapshotGen: 7,
      });
      return target;
    },
    async directUpload({ ref, assets, drop }, ctx) {
      calls.push(["direct", ref, drop, assets.length]);
      assert.equal(assets[0].bytes[0], 42);
      assert.equal(ctx.snapshotGen, 7);
      return { outcome: "done" };
    },
  };
  const media = new BrandAgentArtifactsAndMedia({
    registry, actorResolver: () => actor,
    fileBroker: {
      makeActionId: () => "action",
      armChooserGrant(grant) {
        calls.push("arm");
        assert.equal(grant.browsingContextId, 3);
        assert.equal(grant.innerWindowId, 20);
        assert.equal(grant.principalOrigin, ORIGIN);
        assert.deepEqual([...grant.paths], [asset.path]);
        return grant;
      },
      cancelChooserGrants() { calls.push("cancel"); },
      async stageFile() {
        calls.push("stage");
        return { ...asset, asset_id: "b", path: "/stage/b" };
      },
    },
    async performInput(s, action, params, grant) {
      calls.push(action);
      assert.equal(s, session);
      assert.equal(params.ref, "@e1");
      assert.equal(grant.actionId, "action");
      return { outcome: "done" };
    },
  });
  const upload = options => media.uploadFiles(session, { tab_id: "t", ref: "@e1", asset_ids: ["a"], ...options });
  return { actor, inspected, target, asset, calls, upload };
}

test("linked hidden inputs enforce multiplicity before staging and report the final target", async () => {
  const { actor, calls, upload, target } = uploadFixture();
  assert.equal((await upload({ path: "b" })).outcome, "multiple_not_allowed");
  assert.deepEqual(calls, ["resolve"]);
  target.multiple = true;
  const result = await upload({ paths: ["b"] });
  assert.deepEqual(calls.slice(1), ["resolve", "stage", ["direct", "@e2", false, 2]]);
  assert.equal(result.outcome, "done");
  assert.equal(result.target_ref, "@e2");
  assert.deepEqual(Array.from(result.files, f => f.asset_id), ["a", "b"]);
  actor.directUpload = async () => ({ outcome: "done", target_ref: "@e3" });
  assert.equal((await upload()).target_ref, "@e3");
});

test("unsafe upload resolutions never stage files, upload bytes or arm the chooser", async () => {
  const { calls, upload, target } = uploadFixture();
  for (const outcome of ["human_required", "not_interactable", "stale_ref", "lease_revoked"]) {
    target.outcome = outcome;
    assert.equal(await upload({ path: "b" }), target);
    assert.deepEqual(calls.splice(0), ["resolve"]);
  }
});

test("unlinked, oversized and unsupported uploads use the original chooser grant and clean it up", async () => {
  for (const mode of ["not_file_input", "ready_non_file", "oversized", "unsupported", "legacy"]) {
    const { actor, calls, target, asset, upload } = uploadFixture();
    if (mode === "not_file_input") target.outcome = mode;
    if (mode === "ready_non_file") target.is_file_input = false;
    if (mode === "oversized") asset.size = 64 * 1024 * 1024 + 1;
    if (mode === "unsupported") actor.directUpload = async () => ({ outcome: "unsupported" });
    if (mode === "legacy") delete actor.resolveUploadTarget;
    assert.equal((await upload()).outcome, "done");
    assert.deepEqual(calls, [...(mode === "legacy" ? [] : ["resolve"]), "arm", "click", "cancel"]);
  }
});

test("drop and native file input uploads skip trigger resolution", async () => {
  const { calls, upload, inspected } = uploadFixture();
  assert.equal((await upload({ drop: true })).dropped, true);
  inspected.is_file_input = true;
  assert.equal((await upload()).outcome, "done");
  assert.deepEqual(calls, [["direct", "@e1", true, 1], ["direct", "@e1", false, 1]]);
});

test("session extensions reschedule and publish only when a live lease grows, bounded by hard expiry", () => {
  const { service, session, clock, timers, policyEnforcer } = fixture();
  const published = [];
  policyEnforcer.publishContentPolicies = () => published.push(session.expiresAt);
  service.rescheduleSessionExpiry(session);
  const previous = session.expiryTimer;
  clock.time += 500;
  service.extendSessionForHandoff(session, session.hardExpiresAt + 5000);
  assert.equal(session.expiresAt, session.hardExpiresAt);
  assert.equal(session.lastActivityAt, clock.time);
  assert.equal(session.idleTtlMs, 10000);
  assert.equal(timers.has(previous), false);
  const updated = session.expiryTimer;
  assert.equal(updated.ms, session.hardExpiresAt - clock.time);
  service.extendSessionForHandoff(session, clock.time + 1000);
  service.extendSessionForHandoff(null, clock.time);
  session.status = "stopped";
  session.hardExpiresAt = null;
  service.extendSessionForHandoff(session, session.expiresAt + 10000);
  assert.equal(session.expiryTimer, updated);
  assert.deepEqual(published, [session.expiresAt]);
});

async function handoffFixture({ observeTab = null, fallback = false, hardMs = 600000 } = {}) {
  const f = fixture();
  const { service, registry, policyEnforcer, tabController, session, clock, record } = f;
  session.hardExpiresAt = clock.time + hardMs;
  // The mock browsing context has no Firefox viewport or network override APIs.
  Object.assign(tabController, {
    applyTabOverrides() {}, clearTabOverrides() {}, applyViewport() {}, restoreViewport() {},
  });
  const handoffs = new BrandAgentHandoffService({
    registry, policyEnforcer, tabController, ...clock, isHeadless: () => true,
    touchSession: s => service.touchSession(s),
    extendSessionForHandoff: fallback ? null : (s, target) => service.extendSessionForHandoff(s, target),
    observeTab,
  });
  handoffs._sendHandoffNotifications = () => {};
  service.rescheduleSessionExpiry(session);
  const entered = await handoffs.enterHumanHandoff(session, {
    tab_id: record.id, reason: "review", timeout_s: 120,
  });
  const handoff = registry.handoffs.get(entered.handoff_id);
  const wait = options => handoffs.handoffWait({ session_id: session.id, handoff_id: handoff.id, ...options });
  return { ...f, handoffs, handoff, entered, wait };
}

test("pending handoffs extend idle expiry and short polls keep the handoff open past stale idle deadlines", async () => {
  const { session, clock, record, handoff, wait, timers } = await handoffFixture();
  assert.equal(session.expiresAt, handoff.timeoutAt + 60000);
  assert.equal(session.expiryTimer.ms, 180000);
  assert.equal(record.state, "handoff");
  session.expiresAt = clock.time + 10;
  const pending = wait({ timeout_s: 2 });
  const [waiter] = handoff.waiters;
  assert.equal(waiter.timer.ms, 2000);
  assert.equal(session.expiresAt, clock.time + 62000);
  clock.time += 2000;
  timers.delete(waiter.timer);
  waiter.timer.fn();
  const payload = await pending;
  assert.equal(payload.status, "pending");
  assert.equal("observation" in payload, false);
  assert.equal(handoff.waiters.size, 0);
  assert.equal(timers.has(handoff.timer), true);
  assert.equal(session.lastActivityAt, clock.time);
});

test("fallback extension reschedules via touch and limits waits to remaining hard TTL", async () => {
  const { clock, session, handoff, wait, handoffs } = await handoffFixture({ fallback: true, hardMs: 30000 });
  assert.equal(session.expiresAt, session.hardExpiresAt);
  assert.equal(session.expiryTimer.ms, 30000);
  clock.time += 500;
  const pending = wait({ timeout_s: 3600 });
  assert.equal([...handoff.waiters][0].timer.ms, 29500);
  handoffs.resolveHandoffRecord(handoff, "cancelled");
  const payload = await pending;
  assert.equal(payload.status, "cancelled");
  assert.equal("observation" in payload, false);
  assert.equal(session.expiresAt, session.hardExpiresAt);
});

test("return observes the active tab under its new lease, with independent opt-outs and fresh later reads", async () => {
  let reads = 0;
  const { handoffs, handoff, wait, entered, session, clock, timers, record } = await handoffFixture({
    observeTab: async (s, tab) => ({
      id: s.id, epoch: tab.leaseEpoch, gen: tab.snapshotGen, state: tab.state, read: ++reads,
    }),
  });
  const withObservation = wait();
  const withoutObservation = wait({ include_observation: false });
  assert.equal(session.expiresAt, clock.time + 360000);
  clock.time += 15000;
  handoffs.resolveHandoffRecord(handoff, "returned");
  assert.equal(session.lastActivityAt, clock.time);
  assert.equal(record.state, "active");
  assert.ok(record.leaseEpoch > entered.lease_epoch);
  assert.equal(handoff.waiters.size, 0);
  assert.equal(timers.size, 1);
  const result = await withObservation;
  assert.equal(result.status, "returned");
  assert.deepEqual(result.observation, {
    id: session.id, epoch: result.lease_epoch, gen: 1, state: "active", read: 1,
  });
  assert.equal("observation" in await withoutObservation, false);
  clock.time += 2000;
  assert.equal((await wait()).observation.read, 2);
  assert.equal(session.lastActivityAt, clock.time);
  const legacy = await handoffs.finalizeHandoffRequest(session.id, entered, true);
  assert.equal(legacy.observation.read, 3);
  const optedOut = await handoffs.finalizeHandoffRequest(session.id, entered, true, false);
  assert.equal("observation" in optedOut, false);
  assert.equal(reads, 3);
});

test("a session stopped or invalidated as a handoff returns skips observation", async () => {
  for (const change of [{ status: "stopped" }, { policyInvalid: true }]) {
    let reads = 0;
    const { handoffs, handoff, session, wait } = await handoffFixture({
      observeTab: async () => ({ read: ++reads }),
    });
    const pending = wait();
    handoffs.resolveHandoffRecord(handoff, "returned");
    Object.assign(session, change);
    const result = await pending;
    assert.equal(result.status, "returned");
    assert.equal("observation" in result, false);
    assert.equal(reads, 0);
  }
});

test("observation failures, inactive tabs and foreign waits cannot expose page data", async () => {
  let calls = 0;
  const { handoffs, handoff, wait, registry, clock, record } = await handoffFixture({
    async observeTab() {
      if (++calls === 1) throw new Error("tab closed");
      return { outcome: "lease_revoked" };
    },
  });
  registry.registerSession({ id: "other", expiresAt: clock.time + 10000 });
  await assert.rejects(wait({ session_id: "other" }), { agentCode: "handoff_not_found" });
  handoffs.resolveHandoffRecord(handoff, "returned");
  for (const state of ["active", "active", "handoff"]) {
    record.state = state;
    const result = await wait();
    assert.equal(result.status, "returned");
    assert.equal("observation" in result, false);
  }
  assert.equal(calls, 2);
});
