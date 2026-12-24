import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadGeckoModule } from "./_helpers/load_gecko_module.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function createUnloaderHarness({
  prefs = {},
  userPrefs = new Set(),
  env = {},
  brands = [],
  tabs = [],
  cookiePersistenceMock = null,
} = {}) {
  const brandByUuid = new Map(brands.map(b => [b.uuid, b]));
  const brandByContext = new Map(brands.map(b => [b.userContextId, b]));
  const observers = new Map();
  const intervals = [];
  let nextIntervalId = 1;
  const discardedTabs = [];
  const events = [];

  const fakeWindow = {
    closed: false,
    document: { visibilityState: "visible" },
    addEventListener() {},
    removeEventListener() {},
    gBrowser: {
      tabs,
      selectedTab: tabs.find(t => t.selected) ?? null,
      selectedTabs: tabs.filter(t => t.selected),
      async prepareDiscardBrowser(tab) {
        events.push(`prepare:${tab.id}`);
      },
      discardBrowser(tab) {
        events.push(`discard:${tab.id}`);
        discardedTabs.push(tab);
        tab._attrs.set("discarded", "true");
        return true;
      },
    },
  };

  const prefObservers = new Map();
  const mutablePrefs = { ...prefs };
  const mutableUserPrefs = new Set(userPrefs);

  function notifyPref(key) {
    for (const obs of Array.from(prefObservers.get(key) ?? [])) {
      obs.observe?.(null, "nsPref:changed", key);
    }
  }

  const Services = {
    prefs: {
      getBoolPref(key, fallback = false) {
        return Object.hasOwn(mutablePrefs, key) ? Boolean(mutablePrefs[key]) : fallback;
      },
      getStringPref(key, fallback = "") {
        return Object.hasOwn(mutablePrefs, key) ? String(mutablePrefs[key]) : fallback;
      },
      getIntPref(key, fallback = 0) {
        return Object.hasOwn(mutablePrefs, key) ? Number(mutablePrefs[key]) : fallback;
      },
      setBoolPref(key, value) {
        mutablePrefs[key] = Boolean(value);
        mutableUserPrefs.add(key);
        notifyPref(key);
      },
      setStringPref(key, value) {
        mutablePrefs[key] = String(value);
        mutableUserPrefs.add(key);
        notifyPref(key);
      },
      setIntPref(key, value) {
        mutablePrefs[key] = Number(value);
        mutableUserPrefs.add(key);
        notifyPref(key);
      },
      clearUserPref(key) {
        delete mutablePrefs[key];
        mutableUserPrefs.delete(key);
        notifyPref(key);
      },
      prefHasUserValue(key) {
        return mutableUserPrefs.has(key);
      },
      addObserver(key, obs) {
        if (!prefObservers.has(key)) prefObservers.set(key, new Set());
        prefObservers.get(key).add(obs);
      },
      removeObserver(key, obs) {
        prefObservers.get(key)?.delete(obs);
      },
    },
    env: {
      get(key) {
        return Object.hasOwn(env, key) ? String(env[key]) : "";
      },
    },
    obs: {
      addObserver(obs, topic) {
        if (!observers.has(topic)) observers.set(topic, new Set());
        observers.get(topic).add(obs);
      },
      removeObserver(obs, topic) {
        observers.get(topic)?.delete(obs);
      },
    },
    wm: {
      getEnumerator() {
        return [fakeWindow];
      },
    },
  };

  const ChromeUtils = {
    generateQI: () => () => ({}),
    defineESModuleGetters(target, map) {
      if (map.BrandAgentCookiePersistence && cookiePersistenceMock) {
        target.BrandAgentCookiePersistence = cookiePersistenceMock;
      }
    },
  };

  const mocks = {
    "resource://gre/modules/Timer.sys.mjs": {
      setInterval(fn, ms) {
        const id = nextIntervalId++;
        intervals.push({ id, fn, ms, cleared: false });
        return id;
      },
      clearInterval(id) {
        const entry = intervals.find(i => i.id === id);
        if (entry) entry.cleared = true;
      },
    },
    "resource:///modules/brandbrowser/BrandCatalog.sys.mjs": {
      BrandCatalog: {
        getCachedBrand: uuid => brandByUuid.get(uuid) ?? null,
        getCachedBrandByContextId: uci => brandByContext.get(uci) ?? null,
        getCachedBrands: () => [...brands],
        registerStatusProvider: () => () => {},
        notifyListeners() {},
      },
    },
  };

  const mod = loadGeckoModule(
    path.join(REPO, "overlay/browser/components/brandbrowser/BrandTabUnloader.sys.mjs"),
    mocks,
    { Services, ChromeUtils, Ci: {} },
  );

  return { mod, fakeWindow, observers, prefObservers, Services, intervals, discardedTabs, events };
}

function makeUnloaderTab({
  id,
  userContextId,
  selected = false,
  lastAccessed = 1_000_000,
  attrs = {},
  keepAlive = false,
  agentJobOwnerId = 0,
  browserJobOwnerId = 0,
  midCommand = false,
} = {}) {
  const attrMap = new Map(Object.entries(attrs));
  if (userContextId) {
    attrMap.set("usercontextid", String(userContextId));
  }
  const bc = {
    id: Number(String(id).replace(/\D/gu, "")) || 1,
    agentJobOwnerId,
    originAttributes: { userContextId },
    get top() { return bc; },
  };
  const browser = {
    isConnected: true,
    browsingContext: bc,
    _brandAgentKeepAlive: keepAlive,
    _brandAgentJobOwnerId: browserJobOwnerId || undefined,
    _brandAgentMidCommand: midCommand || undefined,
  };
  return {
    id,
    isConnected: true,
    closing: false,
    selected,
    userContextId,
    lastAccessed,
    linkedBrowser: browser,
    _attrs: attrMap,
    hasAttribute: k => attrMap.has(k),
    getAttribute: k => attrMap.get(k) ?? null,
    setAttribute: (k, v) => attrMap.set(k, String(v)),
    removeAttribute: k => attrMap.delete(k),
  };
}

function createSessionServiceHarness({
  prefs = {},
  env = {},
  brands = [],
  now = () => 1_000_000,
} = {}) {
  const brandByUuid = new Map(brands.map(b => [b.uuid, b]));
  const observers = new Map();
  const timers = new Map();
  let nextTimerId = 1;
  const flushedBrands = [];
  const closedTabs = [];
  const events = [];

  const prefObservers = new Map();
  const mutablePrefs = { ...prefs };
  const mutableUserPrefs = new Set();

  function notifyPref(key) {
    for (const obs of Array.from(prefObservers.get(key) ?? [])) {
      obs.observe?.(null, "nsPref:changed", key);
    }
  }

  const Services = {
    prefs: {
      getStringPref(key, fallback = "") {
        return Object.hasOwn(mutablePrefs, key) ? String(mutablePrefs[key]) : fallback;
      },
      getIntPref(key, fallback = 0) {
        return Object.hasOwn(mutablePrefs, key) ? Number(mutablePrefs[key]) : fallback;
      },
      setStringPref(key, value) {
        mutablePrefs[key] = String(value);
        mutableUserPrefs.add(key);
        notifyPref(key);
      },
      prefHasUserValue(key) {
        return mutableUserPrefs.has(key);
      },
      addObserver(key, obs) {
        if (!prefObservers.has(key)) prefObservers.set(key, new Set());
        prefObservers.get(key).add(obs);
      },
      removeObserver(key, obs) {
        prefObservers.get(key)?.delete(obs);
      },
    },
    env: {
      get(key) {
        return Object.hasOwn(env, key) ? String(env[key]) : "";
      },
    },
    obs: {
      addObserver(obs, topic) {
        if (!observers.has(topic)) observers.set(topic, new Set());
        observers.get(topic).add(obs);
      },
      removeObserver(obs, topic) {
        observers.get(topic)?.delete(obs);
      },
      notifyObservers(subject, topic, data = null) {
        for (const obs of Array.from(observers.get(topic) ?? [])) {
          obs.observe?.(subject, topic, data);
        }
      },
    },
    wm: {
      getEnumerator: () => [],
      getMostRecentBrowserWindow: () => null,
    },
    ppmm: { sharedData: { set() {}, flush() {} } },
  };

  const ChromeUtils = {
    generateQI: () => () => ({}),
    defineESModuleGetters() {},
  };

  const mocks = {
    "resource:///modules/brandbrowser/BrandCatalog.sys.mjs": {
      BrandCatalog: {
        getCachedBrand: uuid => brandByUuid.get(uuid) ?? null,
        getCachedBrands: () => [...brands],
        notifyListeners() {},
        isDeletionPendingCached: () => false,
      },
    },
    "resource:///modules/brandbrowser/BrandAgentFileBroker.sys.mjs": {
      BrandAgentFileBroker: {
        cancelChooserGrants() {},
        async cleanupSession() {},
      },
    },
    "resource:///modules/brandbrowser/BrandTunnelManager.sys.mjs": {
      BrandTunnelManager: { getTunnelStatus: () => "connected" },
    },
    "resource:///modules/brandbrowser/BrandFileGuard.sys.mjs": {
      ensureBrandRoots: async () => ({ uploadRoot: "/tmp/u", downloadRoot: "/tmp/d" }),
      resolveBrandDownloadRoot: () => "/tmp/d",
      resolveBrandUploadRoot: () => "/tmp/u",
    },
    "resource://gre/modules/FileUtils.sys.mjs": {
      FileUtils: { File: class {} },
    },
  };

  const { BrandAgentSessionService, isCompactMemoryProfile } = loadGeckoModule(
    path.join(REPO, "overlay/browser/components/brandbrowser/agent/BrandAgentSessionService.sys.mjs"),
    mocks,
    { Services, ChromeUtils, Ci: {}, Cr: {} },
  );

  const cookiePersistence = {
    async flushBrandSessionCookies(brandUuid) {
      flushedBrands.push(brandUuid);
      events.push(`flush:${brandUuid}`);
      return 1;
    },
  };

  const setTimer = (fn, ms) => {
    const id = nextTimerId++;
    timers.set(id, { fn, ms });
    return id;
  };
  const clearTimer = id => {
    timers.delete(id);
  };

  const service = new BrandAgentSessionService({
    catalog: mocks["resource:///modules/brandbrowser/BrandCatalog.sys.mjs"].BrandCatalog,
    cookiePersistence,
    now,
    setTimer,
    clearTimer,
  });

  service.tabController.clearAgentTabLease = record => {
    events.push(`clearLease:${record.id}`);
    if (record.browser) {
      record.browser._brandAgentKeepAlive = false;
      delete record.browser._brandAgentJobOwnerId;
      if (record.browser.browsingContext) {
        record.browser.browsingContext.agentJobOwnerId = 0;
      }
    }
  };
  service.tabController.safeCloseAgentTab = tab => {
    events.push(`close:${tab.id}`);
    closedTabs.push(tab);
    tab.closing = true;
    tab.isConnected = false;
  };

  return { service, isCompactMemoryProfile, Services, observers, timers, flushedBrands, closedTabs, events };
}

function makePoolRecord({
  id,
  brandUuid,
  openedAt = 1_000_000,
  lastActivityAt = undefined,
  state = "pool",
  ownerSessionId = null,
  jobOwnerId = 0,
  sharedByUser = false,
  provenance = sharedByUser ? "human_shared" : "agent_ephemeral",
  handoffId = null,
  ownership = "agent",
} = {}) {
  const browser = {
    isConnected: true,
    browsingContext: { id: 500, agentJobOwnerId: jobOwnerId },
    _brandAgentKeepAlive: true,
    _brandAgentJobOwnerId: jobOwnerId || undefined,
  };
  const tab = {
    id,
    isConnected: true,
    closing: false,
    linkedBrowser: browser,
  };
  return {
    id,
    brandUuid,
    tab,
    browser,
    openedAt,
    ...(lastActivityAt !== undefined ? { lastActivityAt } : {}),
    state,
    ownerSessionId,
    jobOwnerId,
    sharedByUser,
    provenance,
    handoffId,
    ownership,
  };
}

test("BrandTabUnloader defaults to disabled and detects standard/compact profiles via pref and env", async () => {
  const now = 10_000_000;
  const brands = [{ uuid: "brand-std", userContextId: 10, persistSessionCookies: false }];
  const idleTab = makeUnloaderTab({ id: "tab-std-1", userContextId: 10, lastAccessed: now - 10 * 60 * 1000 });

  // Off by default: no sweep timer, evaluate() is a no-op on periodic and memory-pressure.
  const disabledDefault = createUnloaderHarness({ brands, tabs: [idleTab] });
  assert.equal(disabledDefault.mod.isCompactMemoryProfile(), false);
  assert.equal(disabledDefault.mod.isUnloaderEnabled(), false);
  assert.equal(disabledDefault.mod.getSweepIntervalMs(), 60000);
  assert.equal(disabledDefault.mod.getIdleUnloadThresholdMs(), 0);
  disabledDefault.mod.BrandTabUnloader.init();
  assert.equal(disabledDefault.intervals.length, 0);
  assert.deepEqual(Array.from(await disabledDefault.mod.BrandTabUnloader.evaluate({ reason: "periodic", now })), []);
  assert.deepEqual(Array.from(await disabledDefault.mod.BrandTabUnloader.evaluate({ reason: "memory-pressure", now })), []);
  assert.equal(disabledDefault.discardedTabs.length, 0);

  // Live pref toggle enables standard 60s unloading without restart, then compact 30s, then disables cleanly.
  disabledDefault.Services.prefs.setBoolPref("stratacat.unloader.enabled", true);
  assert.equal(disabledDefault.mod.isUnloaderEnabled(), true);
  assert.equal(disabledDefault.intervals.length, 1);
  assert.equal(disabledDefault.intervals[0].ms, 60000);
  assert.equal(disabledDefault.intervals[0].cleared, false);

  disabledDefault.Services.prefs.setStringPref("stratacat.memory.profile", "compact");
  assert.equal(disabledDefault.mod.isCompactMemoryProfile(), true);
  assert.equal(disabledDefault.intervals[0].cleared, true);
  assert.equal(disabledDefault.intervals.length, 2);
  assert.equal(disabledDefault.intervals[1].ms, 30000);

  disabledDefault.Services.prefs.setBoolPref("stratacat.unloader.enabled", false);
  assert.equal(disabledDefault.mod.isUnloaderEnabled(), true, "compact profile keeps unloader enabled");
  disabledDefault.Services.prefs.setStringPref("stratacat.memory.profile", "standard");
  assert.equal(disabledDefault.mod.isCompactMemoryProfile(), false);
  assert.equal(disabledDefault.mod.isUnloaderEnabled(), false);
  assert.equal(disabledDefault.intervals.at(-1).cleared, true);
  disabledDefault.mod.BrandTabUnloader.shutdown();

  // Explicit standard user pref overrides inherited STRATACAT_MEMORY_PROFILE=compact env var.
  const envOverridden = createUnloaderHarness({
    env: { STRATACAT_MEMORY_PROFILE: "compact" },
    prefs: { "stratacat.memory.profile": "standard" },
    userPrefs: new Set(["stratacat.memory.profile"]),
  });
  assert.equal(envOverridden.mod.isCompactMemoryProfile(), false);
  assert.equal(envOverridden.mod.isUnloaderEnabled(), false);

  const compactPref = createUnloaderHarness({
    prefs: {
      "stratacat.memory.profile": "compact",
      "stratacat.unloader.interval_ms": 60000,
    },
  });
  assert.equal(compactPref.mod.isCompactMemoryProfile(), true);
  assert.equal(compactPref.mod.isUnloaderEnabled(), true);
  assert.equal(compactPref.mod.getSweepIntervalMs(), 30000);
  assert.equal(compactPref.mod.getIdleUnloadThresholdMs(), 5 * 60 * 1000);
  compactPref.mod.BrandTabUnloader.init();
  assert.equal(compactPref.intervals[0].ms, 30000);
  compactPref.mod.BrandTabUnloader.shutdown();

  const compactEnv = createUnloaderHarness({
    env: { STRATACAT_MEMORY_PROFILE: "compact" },
  });
  assert.equal(compactEnv.mod.isCompactMemoryProfile(), true);
  assert.equal(compactEnv.mod.isUnloaderEnabled(), true);
  assert.equal(compactEnv.mod.getSweepIntervalMs(), 30000);
  assert.equal(compactEnv.mod.getIdleUnloadThresholdMs(), 5 * 60 * 1000);

  const compactOverrides = createUnloaderHarness({
    env: { STRATACAT_MEMORY_PROFILE: "compact" },
    prefs: {
      "stratacat.unloader.interval_ms": 45000,
      "stratacat.unloader.idle_minutes": 3,
    },
    userPrefs: new Set(["stratacat.unloader.interval_ms", "stratacat.unloader.idle_minutes"]),
  });
  assert.equal(compactOverrides.mod.getSweepIntervalMs(), 45000);
  assert.equal(compactOverrides.mod.getIdleUnloadThresholdMs(), 3 * 60 * 1000);
});

test("BrandTabUnloader compact periodic sweep respects idle threshold and flushes persisted cookies before discard", async () => {
  const now = 10_000_000;
  const brands = [
    { uuid: "brand-persist", userContextId: 10, persistSessionCookies: true },
    { uuid: "brand-ephem", userContextId: 11, persistSessionCookies: false },
  ];
  const idlePersistTab = makeUnloaderTab({
    id: "tab-1",
    userContextId: 10,
    lastAccessed: now - 6 * 60 * 1000,
  });
  const recentTab = makeUnloaderTab({
    id: "tab-2",
    userContextId: 11,
    lastAccessed: now - 2 * 60 * 1000,
  });
  const idleDetachedTab = makeUnloaderTab({
    id: "tab-3",
    userContextId: 11,
    lastAccessed: now - 7 * 60 * 1000,
    keepAlive: true,
    agentJobOwnerId: 0,
  });

  const flushed = [];
  const harness = createUnloaderHarness({
    prefs: { "stratacat.memory.profile": "compact" },
    brands,
    tabs: [idlePersistTab, recentTab, idleDetachedTab],
    cookiePersistenceMock: {
      async flush(brandUuid) {
        flushed.push(brandUuid);
        harness.events.push(`flush:${brandUuid}`);
      },
    },
  });

  const unloaded = await harness.mod.BrandTabUnloader.evaluate({ reason: "periodic", now });
  const unloadedIds = Array.from(unloaded, s => s.tab.id).sort();
  assert.deepEqual(unloadedIds, ["tab-1", "tab-3"]);
  assert.deepEqual(flushed, ["brand-persist"]);
  assert.ok(
    harness.events.indexOf("flush:brand-persist") < harness.events.indexOf("discard:tab-1"),
    "Session cookies must be flushed before discarding tab-1",
  );
});

test("BrandTabUnloader compact memory-pressure aggressively unloads eligible background tabs while protecting active work", async () => {
  const now = 20_000_000;
  const brands = [
    { uuid: "brand-1", userContextId: 20, persistSessionCookies: true },
    { uuid: "brand-2", userContextId: 21, persistSessionCookies: false },
  ];
  const selectedTab = makeUnloaderTab({ id: "tab-10", userContextId: 20, selected: true, lastAccessed: now - 10_000 });
  const uploadTab = makeUnloaderTab({ id: "tab-11", userContextId: 20, lastAccessed: now - 10_000, attrs: { "brandbrowser-upload": "1" } });
  const promptTab = makeUnloaderTab({ id: "tab-12", userContextId: 20, lastAccessed: now - 10_000, attrs: { attention: "true" } });
  const audioTab = makeUnloaderTab({ id: "tab-13", userContextId: 20, lastAccessed: now - 10_000, attrs: { soundplaying: "true" } });
  const sharingTab = makeUnloaderTab({ id: "tab-14", userContextId: 20, lastAccessed: now - 10_000, attrs: { sharing: "camera" } });
  const activeAgentTab = makeUnloaderTab({
    id: "tab-15",
    userContextId: 21,
    lastAccessed: now - 10_000,
    keepAlive: true,
    agentJobOwnerId: 42,
    browserJobOwnerId: 42,
  });
  const idleDetachedTab = makeUnloaderTab({
    id: "tab-16",
    userContextId: 21,
    lastAccessed: now - 10_000,
    keepAlive: true,
    agentJobOwnerId: 0,
  });
  const backgroundTab = makeUnloaderTab({
    id: "tab-17",
    userContextId: 20,
    lastAccessed: now - 5_000,
  });

  const harness = createUnloaderHarness({
    env: { STRATACAT_MEMORY_PROFILE: "compact" },
    brands,
    tabs: [selectedTab, uploadTab, promptTab, audioTab, sharingTab, activeAgentTab, idleDetachedTab, backgroundTab],
    cookiePersistenceMock: {
      async flush() {
        throw new Error("best-effort flush failure");
      },
    },
  });

  const unloaded = await harness.mod.BrandTabUnloader.evaluate({ reason: "memory-pressure", now });
  const unloadedIds = Array.from(unloaded, s => s.tab.id).sort();
  assert.deepEqual(unloadedIds, ["tab-16", "tab-17"]);
});

test("BrandAgentSessionService.reclaimIdlePoolTabs is a no-op outside compact mode", async () => {
  const now = 5_000_000;
  const harness = createSessionServiceHarness({
    brands: [{ uuid: "brand-a", persistSessionCookies: true }],
    now: () => now,
  });
  assert.equal(harness.isCompactMemoryProfile(), false);
  const idlePool = makePoolRecord({ id: "pool-1", brandUuid: "brand-a", openedAt: now - 10 * 60 * 1000 });
  harness.service.registry.poolTabs.set(idlePool.id, idlePool);
  harness.service.registry.tabsById.set(idlePool.id, idlePool);

  const result = await harness.service.reclaimIdlePoolTabs({ now });
  assert.equal(result.reclaimed, 0);
  assert.deepEqual(Array.from(result.tab_ids), []);
  assert.equal(harness.service.registry.poolTabs.has("pool-1"), true);
  assert.equal(harness.closedTabs.length, 0);
});

test("BrandAgentSessionService.reclaimIdlePoolTabs flushes cookies and closes only idle detached pool tabs in compact mode", async () => {
  const now = 5_000_000;
  const harness = createSessionServiceHarness({
    prefs: { "stratacat.memory.profile": "compact" },
    brands: [
      { uuid: "brand-persist", persistSessionCookies: true },
      { uuid: "brand-no-persist", persistSessionCookies: false },
    ],
    now: () => now,
  });
  assert.equal(harness.isCompactMemoryProfile(), true);

  const idlePersist = makePoolRecord({
    id: "pool-idle-persist",
    brandUuid: "brand-persist",
    openedAt: now - 10 * 60 * 1000,
    lastActivityAt: now - 6 * 60 * 1000,
  });
  const idleNoPersist = makePoolRecord({
    id: "pool-idle-ephem",
    brandUuid: "brand-no-persist",
    openedAt: now - 6 * 60 * 1000,
  });
  const freshPool = makePoolRecord({
    id: "pool-fresh",
    brandUuid: "brand-persist",
    openedAt: now - 10 * 60 * 1000,
    lastActivityAt: now - 2 * 60 * 1000,
  });
  const leasedTab = makePoolRecord({
    id: "pool-leased",
    brandUuid: "brand-persist",
    openedAt: now - 20 * 60 * 1000,
    ownerSessionId: "sess-1",
    jobOwnerId: 7,
    state: "active",
  });
  const handoffTab = makePoolRecord({
    id: "pool-handoff",
    brandUuid: "brand-persist",
    openedAt: now - 20 * 60 * 1000,
    state: "handoff",
    handoffId: "ho-1",
  });
  const humanSharedTab = makePoolRecord({
    id: "pool-human",
    brandUuid: "brand-persist",
    openedAt: now - 20 * 60 * 1000,
    sharedByUser: true,
  });

  for (const rec of [idlePersist, idleNoPersist, freshPool, leasedTab, handoffTab, humanSharedTab]) {
    harness.service.registry.poolTabs.set(rec.id, rec);
    harness.service.registry.tabsById.set(rec.id, rec);
  }

  const result = await harness.service.reclaimIdlePoolTabs({ now });
  assert.equal(result.reclaimed, 2);
  assert.deepEqual([...result.tab_ids].sort(), ["pool-idle-ephem", "pool-idle-persist"]);
  assert.deepEqual(harness.flushedBrands, ["brand-persist"]);
  assert.ok(
    harness.events.indexOf("flush:brand-persist") < harness.events.indexOf("close:pool-idle-persist"),
    "Brand session cookies must flush before closing idle pool tab",
  );

  // Protected and fresh tabs remain untouched.
  assert.equal(harness.service.registry.poolTabs.has("pool-fresh"), true);
  assert.equal(harness.service.registry.poolTabs.has("pool-leased"), true);
  assert.equal(harness.service.registry.poolTabs.has("pool-handoff"), true);
  assert.equal(harness.service.registry.poolTabs.has("pool-human"), true);
});

test("BrandAgentSessionService memory-pressure observer immediately reclaims detached pool tabs and cleans up on shutdown", async () => {
  const now = 8_000_000;
  const harness = createSessionServiceHarness({
    env: { STRATACAT_MEMORY_PROFILE: "compact" },
    brands: [{ uuid: "brand-a", persistSessionCookies: true }],
    now: () => now,
  });
  assert.equal(harness.isCompactMemoryProfile(), true);

  harness.service.setInitialized(true);
  assert.equal(harness.observers.get("memory-pressure")?.size, 1);
  assert.equal(harness.timers.size, 1);

  const freshDetached = makePoolRecord({
    id: "pool-recent",
    brandUuid: "brand-a",
    lastActivityAt: now - 10_000,
  });
  const handoffTab = makePoolRecord({
    id: "pool-handoff",
    brandUuid: "brand-a",
    lastActivityAt: now - 600_000,
    state: "handoff",
  });
  const sharedTab = makePoolRecord({
    id: "pool-shared",
    brandUuid: "brand-a",
    lastActivityAt: now - 600_000,
    sharedByUser: true,
  });
  for (const rec of [freshDetached, handoffTab, sharedTab]) {
    harness.service.registry.poolTabs.set(rec.id, rec);
    harness.service.registry.tabsById.set(rec.id, rec);
  }

  harness.Services.obs.notifyObservers(null, "memory-pressure", "heap-minimize");
  await new Promise(resolve => setTimeout(resolve, 10));

  assert.equal(harness.service.registry.poolTabs.has("pool-recent"), false);
  assert.equal(harness.service.registry.poolTabs.has("pool-handoff"), true);
  assert.equal(harness.service.registry.poolTabs.has("pool-shared"), true);
  assert.deepEqual(harness.flushedBrands, ["brand-a"]);
  assert.deepEqual(harness.closedTabs.map(t => t.id), ["pool-recent"]);

  await harness.service.shutdown();
  assert.equal(harness.observers.get("memory-pressure")?.size ?? 0, 0);
  assert.equal(harness.timers.size, 0);
});

test("BrandAgentSessionService starts and stops pool reclaim timer live when stratacat.memory.profile changes", async () => {
  const harness = createSessionServiceHarness({
    brands: [{ uuid: "brand-a", persistSessionCookies: false }],
  });
  harness.service.setInitialized(true);
  assert.equal(harness.isCompactMemoryProfile(), false);
  assert.equal(harness.timers.size, 0);

  harness.Services.prefs.setStringPref("stratacat.memory.profile", "compact");
  assert.equal(harness.isCompactMemoryProfile(), true);
  assert.equal(harness.timers.size, 1);

  harness.Services.prefs.setStringPref("stratacat.memory.profile", "standard");
  assert.equal(harness.isCompactMemoryProfile(), false);
  assert.equal(harness.timers.size, 0);

  await harness.service.shutdown();
  assert.equal(harness.timers.size, 0);
});
