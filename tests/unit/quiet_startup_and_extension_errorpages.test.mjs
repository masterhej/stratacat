import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { IMMUTABLE_LOCKS } from "../../overlay/browser/components/brandbrowser/core/BrandInvariantLocks.mjs";
import { loadGeckoModule } from "./_helpers/load_gecko_module.mjs";

const read = path => readFileSync(new URL("../../" + path, import.meta.url), "utf8");
const name = "0033-quiet-startup-and-extension-errorpages.patch";
const patch = read("patches/" + name);
const starts = {
  "toolkit/components/extensions/parent/ext-tabs-base.js": 847,
  "browser/extensions/newtab/lib/Wallpapers/WallpaperFeed.sys.mjs": 158,
  "browser/extensions/newtab/lib/FrecencyBoostProvider/FrecencyBoostProvider.mjs": 113,
  "toolkit/components/ml/actors/MLEngineParent.sys.mjs": 779,
  "browser/components/search/SearchSERPTelemetry.sys.mjs": 1206,
  "toolkit/components/nimbus/lib/SharedDataMap.sys.mjs": 239,
  "services/settings/RemoteSettingsClient.sys.mjs": 1038,
  "browser/modules/BrowserWindowTracker.sys.mjs": 394,
};

// Each file has one hunk. Run its post-patch code against mocked Gecko APIs.
const hunks = patch.trimEnd().split(/(?=^diff --git )/m).map(section => {
  const [header, from, to, range, ...lines] = section.trimEnd().split("\n");
  const path = from.slice(6);
  const before = lines.filter(line => !line.startsWith("+"));
  const after = lines.filter(line => !line.startsWith("-"));
  const source = after.map(line => line.slice(1)).join("\n");
  return { header, from, to, range, lines, path, before, after, source };
});

function code(filename) {
  return hunks.find(hunk => hunk.path.endsWith("/" + filename)).source;
}

test("0033 follows the backup patch and has eight correctly sized hunks", () => {
  const series = read("patches/series");
  assert.ok(series.includes("0032-backup-service-quiet-docsdir.patch\n" + name +
    "\n\n# --- Upstream Mozilla Security Backports"));
  assert.deepEqual(hunks.map(h => h.path).sort(), Object.keys(starts).sort());
  for (const { header, from, to, range, lines, path, before, after } of hunks) {
    assert.equal(header, `diff --git a/${path} b/${path}`);
    assert.equal(from, "--- a/" + path);
    assert.equal(to, "+++ b/" + path);
    assert.ok(lines.every(line => /^[ +-]/.test(line)), path);
    const start = starts[path];
    assert.equal(range, `@@ -${start},${before.length} +${start},${after.length} @@`, path);
  }
});

function uri(spec) {
  const url = new URL(spec);
  return { spec, filePath: url.pathname, schemeIs: scheme => url.protocol === scheme + ":" };
}

class ExtensionError extends Error {}
const query = runInNewContext(`(function(message, frameIds, results) {
  ${code("ext-tabs-base.js")}
})`, {
  ExtensionError,
  WebExtensionPolicy: {
    isRestrictedURI: current => new URL(current.spec).hostname === "addons.mozilla.org",
  },
});

function execute({
  url = "https://example.org/", doc = "about:neterror?e=connectionFailure",
  browsingContext = { currentWindowGlobal: { documentURI: uri(doc) } },
  allowed = true, message = "Execute", frameIds, results = [],
} = {}) {
  const currentURI = url && uri(url);
  return query.call({
    browser: { currentURI },
    browsingContext,
    extension: { allowedOrigins: { matches: target => allowed && target === currentURI } },
  }, message, frameIds, results);
}

test("authorized Execute returns no injections for error pages and pending navigations", () => {
  for (const options of [
    {}, { frameIds: [0] }, { doc: "about:NETERROR?e=dnsNotFound" },
    { doc: "about:certerror" }, { doc: "about:httpsonlyerror" },
    { doc: "about:blocked" }, { doc: "about:restartrequired" },
    { doc: "about:tabcrashed" }, { doc: "about:blank", url: "http://localhost/" },
    { browsingContext: { currentWindowGlobal: null } }, { browsingContext: null },
  ]) {
    const result = execute(options);
    assert.ok(Array.isArray(result));
    assert.equal(result.length, 0);
  }
  assert.deepEqual(execute({ results: [[42]] }), [42]);
});

test("empty results preserve both host permission errors outside the narrow Execute case", () => {
  for (const options of [
    { allowed: false }, { allowed: false, browsingContext: null },
    { url: "https://addons.mozilla.org/" }, { url: null },
    { url: "about:config" }, { url: "moz-extension://abc/options.html" },
    { url: "file:///tmp/index.html" }, { doc: "about:config" },
    { doc: "about:neterror-extra" }, { doc: "about:blank#fragment" },
    { doc: "https://example.org/" }, { message: "DetectLanguage" },
  ]) {
    for (const frameIds of [undefined, [0]]) {
      assert.throws(() => execute({ ...options, frameIds }), {
        constructor: ExtensionError,
        message: "Missing host permission for the tab" + (frameIds ? "" : " or frames"),
      });
    }
  }
});

test("blocked collections and offline clients skip the attachment CDN", async () => {
  let enabled = false;
  let calls = 0;
  const globals = {
    lazy: { Utils: {
      isNetworkEnabled: () => enabled,
      baseAttachmentsURL: async () => { calls++; },
    } },
    Services: { prefs: { getBoolPref: () => false } },
    PREF_WALLPAPERS_CUSTOM_WALLPAPER_ENABLED: "custom",
    RS_FALLBACK_BASE_URL: "",
  };
  // These excerpts end inside the try block at the first CDN lookup.
  function fetcher(file, start) {
    const source = code(file);
    assert.ok(source.includes(start));
    return runInNewContext(`(async function(wasmRecord) {
      ${source.slice(source.indexOf(start) + start.length)}
    } catch (e) { throw e; } })`, globals);
  }
  const wallpapers = fetcher("WallpaperFeed.sys.mjs", "");
  const favicon = fetcher("FrecencyBoostProvider.mjs", "_fetchSponsorFaviconAsDataURI(attachment) {");
  const model = fetcher("MLEngineParent.sys.mjs", "downloadRSAttachment({ wasmRecord, localRoot }) {");
  const wallpaperClient = { get: async () => [{}], networkAllowed: true };
  await wallpapers.call({ wallpaperClient });
  assert.equal(await favicon(), null);
  await assert.rejects(model({ attachment: {} }), /Remote Settings network is disabled/);
  enabled = true;
  wallpaperClient.networkAllowed = false;
  await wallpapers.call({ wallpaperClient });
  assert.equal(calls, 0);
  wallpaperClient.networkAllowed = true;
  await wallpapers.call({ wallpaperClient });
  await favicon();
  await model({ attachment: {} });
  assert.equal(calls, 3);
});

test("SERP lookup tolerates missing providers and still matches initialized providers", () => {
  const source = code("SearchSERPTelemetry.sys.mjs");
  const telemetry = runInNewContext(`({ ${source.slice(source.indexOf("_getProviderInfoForURL"))} })`);
  telemetry._searchProviderInfo = null;
  assert.equal(telemetry._getProviderInfoForURL("search"), undefined);
  const provider = { searchPageRegexp: /search/ };
  telemetry._searchProviderInfo = [provider];
  assert.equal(telemetry._getProviderInfoForURL("search"), provider);
});

test("Nimbus shutdown handles an unobserved rejection and still rejects waiting consumers", async () => {
  const map = runInNewContext(`({ ${code("SharedDataMap.sys.mjs")} })`, {
    Services: { startup: { isInOrBeyondShutdownPhase: () => true } },
    Ci: { nsIAppStartup: { SHUTDOWN_PHASE_APPSHUTDOWNCONFIRMED: 1 } },
    lazy: { AsyncShutdown: { appShutdownConfirmed: { removeBlocker() {} } } },
  });
  map._readyDeferred = Promise.withResolvers();
  assert.equal(map._checkIfShutdownStarted(), true);
  // Let Node report any unhandled rejection before attaching a consumer.
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(map._readyDeferred.promise, /SharedDataMap: in shutdown/);

  map._readyDeferred = Promise.withResolvers();
  const waiting = assert.rejects(map._readyDeferred.promise, /SharedDataMap: in shutdown/);
  map._checkIfShutdownStarted();
  await waiting;
});

test("dump imports skip shutdown races and propagate unrelated worker errors", async () => {
  const startup = { shuttingDown: true };
  const worker = { importJSONDump: async () => 9 };
  const source = code("RemoteSettingsClient.sys.mjs");
  const client = runInNewContext(`({ ${source.slice(source.indexOf("async _importJSONDump"))} })`, {
    Services: { startup },
    lazy: { RemoteSettingsWorker: worker, console: { info() {}, debug() {} } },
  });
  assert.equal(await client._importJSONDump(), -1);
  startup.shuttingDown = false;
  assert.equal(await client._importJSONDump(), 9);
  const error = new Error("Remote Settings has shut down.");
  worker.importJSONDump = async () => { throw error; };
  await assert.rejects(client._importJSONDump(), error);
  error.name = "RemoteSettingsWorkerError";
  assert.equal(await client._importJSONDump(), -1);
  error.message = "invalid dump";
  await assert.rejects(client._importJSONDump(), error);
  const pending = client._importJSONDump();
  startup.shuttingDown = true;
  assert.equal(await pending, -1);
});

test("BrowserWindowTracker skips registration when opening fails", () => {
  const open = runInNewContext(`(function() { ${code("BrowserWindowTracker.sys.mjs")} })`, {
    Services: { ww: { openWindow: () => null } },
    AppConstants: {}, openerWindow: null, windowFeatures: "", args: [], isPrivate: false,
  });
  assert.equal(open(), null);
});

test("BrandRouter stops if openWindow returns null or the window closes during load", async () => {
  let win = null;
  let opened = 0;
  const BrowserWindowTracker = {
    getTopWindow: () => null,
    openWindow() { opened++; return win; },
  };
  const { BrandRouter } = loadGeckoModule("overlay/browser/components/brandbrowser/BrandRouter.sys.mjs", {
    "resource:///modules/brandbrowser/BrandCatalog.sys.mjs": {},
  }, {
    ChromeUtils: { defineESModuleGetters() {}, generateQI() {}, importESModule: () => ({ BrowserWindowTracker }) },
  });
  BrandRouter.resolveExternalLink = () => assert.fail("routing without an open window");
  const link = { spec: "https://example.org/" };
  await BrandRouter._openExternal(link);
  win = { closed: true };
  await BrandRouter._openExternal(link);
  win = new EventTarget();
  const pending = BrandRouter._openExternal(link);
  win.closed = true;
  Object.defineProperty(win, "delayedStartupPromise", {
    get() { assert.fail("read delayed startup on a closed window"); },
  });
  win.dispatchEvent(new Event("load"));
  await pending;
  assert.equal(opened, 3);
});

test("branding, enterprise policy and runtime locks disable system add-on updates", () => {
  const defaults = {};
  runInNewContext(read("overlay/browser/branding/stratacat/pref/firefox-branding.js"), {
    pref(key, value) { defaults[key] = value; },
  });
  const { Preferences } = JSON.parse(read("config/policies.json")).policies;
  for (const [key, value] of [
    ["extensions.systemAddon.update.enabled", false],
    ["extensions.systemAddon.update.url", ""],
  ]) {
    assert.equal(defaults[key], value);
    assert.deepEqual(Preferences[key], { Value: value, Status: "locked" });
    assert.equal(IMMUTABLE_LOCKS[key], value);
  }
});
