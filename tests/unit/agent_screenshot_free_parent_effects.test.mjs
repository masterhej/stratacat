import test from "node:test";
import assert from "node:assert/strict";
import { createGeckoModuleLoader } from "./_helpers/load_gecko_module.mjs";
import { TabNetworkRing } from "../../overlay/browser/components/brandbrowser/core/BrandAgentObservers.mjs";

const root = "overlay/browser/components/brandbrowser/";
const prefix = "resource:///modules/brandbrowser/";
const context = { jobOwnerId: 7, leaseEpoch: 3, snapshotGen: 4 };
const baseMocks = {
  [prefix + "BrandCatalog.sys.mjs"]: { BrandCatalog: {} },
  [prefix + "BrandTunnelManager.sys.mjs"]: { BrandTunnelManager: {} },
  [prefix + "BrandAgentFileBroker.sys.mjs"]: { BrandAgentFileBroker: {} },
  [prefix + "BrandFileGuard.sys.mjs"]: {},
};
const loader = createGeckoModuleLoader({
  mocks: {
    ...baseMocks,
    [prefix + "BrandAgentManager.sys.mjs"]: {
      BrandAgentManager: {
        isWindowAuthorized: global => global.allowed,
        isHandoffReadAuthorized: () => true,
      },
    },
  },
  globals: { JSWindowActorParent: class {}, Services: { io: { newURI: spec => ({ spec }) } } },
});
const { BrandAgentParent } = loader.load(root + "actors/BrandAgentParent.sys.mjs");
const { BrandAgentNavigationAndWait } = loader.load(root + "agent/BrandAgentNavigationAndWait.sys.mjs");
const bytes = obj => Buffer.byteLength(JSON.stringify(obj));
const plain = obj => structuredClone(obj);

function frameFixture() {
  const calls = [];
  function frame(id, spec, parent = null, allowed = true) {
    const actor = new BrandAgentParent();
    const global = {
      allowed, innerWindowId: id, documentURI: { spec }, getActor: () => actor,
      documentPrincipal: { isNullPrincipal: spec === "about:srcdoc" },
    };
    const bc = {
      id, currentWindowGlobal: global, children: [], agentJobOwnerId: 7,
      parent: parent?.browsingContext,
    };
    bc.top = bc.parent?.top ?? bc;
    bc.parent?.children.push(bc);
    actor.manager = global;
    actor.browsingContext = bc;
    actor.sendQuery = (message, args) => {
      const command = message.split(":")[1];
      calls.push({ id, command, args });
      assert.ok(global.allowed, "a blocked frame must never receive a query");
      if (command === "BindFrameElement") return { outcome: "ready", hostRef: "@e20", box: {} };
      if (command === "CaptureSnapshot") {
        const ref = id === 1 ? "@e1" : "@f1e1";
        return {
          inner_window_id: id, nodes_visited: 1, url: spec, title: "Page",
          frames: bc.children.map(child => ({ browsingContextId: child.id, ref: "@e" + child.id })),
          blockers: [{ ref, kind: "dialog" }], hidden_controls: [{ ref, role: "file" }],
          tree: { role: "document", children: [{ role: "button", name: "Save", ref }] },
          ...actor.snapshot,
        };
      }
      if (command === "CollectObserveSignals") {
        return { outcome: "done", url: spec, title: "Frame " + id, ready_state: "complete", ...actor.signals };
      }
      if (command === "DetectChallenge") return { outcome: "ready", challenge: actor.challenge };
      if (command === "ExtractPage") return { outcome: "done", url: spec, ...actor.extract(args) };
      if (command === "CollectEffects") return { outcome: "done", ...actor.effects };
      if (command === "InspectRef" || command === "ProjectFrameBox") {
        return { outcome: "ready", box: { x: 1, y: 2 } };
      }
      return { outcome: "done" };
    };
    return actor;
  }
  const top = frame(1, "https://site.test/");
  const child = frame(2, "https://site.test/editor", top);
  const blocked = frame(3, "https://user:pwd@hcaptcha.com/widget?token=secret#private", top, false);
  frame(4, "about:srcdoc", child, false);
  return { top, child, blocked, calls, frame };
}

test("observe merges frames in order, caps signals, adopts refs and reports metadata only", async () => {
  const { top, child, calls } = frameFixture();
  top.signals = {
    headings: ["Main"], actions: [{ ref: "@e2" }], markers: { passkey: true },
    textSample: "a".repeat(2000), messages: ["saved"], consent: { ref: "@e3" },
  };
  child.signals = {
    headings: Array(10).fill("Child"), actions: [{ ref: "@f1e1" }, { ref: "@f1e2" }],
    textSample: "b".repeat(2000), forms: Array(40).fill({ ref: "@f1e3" }),
    blockers: [{ kind: "dialog", ref: "@f1e4" }], markers: { hcaptcha: true },
    images: Array(18).fill({ alt: "Preview" }), errors: ["Error"], otpInputs: [{ name: "otp" }],
  };
  const raw = await top.observePage({ max_actions: 2 }, context);
  assert.equal(raw.title, "Frame 1");
  assert.equal(raw.frames.ok, 2);
  assert.equal(raw.frames.blocked, raw.blocked_frames);
  assert.equal(raw.frames.blocked[0].origin, "null");
  assert.equal(raw.frames.blocked[0].reason, "sandboxed_srcdoc");
  assert.equal(raw.frames.blocked[1].origin, "https://hcaptcha.com");
  assert.doesNotMatch(JSON.stringify(raw.frames), /widget|pwd|secret|private|sanitizedUrl/);
  assert.deepEqual(plain(raw.iframeSrcs), ["https://hcaptcha.com/widget"]);
  assert.equal(raw.textSample.length, 2500);
  assert.equal(raw.headings.length, 8);
  assert.equal(raw.forms.length, 32);
  assert.equal(raw.images.length, 15);
  assert.equal(raw.modal.ref, "@f1e4");
  assert.deepEqual(plain(raw.markers), { passkey: true, hcaptcha: true });
  assert.deepEqual(plain(raw.actions), [{ ref: "@e2" }, { ref: "@f1e1" }]);
  assert.deepEqual(calls.filter(c => c.command === "CollectObserveSignals").map(c => c.args.max_actions), [2, 1]);
  assert.equal(top._frameForRef("@f1e1").actor, child);
  calls.length = 0;
  const scoped = await top.observePage({ scope_ref: "@f1e1", include_images: false }, context);
  assert.equal(scoped.title, "Frame 2");
  assert.equal("images" in scoped, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].args.expectedSnapshotGen, 4);
  assert.equal(calls[0].args.leaseEpoch, 3);
  child.manager.innerWindowId++;
  for (const method of ["observePage", "extractPage"]) {
    assert.equal((await top[method]({ scope_ref: "@f1e1" }, context)).outcome, "stale_ref");
  }
  assert.equal(calls.length, 1);
});

test("discovery excludes revoked and missing actors even with seeded frames", async () => {
  const { top, child, calls, frame } = frameFixture();
  await top.observePage({}, context);
  child.manager.allowed = false;
  calls.length = 0;
  for (let i = 5; i <= 24; i++) frame(i, "data:text/plain,private", top, false).manager.getActor = () => null;
  const blockedOut = [];
  const map = await top.discoverChildFrames(top.browsingContext, { blockedOut });
  assert.equal(map.size, 1);
  assert.throws(() => map.clear(), /immutable/);
  assert.equal(blockedOut.length, 16);
  assert.equal(blockedOut[2].origin, "opaque");
  assert.equal((await top.observePage({}, context)).frames.ok, 1);
  assert.deepEqual(calls.map(c => c.id), [1]);
});

test("JSON, compact and diff snapshots include bounded cross-frame metadata", async () => {
  const { top, child } = frameFixture();
  for (const format of ["json", "compact"]) {
    const snap = await top.captureSnapshot({ ...context, format });
    assert.equal(snap.blockers[1].ref, "@f1e1");
    assert.equal(snap.hidden_controls.length, 2);
    assert.equal(snap.blocked_frames[1].ref, "@e3");
    assert.equal(snap.blocked_frames[1].origin, "https://hcaptcha.com");
    assert.doesNotMatch(JSON.stringify(snap.blocked_frames), /secret|widget|private/);
    const diff = await top.captureSnapshot({ ...context, format, diff_from_gen: snap.snapshot_gen });
    assert.equal(diff.unchanged, true);
    assert.equal(diff.blocked_frames.length, 2);
    child.snapshot = { blockers: Array(42).fill({ name: "彩".repeat(10) }), hidden_controls: Array(50).fill({}) };
    const capped = await top.captureSnapshot({ ...context, format });
    assert.equal(capped.blockers.length, 32);
    assert.equal(capped.hidden_controls.length, 32);
    for (const max_bytes of [256, 800, 2400]) {
      const small = await top.captureSnapshot({ ...context, format, max_bytes });
      assert.ok(bytes(small) <= max_bytes);
      assert.equal(small.truncated, true);
    }
    child.snapshot = null;
  }
});

test("forms default to allowed frames, text defaults to top and pages across frames on request", async () => {
  const { top, child, calls } = frameFixture();
  const extract = ({ mode, frameIndex, cursor = 0, max_chars = 20 }) => {
    if (mode === "forms") {
      const ref = frameIndex ? "@f1e9" : "@e9";
      return { forms: [{ ref, fields: [{ ref, name: "name" }] }] };
    }
    if (mode === "all") return { links: [{ text: "Link" }], tables: [{ rows: [] }] };
    const text = frameIndex ? "editor" : "main";
    return { text: text.slice(cursor, cursor + max_chars), total_chars: text.length };
  };
  top.extract = child.extract = extract;
  const forms = await top.extractPage({ mode: "forms", format: "compact" }, context);
  assert.equal(forms.forms.length, 2);
  assert.match(forms.forms_compact, /@e9[\s\S]*@f1e9/);
  assert.equal(forms.forms_compact, forms.compact_forms);
  assert.equal(forms.blocked_frames.length, 2);
  const queries = calls.filter(c => c.command === "ExtractPage");
  assert.ok(queries[1].args.max_chars < queries[0].args.max_chars);
  assert.equal((await top.extractPage({ mode: "forms", scope_ref: "@f1e9" }, context)).forms[0].ref, "@f1e9");
  assert.equal((await top.extractPage({ mode: "text" }, context)).text, "main");
  const options = { mode: "text", max_chars: 7, frames: "allowed" };
  const first = await top.extractPage(options, context);
  assert.equal(first.text, "main\ned");
  assert.equal(first.next_cursor, 7);
  const second = await top.extractPage({ ...options, cursor: first.next_cursor }, context);
  assert.equal(second.text, "itor");
  const all = await top.extractPage({ mode: "all", frames: "allowed" }, context);
  assert.equal(all.links.length, 2);
  assert.equal(all.tables.length, 2);
});

test("allowed frames merge structured data and keep grouped and unowned forms uniform", async () => {
  const { top, child } = frameFixture();
  const field = { ref: "@e1", name: "Email" };
  const group = { ref: "@f1e1", fields: [{ ref: "@f1e2", name: "City" }] };
  top.extract = ({ mode }) => mode === "forms" ? { forms: [field] } : {
    structured: { json_ld: [1], meta: { canonical: "top" }, microdata: [{ type: "Product" }] },
    total_chars: 80,
  };
  child.extract = ({ mode }) => mode === "forms" ? { forms: [group] } : {
    structured: { json_ld: [2], meta: { canonical: "child", description: "details" }, microdata: [{ type: "Offer" }] },
    total_chars: 100,
  };
  const forms = await top.extractPage({ mode: "forms" }, context);
  assert.deepEqual(plain(forms.forms), [{ name: "Unowned", fields: [field] }, group]);
  const result = await top.extractPage({ mode: "structured", frames: "allowed" }, context);
  assert.equal(result.total_chars, 180);
  assert.deepEqual(plain(result.structured), {
    json_ld: [1, 2], meta: { canonical: "top", description: "details" },
    microdata: [{ type: "Product" }, { type: "Offer" }],
  });
  const firstGroup = [{ name: "Unowned", fields: [field] }];
  top.extract = () => ({ forms: [field, { ref: "@e2", name: "Phone" }] });
  const limited = await top.extractPage({ mode: "forms", max_chars: JSON.stringify(firstGroup).length }, context);
  assert.deepEqual(plain(limited.forms), firstGroup);
  assert.equal(limited.truncated, true);
});

test("active authorized challenges win over blocked URL signals and passive badges", async () => {
  const { top, child, calls } = frameFixture();
  top.challenge = { type: "recaptcha_passive", passive: true };
  child.challenge = { type: "passkey" };
  assert.equal((await top.detectChallenge(context)).challenge.type, "passkey");
  child.challenge = null;
  const detected = await top.detectChallenge(context);
  assert.equal(detected.challenge.type, "hcaptcha");
  assert.equal(detected.blocked_frames.length, 2);
  assert.deepEqual(calls.filter(c => c.command === "DetectChallenge").map(c => c.id), [1, 2, 1, 2]);
});

test("effects route to target and top, widgets to target, handoff projection stays passive", async () => {
  const { top, child, calls } = frameFixture();
  await top.observePage({}, context);
  const params = { ref: "@f1e1" };
  top.effects = { dialog_opened: true, notices: ["saved"], lastMutationAt: 10 };
  child.effects = { invalid: [{ ref: params.ref }], errors: ["required"], dom_changed: true,
    dom_churn: "high", lastMutationAt: 20, opened: [{ ref: "@f1e2" }] };
  await top.armEffects(params, context);
  const effects = await top.collectEffects(params, context);
  await top.disarmEffects(params, context);
  for (const command of ["ArmEffects", "CollectEffects", "DisarmEffects"]) {
    assert.deepEqual(calls.filter(c => c.command === command).map(c => c.args.frameIndex), [1, 0]);
  }
  assert.equal(effects.lastMutationAt, 20);
  assert.ok(effects.dom_changed && effects.dialog_opened);
  assert.equal(effects.dom_churn, "high");
  assert.equal(effects.invalid[0].ref, params.ref);
  assert.equal(effects.notices[0], "saved");
  assert.equal(effects.opened[0].ref, "@f1e2");
  await top.performInput("set", params, context);
  await top.setField(params, context);
  await top.resolveUploadTarget(params, context);
  assert.deepEqual(calls.slice(-3).map(c => [c.id, c.command]), [
    [2, "SetField"], [2, "SetField"], [2, "ResolveUploadTarget"],
  ]);
  await top.inspectRef(params, { ...context, allowHandoffRead: true });
  assert.equal(calls.at(-1).command, "ProjectFrameBox");
  assert.equal(calls.at(-1).args.scrollIntoView, false);
});

function serviceFixture(parent = null) {
  const calls = [];
  const record = {
    id: "tab", state: "active", snapshotGen: 4, leaseEpoch: 3, network: new TabNetworkRing(),
    browser: {
      currentURI: { spec: "https://site.test/" }, contentTitle: "",
      browsingContext: { currentWindowGlobal: { innerWindowId: 1 } },
      loadURI(uri) { this.currentURI = uri; },
    },
  };
  const session = {
    jobOwnerId: 7, tabs: new Map([[record.id, record]]), downloads: new Map(), downloadsGen: 0,
  };
  const actor = {
    armEffects: (params, ctx) => calls.push(["arm", params.ref, ctx.leaseEpoch]),
    collectEffects() { calls.push(["collect"]); return actor.effects ?? {}; },
    disarmEffects: () => calls.push(["disarm"]),
    performInput(action, args) {
      calls.push([action, args.settle]);
      return actor.input?.(action, args) ?? { outcome: "done" };
    },
    observePage(params, ctx) {
      calls.push(["observe", ctx.snapshotGen, ctx.leaseEpoch]);
      return actor.raw ?? { outcome: "done" };
    },
    captureSnapshot: () => ({ snapshot_gen: 5, ...actor.snapshot }),
  };
  let now = 1000;
  const nav = new BrandAgentNavigationAndWait({
    now: () => now,
    setTimer(fn, ms) {
      return setImmediate(() => {
        now += ms;
        actor.tick?.(now - 1000);
        fn();
      });
    },
    clearTimer: clearImmediate,
    registry: {
      isLeaseCurrent: (owner, epoch, id) => owner === 7 && epoch === record.leaseEpoch && id === record.id,
      serializeTab: () => ({}),
    },
    tabController: { _verifyRouteReady() {}, awaitNavigation: () => ({ outcome: "loaded" }) },
    dialogsAndAuth: {
      raceWithTabSignals: (s, rec, fn) => fn(),
      pendingDialogsForTab: () => record.dialogs ?? [],
    },
    tabResolver: (s, id) => s.tabs.get(id),
    actorResolver: () => parent ?? actor,
    assertSessionMutable: () => calls.push(["mutable"]),
    uploadFiles(s, args) {
      calls.push(["upload", args.settle]);
      return actor.upload?.(s, args) ?? { outcome: "done", files: [] };
    },
  });
  return { actor, nav, record, session, calls, elapsed: () => now - 1000 };
}

const tab = { tab_id: "tab" };
const target = { ...tab, ref: "@e2" };

test("blocked invisible reCAPTCHA anchors stay passive through observation, detection and effects", async () => {
  const { top, blocked, calls } = frameFixture();
  const { nav, session, record } = serviceFixture(top);
  const anchor = "https://www.google.com/recaptcha/api2/anchor";
  blocked.manager.documentURI.spec = anchor + "?k=secret&size=InVisible&token=private#fragment";
  const raw = await top.observePage({}, context);
  assert.deepEqual(plain(raw.iframeSrcs), [anchor + "?size=invisible"]);
  const observation = await nav.observePage(session, tab);
  assert.equal(observation.frames.blocked[1].origin, "https://www.google.com");
  assert.equal(observation.kind, "captcha_passive");
  assert.equal(observation.needs_human, false);
  assert.equal("challenge" in observation, false);
  const detected = await top.detectChallenge(context);
  assert.equal(detected.challenge, null);
  const { effects } = await nav.performInput(session, "press_key", target);
  assert.equal(effects.verdict, "nothing_changed");
  assert.equal(effects.needs_human, false);
  assert.equal("challenge" in effects, false);
  assert.equal(record.lastChallenge, null);
  assert.doesNotMatch(JSON.stringify({ observation, detected, effects }), /secret|private|fragment|anchor|invisible/i);
  assert.equal(calls.some(call => call.id === 3), false);
  blocked.manager.documentURI.spec = anchor + "?size=normal&k=secret";
  assert.equal((await top.detectChallenge(context)).challenge.type, "recaptcha");
});

test("observation discards IPC results after tab removal or lease revocation without an epoch change", async () => {
  for (const revoke of ["tab", "lease"]) {
    const { nav, session, record, actor } = serviceFixture();
    const previous = record.lastChallenge = { type: "passkey" };
    actor.observePage = async () => {
      await Promise.resolve();
      if (revoke === "tab") session.tabs.delete(record.id);
      else nav.registry.isLeaseCurrent = () => false;
      return { outcome: "done", markers: { hcaptcha: true } };
    };
    assert.deepEqual(plain(await nav.observePage(session, tab)), { outcome: "lease_revoked" });
    assert.equal(record.leaseEpoch, context.leaseEpoch);
    assert.equal(record.lastChallenge, previous);
  }
});

test("snapshot budgets retain challenge and classification before payload, then generation and truncation", async () => {
  const { nav, session, actor } = serviceFixture();
  const challenge = { type: "hcaptcha", indicator: "hcaptcha_widget", confidence: 0.95 };
  actor.detectChallenge = () => ({ challenge });
  const minimal = { snapshot_gen: 5, truncated: true };
  const priority = { ...minimal, challenge, page_kind: "captcha", needs_human: true };
  const max_bytes = bytes(priority);
  for (const payload of [{ tree: { name: "猫".repeat(20) } }, { compact_tree: "猫".repeat(20) },
    { hidden_controls: [{}], blockers: [{}], blocked_frames: [{}], pending_dialogs: [{}] },
    { changes: [{}], refs_count: 4, omitted: 1, cursor: 0 }]) {
    actor.snapshot = { ...payload, title: "Page", url: "https://site.test", viewport: {} };
    const snapshot = await nav.capturePageSnapshot(session, { ...tab, max_bytes });
    assert.deepEqual(plain(snapshot), priority);
    assert.equal(bytes(snapshot), max_bytes);
  }
  const { top } = frameFixture();
  const real = serviceFixture(top);
  for (const limit of [bytes(minimal), 48, 80, 81]) {
    const snapshot = await real.nav.capturePageSnapshot(real.session, { ...tab, max_bytes: limit });
    assert.ok(bytes(snapshot) <= limit);
    assert.equal(snapshot.snapshot_gen, real.record.snapshotGen);
    assert.equal(snapshot.truncated, true);
  }
});

test("observe formats schema messages, excludes internal signals and enforces UTF-8 budgets", async () => {
  const { nav, session, record, actor, calls } = serviceFixture();
  actor.raw = {
    url: "https://site.test", title: "Page", ready_state: "interactive",
    textSample: "internal", iframeSrcs: ["https://site.test/editor?token=secret"],
    messages: ["Saved", "Required"], errors: ["Required", "Invalid"],
    images: [{ alt: "猫".repeat(300) }], actions: [{ ref: "@e1" }], forms: [{ ref: "@e2" }],
  };
  const obs = await nav.observePage(session, tab);
  assert.deepEqual(calls, [["mutable"], ["observe", 4, 3]]);
  assert.deepEqual(plain(obs.messages), [
    { kind: "error", text: "Required" }, { kind: "error", text: "Invalid" }, { kind: "notice", text: "Saved" },
  ]);
  for (const key of ["challenge", "human_reason", "textSample", "iframeSrcs", "errors"]) {
    assert.equal(key in obs, false);
  }
  const trimmed = await nav.observePage(session, { ...tab, max_bytes: 600 });
  assert.ok(bytes(trimmed) <= 600 && trimmed.truncated);
  assert.equal(trimmed.images.length, 0);
  assert.equal(trimmed.actions.length, 1);
  assert.equal("images" in await nav.observePage(session, { ...tab, include_images: false }), false);
  actor.raw.title = "猫".repeat(2000);
  record.dialogs = [{ message: "x".repeat(2000) }];
  const tiny = await nav.observePage(session, { ...tab, max_bytes: 256 });
  assert.ok(tiny.truncated && bytes(tiny) <= 256);
  actor.raw = { outcome: "stale_ref" };
  assert.equal(await nav.observePage(session, tab), actor.raw);
  record.state = "handoff";
  await assert.rejects(nav.observePage(session, { ...tab, _allowDuringReturn: true }), { agentCode: "handoff_pending" });
  record.state = "active";
  calls.length = 0;
  await nav.observePage(session, { ...tab, _allowDuringReturn: true });
  assert.deepEqual(calls, [["observe", 4, 3]]);
});

test("document headers classify observe, effects and snapshot and clear on blank navigation", async () => {
  const { nav, session, record, actor } = serviceFixture();
  record.lastDocumentHeaders = { "cf-mitigated": "challenge" };
  assert.equal((await nav.detectPageChallenge(session, record)).indicator, "cf_mitigated_header");
  const observation = await nav.observePage(session, tab);
  assert.equal(observation.human_reason, "captcha");
  assert.equal(record.lastChallenge, observation.challenge);
  const action = await nav.performInput(session, "click", target);
  assert.equal(action.effects.verdict, "challenge_appeared");
  assert.equal(action.effects.challenge.indicator, "cf_mitigated_header");
  const snapshot = await nav.capturePageSnapshot(session, tab);
  assert.equal(snapshot.page_kind, observation.kind);
  assert.equal(snapshot.needs_human, true);
  assert.equal(record.snapshotGen, 5);
  record.lastHttpStatus = 429;
  record.lastNetError = "error";
  await nav.navigateTab(session, { ...tab, url: "about:blank" });
  for (const key of ["lastDocumentHeaders", "lastHttpStatus", "lastNetError", "lastChallenge"]) {
    assert.equal(record[key], null);
  }
  actor.snapshot = { blockers: [{ kind: "dialog", ref: "@e1" }] };
  assert.equal((await nav.capturePageSnapshot(session, tab)).page_kind, "modal_blocking");
  actor.snapshot = { unchanged: true };
  assert.equal("page_kind" in await nav.capturePageSnapshot(session, tab), false);
  actor.snapshot = { outcome: "stale_ref" };
  assert.equal("needs_human" in await nav.capturePageSnapshot(session, tab), false);
});

test("default settle windows, explicit opt-out and immediate legacy deltas", async () => {
  const { nav, session, actor, record, calls, elapsed } = serviceFixture();
  actor.input = () => { record.browser.contentTitle += "x"; };
  for (const action of ["fill", "set", "hover", "scroll", "insert_text", "drag"]) {
    const result = await nav.performInput(session, action, target);
    assert.equal(result.effects, undefined);
    assert.equal(result.delta.title_after, record.browser.contentTitle);
  }
  await nav.performInput(session, "click", { ...target, settle: "none" });
  await nav.performInput(session, "press_key", { ...target, settle_ms: 0 });
  await nav.performInput(session, "click", target, { actionId: 1 });
  assert.equal(calls.some(([key]) => key === "arm"), false);
  assert.equal(elapsed(), 0);
  for (const action of ["click", "press_key", "select_option"]) {
    const result = await nav.performInput(session, action, target);
    assert.equal(result.effects.verdict, "nothing_changed");
    assert.ok(result.effects.elapsed_ms >= 100 && result.effects.elapsed_ms < 150);
    assert.equal(result.delta.title_after, record.browser.contentTitle);
    assert.equal("errors" in result.effects, false);
    assert.equal(calls.at(-1)[0], "disarm");
  }
  const short = await nav.performInput(session, "fill", { ...target, settle_ms: 17 });
  assert.equal(short.effects.elapsed_ms, 17);
  assert.equal(nav._activeTimers.size, 0);
});

test("settle none scans input deltas and annotates the batch response", async () => {
  const { nav, session, actor, record } = serviceFixture();
  const challenge = { type: "hcaptcha", indicator: "hcaptcha_widget" };
  actor.input = () => { record.browser.contentTitle += "x"; };
  actor.detectChallenge = () => ({ challenge });
  const result = await nav.performInput(session, "click", { ...target, settle: "none" });
  assert.equal(result.challenge, challenge);
  assert.equal(result.effects, undefined);
  record.lastChallenge = null;
  const batch = await nav.inputBatch(session, { ...tab, settle: "none", steps: [{ action: "click", ref: "@e2" }] });
  assert.equal(batch.challenge, challenge);
  assert.equal(batch.effects, undefined);
});

test("silent failed POSTs produce path-only errors while visible DOM errors take precedence", async () => {
  for (const [status, netError, visible] of [[422], [500], [null, "NS_ERROR_NET_RESET"], [422, null, "Invalid email"]]) {
    const { nav, session, actor, record } = serviceFixture();
    actor.effects = { errors: visible ? [visible] : [], lastMutationAt: 0 };
    actor.input = () => {
      record.network.recordRequestStart({
        key: 1, method: "POST", type: "xhr", url: "https://site.test/submit?token=secret#private",
      });
      record.network.recordFinished({ key: 1, status, netError });
    };
    const { effects } = await nav.performInput(session, "click", target);
    assert.equal(effects.verdict, "error_message");
    assert.deepEqual(plain(effects.errors), [visible ?? (netError ? netError + " /submit" : "HTTP " + status + " /submit")]);
    assert.equal(effects.net[0].method, "POST");
    assert.equal(effects.net[0].path, "/submit");
    assert.equal(effects.net[0].status, status);
    assert.doesNotMatch(JSON.stringify([effects.net, effects.errors]), /site.test|secret|private/);
  }
});

test("only post-arm requests delay settling, earlier completions are included without query strings", async () => {
  const { nav, session, actor, record, elapsed } = serviceFixture();
  record.network.recordRequestStart({ key: 1, type: "xhr", url: "https://site.test/api?secret=abc#token" });
  record.network.recordRequestStart({ key: 2, type: "xhr", url: "https://site.test/old" });
  actor.input = () => {
    record.network.recordFinished({ key: 1, status: 422 });
    record.network.recordRequestStart({ key: 3, type: "image" });
    record.network.recordRequestStart({ key: 4, type: "fetch", url: "https://site.test/data?private" });
    actor.effects = { dom_changed: true, lastMutationAt: 1020, invalid: [{ ref: "@e2", message: "Required" }] };
  };
  actor.tick = ms => { if (ms === 200) record.network.recordFinished({ key: 4, status: 200 }); };
  const { effects } = await nav.performInput(session, "click", target);
  assert.equal(effects.verdict, "validation_error");
  assert.equal(effects.invalid[0].message, "Required");
  assert.deepEqual(plain(effects.net.map(item => item.path)), ["/api", "/data"]);
  assert.doesNotMatch(JSON.stringify(effects.net), /secret|private|token|site.test/);
  assert.ok(elapsed() >= 350 && elapsed() <= 400);
  assert.equal("pending_requests" in effects, false);
});

test("navigation waits for interactive state and records the final URL and tab changes", async () => {
  const { nav, session, record, actor, elapsed } = serviceFixture();
  session.events = { seq: 8, tabDeltaSince: seq => ({ newTabs: [{ tab_id: String(seq) }] }) };
  actor.input = () => {
    record.browser.browsingContext.currentWindowGlobal.innerWindowId++;
    record.browser.currentURI.spec += "new";
    session.downloads.set("d", { id: "d", gen: 1, state: "completed", path: "/private/file" });
  };
  actor.pageState = () => ({ ready_state: elapsed() >= 240 ? "interactive" : "loading" });
  const result = await nav.performInput(session, "click", target);
  assert.equal(elapsed(), 240);
  assert.equal(result.effects.verdict, "navigated");
  assert.equal(result.effects.url_changed, true);
  assert.equal(result.delta.url_after, "https://site.test/new");
  assert.equal(result.effects.new_tabs[0].tab_id, "8");
  assert.equal(result.effects.downloads[0].id, "d");
  assert.equal("path" in result.effects.downloads[0], false);
});

test("failed and throwing actions preserve diagnostics and always disarm without polling", async () => {
  const { nav, session, actor, calls, elapsed } = serviceFixture();
  for (const outcome of ["occluded", "dialog_opened", "prompt_blocked", "lease_revoked", "human_required"]) {
    const failure = { outcome, covered_by: { ref: "@e4" }, try: [{ action: "click", ref: "@e5" }] };
    actor.input = () => failure;
    assert.equal(await nav.performInput(session, "click", target), failure);
    assert.equal(calls.at(-1)[0], "disarm");
  }
  actor.input = () => { throw new Error("action failed"); };
  await assert.rejects(nav.performInput(session, "click", target), /action failed/);
  assert.equal(calls.at(-1)[0], "disarm");
  assert.equal(calls.some(([key]) => key === "collect"), false);
  assert.equal(elapsed(), 0);
});

test("settling exits on dialogs or revoked leases and reports pending requests at the deadline", async () => {
  for (const trigger of ["dialog", "revoked", "pending"]) {
    const { nav, session, record, actor, calls, elapsed } = serviceFixture();
    actor.input = () => record.network.recordRequestStart({ key: "post", type: "xhr" }) && { outcome: "done" };
    actor.tick = () => {
      if (trigger === "dialog") record.dialogs = [{ type: "alert" }];
      if (trigger === "revoked") record.leaseEpoch++;
    };
    const result = await nav.performInput(session, "click", { ...target, settle_ms: 137 });
    assert.equal(elapsed(), trigger === "pending" ? 137 : 40);
    if (trigger === "revoked") assert.equal(result.outcome, "lease_revoked");
    else {
      assert.equal(result.effects.verdict, trigger === "pending" ? "pending" : "dialog_opened");
      assert.equal(result.effects.pending_requests, 1);
    }
    assert.equal(calls.at(-1)[0], "disarm");
  }
});

test("standalone uploads settle once, batch set and upload share one window and guard submit", async () => {
  const { nav, session, actor, calls, elapsed } = serviceFixture();
  actor.effects = { notices: ["Saved"] };
  assert.equal((await nav.uploadFiles(session, target)).effects.verdict, "success_message");
  assert.equal(calls.filter(([key]) => key === "arm").length, 1);
  calls.length = 0;
  actor.input = action => action === "fill" ? { outcome: "invalid_params" } : { outcome: "done" };
  const before = elapsed();
  const result = await nav.inputBatch(session, {
    ...tab, timeout_ms: 85, continue_on_error: true,
    steps: [
      { action: "set", params: { ref: "@e1", checked: false } },
      { action: "upload_file", ref: "@e2", path: "logo.png" },
      { action: "fill", ref: "@e3" },
      { action: "click", ref: "@e4", if_ok: true },
      { action: "click", params: { ref: "@e4", if_ok: true } },
    ],
  });
  assert.equal(elapsed() - before, 85);
  assert.equal(result.completed_steps, 2);
  assert.equal(result.outcome, "invalid_params");
  assert.equal(result.effects.verdict, "success_message");
  assert.equal("_allowEffectsOnPartial" in result, false);
  assert.equal(result.results.some(step => step.effects), false);
  assert.deepEqual(plain(result.results.slice(3)), Array(2).fill({ outcome: "skipped", reason: "prior_step_failed" }));
  assert.deepEqual(calls.filter(([key]) => !["collect", "mutable"].includes(key)), [
    ["arm", "@e4", 3], ["set", "none"], ["upload", "none"], ["fill", "none"], ["disarm"],
  ]);
});

test("a partial batch ending with a stale frame ref still observes frame zero", async () => {
  const { top, blocked, calls } = frameFixture();
  blocked.manager.documentURI.spec = "https://blocked.test/";
  const { nav, session } = serviceFixture(top);
  top.effects = { dom_changed: true, lastMutationAt: 0, notices: ["Saved"] };
  const result = await nav.inputBatch(session, {
    ...tab, steps: [{ action: "set", ref: "@e2", text: "hello" }, { action: "click", ref: "@f9e1" }],
  });
  assert.equal(result.outcome, "stale_ref");
  assert.equal(result.completed_steps, 1);
  assert.equal(result.effects.verdict, "success_message");
  assert.deepEqual(plain(result.effects.notices), ["Saved"]);
  assert.ok(result.effects.elapsed_ms >= 100);
  for (const command of ["ArmEffects", "CollectEffects", "DisarmEffects"]) {
    const queries = calls.filter(call => call.command === command);
    assert.ok(queries.length && queries.every(call => call.args.frameIndex === 0));
  }
});

test("batch skips settling after terminal failures or when no steps succeeded", async () => {
  for (const outcome of ["lease_revoked", "prompt_blocked", "dialog_opened", "human_required", "occluded"]) {
    const { nav, session, actor, elapsed } = serviceFixture();
    actor.input = () => ({ outcome });
    const steps = [{ action: "click", ref: "@e1" }];
    if (outcome !== "occluded") steps.unshift({ action: "upload_file", ref: "@e2" });
    const result = await nav.inputBatch(session, { ...tab, steps });
    assert.equal(result.outcome, outcome);
    assert.equal(result.effects, undefined);
    assert.equal(elapsed(), 0);
  }
});

test("manager registers srcdoc, observes without queuing mutations and wires upload and handoff hooks", async () => {
  const session = { id: "s" };
  const params = { session_id: "s", ...target };
  const registrations = [];
  const mutations = [];
  let nav, artifacts, handoff;
  class BrandAgentNavigationAndWait {
    constructor(options) { nav = options; }
    observePage(s, p) { assert.equal(s, session); return p; }
    uploadFiles(s, p) { return { routed: true, files: nav.uploadFiles(s, p) }; }
    performInput(s, action, p, grant) { return { action, settle: p.settle, grant }; }
  }
  class BrandAgentSessionService {
    requireSession() { return session; }
    touchSession() {}
    withSessionMutation(id, control, op, tabId, opts) {
      mutations.push({ control, tabId, ...opts });
      return op(session);
    }
    extendSessionForHandoff(s, timeout) { return [s, timeout]; }
  }
  class BrandAgentHandoffService {
    constructor(options) { handoff = options; }
    enterHumanHandoff() { return "entered"; }
    finalizeHandoffRequest(...args) { return args; }
  }
  class BrandAgentArtifactsAndMedia {
    constructor(options) { artifacts = options; }
    uploadFiles(s, p) { return p.ref; }
  }
  const managerLoader = createGeckoModuleLoader({
    mocks: {
      ...baseMocks,
      [prefix + "agent/BrandAgentNavigationAndWait.sys.mjs"]: { BrandAgentNavigationAndWait },
      [prefix + "agent/BrandAgentSessionService.sys.mjs"]: { BrandAgentSessionService },
      [prefix + "agent/BrandAgentHandoffService.sys.mjs"]: { BrandAgentHandoffService },
      [prefix + "agent/BrandAgentArtifactsAndMedia.sys.mjs"]: { BrandAgentArtifactsAndMedia },
    },
    globals: { ChromeUtils: { registerWindowActor: (name, spec) => registrations.push(spec) } },
  });
  const { BrandAgentManager: manager } = managerLoader.load(root + "BrandAgentManager.sys.mjs");
  manager._registerActor();
  assert.deepEqual(plain(registrations[0].matches), ["<all_urls>", "about:blank", "about:srcdoc"]);
  const observed = await manager._dispatchCore("page.observe", { ...params, _allowDuringReturn: true });
  assert.equal(observed._allowDuringReturn, false);
  assert.equal(observed.tab_id, params.tab_id);
  assert.equal(manager.observePage(session, params), params);
  assert.equal(mutations.length, 0);
  assert.deepEqual(await manager._dispatchCore("file.upload", params), { routed: true, files: "@e2" });
  assert.equal(mutations[0].captureTabDelta, true);
  assert.deepEqual(artifacts.performInput(session, "click", params, "grant"),
    { action: "click", settle: "none", grant: "grant" });
  assert.deepEqual(handoff.extendSessionForHandoff(session, 42), [session, 42]);
  assert.deepEqual(plain(handoff.observeTab(session, { id: "tab" })), { ...tab, _allowDuringReturn: true });
  assert.deepEqual(await manager._dispatchCore("handoff.request", params), ["s", "entered", false, true]);
  assert.deepEqual(await manager._dispatchCore("handoff.request", { ...params, wait: true, include_observation: false }),
    ["s", "entered", true, false]);
});

test("stalled effect and navigation probes cannot overrun the deadline", async () => {
  for (const navigate of [true, false]) {
    const { nav, session, record, actor, elapsed, calls } = serviceFixture();
    actor.input = () => {
      if (navigate) record.browser.currentURI.spec += "next";
    };
    actor.collectEffects = actor.pageState = () => new Promise(() => {});
    const result = await nav.performInput(session, "click", { ...target, settle_ms: 75 });
    assert.equal(elapsed(), 75);
    assert.equal(result.effects.verdict, navigate ? "navigated" : "nothing_changed");
    assert.equal(calls.at(-1)[0], "disarm");
    assert.equal(nav._activeTimers.size, 0);
  }
});

test("a fresh challenge takes precedence even when the network never settles", async () => {
  const { nav, session, actor, record } = serviceFixture();
  actor.input = () => {
    record.network.recordRequestStart({ key: 1, type: "xhr" });
  };
  actor.detectChallenge = async () => ({ challenge: { type: "hcaptcha", indicator: "hcaptcha_widget" } });
  const result = await nav.performInput(session, "click", { ...target, settle_ms: 80 });
  assert.equal(result.effects.verdict, "challenge_appeared");
  assert.equal(result.effects.pending_requests, 1);
  assert.equal(result.effects.needs_human, true);
  assert.equal(result.effects.elapsed_ms, 80);
  assert.equal(nav._activeTimers.size, 0);
});
