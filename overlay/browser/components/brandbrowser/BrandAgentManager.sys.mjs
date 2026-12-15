import { setTimeout, clearTimeout } from "resource://gre/modules/Timer.sys.mjs";
import { agentError, numberOrZero } from "resource:///modules/brandbrowser/agent/BrandAgentCommon.sys.mjs";
import { BrandAgentRegistry } from "resource:///modules/brandbrowser/agent/BrandAgentRegistry.sys.mjs";
import { BrandAgentPolicyEnforcer } from "resource:///modules/brandbrowser/agent/BrandAgentPolicyEnforcer.sys.mjs";
import { BrandAgentTabController } from "resource:///modules/brandbrowser/agent/BrandAgentTabController.sys.mjs";
import { BrandAgentNetworkObserver, OBSERVER_TOPICS } from "resource:///modules/brandbrowser/agent/BrandAgentNetworkObserver.sys.mjs";
import { BrandAgentDialogsAndAuth } from "resource:///modules/brandbrowser/agent/BrandAgentDialogsAndAuth.sys.mjs";
import { BrandAgentCookiePersistence } from "resource:///modules/brandbrowser/agent/BrandAgentCookiePersistence.sys.mjs";
import { BrandAgentHandoffService } from "resource:///modules/brandbrowser/agent/BrandAgentHandoffService.sys.mjs";
import { BrandAgentNavigationAndWait } from "resource:///modules/brandbrowser/agent/BrandAgentNavigationAndWait.sys.mjs";
import { BrandAgentArtifactsAndMedia } from "resource:///modules/brandbrowser/agent/BrandAgentArtifactsAndMedia.sys.mjs";
import { BrandAgentSessionService } from "resource:///modules/brandbrowser/agent/BrandAgentSessionService.sys.mjs";
import { BrandCatalog } from "resource:///modules/brandbrowser/BrandCatalog.sys.mjs";
import { BrandAgentFileBroker } from "resource:///modules/brandbrowser/BrandAgentFileBroker.sys.mjs";
import { BrandTunnelManager } from "resource:///modules/brandbrowser/BrandTunnelManager.sys.mjs";
import {
  isControlLaneMethod,
  isObserverLaneMethod,
  validateRpcParams,
} from "resource:///modules/brandbrowser/core/BrandAgentProtocol.mjs";

const ACTOR_NAME = "BrandAgent";
const ADMIN_RPC_MAP = Object.freeze({
  "brand.create": "createBrand", "brand.update": "updateBrand", "brand.clone": "cloneBrand",
  "brand.delete": "deleteBrand", "brand.export": "exportBrand", "brand.import": "importBrand",
  "brand.cookies.export": "exportCookies", "brand.cookies.import": "importCookies",
  "brand.storage.export": "exportStorage", "brand.storage.import": "importStorage",
  "catalog.backup": "backupCatalog", "catalog.restore": "restoreCatalog",
});
const NETWORK_TOPICS = new Set(OBSERVER_TOPICS);
const DIALOG_TOPICS = new Set([
  "brandbrowser-agent-prompt", "brandbrowser-agent-webauthn",
  "brandbrowser-agent-auth", "brandbrowser-agent-blocked-action",
]);
const INPUT_ACTIONS = new Set([
  "input.click", "input.hover", "input.drag", "input.scroll",
  "input.fill", "input.insert_text", "input.press_key", "input.select_option",
]);

const lazy = {};
if (typeof ChromeUtils !== "undefined" && typeof ChromeUtils.defineESModuleGetters === "function") {
  ChromeUtils.defineESModuleGetters(lazy, {
    BrandAgentAdmin: "resource:///modules/brandbrowser/BrandAgentAdmin.sys.mjs",
    BrandRouter: "resource:///modules/brandbrowser/BrandRouter.sys.mjs",
    BrowserWindowTracker: "resource:///modules/BrowserWindowTracker.sys.mjs",
  });
}

// Strict acyclic L1 -> L2 -> L3 -> L4 service graph owned by this L5 facade.
const timers = { setTimer: setTimeout, clearTimer: clearTimeout };
const notifyStatus = () => BrandCatalog.notifyListeners?.("status");
const resolveTopWindow = () => {
  try { return lazy.BrowserWindowTracker?.getTopWindow?.({ private: false }) ?? null; } catch { return null; }
};

const registry = new BrandAgentRegistry(timers);
const policyEnforcer = new BrandAgentPolicyEnforcer({ registry, catalog: BrandCatalog, ...timers });
const tabController = new BrandAgentTabController({
  registry, policyEnforcer, catalog: BrandCatalog, tunnelManager: BrandTunnelManager,
  windowResolver: resolveTopWindow,
  onTabOpened: tab => BrandAgentManager.registerOpenedPopupTab(tab),
  onTabClosed: tab => BrandAgentManager._noteTabClosed(tab),
  ...timers,
});
const networkObserver = new BrandAgentNetworkObserver({ registry, policyEnforcer, notifyStatus });
const cookiePersistence = new BrandAgentCookiePersistence({
  catalog: BrandCatalog,
  isContextBlocked: uci => Boolean(lazy.BrandRouter?.isContextBlocked?.(uci)),
});
const dialogsAndAuth = new BrandAgentDialogsAndAuth({
  registry, policyEnforcer, notifyStatus,
  navigateTab: (s, p) => navService.navigateTab(s, p), ...timers,
});
const navService = new BrandAgentNavigationAndWait({
  registry, policyEnforcer, tabController, dialogsAndAuth, catalog: BrandCatalog,
  actorResolver: rec => BrandAgentManager._actorForTab(rec),
  tabResolver: (s, id) => BrandAgentManager._tab(s, id),
  assertSessionMutable: (s, r, o) => sessionService.assertSessionMutable(s, r, o),
  uploadFiles: (s, p) => artifactsService.uploadFiles(s, p),
  onTabMutated: () => sessionService.persistSessionRegistry().catch(() => {}),
  ...timers,
});
const artifactsService = new BrandAgentArtifactsAndMedia({
  registry, policyEnforcer, tabController, dialogsAndAuth, catalog: BrandCatalog, fileBroker: BrandAgentFileBroker,
  actorResolver: rec => BrandAgentManager._actorForTab(rec),
  tabResolver: (s, id) => BrandAgentManager._tab(s, id),
  isWindowAuthorized: g => BrandAgentManager.isWindowAuthorized(g),
  assertSessionMutable: (s, r, o) => sessionService.assertSessionMutable(s, r, o),
  performInput: (s, act, p, g) => navService.performInput(s, act, { ...p, settle: "none" }, g),
  captureScreenshotHook: (s, opts) => BrandAgentManager.capturePageScreenshot(s, opts),
});
const handoffService = new BrandAgentHandoffService({
  registry, policyEnforcer, tabController, catalog: BrandCatalog, fileBroker: BrandAgentFileBroker,
  stopSession: (s, opts) => sessionService.stopSessionRecord(s, opts),
  getBrandSnapshot: uuid => sessionService.getAgentBrandSnapshot(uuid),
  resolveDialog: (d, res) => dialogsAndAuth.resolveDialog(d, res),
  clearSecretNonces: sid => navService.clearSecretNoncesForSession(sid),
  syncBrandGeoOverride: uuid => sessionService.syncBrandGeoOverride(uuid),
  persistSessionRegistry: () => sessionService.persistSessionRegistry(),
  wakeBrandSlotWaiters: uuid => sessionService.wakeBrandSlotWaiters(uuid),
  extendSessionForHandoff: (s, t) => sessionService.extendSessionForHandoff(s, t),
  observeTab: (s, rec) => navService.observePage(s, { tab_id: rec.id, _allowDuringReturn: true }),
  touchSession: session => sessionService.touchSession(session),
  cancelSessionWork: sid => artifactsService.cancelSessionWork(sid),
  ...timers,
});
const sessionService = new BrandAgentSessionService({
  registry, policyEnforcer, tabController, dialogsAndAuth, cookiePersistence, handoffService, artifactsService,
  catalog: BrandCatalog, fileBroker: BrandAgentFileBroker,
  clearSecretNonces: sid => navService.clearSecretNoncesForSession(sid),
  adminResolver: () => BrandAgentManager._admin(),
  tabResolver: (s, id) => BrandAgentManager._tab(s, id),
  sharedTabsResolver: id => BrandAgentManager._sharedTabsForBrand(id),
  ...timers,
});

const touchIfSession = p => {
  if (p?.session_id) {
    const sess = registry.getSession(p.session_id);
    if (sess && registry.isSessionLive(sess)) sessionService.touchSession(sess);
  }
};
const requireMutableControl = p => {
  const sess = sessionService.requireSession(p?.session_id);
  sessionService.touchSession(sess);
  const rec = p?.tab_id ? sess.tabs.get(String(p.tab_id)) ?? null : null;
  sessionService.assertSessionMutable(sess, rec);
  return sess;
};
const DIRECT_RPC = Object.freeze({
  "brands.list": (_p, m) => sessionService.listAgentBrands(m),
  "session.start": (p, m) => sessionService.startSession(p, m),
  "session.attach": (p, m) => sessionService.attachSession(p, m),
  "session.status": p => sessionService.sessionStatus(p.session_id),
  "session.heartbeat": p => sessionService.heartbeatSession(p.session_id),
  "session.renew": p => sessionService.renewSession(p.session_id, p),
  "session.stop": p => sessionService.stopSession(p.session_id, p),
  "session.force_stop": (p, m) => sessionService.forceStopSession(p, m),
  "events.poll": p => sessionService.pollEvents(p.session_id, p),
  "brand.lock": p => sessionService.handleBrandLock(p),
  "tab.list": p => { touchIfSession(p); return tabController.listTabs(p.session_id, p); },
  "dialog.handle": p => { requireMutableControl(p); return dialogsAndAuth.handleDialog(p); },
  "input.fill_http_auth": p => { requireMutableControl(p); return dialogsAndAuth.fillHttpAuth(p); },
  "network.log": p => { touchIfSession(p); return networkObserver.networkLog(p); },
  "network.capture": p => { touchIfSession(p); return networkObserver.networkCapture(p); },
  "network.body": p => { touchIfSession(p); return networkObserver.networkBody(p); },
  "console.log": p => { touchIfSession(p); return networkObserver.consoleLog(p); },
  "handoff.status": p => handoffService.handoffStatus(p),
  "handoff.wait": p => handoffService.handoffWait(p),
  "handoff.complete": (p, m) => handoffService.completeHandoff(p, m),
  "brand.policy.add_origin": (p, m) => policyEnforcer.modifyBrandPolicyOrigin("add", p, m),
  "brand.policy.remove_origin": (p, m) => policyEnforcer.modifyBrandPolicyOrigin("remove", p, m),
});

function bindDelegates(target, service, entries) {
  for (const entry of entries) {
    const [publicName, targetName] = Array.isArray(entry) ? entry : [entry, entry];
    target[publicName] = (...args) => service[targetName](...args);
  }
}

export const BrandAgentManager = {
  _initialized: false,
  _initPromise: null,
  _actorRegistered: false,
  _observerRegistered: false,
  _unsubscribeCatalog: null,
  _unregisterStatusProvider: null,
  _adminOverride: null,

  QueryInterface: typeof ChromeUtils !== "undefined" && typeof ChromeUtils.generateQI === "function"
    ? ChromeUtils.generateQI(["nsIObserver", "nsIContentPolicy", "nsIChannelEventSink"])
    : function() { return this; },

  init() {
    if (this._initialized) return Promise.resolve();
    if (!this._initPromise) {
      this._initPromise = this._init().catch(err => { this._initPromise = null; throw err; });
    }
    return this._initPromise;
  },

  async _init() {
    try {
      await BrandCatalog.init();
      this._registerActor();
      policyEnforcer.registerNavigationPolicy();
      BrandAgentFileBroker.setLeaseValidator((ownerId, epoch) => this.isLeaseCurrent(ownerId, epoch));
      this._unregisterStatusProvider = BrandCatalog.registerStatusProvider?.(uuid => sessionService.statusForBrand(uuid)) ?? null;
      this._unsubscribeCatalog = BrandCatalog.subscribe?.(topic => { if (topic === "brands") sessionService.handleBrandsCatalogUpdate(); }) ?? null;
      if (!this._observerRegistered) {
        this._observerRegistered = true;
        Services?.obs?.addObserver?.(this, "domwindowopened");
        networkObserver.registerObservers();
        dialogsAndAuth.registerObservers();
        if (typeof IOUtils !== "undefined") cookiePersistence.registerObservers();
      }
      for (const win of Services?.wm?.getEnumerator?.("navigator:browser") ?? []) {
        this.attachWindow(win);
        sessionService.sweepStrayAgentTabs(win);
      }
      await Promise.all([
        BrandAgentFileBroker.init(),
        sessionService.loadRecoveredSessions().catch(console.error),
        cookiePersistence.restoreAllPersistedSessionCookies().catch(console.error),
      ]);
      sessionService.scheduleDailyCatalogBackup();
      this._initialized = true;
      sessionService.setInitialized(true);
    } catch (err) {
      await this._cleanupPartialInit();
      throw err;
    }
  },

  async _cleanupPartialInit() {
    this._initialized = false;
    sessionService.setInitialized(false);
    if (this._observerRegistered) {
      this._observerRegistered = false;
      try { Services?.obs?.removeObserver?.(this, "domwindowopened"); } catch {}
      networkObserver.unregisterObservers();
      dialogsAndAuth.unregisterObservers();
      if (typeof IOUtils !== "undefined") cookiePersistence.unregisterObservers();
    }
    try { for (const win of Services?.wm?.getEnumerator?.("navigator:browser") ?? []) this.detachWindow(win); } catch {}
    this._unsubscribeCatalog?.(); this._unsubscribeCatalog = null;
    this._unregisterStatusProvider?.(); this._unregisterStatusProvider = null;
    sessionService.stopDailyCatalogBackup?.();
    await artifactsService.shutdown().catch(() => {});
    policyEnforcer.unregisterNavigationPolicy();
    BrandAgentFileBroker.setLeaseValidator?.(null);
    if (this._actorRegistered) { try { ChromeUtils.unregisterWindowActor(ACTOR_NAME); } catch {} this._actorRegistered = false; }
  },

  _registerActor() {
    if (this._actorRegistered) return;
    try {
      ChromeUtils.registerWindowActor(ACTOR_NAME, {
        parent: { esModuleURI: "resource:///modules/brandbrowser/actors/BrandAgentParent.sys.mjs" },
        child: {
          esModuleURI: "resource:///modules/brandbrowser/actors/BrandAgentChild.sys.mjs",
          events: { DOMWindowCreated: { capture: true }, DOMContentLoaded: { capture: true } },
        },
        allFrames: true, includeChrome: false, matches: ["<all_urls>", "about:blank", "about:srcdoc"],
      });
      this._actorRegistered = true;
    } catch (ex) {
      if (!/already registered|NS_ERROR_NOT_AVAILABLE/u.test(String(ex?.message ?? ex))) throw ex;
      this._actorRegistered = true;
    }
  },

  async shutdown() {
    if (this._initPromise) await this._initPromise.catch(() => {});
    this._initialized = false;
    sessionService.setInitialized(false);
    if (this._observerRegistered) {
      this._observerRegistered = false;
      try { Services?.obs?.removeObserver?.(this, "domwindowopened"); } catch {}
      networkObserver.unregisterObservers();
      dialogsAndAuth.unregisterObservers();
      if (typeof IOUtils !== "undefined") cookiePersistence.unregisterObservers();
    }
    try { for (const win of Services?.wm?.getEnumerator?.("navigator:browser") ?? []) this.detachWindow(win); } catch {}
    this._unsubscribeCatalog?.(); this._unsubscribeCatalog = null;
    this._unregisterStatusProvider?.(); this._unregisterStatusProvider = null;

    // Ordered teardown L4 -> L3 -> L2 -> L1 so zero timers or waiters leak.
    await sessionService.shutdown();
    handoffService.shutdown();
    navService.shutdown();
    await artifactsService.shutdown();
    await sessionService.writer?.flush?.().catch(() => {});
    await cookiePersistence.shutdown().catch(() => {});
    policyEnforcer.detachCatalogListener();
    await policyEnforcer.flushContentPolicies().catch(() => {});
    policyEnforcer.unregisterNavigationPolicy();
    registry.clear();
    BrandAgentFileBroker.setLeaseValidator?.(null);
    await BrandAgentFileBroker.shutdown?.();
    if (this._actorRegistered) { try { ChromeUtils.unregisterWindowActor(ACTOR_NAME); } catch {} this._actorRegistered = false; }
    this._initPromise = null;
  },

  _admin() { return this._adminOverride ?? lazy.BrandAgentAdmin; },
  _adminHooks(meta = {}) {
    return {
      meta,
      stopBrandSessions: (uuid, reason) => sessionService.stopBrandSessions(uuid, reason),
      stopAllSessions: reason => this.stopAllSessions({ reason: reason || "stopped" }),
      notifyLiveSessions: () => policyEnforcer.publishContentPolicies(),
    };
  },

  handleRpc(method, params = {}, meta = { internal: true }) { return this.dispatch(method, params, meta); },

  async dispatch(method, params = {}, meta = { internal: true }) {
    const validation = validateRpcParams(method, params);
    if (!validation.ok) throw agentError("invalid_params", validation.errors.join("; "), { rpcCode: -32602 });
    const cleanParams = Object.fromEntries(Object.entries(params).filter(([, v]) => v != null));
    // Only session recovery may supply an ID when opening a tab.
    if (method === "tab.open") delete cleanParams.tab_id;
    return artifactsService.runWithTrace(method, cleanParams, () => this._dispatchCore(method, cleanParams, meta), {
      errorScreenshotHook: (s, m, p) => this._maybeAttachErrorScreenshot(s, m, p),
    });
  },

  async _dispatchCore(method, params = {}, meta = {}) {
    if (ADMIN_RPC_MAP[method]) return this._admin()[ADMIN_RPC_MAP[method]](params, this._adminHooks(meta));
    if (DIRECT_RPC[method]) return DIRECT_RPC[method](params, meta);

    const controlLane = isControlLaneMethod(method) || meta.controlLane === true;
    const observerLane = isObserverLaneMethod(method);
    const mutate = (op, { control = controlLane, captureTabDelta = false, allowDuringHandoff = false } = {}) =>
      sessionService.withSessionMutation(params.session_id, control, op, params.tab_id, { captureTabDelta, allowDuringHandoff });
    const persistMutation = async mutation => {
      const result = await mutation;
      await sessionService.persistSessionRegistry();
      return result;
    };

    if (INPUT_ACTIONS.has(method)) {
      return mutate(s => navService.performInput(s, method.slice(6), params), { captureTabDelta: true });
    }
    switch (method) {
      case "tab.open":
        return mutate(s => persistMutation(tabController.openTab(s, params)));
      case "tab.claim": {
        const s = sessionService.requireSession(params.session_id);
        sessionService.touchSession(s);
        sessionService.assertSessionMutable(s);
        return persistMutation(tabController.claimTab(params));
      }
      case "tab.close":
      case "tab.release": {
        const s = sessionService.requireSession(params.session_id);
        // These paths resolve the tab before entering the mutation queue.
        if (!controlLane && s.restorePromise) {
          await s.restorePromise;
          sessionService.requireSession(params.session_id);
        }
        const rec = this._tab(s, params.tab_id);
        if (method === "tab.close" && !rec.sharedByUser) {
          return mutate(sess => persistMutation(tabController.closeTab(sess, params.tab_id)));
        }
        sessionService.touchSession(s);
        sessionService.assertSessionMutable(s, rec);
        return persistMutation(method === "tab.close"
          ? tabController.closeTab(s, params.tab_id)
          : tabController.releaseTab(s, rec, null, { to: params.to ?? "human" }));
      }
      case "tab.navigate": return mutate(s => navService.navigateTab(s, params), { captureTabDelta: true });
      case "page.snapshot": return mutate(s => navService.capturePageSnapshot(s, params));
      case "page.observe":
      case "page.find":
      case "page.wait_for": {
        const s = sessionService.requireSession(params.session_id);
        sessionService.touchSession(s);
        if (!observerLane) sessionService.assertSessionMutable(s);
        if (method === "page.observe") {
          // The handoff return bypass is private to the service callback.
          return navService.observePage(s, { ...params, _allowDuringReturn: false });
        }
        return method === "page.find" ? navService.findElements(s, params) : navService.waitFor(s, params);
      }
      case "page.extract":
      case "page.fetch": return mutate(s => navService.readPage(s, method, params), { control: false });
      case "page.screenshot": return mutate(s => this.capturePageScreenshot(s, params), { allowDuringHandoff: true });
      case "page.save_pdf": return mutate(s => this.savePagePdf(s, params));
      case "page.evaluate": return mutate(s => navService.evaluatePage(s, params), { captureTabDelta: true });
      case "downloads.list":
      case "downloads.read": {
        const s = sessionService.requireSession(params.session_id);
        sessionService.touchSession(s);
        return method === "downloads.list" ? artifactsService.listDownloads(s, params) : artifactsService.readDownload(s, params);
      }
      case "input.batch":
        params.deadline_ms = Math.min(params.deadline_ms ?? Infinity, Date.now() + (params.timeout_ms ?? 60000));
        return mutate(s => navService.inputBatch(s, params), { control: false, captureTabDelta: true });
      case "input.inspect_secret_target": return mutate(s => navService.inspectSecretTarget(s, params));
      case "input.fill_secret": return mutate(s => navService.fillSecret(s, params), { captureTabDelta: true });
      case "file.stage": return mutate(s => artifactsService.stageFile(s, params.path));
      case "file.upload": return mutate(s => navService.uploadFiles(s, params), { captureTabDelta: true });
      case "handoff.request": {
        const entered = await mutate(s => handoffService.enterHumanHandoff(s, params), { control: false });
        return handoffService.finalizeHandoffRequest(params.session_id, entered, Boolean(params.wait), params.include_observation !== false);
      }
      default:
        throw agentError("method_not_found", `Unknown agent RPC method: ${method}`, { rpcCode: -32601 });
    }
  },

  observe(subject, topic, data) {
    if (topic === "domwindowopened") {
      let win = subject;
      try { win = subject?.QueryInterface?.(Ci.nsIDOMWindow) ?? subject; } catch {}
      const attach = () => {
        if (!this._initialized || !win?.gBrowser) return;
        this.attachWindow(win);
        sessionService.sweepStrayAgentTabs(win);
      };
      if (win?.gBrowser) attach();
      else win?.addEventListener?.("load", attach, { once: true });
      return;
    }
    if (NETWORK_TOPICS.has(topic)) return networkObserver.observe(subject, topic, data);
    if (DIALOG_TOPICS.has(topic)) return dialogsAndAuth.observe(subject, topic, data);
    if (topic === "cookie-changed" || topic === "quit-application-granted") cookiePersistence.observe(subject, topic, data);
  },

  handleEvent(event) {
    const tab = event?.target;
    if (!tab?.linkedBrowser) return;
    if (event.type === "TabOpen") this.registerOpenedPopupTab(tab);
    else if (event.type === "TabClose") this._noteTabClosed(tab);
  },

  isHandoffReadAuthorized(windowGlobal, context = {}) {
    const jobOwnerId = numberOrZero(context?.jobOwnerId);
    if (!windowGlobal || !jobOwnerId) return false;
    const session = registry.getSessionByJobOwnerId(jobOwnerId);
    if (!session || !registry.isSessionLive(session)) return false;
    const found = registry.findTabByBrowsingContext(windowGlobal.browsingContext);
    if (!found || found.session !== session || found.record?.state !== "handoff") return false;
    const principal = windowGlobal.documentPrincipal;
    const spec = windowGlobal.documentURI?.spec ?? "";
    return Boolean(
      principal &&
      !principal.isSystemPrincipal &&
      !principal.originAttributes?.privateBrowsingId &&
      numberOrZero(principal.originAttributes?.userContextId) === numberOrZero(session.userContextId) &&
      /^https?:\/\//iu.test(spec) &&
      (windowGlobal.browsingContext !== windowGlobal.browsingContext?.top
        ? policyEnforcer.isSubframeAllowedForTab(session, found.record, spec)
        : policyEnforcer.isNavigationAllowedForTab(session, found.record, spec)),
    );
  },

  isLeaseCurrent(jobOwnerId, leaseEpoch = null, tabId = null) {
    if (tabId != null || leaseEpoch == null) return registry.isLeaseCurrent(jobOwnerId, leaseEpoch, tabId);
    if (registry.isLeaseCurrent(jobOwnerId, leaseEpoch)) return true;
    const session = registry.getSessionByJobOwnerId(jobOwnerId);
    if (!session || !registry.isSessionLive(session)) return false;
    const target = numberOrZero(leaseEpoch);
    return Array.from(session.tabs.values()).some(rec =>
      numberOrZero(rec.leaseEpoch) === target && registry.isLeaseCurrent(jobOwnerId, target, rec.id),
    );
  },

  registerOpenedPopupTab(tab, optsOrInfo = null) {
    const openWindowInfo = optsOrInfo && typeof optsOrInfo === "object" && "openWindowInfo" in optsOrInfo
      ? optsOrInfo.openWindowInfo : optsOrInfo;
    const record = tabController.registerOpenedPopupTab(tab, { openWindowInfo });
    if (record) sessionService.persistSessionRegistry().catch(() => {});
    return record;
  },

  _noteTabClosed(tab) {
    const existing = registry.tabByElement.get(tab);
    const owner = existing?.ownerSessionId ? registry.getSession(existing.ownerSessionId) : null;
    const closed = tabController.noteTabClosed(tab);
    if (owner) {
      handoffService.syncSessionHandoffSummary(owner);
      sessionService.persistSessionRegistry().catch(() => {});
    }
    return closed;
  },

  noteDomContentLoaded(bc, dataOrUrl = "", title = "") {
    return dataOrUrl && typeof dataOrUrl === "object"
      ? tabController.noteDomContentLoaded(bc, dataOrUrl.url ?? "", dataOrUrl.title ?? "")
      : tabController.noteDomContentLoaded(bc, dataOrUrl, title);
  },
};

for (const [alias, prop] of [
  ["_sessions", "sessions"], ["_jobOwnerIds", "jobOwnerIds"], ["_tabsById", "tabsById"],
  ["_tabByElement", "tabByElement"], ["_handoffs", "handoffs"], ["_poolTabs", "poolTabs"],
  ["_recoveredSessions", "recoveredSessions"], ["_brandLocks", "brandLocks"],
]) {
  Object.defineProperty(BrandAgentManager, alias, { get: () => registry[prop], enumerable: true });
}

bindDelegates(BrandAgentManager, policyEnforcer, [
  "shouldLoad", "shouldProcess", "asyncOnChannelRedirect", "isWindowAuthorized", "isSubframeUrlAllowed", ["_mayLoadDocument", "mayLoadDocument"],
]);
bindDelegates(BrandAgentManager, registry, [
  "isExpiredSessionToken", "isExpiredSessionId", "expiredTokenMatchesSession",
  "isContextLeased", "sessionForToken", "getLiveOverview", "getTabAgentState", "getTabAgentHolder", ["_tab", "getTabRecord"],
]);
bindDelegates(BrandAgentManager, tabController, [
  "toggleTabAgentShare", "attachWindow", "detachWindow", "listTabs", "openTab", "_actorForTab",
  ["_createTabRecord", "createTabRecord"], ["_applyTabOverrides", "applyTabOverrides"], ["_clearTabOverrides", "clearTabOverrides"],
]);
bindDelegates(BrandAgentManager, navService, [
  "capturePageSnapshot", "observePage", "performInput", "waitFor", ["_inputBatch", "inputBatch"],
]);
bindDelegates(BrandAgentManager, dialogsAndAuth, [
  "handleIncomingPrompt", "handleBeforeUnload", "handleIncomingAuth", "handlePermissionPrompt", "noteBlockedAction",
]);
bindDelegates(BrandAgentManager, networkObserver, ["noteConsoleEvent"]);
bindDelegates(BrandAgentManager, artifactsService, [
  "isAgentDownload", "resolveAgentDownloadDirectory", "captureAgentWatchFrame", "capturePageScreenshot",
  "savePagePdf", "listDownloads", "readDownload",
  ["_handleDownloadEvent", "handleDownloadEvent"], ["_resolveConfinedArtifactPath", "resolveConfinedArtifactPath"],
  ["_maybeAttachErrorScreenshot", "maybeAttachErrorScreenshot"],
]);
bindDelegates(BrandAgentManager, handoffService, [
  "pauseBrandAgent", "resumeBrandAgent", "takeOverBrandAgent", "returnBrandAgentHandoff", "stopBrandAgent",
  "pauseSessionById", "resumeSessionById", "stopSessionById",
]);
bindDelegates(BrandAgentManager, sessionService, [
  "getHealthSummary", "getSessionSummary", "getAgentBrandSnapshot", "getTabElement", "getTabHolderInfo",
  "stopAllSessions", "bindConnectionToSession", "onConnectionClosed", "listAgentBrands", "startSession",
  "attachSession", "sessionStatus", "stopSession", "expireSession", "_sharedTabsForBrand",
  ["_stopSession", "stopSessionRecord"],
  ["_sweepStrayAgentTabs", "sweepStrayAgentTabs"], ["_persistSessionRegistry", "persistSessionRegistry"],
  ["_loadRecoveredSessions", "loadRecoveredSessions"], ["_withSessionMutation", "withSessionMutation"],
]);
bindDelegates(BrandAgentManager, cookiePersistence, [
  ["_flushBrandSessionCookies", "flushBrandSessionCookies"],
  ["_restoreAllPersistedSessionCookies", "restoreAllPersistedSessionCookies"],
]);
