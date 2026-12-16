import { setTimeout, clearTimeout } from "resource://gre/modules/Timer.sys.mjs";
import {
  DEFAULT_VIEWPORT,
  agentError,
  channelCorrelationKey,
  clearHttpAuthState,
  isSuccessNsResult,
  markAgentTabAttributes,
  normalizeViewport,
  numberOrZero,
  randomHexToken,
  rememberBlockedPromptUrl,
  summarizeDialog,
  tabJobOwnerId,
  tabUserContextId,
  tabWindow,
} from "resource:///modules/brandbrowser/agent/BrandAgentCommon.sys.mjs";
import { ensurePrivateDir0700 } from "resource:///modules/brandbrowser/agent/BrandAgentStorageIO.sys.mjs";
import { BrandAgentRegistry } from "resource:///modules/brandbrowser/agent/BrandAgentRegistry.sys.mjs";
import { BrandAgentPolicyEnforcer } from "resource:///modules/brandbrowser/agent/BrandAgentPolicyEnforcer.sys.mjs";
import { BrandCatalog } from "resource:///modules/brandbrowser/BrandCatalog.sys.mjs";
import { BrandTunnelManager } from "resource:///modules/brandbrowser/BrandTunnelManager.sys.mjs";
import {
  AGENT_HANDOFF_ATTR,
  TabActionQueue,
  clampInt,
} from "resource:///modules/brandbrowser/core/BrandAgentLifecycle.mjs";
import {
  TabConsoleRing,
  TabNavigationTracker,
  TabNetworkRing,
  extractUrlOrigin,
  formatBlockAttribution,
  isNonFatalNavigationError,
  nsResultName,
} from "resource:///modules/brandbrowser/core/BrandAgentObservers.mjs";
import {
  isOriginAllowed,
} from "resource:///modules/brandbrowser/core/BrandAgentProtocol.mjs";

const ACTOR_NAME = "BrandAgent";
const RELEASE_INPUT_TIMEOUT_MS = 500;
const NETWORK_IDLE_DEFAULT_MS = 500;
const NETWORK_PENDING_POLL_MS = 50;
const missingOverrideWarnings = new Set();

function structuredOverrideWarning(api, details = {}) {
  if (missingOverrideWarnings.has(api)) {
    return;
  }
  missingOverrideWarnings.add(api);
  const warning = {
    code: "agent_override_api_missing",
    api,
    firefox: "153+",
    ...details,
  };
  try {
    console.warn?.("BrandAgentTabController", warning);
  } catch {}
  try {
    Services?.console?.logStringMessage?.(`BrandAgent override API unavailable: ${api}`);
  } catch {}
}

function openerFromOpenWindowInfo(openWindowInfo) {
  if (!openWindowInfo) {
    return null;
  }
  return openWindowInfo.openerBrowsingContext ??
    openWindowInfo.opener ??
    openWindowInfo.parentBrowsingContext ??
    openWindowInfo.parent ??
    openWindowInfo.openerTab?.linkedBrowser?.browsingContext ??
    null;
}

export function tabLocationURL(record) {
  const current = record.browser?.currentURI?.spec;
  if (current && current === record.laggingURI) return record.url;
  if (record.laggingURI && current) record.laggingURI = null;
  return current ?? record.url ?? "";
}

export class BrandAgentTabController {
  constructor({
    registry = null,
    policyEnforcer = null,
    catalog = null,
    tunnelManager = null,
    windowResolver = null,
    windowEnumerator = null,
    onTabOpened = null,
    onTabClosed = null,
    onAuthNavigation = null,
    now = () => Date.now(),
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = id => clearTimeout(id),
  } = {}) {
    this.registry = registry ?? new BrandAgentRegistry({ now, setTimer, clearTimer });
    this.policyEnforcer = policyEnforcer ?? new BrandAgentPolicyEnforcer({ registry: this.registry });
    this.catalog = catalog ?? BrandCatalog;
    this.tunnelManager = tunnelManager ?? BrandTunnelManager;
    this._windowResolver = typeof windowResolver === "function" ? windowResolver : null;
    this._windowEnumerator = typeof windowEnumerator === "function" ? windowEnumerator : null;
    this._onTabOpened = typeof onTabOpened === "function" ? onTabOpened : null;
    this._onTabClosed = typeof onTabClosed === "function" ? onTabClosed : null;
    this._onAuthNavigation = typeof onAuthNavigation === "function" ? onAuthNavigation : null;
    this._now = now;
    this._setTimer = setTimer;
    this._clearTimer = clearTimer;
    this._attachedWindows = new WeakMap();
    this._openingManagedTab = false;
  }

  _notifyStatus() {
    try {
      this.catalog?.notifyListeners?.("status");
    } catch {}
  }

  _browserWindow() {
    if (this._windowResolver) {
      const resolved = this._windowResolver();
      if (resolved?.gBrowser) {
        return resolved;
      }
    }
    try {
      const win = Services?.wm?.getMostRecentBrowserWindow?.();
      if (win?.gBrowser) {
        return win;
      }
    } catch {}
    try {
      for (const win of this._windows()) {
        if (win?.gBrowser) {
          return win;
        }
      }
    } catch {}
    return null;
  }

  _windows() {
    if (this._windowEnumerator) {
      return this._windowEnumerator() ?? [];
    }
    try {
      return Services?.wm?.getEnumerator?.("navigator:browser") ?? [];
    } catch {
      return [];
    }
  }

  attachWindow(window) {
    if (!window || this._attachedWindows.has(window)) {
      return;
    }
    const onTabEvent = event => this.handleEvent(event);
    const onUnload = () => this.detachWindow(window);
    window.addEventListener?.("TabOpen", onTabEvent, true);
    window.addEventListener?.("TabClose", onTabEvent, true);
    window.addEventListener?.("unload", onUnload, { once: true });
    this._attachedWindows.set(window, { onTabEvent, onUnload });
  }

  detachWindow(window) {
    const handlers = window && this._attachedWindows.get(window);
    if (!handlers) {
      return;
    }
    this._attachedWindows.delete(window);
    window.removeEventListener?.("TabOpen", handlers.onTabEvent, true);
    window.removeEventListener?.("TabClose", handlers.onTabEvent, true);
    window.removeEventListener?.("unload", handlers.onUnload, { once: true });
  }

  handleEvent(event) {
    const tab = event?.target;
    if (!tab?.linkedBrowser) {
      return;
    }
    if (event.type === "TabOpen") {
      if (this._onTabOpened) {
        this._onTabOpened(tab);
      } else {
        this.registerOpenedPopupTab(tab);
      }
    } else if (event.type === "TabClose") {
      if (this._onTabClosed) {
        this._onTabClosed(tab);
      } else {
        this.noteTabClosed(tab);
      }
    }
  }

  createTabRecord(session, {
    id = `tab-${randomHexToken(6)}`,
    tab,
    browser,
    window = tabWindow(tab),
    viewport = DEFAULT_VIEWPORT,
    blockMedia = false,
    url = "about:blank",
    sharedByUser = false,
    sharedOrigin = null,
    sharedContextId = null,
    openerTabId = null,
    popup = false,
  } = {}) {
    if (this.registry.tabsById.has(id)) {
      throw agentError("invalid_params", "Tab ID is already registered", {
        agentData: { reason: "tab_id_collision" },
      });
    }
    const record = {
      id,
      tab,
      browser,
      window,
      brandUuid: session.brandUuid,
      userContextId: session.userContextId,
      sessionId: session.id,
      ownerSessionId: session.id,
      jobOwnerId: session.jobOwnerId,
      leaseEpoch: session.leaseEpoch,
      viewport: normalizeViewport(viewport),
      blockMedia,
      url,
      openedAt: this._now(),
      snapshotGen: 0,
      sharedByUser,
      sharedOrigin,
      sharedContextId,
      openerTabId,
      popup,
      state: "active",
      ownership: "agent",
      phase: "active",
      provenance: sharedByUser ? "human_shared" : "agent_ephemeral",
      captureEpoch: 1,
      authPhase: null,
      observationCache: null,
      pausedFromAgent: false,
      batchContinuation: null,
      actionQueue: new TabActionQueue(),
      activeObservers: new Set(),
      network: new TabNetworkRing(),
      console: new TabConsoleRing(),
      dialogWaiters: new Set(),
      promptBlockedWaiters: new Set(),
      domActivityWaiters: new Set(),
      suspendedAction: null,
      activeNavigation: null,
      navStartSeq: 0,
      navCommitSeq: 0,
      navEndSeq: 0,
      navInProgress: false,
      beforeUnloadOverride: null,
      beforeUnloadOverrideTimer: null,
      lastAutoHandledDialog: null,
      autoDialogSeq: 0,
      pendingAuthChallenge: null,
      pendingAuthPrompt: null,
      _progressListener: null,
      _onDomContentLoaded: null,
    };
    this.registry.registerTab(session, record);
    this.attachTabListeners(record);
    return record;
  }

  attachTabListeners(record) {
    const browser = record?.browser;
    if (!browser || record._progressListener) {
      return;
    }
    if (typeof browser.addProgressListener === "function") {
      const listener = {
        QueryInterface: typeof ChromeUtils !== "undefined" && typeof ChromeUtils.generateQI === "function"
          ? ChromeUtils.generateQI(["nsIWebProgressListener", "nsISupportsWeakReference"])
          : function() { return this; },
        onLocationChange: (webProgress, request, location, flags = 0) => {
          if (!webProgress?.isTopLevel) {
            return;
          }
          const current = browser.currentURI?.spec;
          const spec = location?.spec ?? current ?? "";
          record.url = spec || record.url;
          // The progress callback can precede the browser's currentURI update.
          record.laggingURI = current !== spec ? current : null;
          const sameDocFlag = typeof Ci !== "undefined" ? (Ci.nsIWebProgressListener?.LOCATION_CHANGE_SAME_DOCUMENT ?? 1) : 1;
          if (!(flags & sameDocFlag)) {
            record.navCommitSeq = (record.navCommitSeq ?? 0) + 1;
            record.navInProgress = false;
          }
          if (record.authPhase && !(flags & sameDocFlag)) {
            this._onAuthNavigation?.(record);
          }
          this._notifyDomActivity(record, { kind: "location", url: record.url });
          this._activateLeasedActor(record);
          const challenge = record.pendingAuthChallenge;
          if (challenge && spec && spec !== "about:blank") {
            // Gecko can commit the challenged response's own HTML body; Fission
            // RemoteWebProgressRequest lacks nsIIdentChannel.channelId.
            const key = channelCorrelationKey(request);
            const hasComparableKeys = key != null && challenge.channelKey != null &&
              typeof key !== "symbol" && typeof challenge.channelKey !== "symbol";
            const sameDocument = key != null && key === challenge.channelKey
              ? true
              : (hasComparableKeys ? false : spec === challenge.url);
            if (!sameDocument) {
              clearHttpAuthState(this.registry.getSession?.(record.ownerSessionId), record);
              this._notifyStatus();
            }
          }
          const tracker = record.activeNavigation;
          if (!tracker) {
            return;
          }
          const errorPageFlag = typeof Ci !== "undefined" && Ci?.nsIWebProgressListener
            ? Ci.nsIWebProgressListener.LOCATION_CHANGE_ERROR_PAGE
            : 0x2;
          if ((flags & errorPageFlag) && !tracker.blocked && !tracker.netError && Number(tracker.httpStatus) >= 400) {
            tracker.noteLoad(spec, browser.contentTitle ?? record.tab?.label ?? "");
            return;
          }
          tracker.noteCommit(spec);
        },
        onStateChange: (webProgress, request, stateFlags, status) => {
          if (!webProgress?.isTopLevel) {
            return;
          }
          if (request && record.activeNavigation?.staleChannelKeys?.size) {
            const reqKey = channelCorrelationKey(request);
            if (reqKey && record.activeNavigation.staleChannelKeys.has(reqKey)) {
              return;
            }
          }
          const stateStart = typeof Ci !== "undefined" && Ci?.nsIWebProgressListener ? Ci.nsIWebProgressListener.STATE_START : 0x1;
          const stateStop = typeof Ci !== "undefined" && Ci?.nsIWebProgressListener ? Ci.nsIWebProgressListener.STATE_STOP : 0x10;
          const stateDocument = typeof Ci !== "undefined" && Ci?.nsIWebProgressListener ? Ci.nsIWebProgressListener.STATE_IS_DOCUMENT : 0x20000;
          const stateWindow = typeof Ci !== "undefined" && Ci?.nsIWebProgressListener ? Ci.nsIWebProgressListener.STATE_IS_WINDOW : 0x80000;
          const stateNetwork = typeof Ci !== "undefined" && Ci?.nsIWebProgressListener ? Ci.nsIWebProgressListener.STATE_IS_NETWORK : 0x40000;
          // Input-driven loads have no awaitNavigation tracker. Retain their
          // progress even when the start arrives before the action returns.
          if ((stateFlags & stateDocument) && (stateFlags & stateStart)) {
            record.navStartSeq = (record.navStartSeq ?? 0) + 1;
            record.navInProgress = true;
            this._notifyDomActivity(record, { kind: "navigation_start" });
          }
          const stopped = (stateFlags & stateStop) && (stateFlags & (stateDocument | stateWindow | stateNetwork));
          const currentUrl = stopped ? tabLocationURL(record) : null;
          if (stopped) record.laggingURI = null;
          // Window and document stops can arrive in either order for one load.
          if (stopped && record.navStartSeq > (record.navEndSeq ?? 0)) {
            record.navEndSeq = record.navStartSeq;
            record.navInProgress = false;
            this._notifyDomActivity(record, {
              kind: "navigation_stop",
              failed: !isSuccessNsResult(status) && nsResultName(status) !== "NS_BINDING_REDIRECTED",
            });
          }
          if ((stateFlags & stateStart) && ((stateFlags & stateWindow) || (stateFlags & stateNetwork))) {
            record.activeNavigation?.noteStart();
            return;
          }
          if ((stateFlags & stateStop) && (stateFlags & stateDocument) && !(stateFlags & stateWindow) && !(stateFlags & stateNetwork)) {
            if (isSuccessNsResult(status)) {
              const tracker = record.activeNavigation;
              const waitingForFinalResponse = tracker &&
                !tracker.committed &&
                (tracker.httpStatus == null || (tracker.httpStatus >= 300 && tracker.httpStatus < 400));
              const staleStop = tracker && (
                tracker.pendingDocChannels?.size > 0 ||
                (tracker.staleChannelKeys?.size > 0 && waitingForFinalResponse)
              );
              if (staleStop) {
                return;
              }
              const currentTitle = browser.contentTitle ?? record.tab?.label ?? "";
              if (!(tracker?.requestedUrl && tracker.requestedUrl !== "about:blank" && currentUrl === "about:blank")) {
                record.url = currentUrl || record.url;
                tracker?.noteDomContentLoaded(currentUrl, currentTitle);
                this._notifyDomActivity(record, { kind: "domcontentloaded", url: record.url });
              }
            }
            return;
          }
          if (!(stateFlags & stateStop) || !((stateFlags & stateWindow) || (stateFlags & stateNetwork))) {
            return;
          }
          const currentTitle = browser.contentTitle ?? record.tab?.label ?? "";
          if (!isSuccessNsResult(status)) {
            const errorName = nsResultName(status);
            const tracker = record.activeNavigation;
            if (tracker && errorName && !tracker.blocked) {
              // The channel can have a status before the HTTP observer sees it.
              let httpStatus = tracker.httpStatus;
              try { httpStatus = request?.responseStatus || httpStatus; } catch {}
              if (!isNonFatalNavigationError(errorName, httpStatus)) {
                tracker.noteNetError(errorName);
              }
            }
            return;
          }
          const tracker = record.activeNavigation;
          const waitingForFinalResponse = tracker &&
            !tracker.committed &&
            (tracker.httpStatus == null || (tracker.httpStatus >= 300 && tracker.httpStatus < 400));
          if (tracker && (
            tracker.pendingDocChannels?.size > 0 ||
            (tracker.staleChannelKeys?.size > 0 && waitingForFinalResponse)
          )) {
            return;
          }
          if (tracker?.requestedUrl && tracker.requestedUrl !== "about:blank" && currentUrl === "about:blank") {
            return;
          }
          record.url = currentUrl || record.url;
          tracker?.noteLoad(currentUrl, currentTitle);
          this._notifyDomActivity(record, { kind: "load", url: record.url });
        },
        onProgressChange() {},
        onStatusChange() {},
        onSecurityChange() {},
        onContentBlockingEvent() {},
      };
      try {
        const mask = typeof Ci !== "undefined" && Ci?.nsIWebProgress?.NOTIFY_STATE_WINDOW
          ? Ci.nsIWebProgress.NOTIFY_STATE_WINDOW | Ci.nsIWebProgress.NOTIFY_STATE_NETWORK | Ci.nsIWebProgress.NOTIFY_STATE_DOCUMENT | Ci.nsIWebProgress.NOTIFY_LOCATION
          : 0xff;
        browser.addProgressListener(listener, mask);
        record._progressListener = listener;
      } catch {}
    }
  }

  // Invoked by BrandAgentParent when BrandAgentChild observes DOMContentLoaded in Fission content process.
  noteDomContentLoaded(browsingContext, url = "", title = "") {
    const found = this.registry.findTabByBrowsingContext(browsingContext);
    if (!found?.record) {
      return;
    }
    const { record } = found;
    const currentUrl = url || tabLocationURL(record);
    const currentTitle = title || record.browser?.contentTitle || record.tab?.label || "";
    if (record.activeNavigation?.pendingDocChannels?.size > 0) {
      return;
    }
    if (record.activeNavigation?.requestedUrl && record.activeNavigation.requestedUrl !== "about:blank" && currentUrl === "about:blank") {
      return;
    }
    record.url = currentUrl || record.url;
    record.activeNavigation?.noteDomContentLoaded(currentUrl, currentTitle);
    this._notifyDomActivity(record, { kind: "domcontentloaded", url: record.url });
  }

  _notifyDomActivity(record, data = {}) {
    if (!record?.domActivityWaiters?.size) {
      return;
    }
    for (const waiter of Array.from(record.domActivityWaiters)) {
      try {
        waiter(data);
      } catch {}
    }
  }

  noteTabDomActivity(browsingContext, data = {}) {
    const found = this.registry.findTabByBrowsingContext(browsingContext);
    if (!found?.record) {
      return;
    }
    this._notifyDomActivity(found.record, data);
  }

  detachTabListeners(record) {
    const browser = record?.browser;
    if (record?._progressListener && typeof browser?.removeProgressListener === "function") {
      try {
        browser.removeProgressListener(record._progressListener);
      } catch {}
    }
    if (record) {
      record._progressListener = null;
      record.navInProgress = false;
      record.laggingURI = null;
    }
    if (record?._onDomContentLoaded && typeof browser?.removeEventListener === "function") {
      try {
        browser.removeEventListener("DOMContentLoaded", record._onDomContentLoaded, true);
      } catch {}
    }
    if (record) {
      record._onDomContentLoaded = null;
      if (record.pendingAuthPrompt) {
        const pending = record.pendingAuthPrompt;
        record.pendingAuthPrompt = null;
        pending.resolve?.({ ok: false, username: "", password: "" });
      }
      record.network?.clearInFlight?.();
      record.domActivityWaiters?.clear?.();
      this.registry.untrackChannelsForRecord(record);
    }
  }

  cancelTabObservers(record, reason = "tab_closed") {
    if (!record?.activeObservers) {
      return;
    }
    for (const observer of Array.from(record.activeObservers)) {
      record.activeObservers.delete(observer);
      try {
        observer(reason);
      } catch {}
    }
  }

  cancelDialogsForTab(session, record) {
    for (const dialog of Array.from(session?.pendingDialogs?.values?.() ?? [])) {
      if (dialog.tabId !== record.id || dialog.resolved) {
        continue;
      }
      dialog.resolved = true;
      session.pendingDialogs.delete(dialog.id);
      dialog.respond?.({ accept: false, promptText: "", prompt_text: "" });
    }
  }

  cancelActiveHandoff(record, outcome = "cancelled") {
    if (!record?.handoffId) {
      return null;
    }
    const handoff = this.registry.handoffs.get(record.handoffId);
    if (!handoff || handoff.status !== "pending") {
      return handoff ?? null;
    }
    if (handoff.timer != null) {
      this._clearTimer(handoff.timer);
      handoff.timer = null;
    }
    handoff.status = outcome;
    handoff.resolvedAt = this._now();
    record.handoffId = null;
    if (record.state === "handoff") {
      // Fail closed (v1.4 G1): cancelling or timing out a handoff leaves the tab
      // in human/suspended rather than silently re-granting agent control.
      record.state = "suspended";
      record.phase = "suspended";
      record.ownership = "human";
      record.captureEpoch = numberOrZero(record.captureEpoch) + 1;
      try {
        if (record.browser?.browsingContext) {
          record.browser.browsingContext.agentJobOwnerId = 0;
        }
        if (record.browser) {
          record.browser._brandAgentJobOwnerId = 0;
        }
      } catch {}
    }
    const session = handoff.sessionId ? this.registry.getSession(handoff.sessionId) : null;
    if (session) {
      if (session.handoff && (session.handoff.handoff_id === handoff.id || session.handoff.id === handoff.id)) {
        session.handoff = null;
      }
      this.registry.bumpLeaseEpoch(session, record);
    }
    const payload = this.registry.serializeHandoff(handoff);
    for (const waiter of Array.from(handoff.waiters ?? [])) {
      try {
        waiter.resolve?.(payload);
      } catch {}
    }
    handoff.waiters?.clear?.();
    return handoff;
  }

  removeSessionTab(session, record, { keepInRegistry = false, cancelReason = null } = {}) {
    if (!session?.tabs?.delete?.(record.id) && !this.registry.tabsById.has(record.id)) {
      return false;
    }
    this.cancelTabObservers(record, cancelReason ?? (keepInRegistry ? "released" : "tab_closed"));
    if (!keepInRegistry) {
      this.registry.unregisterTab(session, record);
    } else {
      session.tabs.delete(record.id);
    }
    if (record.sharedByUser || record.blockMedia) {
      this.policyEnforcer.publishContentPolicies();
    }
    return true;
  }

  _verifyRouteReady(brand) {
    const route = brand?.route;
    if (!route || route.type == "direct" || (route.mandatory ?? route.failClosed) === false) {
      return;
    }
    const status = this.tunnelManager?.getTunnelStatus?.(brand.uuid);
    if (status !== "connected") {
      throw agentError("vpn_blocked", `Mandatory route for ${brand.name} is ${status ?? "unavailable"}`);
    }
  }

  _validateNavigation(session, url, record = null) {
    if (!isOriginAllowed(url, this.policyEnforcer.originsForTab(session, record))) {
      const blocked = formatBlockAttribution({ url, stage: "document" });
      throw agentError("origin_not_allowed", `Navigation is outside the session allowlist: ${url}`, {
        ...blocked,
      });
    }
  }

  _activateLeasedActor(record, session = null) {
    if (!record || (record.state ?? "active") !== "active" || (record.ownership ?? "agent") !== "agent") {
      return;
    }
    session ??= record.ownerSessionId ? this.registry.getSession?.(record.ownerSessionId) : null;
    if (!session || this.registry.isTerminalSession?.(session) || session.paused) {
      return;
    }
    try {
      const actor = this._actorForTab(record);
      actor?.sendAsyncMessage?.("BrandAgent:LeaseActive", {
        jobOwnerId: session.jobOwnerId,
        leaseEpoch: record.leaseEpoch ?? session.leaseEpoch,
        softYield: session.softYield ?? "hold",
      });
    } catch {}
  }

  _actorForTab(record) {
    try {
      return record?.browser?.browsingContext?.currentWindowGlobal?.getActor?.(ACTOR_NAME) ?? null;
    } catch {
      return null;
    }
  }

  async releaseTabInput(session, record, { onlyAgentHeld = false } = {}) {
    const actor = this._actorForTab(record);
    if (!actor?.releaseInput) {
      return { outcome: "done" };
    }
    let timer = null;
    try {
      return await Promise.race([
        actor.releaseInput({
          jobOwnerId: session.jobOwnerId,
          leaseEpoch: record.leaseEpoch ?? session.leaseEpoch,
          snapshotGen: record.snapshotGen,
          onlyAgentHeld: Boolean(onlyAgentHeld),
        }),
        new Promise(resolve => {
          timer = this._setTimer(() => resolve({ outcome: "timeout" }), RELEASE_INPUT_TIMEOUT_MS);
        }),
      ]);
    } finally {
      if (timer != null) {
        this._clearTimer(timer);
      }
    }
  }

  warnMissingOverride(api, details = {}) {
    structuredOverrideWarning(api, details);
  }

  applyTabOverrides(session, browser) {
    const bc = browser?.browsingContext;
    if (!bc) {
      return;
    }
    if (session?.sessionDownloadDir) {
      ensurePrivateDir0700(session.sessionDownloadDir).catch(error => {
        structuredOverrideWarning("downloadFolderOverrideDir", { error: String(error?.message ?? error) });
      });
      if ("downloadFolderOverride" in bc) {
        try {
          bc.downloadFolderOverride = session.sessionDownloadDir;
        } catch (error) {
          structuredOverrideWarning("downloadFolderOverride", { error: String(error?.message ?? error) });
        }
      } else {
        structuredOverrideWarning("downloadFolderOverride");
      }
    }
    const overrides = session?.overrides;
    if (!overrides) {
      return;
    }
    const assignments = [
      [overrides.timezone, "timezoneOverride", overrides.timezone],
      [overrides.acceptLanguage, "languageOverride", overrides.acceptLanguage],
      [overrides.userAgent, "customUserAgent", overrides.userAgent],
      [overrides.dpr, "overrideDPPX", Number(overrides.dpr)],
    ];
    for (const [enabled, property, value] of assignments) {
      if (!enabled) {
        continue;
      }
      if (!(property in bc)) {
        structuredOverrideWarning(property);
        continue;
      }
      try {
        bc[property] = value;
      } catch (error) {
        structuredOverrideWarning(property, { error: String(error?.message ?? error) });
      }
    }
    if (overrides.touch) {
      if (!("touchEventsOverride" in bc)) {
        structuredOverrideWarning("touchEventsOverride");
      } else {
        try {
          bc.touchEventsOverride = "enabled";
        } catch (error) {
          structuredOverrideWarning("touchEventsOverride", { error: String(error?.message ?? error) });
        }
      }
      if (typeof bc.setRDMPaneMaxTouchPoints === "function") {
        try {
          bc.setRDMPaneMaxTouchPoints(overrides.maxTouchPoints || 5);
        } catch (error) {
          structuredOverrideWarning("setRDMPaneMaxTouchPoints", { error: String(error?.message ?? error) });
        }
      } else {
        structuredOverrideWarning("setRDMPaneMaxTouchPoints");
      }
    }
    if (overrides.geo) {
      if (typeof bc.setGeolocationServiceOverride === "function") {
        try {
          bc.setGeolocationServiceOverride({
            coords: {
              latitude: overrides.geo.latitude,
              longitude: overrides.geo.longitude,
              accuracy: overrides.geo.accuracy ?? 25,
              altitude: null,
              altitudeAccuracy: null,
              heading: null,
              speed: null,
            },
            timestamp: this._now(),
          });
        } catch (error) {
          structuredOverrideWarning("setGeolocationServiceOverride", { error: String(error?.message ?? error) });
        }
      } else {
        structuredOverrideWarning("setGeolocationServiceOverride");
      }
    }
  }

  clearTabOverrides(browser) {
    const bc = browser?.browsingContext;
    if (!bc) {
      return;
    }
    for (const [property, emptyValue] of [
      ["downloadFolderOverride", ""],
      ["timezoneOverride", ""],
      ["languageOverride", ""],
      ["customUserAgent", ""],
      ["overrideDPPX", 0],
      ["touchEventsOverride", "none"],
    ]) {
      if (!(property in bc)) {
        structuredOverrideWarning(property);
        continue;
      }
      try {
        bc[property] = emptyValue;
      } catch (error) {
        structuredOverrideWarning(property, { error: String(error?.message ?? error) });
      }
    }
    if (typeof bc.setRDMPaneMaxTouchPoints === "function") {
      try {
        bc.setRDMPaneMaxTouchPoints(0);
      } catch (error) {
        structuredOverrideWarning("setRDMPaneMaxTouchPoints", { error: String(error?.message ?? error) });
      }
    } else {
      structuredOverrideWarning("setRDMPaneMaxTouchPoints");
    }
    if (typeof bc.setGeolocationServiceOverride === "function") {
      try {
        bc.setGeolocationServiceOverride();
      } catch (error) {
        structuredOverrideWarning("setGeolocationServiceOverride", { error: String(error?.message ?? error) });
      }
    } else {
      structuredOverrideWarning("setGeolocationServiceOverride");
    }
  }

  applyViewport(browser, viewport) {
    const size = normalizeViewport(viewport ?? DEFAULT_VIEWPORT);
    const stack = browser?.parentElement;
    if (!browser?.style) {
      return;
    }
    if (!browser._brandAgentViewportRestore) {
      browser._brandAgentViewportRestore = {
        browser: {
          width: browser.style.width,
          height: browser.style.height,
          minWidth: browser.style.minWidth,
          minHeight: browser.style.minHeight,
          maxWidth: browser.style.maxWidth,
          maxHeight: browser.style.maxHeight,
          flex: browser.style.flex,
        },
        stack: stack?.style
          ? {
              width: stack.style.width,
              height: stack.style.height,
              minWidth: stack.style.minWidth,
              minHeight: stack.style.minHeight,
              maxWidth: stack.style.maxWidth,
              maxHeight: stack.style.maxHeight,
            }
          : null,
      };
    }
    for (const [property, value] of [
      ["width", `${size.width}px`],
      ["height", `${size.height}px`],
      ["minWidth", `${size.width}px`],
      ["minHeight", `${size.height}px`],
      ["maxWidth", `${size.width}px`],
      ["maxHeight", `${size.height}px`],
    ]) {
      browser.style[property] = value;
      if (stack?.style) {
        stack.style[property] = value;
      }
    }
    browser.style.flex = "none";
  }

  restoreViewport(browser) {
    const saved = browser?._brandAgentViewportRestore;
    if (!browser?.style || !saved) {
      return;
    }
    for (const [property, value] of Object.entries(saved.browser)) {
      browser.style[property] = value;
    }
    const stack = browser.parentElement;
    if (stack?.style && saved.stack) {
      for (const [property, value] of Object.entries(saved.stack)) {
        stack.style[property] = value;
      }
    }
    delete browser._brandAgentViewportRestore;
  }

  leaseBrowser(session, browser, viewport = DEFAULT_VIEWPORT, { skipOverrides = viewport === null } = {}) {
    if (!browser?.browsingContext || !("agentJobOwnerId" in browser.browsingContext)) {
      throw agentError("tab_unavailable", "The tab has no browser element or agent lease support");
    }
    try {
      browser.browsingContext.agentJobOwnerId = session.jobOwnerId;
    } catch {
      throw agentError("agent_lease_unavailable", "BrowsingContext agent leases are unavailable in this build");
    }
    browser._brandAgentKeepAlive = true;
    browser._brandAgentJobOwnerId = session.jobOwnerId;
    // Never overwrite human-shared tabs with agent viewport/UA/timezone/language/geo/mute overrides.
    if (skipOverrides || viewport === null) {
      return;
    }
    this.applyTabOverrides(session, browser);
    try {
      browser.mute?.();
      if (browser.audioMuted !== undefined) {
        browser.audioMuted = true;
      }
    } catch {}
    this.activateBackgroundBrowser(browser);
    this.applyViewport(browser, viewport);
  }

  activateBackgroundBrowser(browser) {
    try { browser.docShellIsActive = true; } catch {}
    try { browser.renderLayers = true; } catch {}
  }

  clearAgentTabLease(record) {
    this.detachTabListeners(record);
    const browser = record?.browser;
    if (!browser) {
      return;
    }
    try {
      browser.browsingContext.agentJobOwnerId = 0;
    } catch {}
    if (!record.sharedByUser && record.provenance !== "human_shared") {
      this.clearTabOverrides(browser);
    }
    browser._brandAgentKeepAlive = false;
    delete browser._brandAgentJobOwnerId;
    if (record.sharedByUser || record.provenance === "human_shared") {
      return;
    }
    try {
      browser.unmute?.();
      if (browser.audioMuted !== undefined) {
        browser.audioMuted = false;
      }
    } catch {}
    this.restoreViewport(browser);
  }

  async awaitNavigation(session, record, tracker, { timeoutMs = 30000 } = {}) {
    const browser = record.browser;
    for (const dialog of Array.from(session?.pendingDialogs?.values?.() ?? [])) {
      if (dialog.tabId === record.id && !dialog.resolved) {
        return {
          ...tracker.buildResult({
            fallbackUrl: browser?.currentURI?.spec ?? record.url ?? "",
            fallbackTitle: browser?.contentTitle ?? record.tab?.label ?? "",
          }),
          outcome: "dialog_opened",
          dialog: summarizeDialog(dialog),
        };
      }
    }
    if (tracker.waitUntil === "none" || typeof browser?.addProgressListener !== "function") {
      return tracker.buildResult({
        fallbackUrl: browser?.currentURI?.spec ?? record.url ?? "",
        fallbackTitle: browser?.contentTitle ?? record.tab?.label ?? "",
      });
    }
    const timeout = Math.max(1, Math.min(120000, Number(timeoutMs) || 30000));
    return new Promise((resolve, reject) => {
      let settled = false;
      let timeoutTimer = null;
      let idleTimer = null;
      const cleanup = () => {
        if (timeoutTimer != null) {
          this._clearTimer(timeoutTimer);
        }
        if (idleTimer != null) {
          this._clearTimer(idleTimer);
        }
        unsubTracker();
        unsubNetwork();
        record.dialogWaiters?.delete?.(onDialog);
        record.promptBlockedWaiters?.delete?.(onPromptBlocked);
        record.activeObservers?.delete?.(onCancel);
        if (record.activeNavigation === tracker) {
          record.activeNavigation = null;
        }
      };
      const finish = result => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        resolve(result);
      };
      const check = () => {
        if (settled) {
          return;
        }
        if (idleTimer != null) {
          this._clearTimer(idleTimer);
          idleTimer = null;
        }
        const now = this._now();
        if (tracker.waitUntil === "networkidle" && record.network?.pruneStaleInFlight?.(now)) {
          // Pruning synchronously notified the network listener and re-ran check.
          return;
        }
        if (tracker.isMilestoneReached(record.network, now, NETWORK_IDLE_DEFAULT_MS)) {
          finish(tracker.buildResult({
            fallbackUrl: browser?.currentURI?.spec ?? record.url ?? "",
            fallbackTitle: browser?.contentTitle ?? record.tab?.label ?? "",
          }));
          return;
        }
        if (tracker.waitUntil === "networkidle" && tracker.loaded && record.network) {
          const waitMore = record.network.inFlightCount === 0
            ? Math.max(1, NETWORK_IDLE_DEFAULT_MS - record.network.idleDurationMs(now))
            : NETWORK_PENDING_POLL_MS;
          idleTimer = this._setTimer(check, waitMore);
        }
      };
      const signalResult = (outcome, payloadKey, payload) => {
        let fallbackUrl = browser?.currentURI?.spec ?? record.url ?? "";
        if (outcome === "prompt_blocked") {
          const challengeUrl = payload?.type === "http_auth" &&
            (record.pendingAuthChallenge?.url || record.pendingAuthPrompt?.url);
          const target = tracker.targetUrl;
          const stale = fallbackUrl === "about:blank" || (!tracker.committed && fallbackUrl !== target);
          fallbackUrl = payload?.url || challengeUrl || (stale && target) || fallbackUrl;
        }
        return {
          ...tracker.buildResult({
            fallbackUrl,
            fallbackTitle: outcome === "prompt_blocked" && !tracker.committed
              ? "" : browser?.contentTitle ?? record.tab?.label ?? "",
          }),
          outcome,
          [payloadKey]: payload,
        };
      };
      const onDialog = dialog => finish(signalResult("dialog_opened", "dialog", dialog));
      const onPromptBlocked = prompt => finish(signalResult("prompt_blocked", "prompt", prompt));
      const onCancel = reason => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(agentError("lease_revoked", `Navigation cancelled: ${reason || "tab_closed"}`));
      };
      record.dialogWaiters?.add?.(onDialog);
      record.promptBlockedWaiters?.add?.(onPromptBlocked);
      record.activeObservers?.add?.(onCancel);
      const unsubTracker = tracker.onUpdate(check);
      const unsubNetwork = record.network?.onActivityChange?.(check) ?? (() => {});
      timeoutTimer = this._setTimer(() => {
        if (tracker.waitUntil === "networkidle") {
          check();
        }
        finish(tracker.buildResult({
          fallbackUrl: browser?.currentURI?.spec ?? record.url ?? "",
          fallbackTitle: browser?.contentTitle ?? record.tab?.label ?? "",
          timedOut: true,
        }));
      }, timeout);
      check();
    });
  }

  async openTab(session, { tab_id, url, viewport, block_media = false, wait_until = "load", timeout_ms = 30000 } = {}) {
    if (tab_id !== undefined && this.registry.tabsById.has(tab_id)) {
      throw agentError("invalid_params", "Tab ID is already registered", {
        agentData: { reason: "tab_id_collision" },
      });
    }
    const brand = this.catalog?.getCachedBrand?.(session.brandUuid);
    if (!brand?.agentAllowed || this.catalog?.isDeletionPendingCached?.(session.brandUuid)) {
      throw agentError("brand_not_found", "The session profile no longer exists");
    }
    this._verifyRouteReady(brand);
    this._validateNavigation(session, url);
    const window = this._browserWindow();
    if (!window?.gBrowser) {
      throw agentError("window_unavailable", "No browser window can host an agent tab");
    }
    const size = normalizeViewport(viewport ?? session.overrides?.viewport ?? DEFAULT_VIEWPORT);
    const principal = Services?.scriptSecurityManager?.createNullPrincipal?.({
      userContextId: session.userContextId,
    });
    let tab;
    this._openingManagedTab = true;
    try {
      tab = window.gBrowser.addTab("about:blank", {
        userContextId: session.userContextId,
        agentJobOwnerId: session.jobOwnerId,
        inBackground: true,
        skipAnimation: true,
        triggeringPrincipal: principal,
      });
    } finally {
      this._openingManagedTab = false;
    }
    let record;
    let waitPromise;
    let navResult;
    try {
      if (this.registry.requireSession(session.id) !== session) {
        throw agentError("lease_revoked", "The session changed while opening a tab");
      }
      markAgentTabAttributes(tab, { owned: true, ephemeral: true });
      const browser = tab.linkedBrowser;
      record = this.createTabRecord(session, {
        id: tab_id,
        tab,
        browser,
        window,
        viewport: size,
        blockMedia: block_media,
        url,
      });
      const tracker = new TabNavigationTracker({
        requestedUrl: url,
        action: "open",
        waitUntil: url === "about:blank" ? "none" : wait_until,
      });
      record.activeNavigation = tracker;
      this.leaseBrowser(session, browser, size);
      if (block_media) {
        this.policyEnforcer.publishContentPolicies();
      }
      waitPromise = this.awaitNavigation(session, record, tracker, { timeoutMs: timeout_ms });
      if (url !== "about:blank") {
        browser.loadURI(Services.io.newURI(url), { triggeringPrincipal: principal });
      }
      this._notifyStatus();
      navResult = await waitPromise;
      rememberBlockedPromptUrl(record, navResult);
    } catch (error) {
      waitPromise?.catch?.(() => {});
      if (!record) {
        this.safeCloseAgentTab(tab);
      } else if (!this.registry.isTerminalSession(session)) {
        // Terminal sessions already own cleanup, including the keep_tabs decision.
        this.discardOpenedTab(session, record);
      }
      throw error;
    }
    if (navResult.outcome === "blocked" && navResult.blocked) {
      navResult.blocked_reason = navResult.blocked.reason ?? "origin_not_allowed";
      navResult.blocked_stage = navResult.blocked.stage ?? "redirect";
      if (navResult.blocked.url) {
        navResult.url = navResult.blocked.url;
      }
    }
    return {
      ...this.registry.serializeTab(record),
      ...navResult,
    };
  }

  discardOpenedTab(session, record) {
    if (session.tabs.get(record.id) !== record) {
      return;
    }
    this.cancelDialogsForTab(session, record);
    if (Array.isArray(session.blockedPrompts)) {
      session.blockedPrompts = session.blockedPrompts.filter(p => p.tab_id !== record.id);
    }
    this.removeSessionTab(session, record);
    this.clearAgentTabLease(record);
    this.safeCloseAgentTab(record.tab);
    this.registry.wakeTabClaimWaiters(record.id, true);
    this._notifyStatus();
  }

  listTabs(sessionId, { include_pool = false } = {}) {
    const session = this.registry.requireSession(sessionId);
    const tabs = Array.from(session.tabs.values(), record =>
      this.registry.serializeTab(record, { redactHumanOwned: true }),
    );
    if (include_pool) {
      for (const record of this.registry.poolTabs.values()) {
        if (record.brandUuid === session.brandUuid && !record.tab?.closing && record.browser?.isConnected !== false) {
          tabs.push(this.registry.serializeTab(record, { redactHumanOwned: true }));
        }
      }
    }
    return { tabs };
  }

  async releaseTab(session, record, drain = null, { to = "human" } = {}) {
    const dest = to === "brand" ? "brand" : "human";
    this.cancelActiveHandoff(record);
    record.cancelFetch?.();
    this.cancelDialogsForTab(session, record);
    if (record.beforeUnloadOverrideTimer != null) {
      this._clearTimer(record.beforeUnloadOverrideTimer);
      record.beforeUnloadOverrideTimer = null;
    }
    record.beforeUnloadOverride = null;
    record.pendingAuthChallenge = null;
    record.suspendedAction = null;
    // Keep record in registry until clearAgentTabLease finishes so browsingContext lookups remain consistent during drain.
    this.removeSessionTab(session, record, { keepInRegistry: true });
    if (dest === "human") {
      this.registry.sharedTabs.delete(record.tab);
    }
    const release = (async () => {
      await drain?.catch?.(() => {});
      await record.actionQueue?.drain?.().catch(() => {});
      await this.releaseTabInput(session, record).catch(() => {});
      if (dest === "brand") {
        record.ownerSessionId = null;
        record.sessionId = null;
        record.jobOwnerId = 0;
        record.leaseEpoch = 0;
        record.state = "pool";
        try {
          if (record.browser?.browsingContext) {
            record.browser.browsingContext.agentJobOwnerId = 0;
          }
          delete record.browser._brandAgentJobOwnerId;
        } catch {}
        this.clearTabOverrides(record.browser);
        this.registry.poolTabs.set(record.id, record);
        this.registry.wakeTabClaimWaiters(record.id, true);
      } else {
        this.clearAgentTabLease(record);
        this.registry.unregisterTab(session, record);
        markAgentTabAttributes(record.tab, { owned: false, ephemeral: false });
        this.registry.wakeTabClaimWaiters(record.id, true);
      }
      this._notifyStatus();
    })();
    session.tabReleases?.add?.(release);
    if (record.tab) {
      this.registry.releasingTabs.set(record.tab, release);
    }
    try {
      await release;
    } finally {
      if (record.tab) {
        this.registry.releasingTabs.delete(record.tab);
      }
      session.tabReleases?.delete?.(release);
    }
    return { ok: true, released: true, released_to: dest };
  }

  async toggleTabAgentShare(tab) {
    if (this.registry.releasingTabs.has(tab)) {
      await this.registry.releasingTabs.get(tab).catch(() => {});
      return { shared: false, state: null };
    }
    const owner = this.registry.getSessionByJobOwnerId(tabJobOwnerId(tab));
    const record = owner && Array.from(owner.tabs.values()).find(item => item.tab === tab);
    if (record) {
      await this.releaseTab(owner, record);
      return { shared: false, state: null };
    }
    if (this.registry.sharedTabs.delete(tab)) {
      this._notifyStatus();
      return { shared: false, state: null };
    }
    if (!this.registry.isShareableTab(tab)) {
      throw agentError("tab_unavailable", "Sharing requires a live non-private Profile tab");
    }
    const brand = this.catalog?.getCachedBrandByContextId?.(tabUserContextId(tab));
    if (!brand || brand.archived || brand.deletionState || tabJobOwnerId(tab)) {
      throw agentError("tab_unavailable", "This tab cannot be shared");
    }
    if (brand.agentAllowed !== true || this.catalog?.isDeletionPendingCached?.(brand.uuid)) {
      throw agentError("agent_not_allowed", "This Profile does not allow agent sharing");
    }
    const session = this.registry.sessionsForBrand(brand.uuid).find(candidate => this.registry.isLeaseCurrent(candidate.jobOwnerId));
    if (session) {
      this.attachSharedTab(session, tab);
      this.policyEnforcer.publishContentPolicies();
    }
    this.registry.sharedTabs.set(tab, brand.userContextId);
    this._notifyStatus();
    return { shared: true, state: this.registry.getTabAgentState(tab) };
  }

  attachSharedTab(session, tab) {
    const browser = tab.linkedBrowser;
    this._verifyRouteReady(this.catalog?.getCachedBrand?.(session.brandUuid));
    const url = browser.currentURI?.spec;
    const rect = browser.getBoundingClientRect?.();
    const viewport = rect?.width > 0 && rect.height > 0 ? normalizeViewport(rect) : DEFAULT_VIEWPORT;
    const origin = extractUrlOrigin(url) || null;
    this.leaseBrowser(session, browser, null);
    return this.createTabRecord(session, {
      tab,
      browser,
      window: tabWindow(tab),
      viewport,
      url,
      sharedByUser: true,
      sharedOrigin: origin,
      sharedContextId: browser.browsingContext.id,
    });
  }

  async closeTab(session, tabId) {
    const record = this.registry.getTabRecord(session, tabId);
    if (record.sharedByUser) {
      const released = await this.releaseTab(session, record);
      return { ok: true, closed_tabs: 0, ...released };
    }
    this.cancelActiveHandoff(record);
    record.cancelFetch?.();
    if (record.beforeUnloadOverrideTimer != null) {
      this._clearTimer(record.beforeUnloadOverrideTimer);
      record.beforeUnloadOverrideTimer = null;
    }
    record.beforeUnloadOverride = null;
    record.pendingAuthChallenge = null;
    record.suspendedAction = null;
    this.cancelDialogsForTab(session, record);
    await this.releaseTabInput(session, record).catch(() => {});
    this.cancelDialogsForTab(session, record);
    this.registry.getTabRecord(session, tabId);
    if (Array.isArray(session.blockedPrompts)) {
      session.blockedPrompts = session.blockedPrompts.filter(p => p.tab_id !== record.id);
    }
    this.removeSessionTab(session, record);
    this.clearAgentTabLease(record);
    this.safeCloseAgentTab(record.tab);
    this.registry.wakeTabClaimWaiters(record.id, true);
    const closedTabs = !record.tab?.isConnected ? 1 : 0;
    session.events?.emit?.("tab_closed", {
      tab_id: record.id,
      opener_tab_id: record.openerTabId ?? null,
      url: record.browser?.currentURI?.spec ?? record.url ?? "",
    });
    this._notifyStatus();
    return { ok: true, closed_tabs: closedTabs };
  }

  async claimTab({ session_id, tab_id, if_busy = "error", wait_timeout_s = 30 } = {}) {
    const session = this.registry.requireSession(session_id);
    const id = String(tab_id ?? "");
    const waitMs = clampInt(wait_timeout_s, 30, 1, 300) * 1000;
    const deadline = this._now() + waitMs;
    for (;;) {
      if (!this.registry.isLeaseCurrent(session.jobOwnerId)) {
        throw agentError("lease_revoked", "Claiming session is no longer active");
      }
      const record = this.registry.getTabById(id);
      if (!record || record.tab?.closing || record.browser?.isConnected === false) {
        throw agentError("tab_not_found", `Unknown agent tab: ${id}`);
      }
      if (record.tab && this.registry.releasingTabs.has(record.tab)) {
        await this.registry.releasingTabs.get(record.tab).catch(() => {});
        continue;
      }
      if (record.brandUuid !== session.brandUuid) {
        throw agentError("tab_not_owned", "Tab belongs to a different brand profile");
      }
      if (record.ownerSessionId === session.id) {
        return { ok: true, tab_id: record.id, lease_epoch: record.leaseEpoch };
      }
      if (!record.ownerSessionId || record.state === "pool") {
        this.registry.poolTabs.delete(record.id);
        this._adoptRecordAtomically(session, record);
        return { ok: true, tab_id: record.id, lease_epoch: record.leaseEpoch };
      }
      const currentOwner = this.registry.getSession(record.ownerSessionId);
      if (!currentOwner || ["stopped", "taken-over"].includes(currentOwner.status)) {
        record.ownerSessionId = null;
        record.state = "pool";
        continue;
      }
      if (if_busy === "wait") {
        const remaining = deadline - this._now();
        if (remaining <= 0) {
          throw agentError("timeout", `Timed out waiting to claim tab ${id}`, { tab_id: id });
        }
        try {
          await this.registry.tabClaimWaiters.wait(id, { timeoutMs: remaining });
        } catch (error) {
          if (error?.agentCode === "timeout") {
            throw agentError("timeout", `Timed out waiting to claim tab ${id}`, { tab_id: id });
          }
          throw error;
        }
        continue;
      }
      if (if_busy === "takeover") {
        this.cancelActiveHandoff(record);
        record.cancelFetch?.();
        this.cancelTabObservers(record, "tab_taken_over");
        this.cancelDialogsForTab(currentOwner, record);
        if (record.beforeUnloadOverrideTimer != null) {
          this._clearTimer(record.beforeUnloadOverrideTimer);
          record.beforeUnloadOverrideTimer = null;
        }
        record.beforeUnloadOverride = null;
        record.pendingAuthChallenge = null;
        record.suspendedAction = null;
        currentOwner.tabs.delete(record.id);
        const drainPromise = record.actionQueue?.drain?.() ?? Promise.resolve();
        this._adoptRecordAtomically(session, record);
        const claimedEpoch = record.leaseEpoch;
        currentOwner.events?.emit?.("tab_taken_over", {
          tab_id: record.id,
          by_session_id: session.id,
          by_client: session.clientName || session.clientId || session.id,
        });
        await drainPromise.catch(() => {});
        await this.releaseTabInput(session, record).catch(() => {});
        if (record.ownerSessionId !== session.id || !this.registry.isLeaseCurrent(session.jobOwnerId, claimedEpoch, record.id)) {
          throw agentError("lease_revoked", `Tab ${id} lease changed while completing takeover`, { tab_id: id });
        }
        return { ok: true, tab_id: record.id, lease_epoch: claimedEpoch };
      }
      throw agentError("tab_busy", `Tab ${id} is currently owned by another session`, {
        tab_id: id,
      });
    }
  }

  _adoptRecordAtomically(session, record) {
    if (record.sharedOrigin && !isOriginAllowed(record.sharedOrigin, session.allowedOrigins ?? [])) {
      record.sharedOrigin = null;
    }
    record.ownerSessionId = session.id;
    record.sessionId = session.id;
    record.jobOwnerId = session.jobOwnerId;
    record.state = "active";
    record.ownership = "agent";
    record.phase = "active";
    record.captureEpoch = numberOrZero(record.captureEpoch) + 1;
    record.tab?.removeAttribute?.(AGENT_HANDOFF_ATTR);
    session.tabs.set(record.id, record);
    this.registry.tabsById.set(record.id, record);
    if (record.tab) {
      this.registry.tabByElement.set(record.tab, record);
    }
    this.registry.bumpLeaseEpoch(session, record);
    this.leaseBrowser(session, record.browser, record.sharedByUser ? null : record.viewport);
    this.attachTabListeners(record);
    if (!record.sharedByUser) {
      markAgentTabAttributes(record.tab, { owned: true, ephemeral: true });
    }
    this.policyEnforcer.publishContentPolicies();
    this._notifyStatus();
  }

  safeCloseAgentTab(tab) {
    const win = tabWindow(tab);
    const gBrowser = win?.gBrowser;
    if (!gBrowser || !tab?.isConnected || tab.closing) {
      return;
    }
    try {
      const liveTabs = Array.from(gBrowser.tabs ?? []).filter(item => item && !item.closing && item.isConnected);
      if (liveTabs.length <= 1 && liveTabs[0] === tab) {
        const principal = Services?.scriptSecurityManager?.createNullPrincipal?.({ userContextId: 0 });
        gBrowser.addTab("about:blank", {
          userContextId: 0,
          inBackground: true,
          skipAnimation: true,
          triggeringPrincipal: principal,
        });
      }
      gBrowser.removeTab(tab, {
        skipPermitUnload: true,
        skipSessionStore: true,
        animate: false,
        closeWindowWithLastTab: false,
      });
    } catch (error) {
      console.error?.("BrandAgentTabController: unable to close agent tab", error);
    }
  }

  registerOpenedPopupTab(tab, { openWindowInfo = null } = {}) {
    if (this._openingManagedTab) {
      return null;
    }
    const browser = tab?.linkedBrowser;
    const browsingContext = browser?.browsingContext;
    if (!browser || !browsingContext) {
      return null;
    }
    const opener = openerFromOpenWindowInfo(openWindowInfo) ??
      browsingContext.opener ??
      browsingContext.crossGroupOpener ??
      null;
    const owner = tabJobOwnerId(tab) || numberOrZero(opener?.top?.agentJobOwnerId ?? opener?.agentJobOwnerId);
    if (!owner) {
      return null;
    }
    const session = this.registry.getSessionByJobOwnerId(owner);
    const existing = this.registry.tabByElement.get(tab) ??
      (session && Array.from(session.tabs.values()).find(record => record.tab === tab));
    if (existing) {
      return existing;
    }
    const openerTop = opener?.top ?? opener;
    const openerContextId = numberOrZero(openerTop?.id);
    const openerRecord = session && openerContextId
      ? Array.from(session.tabs.values()).find(record => numberOrZero(record.browser?.browsingContext?.id) === openerContextId)
      : null;
    markAgentTabAttributes(tab, { owned: true, ephemeral: true });
    try {
      if (!session || !this.registry.isLeaseCurrent(owner) || numberOrZero(session.userContextId) !== tabUserContextId(tab)) {
        throw agentError("lease_revoked", "Popup does not belong to the current container lease");
      }
      if (openerRecord?.state === "handoff") {
        markAgentTabAttributes(tab, { owned: false, ephemeral: false });
        return null;
      }
      this._validateNavigation(session, browser.currentURI?.spec ?? "about:blank");
      this._verifyRouteReady(this.catalog?.getCachedBrand?.(session.brandUuid));
      this.leaseBrowser(session, browser, session.overrides?.viewport ?? DEFAULT_VIEWPORT);
    } catch (error) {
      try {
        browser.stop?.();
      } catch {}
      Promise.resolve().then(() => this.safeCloseAgentTab(tab));
      console.error?.("BrandAgentTabController: blocked popup", error);
      return null;
    }
    const url = browser.currentURI?.spec ?? "about:blank";
    const record = this.createTabRecord(session, {
      tab,
      browser,
      window: tabWindow(tab),
      viewport: { ...(session.overrides?.viewport ?? DEFAULT_VIEWPORT) },
      url,
      openerTabId: openerRecord?.id ?? null,
      popup: true,
    });
    session.events?.emit?.("tab_opened", {
      tab_id: record.id,
      opener_tab_id: record.openerTabId,
      url,
    });
    this._notifyStatus();
    return record;
  }

  noteTabClosed(tab) {
    this.registry.sharedTabs.delete(tab);
    const record = this.registry.tabByElement.get(tab);
    if (!record) {
      return false;
    }
    this.registry.tabByElement.delete(tab);
    this.registry.tabsById.delete(record.id);
    this.registry.poolTabs.delete(record.id);
    this.detachTabListeners(record);
    this.cancelTabObservers(record, "tab_closed");
    this.cancelActiveHandoff(record);
    const session = record.ownerSessionId ? this.registry.getSession(record.ownerSessionId) : null;
    if (session) {
      session.tabs.delete(record.id);
      this.cancelDialogsForTab(session, record);
      session.events?.emit?.("tab_closed", {
        tab_id: record.id,
        opener_tab_id: record.openerTabId ?? null,
        url: record.browser?.currentURI?.spec ?? record.url ?? "",
      });
    }
    if (record.sharedByUser || record.blockMedia) {
      this.policyEnforcer.publishContentPolicies();
    }
    this.registry.wakeTabClaimWaiters(record.id, true);
    this._notifyStatus();
    return true;
  }
}
