import test from "node:test";
import assert from "node:assert/strict";
import { createGeckoModuleLoader, loadGeckoModule } from "./_helpers/load_gecko_module.mjs";
import {
  normalizeDialogType,
  resolveDialogPolicyDecision,
} from "../../overlay/browser/components/brandbrowser/core/BrandAgentObservers.mjs";

const ROOT = "overlay/browser/components/brandbrowser";

function consoleHarness(globals) {
  const { AgentConsoleObserver } = loadGeckoModule(
    `${ROOT}/actors/child/AgentConsoleObserver.sys.mjs`, {}, globals,
  );
  const messages = [];
  const actor = {
    innerWindowId: 42,
    browsingContext: { top: { agentJobOwnerId: 1 } },
    win: { addEventListener() {}, removeEventListener() {} },
    sendAsyncMessage(name, payload) { messages.push({ name, ...payload }); },
  };
  return { actor, messages, observer: new AgentConsoleObserver(actor) };
}

test("console storage backfills once, filters live events by window and job, and unregisters", () => {
  const principal = {};
  const calls = [];
  const buffered = {
    innerID: "42", level: "warn", arguments: ["early", { wrappedJSObject: { count: 3 } }],
    filename: "app.js", lineNumber: 7, columnNumber: 5, timeStamp: 100,
  };
  const raw = { wrappedJSObject: buffered };
  let listener;
  const storage = {
    addLogEventListener(fn, owner) {
      calls.push(["add", owner]);
      listener = fn;
    },
    getEvents(id) {
      calls.push(["get", id]);
      return [raw, raw, { innerID: 99, arguments: ["other window"] }];
    },
    removeLogEventListener(fn) { calls.push(["remove", fn]); },
  };
  const { actor, observer, messages } = consoleHarness({
    Ci: { nsIConsoleAPIStorage: {} },
    Cc: { "@mozilla.org/consoleAPI-storage;1": { getService: () => storage } },
    Services: {
      scriptSecurityManager: { getSystemPrincipal: () => principal },
      obs: { addObserver() { calls.push("legacy"); } },
    },
  });
  assert.equal(observer.ensure(), true);
  observer.ensure();
  assert.deepEqual(calls, [["add", principal], ["get", "42"]]);
  assert.deepEqual(messages, [{
    name: "BrandAgent:ConsoleEvent", level: "warn", text: 'early {"count":3}',
    source: "app.js", line: 7, column: 5, timestamp: 100,
  }]);
  listener(raw);
  listener(buffered);
  listener({ innerID: 43, arguments: ["wrong window"] });
  actor.browsingContext.top.agentJobOwnerId = 0;
  listener({ innerID: 42, arguments: ["during handoff"] });
  actor.browsingContext.top.agentJobOwnerId = 2;
  listener({ innerID: 42, arguments: [{ wrappedJSObject: "live" }, 0, false] });
  assert.deepEqual(messages.map(m => m.text), ['early {"count":3}', "live 0 false"]);
  observer.dispose();
  observer.dispose();
  assert.deepEqual(calls.slice(2), [["remove", listener]]);
  observer.ensure();
  assert.equal(messages.length, 2);
  observer.dispose();
});

test("console storage supports numeric window IDs and the system principal factory", () => {
  const ids = [];
  const principal = {};
  let registered;
  const storage = {
    addLogEventListener(fn, owner) { registered = owner; },
    removeLogEventListener() {},
    getEvents(id) {
      ids.push(id);
      return id === 42 ? [{ innerID: 42, arguments: ["numeric"] }] : [];
    },
  };
  const { observer, messages } = consoleHarness({
    Services: {}, Ci: { nsIConsoleAPIStorage: {}, nsIPrincipal: {} },
    Cc: {
      "@mozilla.org/consoleAPI-storage;1": { getService: () => storage },
      "@mozilla.org/systemprincipal;1": { createInstance: () => principal },
    },
  });
  observer.ensure();
  assert.equal(registered, principal);
  assert.deepEqual(ids, ["42", 42]);
  assert.equal(messages[0].text, "numeric");
  observer.dispose();
});

test("console observer uses the legacy topic when storage is unavailable", () => {
  let added, removed;
  const { observer, messages } = consoleHarness({
    Services: { obs: {
      addObserver(...args) { added = args; },
      removeObserver(...args) { removed = args; },
    } },
  });
  observer.ensure();
  assert.equal(added[1], "console-api-log-event");
  added[0]({ innerID: 42, arguments: ["legacy"] });
  assert.equal(messages[0].text, "legacy");
  observer.dispose();
  assert.deepEqual(removed, added);
});

function agentHarness({ getChannelResultPrincipals, status = 200, partition = true } = {}) {
  const identities = [];
  const navigations = [];
  const events = [];
  const loader = createGeckoModuleLoader({
    mocks: { "resource:///modules/brandbrowser/BrandCatalog.sys.mjs": { BrandCatalog: {} } },
    globals: {
      Ci: { nsIHttpAuthManager: {} },
      Cc: {
        "@mozilla.org/network/http-auth-manager;1": {
          getService: () => ({ setAuthIdentity(...args) { identities.push(args); } }),
        },
      },
      Services: {
        scriptSecurityManager: {
          getChannelResultPrincipals,
          createContentPrincipal: (uri, attrs) => ({ URI: uri, originAttributes: { ...attrs } }),
        },
        io: { newURI: spec => ({ spec }) },
        prefs: { getBoolPref: key => partition && key === "privacy.partition.network_state" },
        eTLD: { getBaseDomainFromHost: host => host.split(".").slice(-2).join(".") },
      },
    },
  });
  const { BrandAgentRegistry } = loader.load(`${ROOT}/agent/BrandAgentRegistry.sys.mjs`);
  const { BrandAgentNetworkObserver } = loader.load(`${ROOT}/agent/BrandAgentNetworkObserver.sys.mjs`);
  const { BrandAgentDialogsAndAuth } = loader.load(`${ROOT}/agent/BrandAgentDialogsAndAuth.sys.mjs`);
  const registry = new BrandAgentRegistry();
  const session = registry.registerSession({
    id: "session", status: "active", expiresAt: Date.now() + 60000, userContextId: 7,
    events: { emit(name, event) { events.push([name, event]); } },
  });
  const bc = { id: 9, agentJobOwnerId: session.jobOwnerId };
  const record = registry.registerTab(session, {
    id: "tab", browser: { browsingContext: bc, currentURI: { spec: "https://auth.example.org/login" } },
  });
  const network = new BrandAgentNetworkObserver({ registry });
  const dialogs = new BrandAgentDialogsAndAuth({
    registry,
    navigateTab(_session, options) {
      navigations.push(options);
      return { outcome: "loaded", http_status: status, url: options.url };
    },
  });
  const target = { session_id: session.id, tab_id: record.id };
  const challenge = (spec, port, originAttributes = {}) => network.onHttpExamineResponse({
    URI: { spec, port }, responseStatus: 401,
    getResponseHeader: () => 'Basic realm="Members"',
    loadInfo: { targetBrowsingContext: bc, externalContentPolicyType: 6, originAttributes },
  });
  const fill = () => dialogs.fillHttpAuth({ ...target, username: "user", password: "pass" });
  return { bc, record, session, target, dialogs, events, challenge, fill, identities, navigations };
}

test("Basic auth seeds the channel partition, private cache and directory before an uncached retry", async () => {
  const principal = {
    originAttributes: { userContextId: 7, privateBrowsingId: 1, partitionKey: "(https,example.org)" },
  };
  const { challenge, record, fill, identities, navigations } = agentHarness({
    getChannelResultPrincipals(channel, regular, partitioned) {
      regular.value = { originAttributes: channel.loadInfo.originAttributes };
      partitioned.value = principal;
    },
  });
  const url = "https://auth.example.org/basic-auth/user/pass?next=/";
  challenge(url, -1, { userContextId: 7, privateBrowsingId: 1 });
  assert.equal(record.pendingAuthChallenge.originAttributes, principal.originAttributes);
  assert.equal(record.pendingAuthChallenge.port, -1);
  assert.equal(record.pendingAuthChallenge.path, "/basic-auth/user/");
  const result = await fill();
  assert.equal(identities[0][10], principal);
  assert.deepEqual(identities[0], [
    "https", "auth.example.org", -1, "basic", "Members", "/basic-auth/user/", "", "user", "pass", true, principal,
  ]);
  assert.equal(navigations[0].bypass_cache, true);
  assert.equal(navigations[0].url, url);
  assert.deepEqual({ ...result }, { ok: true, outcome: "done", http_status: 200, url });
});

test("auth fallback preserves channel attributes, derives missing partitions and rejects 401 and 407", async () => {
  for (const [scheme, port, status] of [["https", 443, 401], ["http", 80, 407]]) {
    const { challenge, fill, identities } = agentHarness({ status });
    const attrs = { userContextId: 0, firstPartyDomain: "example.org" };
    if (scheme === "http") {
      attrs.partitionKey = "(https,other.test)";
    }
    challenge(`${scheme}://auth.example.org/login`, port, attrs);
    const result = await fill();
    assert.equal(identities[0][2], -1);
    assert.equal(identities[0][5], "/");
    assert.equal(identities[0][9], false);
    assert.deepEqual(identities[0][10].originAttributes, {
      ...attrs, userContextId: 7, partitionKey: attrs.partitionKey ?? "(https,example.org)",
    });
    assert.equal(result.ok, false);
    assert.equal(result.http_status, status);
    assert.equal(result.outcome, "auth_failed");
  }
});

test("console observer falls back to legacy topic on storage throw and avoids untrusted getters/toJSON", () => {
  let added, removed;
  let getterRan = false;
  let toJsonRan = false;
  const evil = {};
  Object.defineProperty(evil, "trap", {
    enumerable: true,
    get() {
      getterRan = true;
      return "pwned";
    },
  });
  Object.defineProperty(evil, "toJSON", {
    enumerable: false,
    value() {
      toJsonRan = true;
      return "pwned";
    },
  });
  evil.safe = 7;

  const { observer, messages } = consoleHarness({
    Ci: { nsIConsoleAPIStorage: {}, nsIPrincipal: {} },
    Cc: {
      "@mozilla.org/consoleAPI-storage;1": {
        getService: () => ({
          addLogEventListener() { throw new Error("storage init failed"); },
          removeLogEventListener() { throw new Error("should not call removeLogEventListener"); },
        }),
      },
    },
    Services: {
      scriptSecurityManager: { getSystemPrincipal: () => ({}) },
      obs: {
        addObserver(...args) { added = args; },
        removeObserver(...args) { removed = args; },
      },
    },
  });
  observer.ensure();
  assert.equal(added?.[1], "console-api-log-event");
  added[0]({ innerID: 42, arguments: [{ wrappedJSObject: evil }] });
  assert.equal(getterRan, false);
  assert.equal(toJsonRan, false);
  assert.equal(messages[0].text, '{"safe":7}');
  observer.dispose();
  assert.deepEqual(removed, added);
});

test("IPv6 Basic auth strips brackets for nsHttpAuthCache host while keeping brackets in partitionKey", async () => {
  const { challenge, fill, identities } = agentHarness();
  challenge("http://[::1]:8080/protected/page", 8080, { userContextId: 7 });
  await fill();
  assert.equal(identities[0][1], "::1");
  assert.equal(identities[0][2], 8080);
  assert.equal(identities[0][5], "/protected/");
  assert.equal(identities[0][10].originAttributes.partitionKey, "(http,[::1])");
});

test("stale 401 channel stop error does not poison a newly started fillHttpAuth retry navigation", () => {
  const loader = createGeckoModuleLoader({
    mocks: { "resource:///modules/brandbrowser/BrandCatalog.sys.mjs": { BrandCatalog: {} } },
    globals: {
      Ci: { nsIContentPolicy: { TYPE_DOCUMENT: 6 }, nsIIdentChannel: function() {} },
      Services: {},
    },
  });
  const { BrandAgentRegistry } = loader.load(`${ROOT}/agent/BrandAgentRegistry.sys.mjs`);
  const { BrandAgentNetworkObserver } = loader.load(`${ROOT}/agent/BrandAgentNetworkObserver.sys.mjs`);
  const { TabNavigationTracker } = loader.load(`${ROOT}/core/BrandAgentObservers.mjs`);
  const registry = new BrandAgentRegistry();
  const session = registry.registerSession({ id: "s", status: "active", expiresAt: Date.now() + 60000, userContextId: 1 });
  const bc = { id: 5, agentJobOwnerId: session.jobOwnerId };
  const record = registry.registerTab(session, { id: "t", browser: { browsingContext: bc } });
  const network = new BrandAgentNetworkObserver({
    registry,
    policyEnforcer: { mayLoadDocument: () => true },
  });

  const tracker1 = new TabNavigationTracker({ requestedUrl: "https://httpbin.org/basic-auth/user/pass" });
  record.activeNavigation = tracker1;
  const staleChan = {
    channelId: 1001,
    URI: { spec: "https://httpbin.org/basic-auth/user/pass", port: -1, asciiHost: "httpbin.org" },
    requestMethod: "GET",
    responseStatus: 401,
    status: 0x804b0024,
    getResponseHeader: () => 'Basic realm="Fake Realm"',
    loadInfo: { targetBrowsingContext: bc, externalContentPolicyType: 6, originAttributes: { userContextId: 1 } },
  };
  network.onHttpModifyRequest(staleChan);
  network.onHttpExamineResponse(staleChan);

  // Immediately start retry navigation before staleChan's onHttpStopRequest fires.
  const tracker2 = new TabNavigationTracker({ requestedUrl: "https://httpbin.org/basic-auth/user/pass" });
  record.activeNavigation = tracker2;
  network.onHttpStopRequest(staleChan);
  assert.equal(tracker2.netError, null);
  assert.equal(tracker2.httpStatus, null);
});

test("blocked prompts use directory scope and keep non-default ports with partitioning disabled", async () => {
  const { bc, record, dialogs, fill, identities } = agentHarness({ partition: false });
  for (const [port, expected] of [["", -1], [":8443", 8443]]) {
    record.browser.currentURI.spec = `https://auth.example.org${port}/private/page`;
    dialogs.handleBlockedPromptObserver("brandbrowser-agent-auth", { browsingContext: bc });
    assert.equal(record.pendingAuthChallenge.port, expected);
    await fill();
    assert.equal(identities.at(-1)[2], expected);
    assert.equal(identities.at(-1)[5], "/private/");
    assert.deepEqual(identities.at(-1)[10].originAttributes, { userContextId: 7 });
  }
});

test("Firefox prompt variants apply the canonical policy and emit canonical auto-handled types", async () => {
  const { dialogs, session, events, bc } = agentHarness();
  session.dialogPolicy = { alert: "accept", confirm: "dismiss" };
  for (const [variant, type, accept] of [
    ["confirmCheck", "confirm", false], ["CONFIRMex", "confirm", false], ["alertCheck", "alert", true],
  ]) {
    assert.equal(normalizeDialogType(variant), type);
    assert.deepEqual(resolveDialogPolicyDecision(session.dialogPolicy, variant), { auto: true, accept });
    const result = await dialogs.handleIncomingPrompt(bc, { promptType: variant, text: "Continue?" });
    assert.equal(result.ok, accept);
    assert.equal(result.buttonNumClicked, accept ? 0 : 1);
    const [name, event] = events.at(-1);
    assert.equal(name, "dialog_auto_handled");
    assert.equal(event.type, type);
    assert.equal(event.action, accept ? "accept" : "dismiss");
    assert.equal(session.pendingDialogs.size, 0);
  }
});

test("opened, pending and handled dialogs share the normalized type", async () => {
  const { bc, session, dialogs, events, target } = agentHarness();
  for (const [variant, type] of [
    ["confirmCheck", "confirm"], ["confirmEx", "confirm"], ["alertCheck", "alert"], ["promptCheck", "prompt"],
  ]) {
    const queued = dialogs.queueIncomingDialog({ browsingContext: bc, type: variant });
    assert.equal(events.at(-1)[0], "dialog_opened");
    assert.equal(events.at(-1)[1].type, type);
    assert.equal(dialogs.pendingDialogsForTab(session, target.tab_id)[0].type, type);
    await dialogs.handleDialog({ ...target, dialog_id: queued.dialog_id, accept: true });
    assert.equal((await queued.response).accept, true);
    assert.equal(events.at(-1)[0], "dialog_handled");
    assert.equal(events.at(-1)[1].type, type);
  }
});
