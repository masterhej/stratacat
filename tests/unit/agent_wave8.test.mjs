import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import crypto from "node:crypto";

import * as BrandAgentProtocol from "../../overlay/browser/components/brandbrowser/core/BrandAgentProtocol.mjs";
import * as BrandAgentLifecycle from "../../overlay/browser/components/brandbrowser/core/BrandAgentLifecycle.mjs";
import * as BrandAgentObservers from "../../overlay/browser/components/brandbrowser/core/BrandAgentObservers.mjs";
import * as BrandAgentAuthLogic from "../../overlay/browser/components/brandbrowser/core/BrandAgentAuthLogic.mjs";
import * as BrandAgentChallenges from "../../overlay/browser/components/brandbrowser/core/BrandAgentChallenges.mjs";
import * as BrandAgentSnapshot from "../../overlay/browser/components/brandbrowser/core/BrandAgentSnapshot.mjs";
import * as BrandAgentAdminLogic from "../../overlay/browser/components/brandbrowser/core/BrandAgentAdminLogic.mjs";

const repoRoot = path.resolve(import.meta.dirname, "../..");

function loadGeckoModule(relPath, moduleMap, globals = {}) {
  let code = fs.readFileSync(path.join(repoRoot, relPath), "utf8");
  code = code.replace(
    /import\s*\{([\s\S]*?)\}\s*from\s*"([^"]+)";/gu,
    (_m, names, spec) => {
      const bindings = names.split(",").map(s => s.trim()).filter(Boolean)
        .map(s => s.replace(/\s+as\s+/u, ": ")).join(", ");
      return `const { ${bindings} } = __imports[${JSON.stringify(spec)}];`;
    },
  );
  const exportsList = [];
  code = code.replace(/export\s+const\s+(\w+)\s*=/gu, (_m, n) => { exportsList.push(n); return `const ${n} =`; });
  code = code.replace(/export\s+function\s+(\w+)/gu, (_m, n) => { exportsList.push(n); return `function ${n}`; });
  code = code.replace(/export\s+class\s+(\w+)/gu, (_m, n) => { exportsList.push(n); return `class ${n}`; });
  code += `\nreturn { ${exportsList.join(", ")} };`;
  const sandbox = {
    console, setTimeout, clearTimeout, URL, Map, Set, WeakMap, WeakSet, Promise, Date, Math, Number, String, Array, Object, Boolean, Error, TypeError, JSON, RegExp, TextEncoder, TextDecoder, Uint8Array,
    __imports: moduleMap,
    ...globals,
  };
  return vm.runInNewContext(`(function(){\n${code}\n})()`, sandbox, { filename: path.join(repoRoot, relPath) });
}

test("Wave 8 (#12, #50): two-phase inspect_secret_target + fill_secret nonce binding, replay/origin guards, and zero-leak audit", async () => {
  const { BrandAgentChild } = loadGeckoModule(
    "overlay/browser/components/brandbrowser/actors/BrandAgentChild.sys.mjs",
    {
      "resource://gre/modules/Timer.sys.mjs": { setTimeout, clearTimeout },
      "resource:///modules/brandbrowser/core/BrandAgentProtocol.mjs": BrandAgentProtocol,
      "resource:///modules/brandbrowser/core/BrandAgentObservers.mjs": BrandAgentObservers,
      "resource:///modules/brandbrowser/core/BrandAgentChallenges.mjs": BrandAgentChallenges,
      "resource:///modules/brandbrowser/core/BrandAgentSnapshot.mjs": BrandAgentSnapshot,
      "resource:///modules/brandbrowser/core/BrandAgentAdminLogic.mjs": BrandAgentAdminLogic,
    },
    {
      JSWindowActorChild: class {},
      ChromeUtils: { defineESModuleGetters() {} },
      Services: { appinfo: { OS: "Linux" } },
      Ci: { nsIContentPolicy: {} },
    },
  );

  let currentOrigin = "https://acme.example";
  let currentNullPrincipal = false;
  let currentInnerWindowId = 101;
  const eventsFired = [];
  const pwInput = {
    nodeType: 1,
    localName: "input",
    type: "password",
    value: "",
    isConnected: true,
    disabled: false,
    readOnly: false,
    getAttribute: k => (k === "type" ? "password" : k === "autocomplete" ? "current-password" : null),
    focus() { eventsFired.push("focus"); },
    dispatchEvent(ev) { eventsFired.push(ev.type); return true; },
  };
  const plainTextInput = {
    nodeType: 1,
    localName: "input",
    type: "text",
    value: "",
    isConnected: true,
    disabled: false,
    readOnly: false,
    getAttribute: k => (k === "type" ? "text" : k === "name" ? "search_query" : null),
    focus() { eventsFired.push("focus-text"); },
    dispatchEvent(ev) { eventsFired.push(ev.type); return true; },
  };
  const fileInput = {
    nodeType: 1,
    localName: "input",
    type: "file",
    isConnected: true,
    getAttribute: k => (k === "type" ? "file" : null),
  };

  const child = new BrandAgentChild();
  child.manager = { get innerWindowId() { return currentInnerWindowId; } };
  child.browsingContext = { id: 1 };
  child.contentWindow = {
    Event: class { constructor(type) { this.type = type; } },
    InputEvent: class { constructor(type) { this.type = type; } },
    location: { get href() { return `${currentOrigin}/login`; }, get origin() { return currentOrigin; } },
    document: {
      get nodePrincipal() {
        return currentNullPrincipal
          ? { isNullPrincipal: true, originNoSuffix: "null" }
          : { isNullPrincipal: false, originNoSuffix: currentOrigin };
      },
      documentElement: { nodeType: 1, localName: "html", children: [pwInput, plainTextInput, fileInput] },
    },
  };
  // Do NOT stub any helper on child: exercise the real native setter path in fillSecretValue (#1)!
  child.resolveRef = ref => ({
    element: ref === "@e1" ? pwInput : ref === "@e2" ? fileInput : ref === "@e3" ? plainTextInput : null,
  });

  const brandRec = {
    uuid: "b-sec-1",
    name: "Acme Secrets",
    userContextId: 7,
    agentAllowed: true,
    allowedOrigins: ["https://acme.example"],
    frameOrigins: [],
    allowKnownEmbeds: true,
    maxSessions: 4,
    defaultTtlS: 600,
    route: { type: "direct" },
  };

  const { BrandAgentManager } = loadGeckoModule(
    "overlay/browser/components/brandbrowser/BrandAgentManager.sys.mjs",
    {
      "resource://gre/modules/Timer.sys.mjs": { setTimeout, clearTimeout },
      "resource://gre/modules/FileUtils.sys.mjs": { FileUtils: { File: class {} } },
      "resource:///modules/brandbrowser/BrandCatalog.sys.mjs": {
        BrandCatalog: {
          init: async () => {},
          listBrands: async () => [brandRec],
          getBrand: async () => brandRec,
          getCachedBrand: () => brandRec,
          getCachedBrandByContextId: () => brandRec,
          getCachedBrands: () => [brandRec],
          isDeletionPendingCached: () => false,
          isContextIdRetiredCached: () => false,
          notifyListeners() {},
          setTransientGeoOverride() {},
        },
      },
      "resource:///modules/brandbrowser/BrandFileGuard.sys.mjs": {
        resolveBrandUploadRoot: () => "/tmp/up",
        resolveBrandDownloadRoot: () => "/tmp/dl",
        ensureBrandUploadRoot: async () => "/tmp/up",
        ensureBrandDownloadRoot: async () => "/tmp/dl",
        ensureBrandRoots: async () => ({ uploadRoot: "/tmp/up", downloadRoot: "/tmp/dl" }),
      },
      "resource:///modules/brandbrowser/BrandTunnelManager.sys.mjs": {
        BrandTunnelManager: { getTunnelStatus: () => "connected" },
      },
      "resource:///modules/brandbrowser/BrandAgentFileBroker.sys.mjs": {
        BrandAgentFileBroker: {
          setLeaseValidator() {},
          cancelChooserGrants() {},
          cleanupSession: async () => {},
          shutdown: async () => {},
        },
      },
      "resource:///modules/brandbrowser/core/BrandSchema.mjs": { MIN_USER_CONTEXT_ID: 1 },
      "resource:///modules/brandbrowser/core/BrandAgentProtocol.mjs": BrandAgentProtocol,
      "resource:///modules/brandbrowser/core/BrandAgentLifecycle.mjs": BrandAgentLifecycle,
      "resource:///modules/brandbrowser/core/BrandAgentObservers.mjs": BrandAgentObservers,
      "resource:///modules/brandbrowser/core/BrandAgentAuthLogic.mjs": BrandAgentAuthLogic,
      "resource:///modules/brandbrowser/core/BrandAgentAdminLogic.mjs": BrandAgentAdminLogic,
      "resource:///modules/brandbrowser/core/BrandAgentChallenges.mjs": BrandAgentChallenges,
      "resource:///modules/brandbrowser/core/BrandAgentSnapshot.mjs": BrandAgentSnapshot,
    },
    {
      ChromeUtils: { defineESModuleGetters() {}, generateQI: () => () => {} },
      Services: {
        ppmm: { sharedData: { set() {}, flush() {} } },
        prefs: { getIntPref: (_k, d) => d, getBoolPref: (_k, d) => d },
        obs: { notifyObservers() {} },
        wm: { getEnumerator: () => [] },
        uuid: { generateUUID: () => ({ toString: () => `{${crypto.randomUUID()}}` }) },
        io: { newURI: s => ({ spec: s }) },
        scriptSecurityManager: { createContentPrincipal: () => ({}) },
      },
      Cc: {},
      Ci: {},
    },
  );

  const started = await BrandAgentManager.dispatch("session.start", { brand: "Acme Secrets" });
  const session = BrandAgentManager._sessions.get(started.session_id);
  const mockBC = { id: 1, agentJobOwnerId: session.jobOwnerId };
  const mockBrowser = {
    isConnected: true,
    currentURI: { spec: "https://acme.example/login" },
    browsingContext: mockBC,
  };
  const tabRec = {
    id: "t1",
    state: "active",
    snapshotGen: 1,
    ownerSessionId: session.id,
    tab: {
      closing: false,
      linkedBrowser: mockBrowser,
      userContextId: session.userContextId,
      getAttribute: k => (k === "usercontextid" ? String(session.userContextId) : null),
    },
    browser: mockBrowser,
    actionQueue: new BrandAgentLifecycle.TabActionQueue(),
    dialogWaiters: new Set(),
    promptBlockedWaiters: new Set(),
    activeObservers: new Set(),
  };
  session.tabs.set("t1", tabRec);
  BrandAgentManager._tabsById.set("t1", tabRec);
  BrandAgentManager._actorForTab = () => ({
    inspectSecretTarget: (p, ctx) => child.inspectSecretTarget({ ...p, leaseEpoch: ctx.leaseEpoch }),
    fillSecretValue: (p, ctx) => child.fillSecretValue({ ...p, leaseEpoch: ctx.leaseEpoch }),
    releaseInput: async () => ({ outcome: "done" }),
  });

  // 1. Non-fillable file input is rejected by inspect_secret_target
  await assert.rejects(
    BrandAgentManager.dispatch("input.inspect_secret_target", {
      session_id: session.id, tab_id: "t1", ref: "@e2",
    }),
    err => err.agentCode === "secret_target_invalid",
  );

  // 2. Phase 1 succeeds on password input and mints 128-bit single-use target_nonce
  const inspected = await BrandAgentManager.dispatch("input.inspect_secret_target", {
    session_id: session.id, tab_id: "t1", ref: "@e1",
  });
  assert.equal(inspected.origin, "https://acme.example");
  assert.equal(inspected.input_type, "password");
  assert.equal(inspected.is_sensitive, true);
  assert.ok(typeof inspected.target_nonce === "string" && inspected.target_nonce.length >= 32);

  // 3. Phase 2 succeeds, sets password without echoing it, and audit entry has ONLY ref:<alias> + text_len
  const secretVal = "TopSecret#AgentBroker2026!";
  const filled = await BrandAgentManager.dispatch("input.fill_secret", {
    session_id: session.id,
    tab_id: "t1",
    ref: "@e1",
    secret_ref: "acme/portal",
    field: "password",
    target_nonce: inspected.target_nonce,
    expected_origin: inspected.origin,
    secret_value: secretVal,
  });
  assert.equal(filled.outcome, "filled");
  assert.equal(filled.length, secretVal.length);
  assert.equal(filled.field_type, "password");
  assert.equal(pwInput.value, secretVal);
  assert.ok(!JSON.stringify(filled).includes(secretVal), "secret value must never appear in RPC response");
  assert.ok(eventsFired.includes("input") && eventsFired.includes("change"));

  const auditEntry = BrandAgentAuthLogic.sanitizeAuditEntry({
    session: session.id,
    method: "input.fill_secret",
    params: { ref: "@e1", secret_ref: "acme/portal", secret_value: secretVal },
    outcome: "filled",
  });
  assert.equal(auditEntry.secret, "ref:acme/portal");
  assert.equal(auditEntry.text_len, secretVal.length);
  assert.ok(!JSON.stringify(auditEntry).includes(secretVal), "secret value must never appear in audit log");

  // 4. Replaying the same target_nonce is rejected immediately
  await assert.rejects(
    BrandAgentManager.dispatch("input.fill_secret", {
      session_id: session.id,
      tab_id: "t1",
      ref: "@e1",
      target_nonce: inspected.target_nonce,
      expected_origin: inspected.origin,
      secret_value: "replay",
    }),
    err => err.agentCode === "secret_target_invalid",
  );

  // 5. Mid-flight origin change (TOCTOU redirect before Phase 2) fails with secret_origin_mismatch!
  const inspected2 = await BrandAgentManager.dispatch("input.inspect_secret_target", {
    session_id: session.id, tab_id: "t1", ref: "@e1",
  });
  currentOrigin = "https://phishing.evil";
  await assert.rejects(
    BrandAgentManager.dispatch("input.fill_secret", {
      session_id: session.id,
      tab_id: "t1",
      ref: "@e1",
      target_nonce: inspected2.target_nonce,
      expected_origin: "https://acme.example",
      secret_value: "ShouldNeverLandOnPhish!",
    }),
    err => err.agentCode === "secret_origin_mismatch",
  );
  assert.notEqual(pwInput.value, "ShouldNeverLandOnPhish!");

  // 6. Mid-flight innerWindowId navigation change fails with secret_target_invalid!
  currentOrigin = "https://acme.example";
  const inspected3 = await BrandAgentManager.dispatch("input.inspect_secret_target", {
    session_id: session.id, tab_id: "t1", ref: "@e1",
  });
  currentInnerWindowId = 202;
  await assert.rejects(
    BrandAgentManager.dispatch("input.fill_secret", {
      session_id: session.id,
      tab_id: "t1",
      ref: "@e1",
      target_nonce: inspected3.target_nonce,
      expected_origin: "https://acme.example",
      secret_value: "ShouldNeverLandAfterNav!",
    }),
    err => err.agentCode === "secret_target_invalid",
  );

  // 7. fill_http_auth rejects mismatched OR empty/unverified origin (fail closed #2)
  let resolvedAuth = null;
  tabRec.pendingAuthPrompt = {
    origin: "",
    resolve: payload => { resolvedAuth = payload; },
  };
  await assert.rejects(
    BrandAgentManager.dispatch("input.fill_http_auth", {
      session_id: session.id,
      tab_id: "t1",
      username: "u",
      password: "p",
      expected_origin: "https://acme.example",
    }),
    err => err.agentCode === "secret_origin_mismatch",
  );
  tabRec.pendingAuthPrompt = {
    origin: "https://evil.example",
    resolve: payload => { resolvedAuth = payload; },
  };
  await assert.rejects(
    BrandAgentManager.dispatch("input.fill_http_auth", {
      session_id: session.id,
      tab_id: "t1",
      username: "u",
      password: "p",
      expected_origin: "https://acme.example",
    }),
    err => err.agentCode === "secret_origin_mismatch",
  );
  assert.equal(resolvedAuth, null);

  // 8. Wave 8 review regressions:
  // (a) Non-sensitive plain text input rejects field="password", allows field="username" (#3)
  currentInnerWindowId = 303;
  const textInspect = await BrandAgentManager.dispatch("input.inspect_secret_target", {
    session_id: session.id, tab_id: "t1", ref: "@e3",
  });
  assert.equal(textInspect.is_sensitive, false);
  await assert.rejects(
    BrandAgentManager.dispatch("input.fill_secret", {
      session_id: session.id,
      tab_id: "t1",
      ref: "@e3",
      field: "password",
      target_nonce: textInspect.target_nonce,
      expected_origin: textInspect.origin,
      secret_value: "NeverInPlainText!",
    }),
    err => err.agentCode === "secret_target_invalid",
  );
  assert.equal(plainTextInput.value, "");

  // (b) Opaque sandboxed null principal fails closed instead of falling back to location.href (#3)
  currentNullPrincipal = true;
  await assert.rejects(
    BrandAgentManager.dispatch("input.inspect_secret_target", {
      session_id: session.id, tab_id: "t1", ref: "@e1",
    }),
    err => err.agentCode === "secret_target_invalid",
  );
  currentNullPrincipal = false;

  // (c) Successful fill_secret does NOT trigger on_error_screenshot (#4)
  session.onErrorScreenshot = true;
  let shotCalled = false;
  BrandAgentManager._maybeAttachErrorScreenshot = async () => { shotCalled = true; return "/tmp/bad.jpg"; };
  const inspShot = await BrandAgentManager.dispatch("input.inspect_secret_target", {
    session_id: session.id, tab_id: "t1", ref: "@e1",
  });
  const filledShot = await BrandAgentManager.dispatch("input.fill_secret", {
    session_id: session.id,
    tab_id: "t1",
    ref: "@e1",
    field: "password",
    target_nonce: inspShot.target_nonce,
    expected_origin: inspShot.origin,
    secret_value: "NoShotAllowed!",
  });
  assert.equal(filledShot.outcome, "filled");
  assert.equal(shotCalled, false, "fill_secret must never trigger error screenshots");

  await BrandAgentManager.stopSession(session.id);
});
