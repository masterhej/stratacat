import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { loadGeckoModule } from "./_helpers/load_gecko_module.mjs";

const root = "overlay/browser/components/brandbrowser/";
const resource = "resource:///modules/brandbrowser/";
const startupTopic = "browser-delayed-startup-finished";

function browserWindow() {
  const calls = [];
  const reads = [];
  const win = Object.assign(new EventTarget(), {
    calls,
    reads,
    gBrowser: {},
    gBrowserInit: { delayedStartupFinished: true },
    document: {
      readyState: "complete",
      urlbar: {},
      getElementById(id) { return id === "urlbar" ? this.urlbar : null; },
    },
    CustomEvent: Event,
  });
  win.addEventListener("BrandBookmarksChanged", () => calls.push("changed"));
  const chrome = {
    gURLBar: {
      controller: { cancelQuery: () => calls.push("cancel") },
      view: { isOpen: true, close: () => calls.push("close") },
    },
    BookmarkingUI: {
      switchBrandFolder: () => calls.push("folder"),
      updateStarState: () => calls.push("star"),
    },
    PlacesToolbarHelper: { switchBrandFolder: () => calls.push("toolbar") },
  };
  for (const [name, value] of Object.entries(chrome)) {
    Object.defineProperty(win, name, {
      get() {
        reads.push(name);
        return value;
      },
    });
  }
  return win;
}

function bookmarksHarness(windows) {
  let observer;
  let placesListener;
  const obs = {
    addObserver(callback, topic) {
      assert.equal(topic, startupTopic);
      assert.equal(observer, undefined, "only one startup observer");
      observer = callback;
    },
    removeObserver(callback, topic) {
      assert.equal(topic, startupTopic);
      assert.equal(observer, callback);
      observer = undefined;
    },
  };
  const { BrandBookmarks } = loadGeckoModule(root + "BrandBookmarks.sys.mjs", {
    [resource + "BrandCatalog.sys.mjs"]: {
      BrandCatalog: {
        init() {}, getMeta() {}, getCachedBrands: () => [],
        getCachedBrandByContextId() {}, notifyListeners() {},
      },
    },
    "resource://gre/modules/PrivateBrowsingUtils.sys.mjs": {
      PrivateBrowsingUtils: { isWindowPrivate: win => win.private },
    },
    "resource://gre/modules/PlacesUtils.sys.mjs": {
      PlacesUtils: {
        bookmarks: { TYPE_FOLDER: 2, SOURCES: { RESTORE_ON_STARTUP: 1 } },
        withConnectionWrapper: async () => [],
        observers: {
          addListener(events, listener) { placesListener = listener; },
          removeListener() { placesListener = undefined; },
        },
      },
    },
  }, {
    Services: {
      obs,
      wm: { getEnumerator: type => type === "navigator:browser" ? windows : [] },
    },
    ChromeUtils: {
      defineESModuleGetters(lazy) {
        lazy.BrandWindowController = { forWindow: () => null };
      },
    },
  });
  return {
    BrandBookmarks,
    get observing() { return !!observer; },
    notify(win) { observer?.(win, startupTopic); },
    folderChanged() { placesListener([{ type: "bookmark-title-changed", itemType: 2 }]); },
  };
}

test("Places startup defers browser chrome reads until each window finishes startup", async () => {
  const delayed = browserWindow();
  delayed.private = true;
  delayed.gBrowserInit.delayedStartupFinished = false;
  const missing = browserWindow();
  missing.document.urlbar = null;
  const parsing = browserWindow();
  parsing.document.readyState = "interactive";
  const ready = browserWindow();
  delete ready.gBrowserInit;
  delete ready.document;
  const waiting = [delayed, missing, parsing];
  const h = bookmarksHarness([...waiting, ready]);
  const refreshed = ["close", "folder", "toolbar", "star", "changed"];
  await h.BrandBookmarks.init();
  assert.deepEqual(ready.calls, refreshed);
  assert.ok(h.observing);
  h.folderChanged();
  h.notify(ready);
  h.notify(missing);
  assert.deepEqual(ready.calls, refreshed);
  for (const win of waiting) {
    await h.BrandBookmarks.onBrandSwitched(win, null);
    assert.deepEqual(win.reads, []);
    assert.deepEqual(win.calls, []);
  }

  delayed.gBrowserInit.delayedStartupFinished = true;
  missing.document.urlbar = {};
  parsing.document.readyState = "complete";
  for (const win of waiting) {
    assert.ok(h.observing);
    h.notify(win);
    h.notify(win);
    assert.deepEqual(win.calls, refreshed);
  }
  assert.ok(!h.observing);
  await h.BrandBookmarks.shutdown();
});

test("closing a deferred window and shutting down both release the startup observer", async () => {
  const win = browserWindow();
  win.document.readyState = "loading";
  const windows = [win];
  const h = bookmarksHarness(windows);
  await h.BrandBookmarks.init();
  assert.ok(h.observing);
  win.closed = true;
  win.dispatchEvent(new Event("unload"));
  assert.ok(!h.observing);
  assert.deepEqual(win.reads, []);

  const other = browserWindow();
  other.gBrowserInit.delayedStartupFinished = false;
  windows.push(other);
  h.folderChanged();
  assert.ok(h.observing);
  await h.BrandBookmarks.shutdown();
  assert.ok(!h.observing);
  other.gBrowserInit.delayedStartupFinished = true;
  h.notify(other);
  assert.deepEqual(other.reads, []);
});

test("TabSelect waits for delayed startup, parsing and #urlbar before reading gURLBar", () => {
  const { BrandRouter } = loadGeckoModule(root + "BrandRouter.sys.mjs", {
    [resource + "BrandCatalog.sys.mjs"]: {},
  }, { ChromeUtils: { defineESModuleGetters() {}, generateQI() {} } });
  const win = browserWindow();
  const select = userContextId => BrandRouter.handleEvent({
    type: "TabSelect", currentTarget: win, target: { userContextId },
  });
  win.gBrowserInit.delayedStartupFinished = false;
  select(1);
  win.gBrowserInit.delayedStartupFinished = true;
  win.document.readyState = "loading";
  select(2);
  win.document.readyState = "complete";
  win.document.urlbar = null;
  select(3);
  assert.deepEqual(win.reads, []);
  win.document.urlbar = {};
  select(4);
  select(4);
  assert.deepEqual(win.calls, ["cancel", "close"]);
  delete win.gBrowserInit;
  delete win.document;
  select(5);
  assert.deepEqual(win.calls, ["cancel", "close", "cancel", "close"]);
});

const backupPrefs = [
  "browser.backup.enabled",
  "browser.backup.archive.enabled",
  "browser.backup.restore.enabled",
  "browser.backup.scheduled.enabled",
];

async function guiDefaults(locked, overridden) {
  const defaults = new Map(backupPrefs.map(key => [key, true]));
  const service = { init() {} };
  const { BrandBrowserGlue } = loadGeckoModule(root + "BrandBrowserGlue.sys.mjs", {
    "resource://gre/modules/AsyncShutdown.sys.mjs": {
      AsyncShutdown: { profileChangeTeardown: { addBlocker() {} } },
    },
    [resource + "core/BrandInvariantLocks.mjs"]: { IMMUTABLE_LOCKS: {} },
    [resource + "BrandCatalog.sys.mjs"]: {
      BrandCatalog: { ...service, primeRetiredContexts() {} },
    },
    [resource + "BrandFileGuard.sys.mjs"]: { BrandFileGuard: service },
    [resource + "BrandDarkModeService.sys.mjs"]: { BrandDarkModeService: service },
    [resource + "BrandTunnelManager.sys.mjs"]: {
      BrandTunnelManager: { ...service, registerFilter() {} },
    },
  }, {
    Services: {
      env: { get: () => "" },
      obs: { addObserver() {} },
      prefs: {
        getBoolPref: key => key === "stratacat.legacyPrefsMigrated",
        prefIsLocked: key => key === locked,
        prefHasUserValue: key => key === overridden,
        getDefaultBranch: () => ({ setBoolPref: (key, value) => defaults.set(key, value) }),
      },
    },
    Cc: { "@mozilla.org/gfx/info;1": { getService: () => ({ isHeadless: false }) } },
    Ci: {},
    ChromeUtils: {
      registerWindowActor() {},
      defineESModuleGetters(lazy) {
        Object.assign(lazy, {
          AddonManager: { isReady: false },
          BrandBookmarks: { ...service, armBrowserPlacesWait() {} },
          BrandRouter: service, BrandDeletionService: service, BrandActivityStore: service,
          BrandTabUnloader: service, BrandAgentManager: service, BrandAgentServer: service,
        });
      },
    },
  });
  BrandBrowserGlue._registerAboutAgentsModule = () => {};
  BrandBrowserGlue._sanitizeSavedEndpoints = () => {};
  BrandBrowserGlue._materializeActivePreset = () => {};
  await BrandBrowserGlue._init();
  return backupPrefs.map(key => defaults.get(key));
}

test("normal GUI startup disables all browser backup defaults and respects overrides", async () => {
  assert.deepEqual(await guiDefaults(), [false, false, false, false]);
  assert.deepEqual(await guiDefaults(backupPrefs[0], backupPrefs[2]), [true, false, true, false]);
});

test("backup patch follows 0031 and guards the Firefox Documents directory paths", () => {
  const name = "0032-backup-service-quiet-docsdir.patch";
  const series = readFileSync(new URL("../../patches/series", import.meta.url), "utf8");
  assert.ok(series.includes("0031-sigterm-graceful-shutdown.patch\n" + name +
    "\n\n# --- Upstream Mozilla Security Backports"));
  const patch = readFileSync(new URL("../../patches/" + name, import.meta.url), "utf8");
  const file = "browser/components/backup/BackupService.sys.mjs";
  assert.ok(patch.startsWith(`diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n`));
  assert.match(patch, /@@ -1297,11 \+1297,11 @@\n   static get docsDirFolderPath\(\)/);
  assert.ok(patch.includes(`-      lazy.logConsole.warn(
+      lazy.logConsole.debug(
         "There was an error while trying to get the Document's directory",`));
  assert.ok(patch.includes(`@@ -4406,7 +4406,8 @@
     const USING_DEFAULT_DIR_PATH =
+      Boolean(BackupService.DEFAULT_PARENT_DIR_PATH) &&
       lazy.backupDirPref ==
       PathUtils.join(
         BackupService.DEFAULT_PARENT_DIR_PATH,
         BackupService.BACKUP_DIR_NAME
       );`));
});
