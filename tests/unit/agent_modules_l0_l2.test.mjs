import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import path from "node:path";
import { createGeckoModuleLoader } from "./_helpers/load_gecko_module.mjs";

function makeVirtualFS() {
  const files = new Map();
  const dirs = new Set(["/", "/profile", "/brand-up", "/brand-dl"]);
  const modes = new Map();

  const PathUtils = {
    profileDir: "/profile",
    normalize: p => path.posix.normalize(String(p).replace(/\\/g, "/")),
    join: (...parts) => path.posix.join(...parts.map(p => String(p).replace(/\\/g, "/"))),
    parent: p => path.posix.dirname(String(p).replace(/\\/g, "/")),
    filename: p => path.posix.basename(String(p).replace(/\\/g, "/")),
  };

  const IOUtils = {
    async makeDirectory(dir, { permissions = 0o700 } = {}) {
      const norm = PathUtils.normalize(dir);
      dirs.add(norm);
      modes.set(norm, permissions);
    },
    async write(filePath, bytes, opts = {}) {
      if (opts && opts.mode !== undefined && typeof opts.mode !== "string") {
        throw new TypeError(`IOUtils.write mode must be a WriteMode string, got ${typeof opts.mode} (${opts.mode})`);
      }
      const norm = PathUtils.normalize(filePath);
      files.set(norm, new Uint8Array(bytes));
      if (!modes.has(norm)) {
        modes.set(norm, 0o600);
      }
    },
    async createUniqueFile(parent, leaf, permissions = 0o600) {
      const norm = PathUtils.join(parent, `${leaf}.${Math.random().toString(16).slice(2, 8)}`);
      files.set(norm, new Uint8Array(0));
      modes.set(norm, permissions);
      return norm;
    },
    async read(filePath) {
      const norm = PathUtils.normalize(filePath);
      if (!files.has(norm)) {
        const err = new Error(`ENOENT: ${norm}`);
        err.name = "NotFoundError";
        throw err;
      }
      return new Uint8Array(files.get(norm));
    },
    async move(src, dst) {
      const s = PathUtils.normalize(src);
      const d = PathUtils.normalize(dst);
      if (!files.has(s)) {
        throw new Error(`missing source ${s}`);
      }
      files.set(d, files.get(s));
      modes.set(d, modes.get(s) ?? 0o600);
      files.delete(s);
    },
    async remove(filePath, { ignoreAbsent = false } = {}) {
      const norm = PathUtils.normalize(filePath);
      if (!files.has(norm) && !dirs.has(norm) && !ignoreAbsent) {
        throw new Error(`missing ${norm}`);
      }
      files.delete(norm);
      dirs.delete(norm);
    },
    async setPermissions(p, mode) {
      modes.set(PathUtils.normalize(p), mode);
    },
    async stat(p) {
      const norm = PathUtils.normalize(p);
      if (dirs.has(norm)) {
        return { type: "directory", size: 0, permissions: modes.get(norm) ?? 0o700 };
      }
      if (files.has(norm)) {
        return { type: "regular", size: files.get(norm).byteLength, permissions: modes.get(norm) ?? 0o600 };
      }
      const err = new Error(`ENOENT: ${norm}`);
      err.name = "NotFoundError";
      throw err;
    },
    async computeHexDigest(p, algo) {
      const data = await this.read(p);
      return crypto.createHash(algo).update(Buffer.from(data)).digest("hex");
    },
  };

  return { files, dirs, modes, PathUtils, IOUtils };
}

test("L0 BrandAgentCommon: CSPRNG tokens, SHA-256, tabWindow without ownerGlobal, KeyedWaiterQueue", async () => {
  const loader = createGeckoModuleLoader({
    globals: {
      Services: { wm: { getMostRecentBrowserWindow: () => ({ id: "fallback-win" }) } },
    },
  });
  const common = loader.load("overlay/browser/components/brandbrowser/agent/BrandAgentCommon.sys.mjs");

  const tok1 = common.randomHexToken(32);
  const tok2 = common.randomHexToken(32);
  assert.equal(tok1.length, 64);
  assert.notEqual(tok1, tok2);
  assert.match(tok1, /^[0-9a-f]{64}$/);

  const expectedHash = crypto.createHash("sha256").update("stratacat-v12").digest("hex");
  assert.equal(common.sha256HexString("stratacat-v12"), expectedHash);
  assert.equal(common.constantTimeEqual("abc123", "abc123"), true);
  assert.equal(common.constantTimeEqual("abc123", "abc124"), false);

  const view = { id: "real-win" };
  const tab = {
    ownerDocument: { defaultView: view },
    get ownerGlobal() {
      throw new Error("Firefox 153 removed ownerGlobal");
    },
  };
  assert.equal(common.tabWindow(tab), view);
  assert.equal(common.tabWindow({}), null);
  assert.equal(common.constantTimeEqual(undefined, ""), false);

  // KeyedWaiterQueue FIFO wake, timeout, cancel
  const q = new common.KeyedWaiterQueue();
  const p1 = q.wait("k1", { timeoutMs: 5000 });
  const p2 = q.wait("k1", { timeoutMs: 5000 });
  assert.equal(q.sizeFor("k1"), 2);
  assert.equal(q.wake("k1", "first", { count: 1 }), 1);
  assert.equal(await p1, "first");
  assert.equal(q.cancel("k1", "stopped"), 1);
  await assert.rejects(p2, err => err.agentCode === "lease_revoked");

  const pTimeout = q.wait("k2", { timeoutMs: 15 });
  await assert.rejects(pTimeout, err => err.agentCode === "timeout");
  assert.equal(q.size, 0);
});

test("L0 BrandAgentStorageIO: confinement, atomic 0600 write, SerializedPathWriter recovery, SHA-256, nsIZipWriter", async () => {
  const vfs = makeVirtualFS();
  const zipOps = [];
  const Cc = {
    "@mozilla.org/file/local;1": {
      createInstance() {
        return {
          path: "",
          initWithPath(p) { this.path = p; },
        };
      },
    },
    "@mozilla.org/io/arraybuffer-input-stream;1": {
      createInstance() {
        return {
          bytes: null,
          setData(buf, offset, len) {
            this.bytes = new Uint8Array(buf, offset, len);
          },
        };
      },
    },
    "@mozilla.org/zipwriter;1": {
      createInstance() {
        return {
          COMPRESSION_DEFAULT: 6,
          _file: null,
          open(file, flags) {
            this._file = file;
            zipOps.push(["open", file.path, flags]);
          },
          addEntryDirectory(name, prTime, queued) {
            zipOps.push(["dir", name, queued]);
          },
          addEntryFile(name, comp, file, queued) {
            zipOps.push(["file", name, file.path, queued]);
          },
          addEntryStream(name, prTime, comp, stream, queued) {
            zipOps.push(["stream", name, stream.bytes.byteLength, queued]);
          },
          processQueue() {
            zipOps.push(["processQueue"]);
          },
          close() {
            zipOps.push(["close"]);
            vfs.files.set(vfs.PathUtils.normalize(this._file.path), new Uint8Array([0x50, 0x4b, 0x05, 0x06]));
            vfs.modes.set(vfs.PathUtils.normalize(this._file.path), 0o600);
          },
        };
      },
    },
  };
  const Ci = {
    nsIFile: {},
    nsIArrayBufferInputStream: {},
    nsIZipWriter: {},
  };

  const loader = createGeckoModuleLoader({
    mocks: {
      "resource:///modules/brandbrowser/BrandFileGuard.sys.mjs": {
        resolveBrandDownloadRoot: () => "/brand-dl",
        resolveBrandUploadRoot: () => "/brand-up",
      },
    },
    globals: {
      PathUtils: vfs.PathUtils,
      IOUtils: vfs.IOUtils,
      Services: { appinfo: { OS: "Linux" } },
      Cc,
      Ci,
    },
  });
  const io = loader.load("overlay/browser/components/brandbrowser/agent/BrandAgentStorageIO.sys.mjs");

  assert.equal(io.resolveConfinedPath("/brand-dl", "sess-1", "report.pdf"), "/brand-dl/sess-1/report.pdf");
  assert.throws(() => io.resolveConfinedPath("/brand-dl", "../etc/passwd"));
  assert.throws(() => io.resolveConfinedPath("/brand-dl", "/etc/passwd"));
  assert.throws(() => io.resolveConfinedPath("/brand-dl", "C:\\Windows\\win.ini"));

  await io.writePrivateFileAtomic("/profile/sub/secret.json", '{"ok":true}', { mode: 0o600 });
  assert.equal(vfs.modes.get("/profile/sub"), 0o700);
  assert.equal(vfs.modes.get("/profile/sub/secret.json"), 0o600);

  const hash = await io.computeFileSha256Hex("/profile/sub/secret.json");
  assert.equal(hash, crypto.createHash("sha256").update('{"ok":true}').digest("hex"));

  // SerializedPathWriter orders concurrent writes and recovers after failure
  const seen = [];
  let failOnce = true;
  const writer = new io.SerializedPathWriter({
    async writeFn(p, data) {
      if (failOnce) {
        failOnce = false;
        throw new Error("disk hiccup");
      }
      await new Promise(r => setTimeout(r, 5));
      seen.push(data);
    },
  });
  const w1 = writer.write("/profile/trace.jsonl", "first");
  const w2 = writer.write("/profile/trace.jsonl", "second");
  const w3 = writer.write("/profile/trace.jsonl", "third");
  await assert.rejects(w1, /disk hiccup/);
  await Promise.all([w2, w3]);
  assert.deepEqual(seen, ["second", "third"]);
  assert.equal(writer.size, 0);

  // createZipArchive creates 0600 zip atomically and blocks traversal entries
  await assert.rejects(
    io.createZipArchive("/brand-dl/traces/bad.zip", [{ name: "../evil.txt", data: "x" }]),
    err => Boolean(err.agentCode),
  );
  const zipTarget = await io.createZipArchive("/brand-dl/traces/sess1.zip", [
    { name: "trace.jsonl", data: '{"ok":true}\n' },
    { name: "shots/001.jpg", filePath: "/profile/sub/secret.json" },
  ]);
  assert.equal(zipTarget, "/brand-dl/traces/sess1.zip");
  assert.equal(vfs.modes.get("/brand-dl/traces/sess1.zip"), 0o600);
  assert.ok(zipOps.some(op => op[0] === "stream" && op[1] === "trace.jsonl" && op[3] === false));
  assert.ok(zipOps.some(op => op[0] === "file" && op[1] === "shots/001.jpg" && op[3] === false));
  assert.ok(!zipOps.some(op => op[0] === "processQueue"), "Must use synchronous aQueue=false without async processQueue");
});

test("L1 BrandAgentRegistry & PolicyEnforcer: unified LeaseManager + immutable requestedOriginPatterns recompute", async () => {
  const sharedDataMap = new Map();
  const brandRecord = {
    uuid: "brand-1",
    name: "Acme",
    userContextId: 3,
    agentAllowed: true,
    allowedOrigins: ["https://acme.test", "https://billing.acme.test"],
    frameOrigins: [],
    allowKnownEmbeds: true,
    allowSensitiveReads: false,
    agentPermissions: { clipboard: "allow", notifications: "deny" },
  };
  let catalogListener = null;
  const mockCatalog = {
    async init() {},
    getCachedBrand: id => (id === "brand-1" ? brandRecord : null),
    getCachedBrandByName: name => (name === "Acme" ? brandRecord : null),
    isDeletionPendingCached: () => false,
    subscribe(fn) {
      catalogListener = fn;
      return () => { catalogListener = null; };
    },
    async setBrandAgentPolicy(uuid, patch) {
      if (patch.allowedOrigins) brandRecord.allowedOrigins = [...patch.allowedOrigins];
      if (patch.frameOrigins) brandRecord.frameOrigins = [...patch.frameOrigins];
      return { allowedOrigins: brandRecord.allowedOrigins, frameOrigins: brandRecord.frameOrigins };
    },
  };

  const loader = createGeckoModuleLoader({
    mocks: {
      "resource:///modules/brandbrowser/BrandCatalog.sys.mjs": { BrandCatalog: mockCatalog },
    },
    globals: {
      Services: {
        ppmm: { sharedData: { set: (k, v) => sharedDataMap.set(k, v), flush() {} } },
        catMan: { addCategoryEntry() {}, deleteCategoryEntry() {} },
      },
      Ci: { nsIContentPolicy: { TYPE_DOCUMENT: 6, TYPE_SUBDOCUMENT: 7, ACCEPT: 1, REJECT_REQUEST: -1 } },
      Cr: { NS_OK: 0, NS_ERROR_ABORT: 0x80004004 },
    },
  });

  const { BrandAgentRegistry } = loader.load("overlay/browser/components/brandbrowser/agent/BrandAgentRegistry.sys.mjs");
  const { BrandAgentPolicyEnforcer } = loader.load("overlay/browser/components/brandbrowser/agent/BrandAgentPolicyEnforcer.sys.mjs");

  const registry = new BrandAgentRegistry();
  const enforcer = new BrandAgentPolicyEnforcer({ registry, catalog: mockCatalog });
  enforcer.attachCatalogListener();

  const session = registry.registerSession({
    id: "sess-1",
    brandUuid: "brand-1",
    brandName: "Acme",
    userContextId: 3,
    status: "active",
    expiresAt: Date.now() + 60000,
    permissions: brandRecord.agentPermissions,
  });
  const tabRec = {
    id: "tab-1",
    browser: { browsingContext: { id: 42, agentJobOwnerId: session.jobOwnerId } },
    tab: { isConnected: true },
  };
  registry.registerTab(session, tabRec);

  // Unified LeaseManager: session-wide bump updates all tabs; per-tab bump only updates target tab
  const oldEpoch = session.leaseEpoch;
  assert.equal(tabRec.leaseEpoch, oldEpoch);
  assert.equal(registry.isLeaseCurrent(session.jobOwnerId, oldEpoch, "tab-1"), true);
  const nextEpoch = registry.bumpLeaseEpoch(session, tabRec);
  assert.equal(session.leaseEpoch, oldEpoch);
  assert.equal(tabRec.leaseEpoch, nextEpoch);
  assert.equal(registry.isLeaseCurrent(session.jobOwnerId, oldEpoch, "tab-1"), false);
  assert.equal(registry.isLeaseCurrent(session.jobOwnerId, nextEpoch, "tab-1"), true);
  const sessEpoch = registry.bumpLeaseEpoch(session);
  assert.equal(session.leaseEpoch, sessEpoch);
  assert.equal(tabRec.leaseEpoch, sessEpoch);
  assert.equal(registry.findTabByBrowsingContext({ id: 42, top: { id: 42, agentJobOwnerId: session.jobOwnerId } })?.record, tabRec);

  // Invalid requestedOriginPatterns MUST throw invalid_params rather than widening to full brand allowlist (C6)
  assert.throws(
    () => enforcer.initializeSessionPolicy(session, brandRecord, ["javascript:alert(1)"]),
    err => err.agentCode === "invalid_params",
  );

  // Immutable requestedOriginPatterns live add_origin / remove_origin recomputation (#10)
  enforcer.initializeSessionPolicy(session, brandRecord, ["https://acme.test"]);
  assert.ok(Object.isFrozen(session.requestedOriginPatterns));
  assert.deepEqual([...session.allowedOrigins], ["https://acme.test"]);

  // modifyBrandPolicyOrigin fails closed when authScope is omitted (M3)
  await assert.rejects(
    enforcer.modifyBrandPolicyOrigin("remove", { brand: "brand-1", pattern: "https://acme.test" }),
    err => err.agentCode === "unauthorized_scope",
  );

  // Removing https://acme.test from brand revokes it from live session
  await enforcer.modifyBrandPolicyOrigin("remove", { brand: "brand-1", pattern: "https://acme.test" }, { authScope: "management" });
  assert.deepEqual([...session.allowedOrigins], []);

  // Re-adding https://acme.test restores it via immutable requestedOriginPatterns intersection!
  await enforcer.modifyBrandPolicyOrigin("add", { brand: "brand-1", pattern: "https://acme.test" }, { authScope: "management" });
  assert.deepEqual([...session.allowedOrigins], ["https://acme.test"]);
  assert.equal(enforcer.isNavigationAllowedForTab(session, tabRec, "https://acme.test/home"), true);
  assert.equal(enforcer.isNavigationAllowedForTab(session, tabRec, "https://billing.acme.test/"), false);

  // KNOWN_EMBEDS subframe-only isolation (allowed as subframe, denied as top-level navigation)
  assert.equal(enforcer.isSubframeAllowedForTab(session, tabRec, "https://js.stripe.com/v3/embed"), true);
  assert.equal(enforcer.isNavigationAllowedForTab(session, tabRec, "https://js.stripe.com/v3/embed"), false);
  assert.equal(enforcer.permissionDecision(session, "clipboard"), "allow");
  assert.equal(enforcer.permissionDecision(session, "notifications"), "deny");

  // isCIDRegistered prevents duplicate factory registration
  let regCalls = 0;
  const fakeReg = {
    registered: false,
    isCIDRegistered() { return this.registered; },
    registerFactory() { regCalls++; this.registered = true; },
    unregisterFactory() { this.registered = false; },
  };
  enforcer.registerNavigationPolicy({ registrar: fakeReg, cid: "cid-1" });
  assert.equal(regCalls, 1);
  enforcer.unregisterNavigationPolicy();
  fakeReg.registered = true;
  enforcer.registerNavigationPolicy({ registrar: fakeReg, cid: "cid-1" });
  assert.equal(regCalls, 1);
  enforcer.unregisterNavigationPolicy();
  enforcer.detachCatalogListener();
});

test("L2 BrandAgentTabController: atomic claimTab swap, closeTab dialog/handoff cleanup, popup opener, BrowsingContext overrides", async () => {
  const brandRecord = {
    uuid: "brand-1",
    name: "Acme",
    userContextId: 3,
    agentAllowed: true,
    allowedOrigins: ["https://acme.test"],
    route: { type: "direct" },
  };
  const mockCatalog = {
    getCachedBrand: () => brandRecord,
    isDeletionPendingCached: () => false,
    notifyListeners() {},
  };
  const vfs = makeVirtualFS();
  const loader = createGeckoModuleLoader({
    mocks: {
      "resource:///modules/brandbrowser/BrandCatalog.sys.mjs": { BrandCatalog: mockCatalog },
      "resource:///modules/brandbrowser/BrandTunnelManager.sys.mjs": { BrandTunnelManager: { getTunnelStatus: () => "connected" } },
      "resource:///modules/brandbrowser/BrandFileGuard.sys.mjs": {
        resolveBrandDownloadRoot: () => "/brand-dl",
        resolveBrandUploadRoot: () => "/brand-up",
      },
    },
    globals: {
      PathUtils: vfs.PathUtils,
      IOUtils: vfs.IOUtils,
      Services: {
        appinfo: { OS: "Linux" },
        ppmm: { sharedData: { set() {}, flush() {} } },
        io: { newURI: s => ({ spec: s }) },
        scriptSecurityManager: { createNullPrincipal: () => ({}) },
      },
    },
  });

  const { BrandAgentRegistry } = loader.load("overlay/browser/components/brandbrowser/agent/BrandAgentRegistry.sys.mjs");
  const { BrandAgentPolicyEnforcer } = loader.load("overlay/browser/components/brandbrowser/agent/BrandAgentPolicyEnforcer.sys.mjs");
  const { BrandAgentTabController } = loader.load("overlay/browser/components/brandbrowser/agent/BrandAgentTabController.sys.mjs");

  const registry = new BrandAgentRegistry();
  const enforcer = new BrandAgentPolicyEnforcer({ registry, catalog: mockCatalog });
  const tabs = new BrandAgentTabController({ registry, policyEnforcer: enforcer, catalog: mockCatalog });

  const s1 = registry.registerSession({
    id: "sess-1", brandUuid: "brand-1", brandName: "Acme", userContextId: 3,
    status: "active", expiresAt: Date.now() + 60000, pendingDialogs: new Map(),
    allowedOrigins: ["https://acme.test"],
    overrides: {
      userAgent: "CustomUA/1.0",
      dpr: 2,
      touch: true,
      maxTouchPoints: 5,
      acceptLanguage: "fr-FR",
      timezone: "Europe/Paris",
      geo: { latitude: 48.8566, longitude: 2.3522, accuracy: 10 },
    },
    sessionDownloadDir: "/brand-dl/sess-1",
  });
  const s2 = registry.registerSession({
    id: "sess-2", brandUuid: "brand-1", brandName: "Acme", userContextId: 3,
    status: "active", expiresAt: Date.now() + 60000, pendingDialogs: new Map(),
    allowedOrigins: ["https://acme.test"],
  });

  let geoSet = null;
  let touchPts = null;
  const bc = {
    id: 101,
    agentJobOwnerId: 0,
    downloadFolderOverride: "",
    timezoneOverride: "",
    languageOverride: "",
    customUserAgent: "",
    overrideDPPX: 0,
    touchEventsOverride: "none",
    setRDMPaneMaxTouchPoints(n) { touchPts = n; },
    setGeolocationServiceOverride(...args) {
      if (args.length > 0 && (args[0] === null || typeof args[0] !== "object")) {
        throw new TypeError("BrowsingContext.setGeolocationServiceOverride: Argument 1 is not an object.");
      }
      geoSet = args.length ? args[0] : null;
    },
  };
  let removedTab = false;
  const win = {
    gBrowser: {
      tabs: [],
      removeTab(t) { t.isConnected = false; removedTab = true; },
    },
  };
  const fakeTab = {
    isConnected: true,
    closing: false,
    userContextId: 3,
    ownerDocument: { defaultView: win },
    setAttribute() {},
    removeAttribute() {},
    linkedBrowser: {
      browsingContext: bc,
      currentURI: { spec: "https://acme.test/app" },
      style: {},
    },
  };
  win.gBrowser.tabs.push(fakeTab, { isConnected: true, closing: false });

  tabs.leaseBrowser(s1, fakeTab.linkedBrowser, { width: 800, height: 600 });
  assert.equal(bc.customUserAgent, "CustomUA/1.0");
  assert.equal(bc.overrideDPPX, 2);
  assert.equal(bc.languageOverride, "fr-FR");
  assert.equal(bc.timezoneOverride, "Europe/Paris");
  assert.equal(bc.downloadFolderOverride, "/brand-dl/sess-1");
  assert.equal(bc.touchEventsOverride, "enabled");
  assert.equal(touchPts, 5);
  assert.equal(geoSet?.coords?.latitude, 48.8566);

  const rec = tabs.createTabRecord(s1, {
    id: "tab-1",
    tab: fakeTab,
    browser: fakeTab.linkedBrowser,
    window: win,
    url: "https://acme.test/app",
  });

  // Popup adoption uses openWindowInfo to bind opener_tab_id (#32)
  const popupBc = { id: 202, agentJobOwnerId: 0, downloadFolderOverride: "", timezoneOverride: "", languageOverride: "", customUserAgent: "", overrideDPPX: 0, touchEventsOverride: "none", setRDMPaneMaxTouchPoints() {}, setGeolocationServiceOverride() {} };
  const popupTab = {
    isConnected: true,
    closing: false,
    userContextId: 3,
    ownerDocument: { defaultView: win },
    setAttribute() {},
    removeAttribute() {},
    linkedBrowser: { browsingContext: popupBc, currentURI: { spec: "https://acme.test/popup" }, style: {} },
  };
  const popupRec = tabs.registerOpenedPopupTab(popupTab, { openWindowInfo: { parent: bc } });
  assert.equal(popupRec?.openerTabId, "tab-1");

  // claimTab takeover cancels handoff & swaps ownership BEFORE awaiting drain
  let handoffResolved = null;
  registry.handoffs.set("h1", {
    id: "h1", sessionId: "sess-1", brandUuid: "brand-1", brandName: "Acme", tabId: "tab-1",
    status: "pending", reason: "captcha", message: "solve", clientName: "bot",
    requestedAt: Date.now(), timeoutAt: Date.now() + 60000,
    waiters: new Set([{ resolve: p => { handoffResolved = p; } }]),
  });
  rec.handoffId = "h1";
  rec.state = "handoff";
  let releaseDrain;
  const startedGate = new Promise(r => {
    const queued = rec.actionQueue.enqueue(() => new Promise(res => {
      releaseDrain = res;
      r();
    }));
    queued.catch(() => {});
  });
  await startedGate;
  const claimPromise = tabs.claimTab({ session_id: "sess-2", tab_id: "tab-1", if_busy: "takeover" });
  // Immediately after synchronous start, ownership is already s2 and handoff is cancelled!
  assert.equal(rec.ownerSessionId, "sess-2");
  assert.equal(s1.tabs.has("tab-1"), false);
  assert.equal(s2.tabs.has("tab-1"), true);
  assert.equal(handoffResolved?.status, "cancelled");
  releaseDrain("done");
  const claimed = await claimPromise;
  assert.equal(claimed.lease_epoch, rec.leaseEpoch);
  assert.ok(claimed.lease_epoch >= s2.leaseEpoch);

  // closeTab cancels pending dialogs & verifies !tab.isConnected
  let dialogResponded = null;
  s2.pendingDialogs.set("d1", {
    id: "d1", tabId: "tab-1", type: "alert", resolved: false,
    respond: r => { dialogResponded = r; },
  });
  const closed = await tabs.closeTab(s2, "tab-1");
  assert.equal(dialogResponded?.accept, false);
  assert.equal(removedTab, true);
  assert.equal(closed.closed_tabs, 1);
  assert.equal(bc.customUserAgent, "");
  assert.equal(geoSet, null);
});

test("L2 BrandAgentNetworkObserver: Accept-Language injection, QI-first traceable channel, compressed decode, rule cap, summary()", async () => {
  const zlib = await import("node:zlib");
  const compressedPayload = new Uint8Array(zlib.gzipSync(Buffer.from('{"hello":"world","seq":123}')));

  const Cc = {
    "@mozilla.org/binaryinputstream;1": {
      createInstance() {
        return {
          _stream: null,
          setInputStream(s) { this._stream = s; },
          readByteArray(n) { return Array.from(this._stream.bytes.subarray(0, n)); },
        };
      },
    },
    "@mozilla.org/io/arraybuffer-input-stream;1": {
      createInstance() {
        return {
          bytes: null,
          setData(buf, offset, len) { this.bytes = new Uint8Array(buf, offset, len); },
        };
      },
    },
    "@mozilla.org/storagestream;1": {
      createInstance() {
        return {
          bytes: null,
          init() {},
          getOutputStream() { return this; },
          newInputStream() { return { bytes: this.bytes }; },
        };
      },
    },
    "@mozilla.org/binaryoutputstream;1": {
      createInstance() {
        return {
          _target: null,
          setOutputStream(s) { this._target = s; },
          writeByteArray(arr) { this._target.bytes = Uint8Array.from(arr); },
          close() {},
        };
      },
    },
    "@mozilla.org/streamConverters;1": {
      getService() {
        return {
          asyncConvertData(fromType, toType, listener) {
            assert.equal(fromType, "gzip");
            assert.equal(toType, "uncompressed");
            return {
              onStartRequest() {},
              onDataAvailable(req, inputStream) {
                const unzipped = new Uint8Array(zlib.gunzipSync(Buffer.from(inputStream.bytes)));
                listener.onDataAvailable(req, { bytes: unzipped }, 0, unzipped.byteLength);
              },
              onStopRequest(req, status) {
                listener.onStopRequest(req, status);
              },
            };
          },
        };
      },
    },
  };
  const Ci = {
    nsIChannel: {},
    nsIHttpChannel: {},
    nsIIdentChannel: function() {},
    nsITraceableChannel: { id: "traceable" },
    nsIBinaryInputStream: {},
    nsIArrayBufferInputStream: {},
    nsIStorageStream: {},
    nsIBinaryOutputStream: {},
    nsIStreamConverterService: {},
    nsIContentPolicy: { TYPE_DOCUMENT: 6, TYPE_SUBDOCUMENT: 7, ACCEPT: 1, REJECT_REQUEST: -1 },
  };

  const loader = createGeckoModuleLoader({
    mocks: { "resource:///modules/brandbrowser/BrandCatalog.sys.mjs": { BrandCatalog: {} } },
    globals: { Cc, Ci, Cr: { NS_OK: 0, NS_ERROR_ABORT: 0x80004004 } },
  });
  const { TabNetworkRing } = loader.load("overlay/browser/components/brandbrowser/core/BrandAgentObservers.mjs");
  const { BrandAgentRegistry } = loader.load("overlay/browser/components/brandbrowser/agent/BrandAgentRegistry.sys.mjs");
  const { BrandAgentPolicyEnforcer } = loader.load("overlay/browser/components/brandbrowser/agent/BrandAgentPolicyEnforcer.sys.mjs");
  const { BrandAgentNetworkObserver, MAX_CAPTURE_RULES_PER_TAB } = loader.load("overlay/browser/components/brandbrowser/agent/BrandAgentNetworkObserver.sys.mjs");

  const registry = new BrandAgentRegistry();
  const enforcer = new BrandAgentPolicyEnforcer({ registry });
  const netObs = new BrandAgentNetworkObserver({ registry, policyEnforcer: enforcer });

  const session = registry.registerSession({
    id: "sess-1", brandUuid: "brand-1", brandName: "Acme", userContextId: 3,
    status: "active", expiresAt: Date.now() + 60000,
    allowedOrigins: ["https://api.acme.test"],
    overrides: { acceptLanguage: "de-DE,de;q=0.9", userAgent: "AgentUA/2.0" },
  });
  const bc = { id: 77, agentJobOwnerId: session.jobOwnerId };
  const record = {
    id: "tab-1",
    browser: { browsingContext: bc },
    network: new TabNetworkRing(),
  };
  registry.registerTab(session, record);

  // Rule cap at 32 per tab & enabled:false alias
  for (let i = 0; i < MAX_CAPTURE_RULES_PER_TAB; i++) {
    netObs.networkCapture({ session_id: "sess-1", tab_id: "tab-1", url_glob: `https://api.acme.test/r${i}*` });
  }
  assert.throws(
    () => netObs.networkCapture({ session_id: "sess-1", tab_id: "tab-1", url_glob: "https://api.acme.test/overflow*" }),
    err => Boolean(err.agentCode),
  );
  const cleared = netObs.networkCapture({ session_id: "sess-1", tab_id: "tab-1", enabled: false });
  assert.equal(cleared.enabled, false);
  assert.equal(cleared.rules.length, 0);

  netObs.networkCapture({ session_id: "sess-1", tab_id: "tab-1", url_glob: "https://api.acme.test/*" });

  const reqHeaders = new Map();
  let qiTraceableCalled = false;
  let installedListener = null;
  const fakeChannel = {
    channelId: 9001,
    URI: { spec: "https://api.acme.test/data" },
    requestMethod: "GET",
    responseStatus: 200,
    contentType: "application/json",
    contentLength: compressedPayload.byteLength,
    status: 0,
    loadInfo: { browsingContext: bc, externalContentPolicyType: 11 },
    QueryInterface(iface) {
      if (iface === Ci.nsITraceableChannel) {
        qiTraceableCalled = true;
        return {
          setNewListener(l) {
            installedListener = l;
            return { onStartRequest() {}, onDataAvailable() {}, onStopRequest() {} };
          },
        };
      }
      return this;
    },
    setRequestHeader(k, v) { reqHeaders.set(k, v); },
    visitRequestHeaders(v) { for (const [k, val] of reqHeaders) v.visitHeader(k, val); },
    visitResponseHeaders(v) { v.visitHeader("Content-Encoding", "gzip"); },
  };

  netObs.onHttpModifyRequest(fakeChannel);
  assert.equal(reqHeaders.get("Accept-Language"), "de-DE,de;q=0.9");
  assert.equal(reqHeaders.get("User-Agent"), "AgentUA/2.0");

  netObs.onHttpExamineResponse(fakeChannel);
  assert.equal(qiTraceableCalled, true, "Must QueryInterface(Ci.nsITraceableChannel) before setNewListener");
  assert.ok(installedListener);

  installedListener.onStartRequest(fakeChannel);
  installedListener.onDataAvailable(fakeChannel, { bytes: compressedPayload }, 0, compressedPayload.byteLength);
  installedListener.onStopRequest(fakeChannel, 0);
  await new Promise(r => setTimeout(r, 15));
  netObs.onHttpStopRequest(fakeChannel);

  const log = netObs.networkLog({ session_id: "sess-1", tab_id: "tab-1" });
  assert.equal(log.entries.length, 1);
  const bodyPage1 = netObs.networkBody({ session_id: "sess-1", tab_id: "tab-1", id: log.entries[0].id, max_bytes: 12, cursor: 0 });
  assert.equal(bodyPage1.capture_status, "decompressed");
  assert.equal(bodyPage1.body, '{"hello":"wo');
  assert.equal(bodyPage1.next_cursor, 12);
  const bodyPage2 = netObs.networkBody({ session_id: "sess-1", tab_id: "tab-1", id: log.entries[0].id, max_bytes: 64, cursor: 12 });
  assert.equal(bodyPage1.body + bodyPage2.body, '{"hello":"world","seq":123}');
  assert.equal(bodyPage2.next_cursor, null);

  // TabNetworkRing.summary() reports real non-zero counts matching both trace & v1.2 schemas
  assert.deepEqual({ ...record.network.summary() }, {
    total: 1,
    errors: 0,
    total_requests: 1,
    failed_requests: 0,
    in_flight: 0,
    captured_bodies: 1,
  });
});

test("L2 BrandAgentDialogsAndAuth: raceWithTabSignals preflights pending dialogs + permissions + origin-pinned HTTP auth", async () => {
  const loader = createGeckoModuleLoader({
    mocks: { "resource:///modules/brandbrowser/BrandCatalog.sys.mjs": { BrandCatalog: {} } },
  });
  const { BrandAgentRegistry } = loader.load("overlay/browser/components/brandbrowser/agent/BrandAgentRegistry.sys.mjs");
  const { BrandAgentPolicyEnforcer } = loader.load("overlay/browser/components/brandbrowser/agent/BrandAgentPolicyEnforcer.sys.mjs");
  const { BrandAgentDialogsAndAuth } = loader.load("overlay/browser/components/brandbrowser/agent/BrandAgentDialogsAndAuth.sys.mjs");

  const registry = new BrandAgentRegistry();
  const enforcer = new BrandAgentPolicyEnforcer({ registry });
  const dialogs = new BrandAgentDialogsAndAuth({ registry, policyEnforcer: enforcer });

  const session = registry.registerSession({
    id: "sess-1", brandUuid: "brand-1", brandName: "Acme", userContextId: 3,
    status: "active", expiresAt: Date.now() + 60000, pendingDialogs: new Map(), blockedPrompts: [],
    permissions: { geolocation: "allow", notifications: "deny" },
  });
  const bc = { id: 88, agentJobOwnerId: session.jobOwnerId };
  const record = {
    id: "tab-1",
    browser: { browsingContext: bc, currentURI: { spec: "https://auth.acme.test/login" } },
    dialogWaiters: new Set(),
    promptBlockedWaiters: new Set(),
    activeObservers: new Set(),
  };
  registry.registerTab(session, record);

  // Already-open dialog MUST be returned immediately without calling content actor factory (#2)
  dialogs.queueIncomingDialog({ browsingContext: bc, type: "confirm", message: "Continue?" });
  let actorCalled = false;
  const raced = await dialogs.raceWithTabSignals(session, record, () => {
    actorCalled = true;
    return { outcome: "done" };
  });
  assert.equal(actorCalled, false);
  assert.equal(raced.outcome, "dialog_opened");
  assert.equal(raced.dialog.message, "Continue?");

  await dialogs.handleDialog({ session_id: "sess-1", tab_id: "tab-1", dialog_id: raced.dialog.dialog_id, accept: true });
  assert.equal(session.pendingDialogs.size, 0);

  // Permission prompt honors persisted brand permissions (#26)
  assert.equal(dialogs.handlePermissionPrompt({ browsingContext: bc, permissionKey: "geo" }), "allow");
  assert.equal(dialogs.handlePermissionPrompt({ browsingContext: bc, permissionKey: "desktop-notification" }), "deny");

  // Origin-pinned HTTP auth
  const authPromise = dialogs.handleIncomingAuth(bc, { authOrigin: "https://auth.acme.test", promptType: "http_auth" });
  await assert.rejects(
    dialogs.fillHttpAuth({ session_id: "sess-1", tab_id: "tab-1", username: "u", password: "p", expected_origin: "https://evil.test" }),
    err => err.agentCode === "secret_origin_mismatch",
  );
  const authFill = await dialogs.fillHttpAuth({ session_id: "sess-1", tab_id: "tab-1", username: "alice", password: "pw", expected_origin: "https://auth.acme.test" });
  assert.equal(authFill.outcome, "done");
  const authResult = await authPromise;
  assert.equal(authResult.ok, true);
  assert.equal(authResult.user, "alice");
  assert.equal(authResult.pass, "pw");
});

test("L2 BrandAgentCookiePersistence: single-flight AES key, immediate flush, encrypted restore, ms aExpiry", async () => {
  const vfs = makeVirtualFS();
  const storedCookies = [];
  let keyWriteCount = 0;
  const origWrite = vfs.IOUtils.write.bind(vfs.IOUtils);
  vfs.IOUtils.write = async (p, bytes, opts) => {
    if (String(p).includes("agent-session-cookies.key")) {
      keyWriteCount++;
    }
    return origWrite(p, bytes, opts);
  };
  const cookieManager = {
    getCookiesWithOriginAttributes(attrsJson) {
      const { userContextId } = JSON.parse(attrsJson);
      return storedCookies.filter(c => c.originAttributes.userContextId === userContextId);
    },
    remove(host, name, pathStr, attrs) {
      for (let i = storedCookies.length - 1; i >= 0; i--) {
        const c = storedCookies[i];
        if (c.host === host && c.name === name && c.path === pathStr && c.originAttributes.userContextId === attrs.userContextId) {
          storedCookies.splice(i, 1);
        }
      }
    },
    add(host, pathStr, name, value, isSecure, isHttpOnly, isSession, expiryMs, attrs, sameSite, scheme) {
      storedCookies.push({ host, path: pathStr, name, value, isSecure, isHttpOnly, isSession, expiry: expiryMs, originAttributes: { ...attrs }, sameSite, scheme });
    },
  };
  const brand = { uuid: "brand-cookie", userContextId: 5, persistSessionCookies: true };
  const mockCatalog = {
    getCachedBrands: () => [brand],
    getCachedBrand: id => (id === "brand-cookie" ? brand : null),
    getCachedBrandByContextId: uci => (uci === 5 ? brand : null),
  };

  const loader = createGeckoModuleLoader({
    mocks: {
      "resource:///modules/brandbrowser/BrandFileGuard.sys.mjs": {
        resolveBrandDownloadRoot: () => "/brand-dl",
        resolveBrandUploadRoot: () => "/brand-up",
      },
    },
    globals: {
      PathUtils: vfs.PathUtils,
      IOUtils: vfs.IOUtils,
      Services: { appinfo: { OS: "Linux" }, cookies: cookieManager },
      Ci: { nsICookie: { SAMESITE_NONE: 0, SAMESITE_LAX: 1, SAMESITE_STRICT: 2, SCHEME_HTTP: 1, SCHEME_HTTPS: 2, SCHEME_FILE: 3 } },
    },
  });
  const cp = loader.load("overlay/browser/components/brandbrowser/agent/BrandAgentCookiePersistence.sys.mjs");

  const now = 1700000000000;
  cp.writeCookiesForContext(5, [
    { host: "acme.test", path: "/", name: "sid", value: "session-secret", isSecure: true, isHttpOnly: true, isSession: true, sameSite: "Strict" },
    { host: "acme.test", path: "/", name: "pref", value: "dark", expiry: Math.floor(now / 1000) + 3600, isSession: false },
  ], { cookieManager, now });

  // Verify millisecond aExpiry passed to nsICookieManager.add()
  const persistedPref = storedCookies.find(c => c.name === "pref");
  assert.ok(persistedPref.expiry > 1e12, `expected millisecond expiry, got ${persistedPref.expiry}`);
  assert.equal(storedCookies.find(c => c.name === "sid").sameSite, 2);

  const persistence = new cp.BrandAgentCookiePersistence({
    catalog: mockCatalog,
    profileDir: "/profile",
    cookieManager,
    now: () => now,
  });

  // Concurrent first flushes MUST share a single-flight AES key (exactly 1 key file write!)
  await Promise.all([
    persistence.flushBrandSessionCookies("brand-cookie"),
    persistence.flushBrandSessionCookies("brand-cookie"),
    persistence.flushBrandSessionCookies("brand-cookie"),
  ]);
  assert.equal(keyWriteCount, 1, "Single-flight AES key generation must write key file exactly once");
  assert.equal(vfs.modes.get("/profile/agent-session-cookies.key"), 0o600);
  assert.equal(vfs.modes.get("/profile/agent-session-cookies/brand-cookie.enc"), 0o600);

  // Clear in-memory session cookies and restore from encrypted file
  storedCookies.length = 0;
  const restored = await persistence.restoreAllPersistedSessionCookies();
  assert.equal(restored, 1);
  assert.equal(storedCookies.length, 1);
  assert.equal(storedCookies[0].name, "sid");
  assert.equal(storedCookies[0].value, "session-secret");
  assert.equal(storedCookies[0].isSession, true);
});

test("Firefox 153 realpath/isSymlink semantics: non-existent target paths succeed while real & dangling symlinks fail closed", async () => {
  const vfs = makeVirtualFS();
  const symlinks = new Set(["/brand-dl/sess-1/link.pdf", "/brand-dl/sess-1/dangling.pdf"]);
  const existing = new Set(["/", "/brand-dl", "/brand-dl/sess-1", "/brand-dl/sess-1/link.pdf"]);
  const Cr = {
    NS_ERROR_FILE_NOT_FOUND: 0x80520012,
    NS_ERROR_FILE_TARGET_DOES_NOT_EXIST: 0x80520006,
  };
  const strictPathUtils = {
    ...vfs.PathUtils,
    normalize(p) {
      const clean = path.posix.normalize(String(p));
      if (!existing.has(clean)) {
        const err = new Error(`PathUtils.normalize: NS_ERROR_FILE_NOT_FOUND (${clean})`);
        err.result = Cr.NS_ERROR_FILE_NOT_FOUND;
        throw err;
      }
      return clean;
    },
  };
  class StrictNsIFile {
    constructor(p) {
      this.path = p;
    }
    exists() {
      return existing.has(this.path);
    }
    isSymlink() {
      if (symlinks.has(this.path)) {
        return true;
      }
      if (!existing.has(this.path)) {
        const err = new Error(`Component returned failure code: 0x80520012 (NS_ERROR_FILE_NOT_FOUND) [nsIFile.isSymlink]`);
        err.result = Cr.NS_ERROR_FILE_NOT_FOUND;
        throw err;
      }
      return false;
    }
    normalize() {
      this.path = strictPathUtils.normalize(this.path);
    }
  }
  const loader = createGeckoModuleLoader({
    mocks: {
      "resource://gre/modules/FileUtils.sys.mjs": { FileUtils: { File: StrictNsIFile } },
      "resource:///modules/brandbrowser/BrandFileGuard.sys.mjs": {
        ensureBrandDownloadRoot: async () => "/brand-dl",
        resolveBrandDownloadRoot: () => "/brand-dl",
        resolveBrandUploadRoot: () => "/brand-up",
      },
      "resource:///modules/brandbrowser/BrandCatalog.sys.mjs": {
        BrandCatalog: { getCachedBrand: () => null },
      },
      "resource:///modules/brandbrowser/BrandAgentFileBroker.sys.mjs": {
        BrandAgentFileBroker: {},
      },
      "resource:///modules/brandbrowser/BrandTunnelManager.sys.mjs": {
        BrandTunnelManager: {},
      },
    },
    globals: {
      PathUtils: strictPathUtils,
      IOUtils: {
        ...vfs.IOUtils,
        async makeDirectory(dir, opts) {
          await vfs.IOUtils.makeDirectory(dir, opts);
          existing.add(path.posix.normalize(String(dir)));
        },
        async stat(p) {
          const clean = path.posix.normalize(String(p));
          if (existing.has(clean) && !symlinks.has(clean)) {
            return { type: "directory", size: 0, permissions: 0o700 };
          }
          const err = new Error(`ENOENT: ${clean}`);
          err.name = "NotFoundError";
          throw err;
        },
      },
      Services: { appinfo: { OS: "Linux" } },
      Cr,
    },
  });

  const io = loader.load("overlay/browser/components/brandbrowser/agent/BrandAgentStorageIO.sys.mjs");
  const { BrandAgentArtifactsAndMedia } = loader.load(
    "overlay/browser/components/brandbrowser/agent/BrandAgentArtifactsAndMedia.sys.mjs",
  );

  // StorageIO resolves non-existent nested path cleanly under real Firefox 153 PathUtils.normalize
  assert.equal(io.resolveConfinedPath("/brand-dl", "sess-1", "nested/new-report.pdf"), "/brand-dl/sess-1/nested/new-report.pdf");
  assert.doesNotThrow(() => io.assertNotSymlink("/brand-dl/sess-1/new-report.pdf", "artifact", { checkParents: false }));
  assert.throws(
    () => io.assertNotSymlink("/brand-dl/sess-1/link.pdf", "artifact", { checkParents: false }),
    err => err.agentCode === "symlink_rejected",
  );
  assert.throws(
    () => io.assertNotSymlink("/brand-dl/sess-1/dangling.pdf", "artifact", { checkParents: false }),
    err => err.agentCode === "symlink_rejected",
  );

  // ArtifactsAndMedia resolves non-existent PDF target cleanly and rejects both real & dangling symlinks
  const media = new BrandAgentArtifactsAndMedia();
  const session = { id: "sess-1", brandUuid: "b1" };
  const target = await media.resolveConfinedArtifactPath(session, "reports/audit-live.pdf", "fallback.pdf");
  assert.equal(target, "/brand-dl/sess-1/reports/audit-live.pdf");
  await assert.rejects(
    media.resolveConfinedArtifactPath(session, "link.pdf", "fallback.pdf"),
    err => err.agentCode === "path_outside_root",
  );
  await assert.rejects(
    media.resolveConfinedArtifactPath(session, "dangling.pdf", "fallback.pdf"),
    err => err.agentCode === "path_outside_root",
  );
});
