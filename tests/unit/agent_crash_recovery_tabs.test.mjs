import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path/posix";
import { setImmediate } from "node:timers/promises";
import { createGeckoModuleLoader } from "./_helpers/load_gecko_module.mjs";

const ORIGIN = "https://example.test";
const OTHER = "https://other.test";
const URL_A = ORIGIN + "/one?q=a%20b#top";
const URL_B = ORIGIN + "/two";
const VIEWPORT = { width: 917, height: 643 };
const REGISTRY = "/profile/agent-sessions.json";

// A fresh Gecko module graph on each restart shares only the last completed atomic write.
async function boot(disk, { windowAvailable = true, vpnDown = false, onLoad, startup } = {}) {
  const brand = {
    uuid: "brand", name: "Test", userContextId: 12, agentAllowed: true,
    allowedOrigins: [ORIGIN, OTHER], agentMaxSessions: 3,
    route: vpnDown ? { type: "vpn", mandatory: true } : { type: "direct" },
  };
  const tabs = [{ isConnected: true }]; // A normal user tab keeps the window open.
  const loads = [];
  const timers = new Map();
  let nextId = 0;
  const win = {
    gBrowser: {
      tabs,
      addTab(spec, { userContextId, agentJobOwnerId }) {
        const browser = {
          currentURI: { spec },
          browsingContext: {
            id: ++nextId, agentJobOwnerId, originAttributes: { userContextId },
            downloadFolderOverride: "", timezoneOverride: "", languageOverride: "", customUserAgent: "",
            overrideDPPX: 0, touchEventsOverride: "none", setRDMPaneMaxTouchPoints() {}, setGeolocationServiceOverride() {},
          },
          addProgressListener(listener) { this.listener = listener; },
          removeProgressListener() { this.listener = null; },
          loadURI(uri) {
            loads.push(uri.spec);
            if (onLoad?.(this, uri, manager)) return;
            this.currentURI = uri;
            this.listener.onLocationChange({ isTopLevel: true }, null, uri);
            this.listener.onStateChange({ isTopLevel: true }, null, 0x40000 | 0x10, 0);
          },
        };
        const tab = { linkedBrowser: browser, isConnected: true, ownerDocument: { defaultView: win } };
        tabs.push(tab);
        return tab;
      },
      removeTab(tab) {
        tab.isConnected = false;
        tabs.splice(tabs.indexOf(tab), 1);
      },
    },
  };
  const modules = createGeckoModuleLoader({
    mocks: {
      "resource:///modules/brandbrowser/BrandCatalog.sys.mjs": {
        BrandCatalog: { getCachedBrands: () => [brand], getCachedBrand: () => brand },
      },
      "resource:///modules/brandbrowser/BrandTunnelManager.sys.mjs": {
        BrandTunnelManager: { getTunnelStatus: () => "disconnected" },
      },
      "resource:///modules/brandbrowser/BrandAgentFileBroker.sys.mjs": { BrandAgentFileBroker: {} },
      "resource:///modules/brandbrowser/BrandFileGuard.sys.mjs": {
        ensureBrandRoots: async () => ({ uploadRoot: "/uploads", downloadRoot: "/downloads" }),
      },
      "resource:///modules/brandbrowser/BrandAgentAudit.sys.mjs": { BrandAgentAudit: {} },
    },
    globals: {
      setTimeout(fn, ms) {
        const timer = setTimeout(() => {
          timers.delete(timer);
          fn();
        }, ms).unref();
        timers.set(timer, { fn, ms });
        return timer;
      },
      clearTimeout(timer) {
        timers.delete(timer);
        clearTimeout(timer);
      },
      Services: {
        wm: { getMostRecentBrowserWindow: () => windowAvailable ? win : null },
        io: { newURI: spec => ({ spec }) },
        ppmm: { sharedData: { set() {}, flush() {} } },
        startup: startup && { startingUp: true },
        obs: startup && {
          addObserver(observer, topic) {
            startup.topic = topic;
            startup.observer = observer;
            if (startup.waiting) {
              startup.waiting.resolve();
              return;
            }
            windowAvailable = true;
            observer();
          },
          removeObserver(observer, topic) {
            if (startup.observer === observer && startup.topic === topic) {
              delete startup.observer;
              startup.removed = true;
            }
          },
        },
      },
      PathUtils: { profileDir: "/profile", join: path.join, parent: path.dirname, filename: path.basename },
      IOUtils: {
        makeDirectory: async () => {},
        stat: async file => file.startsWith("/downloads/")
          ? { type: "directory", permissions: 0o700 }
          : { type: file === "/profile" ? "directory" : "regular", permissions: 0o600 },
        setPermissions: async () => {},
        read: async file => disk.get(file),
        write: async (file, bytes) => disk.set(file, bytes),
        async move(from, to) {
          await setImmediate();
          disk.set(to, disk.get(from));
          disk.delete(from);
        },
      },
    },
  });
  const { BrandAgentManager: manager } = modules.load("overlay/browser/components/brandbrowser/BrandAgentManager.sys.mjs");
  if (disk.has(REGISTRY)) await manager._loadRecoveredSessions();
  return { manager, tabs, loads, brand, timers };
}

function snapshot(disk) {
  return JSON.parse(new TextDecoder().decode(disk.get(REGISTRY))).sessions;
}

async function seed(urls = [URL_A], options = {}) {
  const disk = new Map();
  const { manager } = await boot(disk);
  const { session_id, session_token } = await manager.startSession({ brand: "Test", ...options });
  assert.equal(snapshot(disk)[0].id, session_id);
  const saved = [];
  for (const url of urls) {
    const params = { url, viewport: VIEWPORT, block_media: saved.length === 0 };
    const { tab_id } = await manager.dispatch("tab.open", { session_id, ...params });
    saved.push({ tab_id, ...params });
    assert.deepEqual(snapshot(disk)[0].tabs, saved);
  }
  return { disk, credentials: { session_id, session_token }, saved, manager };
}

test("two successive crashes preserve tab identity, navigation, viewport and media policy", async () => {
  const { disk, credentials, saved, manager } = await seed([URL_A, "about:blank"]);
  const target = { session_id: credentials.session_id, tab_id: saved[0].tab_id };
  await manager.dispatch("tab.navigate", { ...target, url: URL_B });
  saved[0].url = URL_B;
  assert.deepEqual(snapshot(disk)[0].tabs, saved);
  for (let crash = 0; crash < 2; crash++) {
    const restart = await boot(disk);
    disk.delete(REGISTRY);
    const attached = await restart.manager.attachSession(credentials);
    assert.equal(attached.recovered, true);
    assert.deepEqual([...attached.lost_tabs], []);
    assert.deepEqual(restart.loads, [URL_B]);
    assert.equal(attached.tabs.length, saved.length);
    for (const [i, { tab_id, url, viewport, block_media }] of attached.tabs.entries()) {
      assert.deepEqual({ tab_id, url, viewport: { ...viewport }, block_media }, saved[i]);
      assert.equal(restart.manager._tabsById.get(tab_id).blockMedia, block_media);
    }
    assert.deepEqual(snapshot(disk)[0].tabs, saved);
  }
});

test("clean shutdown snapshots the session before closing its tabs", async () => {
  const { disk, credentials, saved, manager } = await seed();
  await manager.shutdown();
  assert.equal(manager._tabsById.size, 0);
  assert.deepEqual(snapshot(disk)[0].tabs, saved);
  const restart = await boot(disk);
  const attached = await restart.manager.attachSession(credentials);
  assert.equal(attached.tabs[0].tab_id, saved[0].tab_id);
  assert.deepEqual([...attached.lost_tabs], []);
});

test("a competing start and shutdown preserve live and pending tabs for the next restart", async () => {
  const { disk, credentials, saved } = await seed([URL_A, URL_B, "about:blank"]);
  const started = Promise.withResolvers();
  const { manager, tabs } = await boot(disk, {
    onLoad(browser, uri) {
      if (uri.spec !== URL_B) return false;
      started.resolve();
      return true;
    },
  });
  const attaching = assert.rejects(manager.attachSession(credentials), { agentCode: "session_not_found" });
  await started.promise;
  const session = manager._sessions.get(credentials.session_id);
  assert.deepEqual(structuredClone(session._pendingRestoreTabs), saved.slice(1));
  const savedTabs = () => snapshot(disk).find(s => s.id === session.id).tabs;
  await manager.startSession({ brand: "Test" });
  assert.equal(snapshot(disk).length, 2);
  assert.deepEqual(savedTabs(), saved);
  await manager.shutdown();
  await attaching;
  assert.equal(session._pendingRestoreTabs, undefined);
  assert.equal(tabs.length, 1);
  assert.deepEqual(savedTabs(), saved);

  const restart = await boot(disk);
  const attached = await restart.manager.attachSession(credentials);
  assert.equal(attached.recovered, true);
  assert.deepEqual([...attached.lost_tabs], []);
  assert.deepEqual(Array.from(attached.tabs, t => t.tab_id), saved.map(t => t.tab_id));
  assert.deepEqual(savedTabs(), saved);
});

test("concurrent attach and a mutation targeting a pending tab wait for restoration", async () => {
  const { disk, credentials, saved } = await seed([URL_A, URL_B]);
  const started = Promise.withResolvers();
  let second;
  const { manager, loads } = await boot(disk, {
    onLoad(browser, uri, owner) {
      if (uri.spec !== URL_A) return false;
      second = owner.attachSession(credentials);
      started.resolve(() => {
        browser.currentURI = uri;
        browser.listener.onStateChange({ isTopLevel: true }, null, 0x40000 | 0x10, 0);
      });
      return true;
    },
  });
  const first = manager.attachSession(credentials);
  const finish = await started.promise;
  const mutation = manager._withSessionMutation(credentials.session_id, false,
    session => Array.from(session.tabs.keys()), saved[1].tab_id);
  const results = Promise.all([first, second, mutation]);
  assert.equal(await manager._withSessionMutation(credentials.session_id, true, s => s.tabs.size), 1);
  await manager._persistSessionRegistry();
  assert.deepEqual(loads, [URL_A]);
  finish();
  const [recovery, live, ids] = await results;
  assert.equal(recovery.recovered, true);
  assert.equal(live.recovered, false);
  assert.deepEqual(ids, saved.map(t => t.tab_id));
  assert.deepEqual(Array.from(live.tabs, t => t.tab_id), ids);
  assert.deepEqual(loads, [URL_A, URL_B]);
  assert.deepEqual(snapshot(disk)[0].tabs, saved);
});

test("tab.open ignores caller IDs before resolving a mutation target", async () => {
  const { manager, credentials, saved } = await seed();
  const opened = await manager.dispatch("tab.open", {
    session_id: credentials.session_id, tab_id: "caller-id", url: URL_B,
  });
  assert.ok(opened.tab_id);
  assert.notEqual(opened.tab_id, "caller-id");
  assert.deepEqual([...manager._tabsById.keys()], [saved[0].tab_id, opened.tab_id]);
});

test("each missing or invalid ID is reported even when several normalize to empty", async () => {
  const { disk, credentials } = await seed([]);
  const { manager, loads } = await boot(disk);
  manager._recoveredSessions.get(credentials.session_id).tabs.push(
    { tab_id: "", url: URL_A }, { url: URL_B }, { tab_id: 4, url: URL_A },
  );
  const attached = await manager.attachSession(credentials);
  assert.deepEqual(loads, []);
  assert.deepEqual(structuredClone(attached.lost_tabs), [URL_A, URL_B, URL_A].map(url => ({
    tab_id: "", url, reason: "invalid_tab_id",
  })));
});

test("live attach, release, claim, close and stop return after saving the new registry", async () => {
  const { disk, credentials, saved, manager } = await seed();
  const target = { session_id: credentials.session_id, tab_id: saved[0].tab_id };
  const browser = manager._tabsById.get(target.tab_id).browser;
  for (const spec of ["about:blank", ""]) {
    browser.currentURI = { spec };
    disk.delete(REGISTRY);
    assert.equal((await manager.attachSession(credentials)).recovered, false);
    assert.deepEqual(snapshot(disk)[0].tabs, saved);
  }
  browser.currentURI = { spec: URL_B };
  await manager.dispatch("tab.release", { ...target, to: "brand" });
  assert.deepEqual(snapshot(disk)[0].tabs, []);
  await manager.dispatch("tab.claim", target);
  assert.deepEqual(snapshot(disk)[0].tabs, [{ ...saved[0], url: URL_B }]);
  await manager.dispatch("tab.close", target);
  assert.deepEqual(snapshot(disk)[0].tabs, []);
  await manager.stopSession(credentials.session_id);
  assert.deepEqual(snapshot(disk), []);
});

test("recovery enforces narrowed origins and rejects unsafe schemes before creating tabs", async () => {
  const { disk, credentials, saved } = await seed([URL_A], { allowed_origins: [ORIGIN] });
  const { manager, loads, tabs } = await boot(disk);
  const unsafe = [OTHER + "/brand-only", "chrome://browser/content/", "file:///tmp/a", "javascript:void(0)",
    "data:text/html,test", "about:neterror?e=error", "about:blank#fragment"];
  const entry = manager._recoveredSessions.get(credentials.session_id);
  entry.tabs.push(...unsafe.map((url, i) => ({ tab_id: "denied-" + i, url })));
  const attached = await manager.attachSession(credentials);
  assert.deepEqual(loads, [URL_A]);
  assert.equal(tabs.length, 2);
  assert.deepEqual(Array.from(attached.tabs, t => t.tab_id), [saved[0].tab_id]);
  assert.deepEqual(structuredClone(attached.lost_tabs), unsafe.map((url, i) => ({
    tab_id: "denied-" + i, url, reason: i ? "invalid_scheme" : "origin_not_allowed",
  })));
  assert.deepEqual(snapshot(disk)[0].tabs, saved);
});

test("a changed brand allowlist cannot widen a recovered session with no remaining origins", async () => {
  const { disk, credentials } = await seed([URL_A], { allowed_origins: [ORIGIN] });
  const { manager, brand, loads } = await boot(disk);
  brand.allowedOrigins = [OTHER];
  manager._recoveredSessions.get(credentials.session_id).tabs.push({ tab_id: "other", url: OTHER });
  const attached = await manager.attachSession(credentials);
  assert.deepEqual(loads, []);
  assert.equal(attached.tabs.length, 0);
  assert.deepEqual(Array.from(attached.lost_tabs, t => t.reason), ["origin_not_allowed", "origin_not_allowed"]);
  assert.deepEqual(snapshot(disk)[0].requestedOriginPatterns, [ORIGIN]);
});

test("blocked redirect and failed load clean up their leases and allow the next tab to recover", async () => {
  const { disk, credentials, saved } = await seed([URL_A, URL_B, "about:blank"]);
  const { manager, tabs } = await boot(disk, {
    onLoad(browser, uri, owner) {
      if (uri.spec === URL_B) throw new Error("load failed");
      const loadInfo = { targetBrowsingContext: browser.browsingContext, externalContentPolicyType: 6 };
      owner.asyncOnChannelRedirect({ loadInfo }, { loadInfo, URI: { spec: "https://blocked.test/" } }, 0, {});
      return true;
    },
  });
  const attached = await manager.attachSession(credentials);
  assert.deepEqual(structuredClone(attached.lost_tabs), saved.slice(0, 2).map(({ tab_id, url }, i) => ({
    tab_id, url, reason: i ? "tab_open_failed" : "origin_not_allowed",
  })));
  assert.equal(tabs.length, 2);
  assert.deepEqual([...manager._tabsById.keys()], [saved[2].tab_id]);
  assert.deepEqual(Array.from(attached.tabs, t => t.tab_id), [saved[2].tab_id]);
  assert.deepEqual(snapshot(disk)[0].tabs, saved.slice(2));
});

test("navigation error and timeout discard failed tabs and their blocked prompts", async () => {
  const { disk, credentials, saved } = await seed([URL_A, URL_B, "about:blank"]);
  const waiting = Promise.withResolvers();
  const { manager, tabs, timers } = await boot(disk, {
    onLoad(browser, uri, owner) {
      const session = owner._sessions.get(credentials.session_id);
      if (uri.spec === URL_A) {
        session.blockedPrompts.push(...saved.map(({ tab_id }) => ({ tab_id })));
        browser.listener.onStateChange({ isTopLevel: true }, null, 0x40000 | 0x10, 0x804b001e);
      } else {
        waiting.resolve();
      }
      return true;
    },
  });
  const attaching = manager.attachSession(credentials);
  await waiting.promise;
  const timeout = [...timers.values()].find(t => t.ms === 30000);
  assert.ok(timeout);
  timeout.fn();
  const result = await attaching;
  assert.deepEqual(structuredClone(result.lost_tabs), saved.slice(0, 2).map(({ tab_id, url }, i) => ({
    tab_id, url, reason: i ? "timeout" : "error",
  })));
  assert.equal(tabs.length, 2);
  assert.deepEqual([...manager._tabsById.keys()], [saved[2].tab_id]);
  assert.deepEqual(Array.from(result.tabs, t => t.tab_id), [saved[2].tab_id]);
  assert.deepEqual(structuredClone(result.blocked_prompts), [{ tab_id: saved[2].tab_id }]);
  assert.deepEqual(snapshot(disk)[0].tabs, saved.slice(2));
});

for (const [reason, options] of [
  ["window_unavailable", { windowAvailable: false }],
  ["vpn_blocked", { vpnDown: true }],
]) {
  test(reason + " reports the original tab without opening it", async () => {
    const { disk, credentials, saved: [{ tab_id, url }] } = await seed();
    const { manager, tabs } = await boot(disk, options);
    const attached = await manager.attachSession(credentials);
    assert.equal(attached.tabs.length, 0);
    assert.equal(tabs.length, 1);
    assert.deepEqual(structuredClone(attached.lost_tabs), [{ tab_id, url, reason }]);
    assert.deepEqual(snapshot(disk)[0].tabs, []);
  });
}

test("early startup waits for the window and unregisters the observer", async () => {
  const { disk, credentials } = await seed();
  const startup = {};
  const { manager } = await boot(disk, { windowAvailable: false, startup });
  assert.equal((await manager.attachSession(credentials)).tabs.length, 1);
  assert.deepEqual(startup, { topic: "browser-delayed-startup-finished", removed: true });
});

for (const action of ["stopSession", "expireSession", "shutdown"]) {
  test(action + " immediately cancels the startup observer and timer", async () => {
    const { disk, credentials, saved } = await seed();
    const startup = { waiting: Promise.withResolvers() };
    const { manager, timers, loads } = await boot(disk, { windowAvailable: false, startup });
    const agentCode = action === "expireSession" ? "session_expired" : "session_not_found";
    const attaching = assert.rejects(manager.attachSession(credentials), { agentCode });
    await startup.waiting.promise;
    assert.equal(startup.topic, "browser-delayed-startup-finished");
    const timer = [...timers.keys()].find(id => timers.get(id).ms === 2000);
    assert.ok(timer);
    const queued = assert.rejects(manager.dispatch("tab.open", {
      session_id: credentials.session_id, url: URL_B,
    }), { agentCode });
    const stopping = action === "shutdown" ? manager.shutdown() : manager[action](credentials.session_id);
    assert.equal(startup.removed, true);
    assert.equal(startup.observer, undefined);
    assert.equal(timers.has(timer), false);
    await Promise.all([stopping, attaching, queued]);
    assert.equal(timers.size, 0);
    assert.deepEqual(loads, []);
    if (action === "shutdown") assert.deepEqual(snapshot(disk)[0].tabs, saved);
    else assert.deepEqual(snapshot(disk), []);
  });
}

test("a live ID collision cannot overwrite or remove another session's tab", async () => {
  const { disk, credentials, saved: [{ tab_id, url }] } = await seed();
  const { manager, tabs } = await boot(disk);
  const live = await manager.startSession({ brand: "Test" });
  assert.equal(snapshot(disk).length, 2);
  await manager.openTab(manager._sessions.get(live.session_id), { tab_id, url: URL_B });
  const original = manager._tabsById.get(tab_id);
  const attached = await manager.attachSession(credentials);
  assert.equal(attached.tabs.length, 0);
  assert.deepEqual(structuredClone(attached.lost_tabs), [{ tab_id, url, reason: "tab_id_collision" }]);
  assert.equal(manager._tabsById.get(tab_id), original);
  assert.equal(tabs.length, 2);
});

for (const expire of [false, true]) {
  test((expire ? "expiry" : "stop") + " cancels pending restoration without orphaning tabs", async () => {
    const { disk, credentials } = await seed([URL_A, URL_B, "about:blank"]);
    let started;
    const pending = new Promise(resolve => { started = resolve; });
    const { manager, tabs, loads } = await boot(disk, {
      onLoad(browser, uri) {
        if (uri.spec !== URL_B) return false;
        started();
        return true;
      },
    });
    const attaching = assert.rejects(manager.attachSession(credentials), {
      agentCode: expire ? "session_expired" : "session_not_found",
    });
    await pending;
    if (expire) await manager.expireSession(credentials.session_id);
    else await manager.stopSession(credentials.session_id);
    await attaching;
    assert.deepEqual(loads, [URL_A, URL_B]);
    assert.equal(tabs.length, 1);
    assert.equal(manager._tabsById.size, 0);
    assert.deepEqual(snapshot(disk), []);
  });
}
