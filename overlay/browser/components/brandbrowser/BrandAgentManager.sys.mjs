import {
  setTimeout,
  clearTimeout,
} from "resource://gre/modules/Timer.sys.mjs";
import { BrandCatalog } from "resource:///modules/brandbrowser/BrandCatalog.sys.mjs";
import { MIN_USER_CONTEXT_ID } from "resource:///modules/brandbrowser/core/BrandSchema.mjs";
import { FileUtils } from "resource://gre/modules/FileUtils.sys.mjs";
import { BrandAgentFileBroker } from "resource:///modules/brandbrowser/BrandAgentFileBroker.sys.mjs";
import { BrandTunnelManager } from "resource:///modules/brandbrowser/BrandTunnelManager.sys.mjs";
import {
  ensureBrandRoots,
  resolveBrandUploadRoot,
} from "resource:///modules/brandbrowser/BrandFileGuard.sys.mjs";
import {
  AGENT_EPHEMERAL_ATTR,
  AGENT_OWNED_ATTR,
  AdvisoryBrandLockManager,
  DEFAULT_MAX_SESSIONS_PER_BRAND,
  DEFAULT_ORPHAN_GRACE_S,
  DEFAULT_TAKEOVER_IDLE_S,
  MAX_GLOBAL_SESSIONS,
  MAX_SESSIONS_PER_BRAND_CAP,
  MAX_SESSION_TTL_MS,
  SessionEventRing,
  TabActionQueue,
  clampInt,
  computeSessionTimings,
  normalizeKeepTabs,
  renewSessionExpiry,
  selectTakeoverCandidate,
  summarizeHolder,
} from "resource:///modules/brandbrowser/core/BrandAgentLifecycle.mjs";
import {
  DOCUMENT_WAIT_STATES,
  isControlLaneMethod,
  isObserverLaneMethod,
  isOriginAllowed,
  normalizeAllowedOrigins,
  validateRpcParams,
} from "resource:///modules/brandbrowser/core/BrandAgentProtocol.mjs";

const ACTOR_NAME = "BrandAgent";
const DEFAULT_VIEWPORT = Object.freeze({ width: 1280, height: 800 });
const RELEASE_INPUT_TIMEOUT_MS = 500;
const MAX_DIRECT_UPLOAD_BYTES = 64 * 1024 * 1024;
const MAX_STAGED_FILES = 64;
const MAX_STAGED_BYTES = 512 * 1024 * 1024;
const WAIT_POLL_MS = 100;

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  BrandWindowController: "resource:///modules/brandbrowser/BrandWindowController.sys.mjs",
  BrowserWindowTracker: "resource:///modules/BrowserWindowTracker.sys.mjs",
});

function numberOrZero(value) {
  const numeric = Number(value ?? 0);
  return Number.isFinite(numeric) ? numeric : 0;
}

function randomHexToken(bytes = 32) {
  const count = Math.max(1, Math.ceil(bytes / 16));
  let token = "";
  for (let index = 0; index < count; index++) {
    token += Services.uuid.generateUUID().toString().replace(/[{}-]/g, "");
  }
  return token.slice(0, bytes * 2);
}

function agentError(code, message, details = {}) {
  const error = new Error(message);
  error.agentCode = code;
  Object.assign(error, details);
  return error;
}

function constantTimeEqual(a, b) {
  const sa = String(a ?? "");
  const sb = String(b ?? "");
  let diff = sa.length ^ sb.length;
  const len = Math.max(sa.length, sb.length);
  for (let i = 0; i < len; i++) {
    diff |= (sa.charCodeAt(i) || 0) ^ (sb.charCodeAt(i) || 0);
  }
  return diff === 0 && sa.length > 0;
}

function markAgentTabAttributes(tab, { owned = true, ephemeral = true } = {}) {
  if (!tab?.setAttribute) {
    return;
  }
  if (owned) {
    tab.setAttribute(AGENT_OWNED_ATTR, "1");
  } else {
    tab.removeAttribute?.(AGENT_OWNED_ATTR);
  }
  if (ephemeral) {
    tab.setAttribute(AGENT_EPHEMERAL_ATTR, "1");
  } else {
    tab.removeAttribute?.(AGENT_EPHEMERAL_ATTR);
  }
}

function snakeBrandStatus(brand) {
  if (!brand) {
    return "missing";
  }
  if (brand.deletionState) {
    return "deleting";
  }
  return brand.archived ? "archived" : "active";
}

function base64EncodeBytes(bytes) {
  let binary = "";
  const chunk = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
  }
  return btoa(binary);
}

function normalizeViewport(viewport = {}) {
  const width = Number(viewport.width ?? DEFAULT_VIEWPORT.width);
  const height = Number(viewport.height ?? DEFAULT_VIEWPORT.height);
  return {
    width: Number.isFinite(width) ? Math.max(1, Math.min(16384, Math.round(width))) : DEFAULT_VIEWPORT.width,
    height: Number.isFinite(height) ? Math.max(1, Math.min(16384, Math.round(height))) : DEFAULT_VIEWPORT.height,
  };
}

function tabUserContextId(tab) {
  return numberOrZero(
    tab?.linkedBrowser?.browsingContext?.originAttributes?.userContextId ??
      tab?.userContextId ??
      tab?.getAttribute?.("usercontextid"),
  );
}

function originsForTab(session, record) {
  if (record?.sharedByUser && record.sharedOrigin && record.sharedContextId &&
      record.sharedContextId === record.browser.browsingContext?.id) {
    return [...session.allowedOrigins, record.sharedOrigin];
  }
  return session.allowedOrigins;
}

function tabJobOwnerId(tab) {
  return numberOrZero(
    tab?.linkedBrowser?._brandAgentJobOwnerId ??
      tab?.linkedBrowser?.browsingContext?.agentJobOwnerId,
  );
}

function sessionErrorSession() {
  throw agentError("session_not_found", "Unknown or expired agent session");
}

function summarizeDialog(dialog) {
  return {
    dialog_id: dialog.id,
    tab_id: dialog.tabId,
    type: dialog.type,
    message: dialog.message ?? "",
    default_value: dialog.defaultValue ?? "",
    url: dialog.url ?? "",
    created_at: dialog.createdAt,
  };
}

function intersectPolicyOrigins(brandOrigins, requestedOrigins) {
  const baseline = normalizeAllowedOrigins(brandOrigins);
  if (requestedOrigins === undefined) {
    return baseline;
  }
  const requested = normalizeAllowedOrigins(requestedOrigins);
  if (baseline.includes("*")) {
    return requested;
  }
  const denied = requested.filter((origin) => !baseline.includes(origin));
  if (denied.length) {
    throw agentError(
      "origin_not_allowed",
      `Requested origins exceed the profile policy: ${denied.join(", ")}`,
    );
  }
  return requested;
}

export const BrandAgentManager = {
  _initialized: false,
  _actorRegistered: false,
  _sessions: new Map(),
  _jobOwnerIds: new Map(),
  _tabsById: new Map(),
  _tabByElement: new WeakMap(),
  _poolTabs: new Map(),
  _brandLocks: new AdvisoryBrandLockManager({
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: id => clearTimeout(id),
  }),
  _brandSlotWaiters: new Map(),
  _tabClaimWaiters: new Map(),
  _openingManagedTab: false,
  _nextJobOwnerId: 0,
  _nextLeaseEpoch: 0,
  _unregisterStatusProvider: null,
  _attachedWindows: new WeakSet(),
  _sharedTabs: new WeakMap(),
  _releasingTabs: new WeakMap(),
  _observerRegistered: false,

  init() {
    if (this._initialized) {
      return Promise.resolve();
    }
    return (this._initPromise ??= this._init());
  },

  async _init() {
    await BrandCatalog.init();
    this._registerActor();
    this._registerNavigationPolicy();
    await BrandAgentFileBroker.init();
    BrandAgentFileBroker.setLeaseValidator((jobOwnerId, leaseEpoch) =>
      this.isLeaseCurrent(jobOwnerId, leaseEpoch),
    );
    this._unregisterStatusProvider = BrandCatalog.registerStatusProvider((uuid) =>
      this._statusForBrand(uuid),
    );
    this._unsubscribePolicy = BrandCatalog.subscribe(topic => {
      if (topic !== "brands") {
        return;
      }
      for (const session of this._sessions.values()) {
        const brand = BrandCatalog.getCachedBrand(session.brandUuid);
        if (!brand?.agentAllowed || brand.archived || BrandCatalog.isDeletionPendingCached(session.brandUuid) ||
            resolveBrandUploadRoot(session.brandUuid) !== session.uploadRoot ||
            (!brand.allowedOrigins.includes("*") && session.policyOrigins.some(origin => !brand.allowedOrigins.includes(origin)))) {
          this._stopSession(session, { reason: "policy-changed" }).catch(console.error);
        }
      }
      for (const record of Array.from(this._poolTabs.values())) {
        const brand = BrandCatalog.getCachedBrand(record.brandUuid);
        if (!brand?.agentAllowed || brand.archived || BrandCatalog.isDeletionPendingCached(record.brandUuid)) {
          this._poolTabs.delete(record.id);
          this._tabsById.delete(record.id);
          if (record.tab) {
            this._tabByElement.delete(record.tab);
          }
          this._clearAgentTabLease(record);
          this._safeCloseAgentTab(record.tab);
          this._wakeTabClaimWaiters(record.id);
        }
      }
    });
    if (!this._observerRegistered) {
      this._observerRegistered = true;
      Services.obs.addObserver(this, "domwindowopened");
      Services.obs.addObserver(this, "http-on-modify-request");
      Services.obs.addObserver(this, "brandbrowser-agent-prompt");
      Services.obs.addObserver(this, "brandbrowser-agent-webauthn");
      Services.obs.addObserver(this, "brandbrowser-agent-auth");
      Services.obs.addObserver(this, "brandbrowser-agent-blocked-action");
    }
    for (const window of Services.wm.getEnumerator("navigator:browser")) {
      this.attachWindow(window);
      this._sweepStrayAgentTabs(window);
    }
    this._initialized = true;
  },

  _safeCloseAgentTab(tab) {
    const win = tab?.ownerGlobal;
    const gBrowser = win?.gBrowser;
    if (!gBrowser || !tab?.isConnected || tab.closing) {
      return;
    }
    try {
      const liveTabs = Array.from(gBrowser.tabs ?? []).filter(t => t && !t.closing && t.isConnected);
      if (liveTabs.length <= 1 && liveTabs[0] === tab) {
        const principal = Services.scriptSecurityManager.createNullPrincipal({ userContextId: 0 });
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
    } catch (ex) {
      console.error("BrandAgentManager: unable to close agent tab", ex);
    }
  },

  _sweepStrayAgentTabs(window) {
    if (!window?.gBrowser?.tabs) {
      return;
    }
    for (const tab of Array.from(window.gBrowser.tabs)) {
      if (tab?.getAttribute?.(AGENT_EPHEMERAL_ATTR) !== "1") {
        continue;
      }
      if (this._tabByElement.has(tab)) {
        continue;
      }
      const owner = tabJobOwnerId(tab);
      if (owner && this.isLeaseCurrent(owner)) {
        continue;
      }
      this._safeCloseAgentTab(tab);
    }
  },

  _registerActor() {
    if (this._actorRegistered) {
      return;
    }
    try {
      ChromeUtils.registerWindowActor(ACTOR_NAME, {
        parent: {
          esModuleURI: "resource:///modules/brandbrowser/actors/BrandAgentParent.sys.mjs",
        },
        child: {
          esModuleURI: "resource:///modules/brandbrowser/actors/BrandAgentChild.sys.mjs",
          events: { DOMWindowCreated: { capture: true } },
        },
        allFrames: true,
        includeChrome: false,
        matches: ["<all_urls>", "about:blank"],
      });
      this._actorRegistered = true;
    } catch (ex) {
      if (!/already registered|NS_ERROR_NOT_AVAILABLE/u.test(String(ex?.message ?? ex))) {
        throw ex;
      }
      this._actorRegistered = true;
    }
  },

  attachWindow(window) {
    if (!window || this._attachedWindows.has(window)) {
      return;
    }
    this._attachedWindows.add(window);
    window.addEventListener("TabOpen", this, true);
    window.addEventListener("TabClose", this, true);
  },

  detachWindow(window) {
    if (!window || !this._attachedWindows.has(window)) {
      return;
    }
    this._attachedWindows.delete(window);
    window.removeEventListener("TabOpen", this, true);
    window.removeEventListener("TabClose", this, true);
  },

  handleEvent(event) {
    const tab = event.target;
    if (!tab?.linkedBrowser) {
      return;
    }
    if (event.type == "TabOpen") {
      this.registerOpenedPopupTab(tab);
    } else if (event.type == "TabClose") {
      this._noteTabClosed(tab);
    }
  },

  observe(subject, topic, data) {
    if (topic == "domwindowopened") {
      let window = subject;
      try {
        window = subject?.QueryInterface?.(Ci.nsIDOMWindow) ?? subject;
      } catch (ex) {}
      if (window?.gBrowser) {
        this.attachWindow(window);
        this._sweepStrayAgentTabs(window);
      } else if (window?.addEventListener) {
        window.addEventListener("load", () => {
          if (window.gBrowser) {
            this.attachWindow(window);
            this._sweepStrayAgentTabs(window);
          }
        }, { once: true });
      }
      return;
    }
    if (topic == "http-on-modify-request") {
      this._validateChannelNavigation(subject);
      return;
    }
    if (topic == "brandbrowser-agent-prompt") {
      const prompt = subject?.wrappedJSObject ?? subject;
      // PromptParent and PromptCollection emit a bare BrowsingContext here for
      // observers and then directly await handleIncomingPrompt/handleBeforeUnload.
      // Only queue from the observer when a caller passes a structured prompt bag.
      if (!prompt || ("top" in prompt && "agentJobOwnerId" in prompt && !prompt.browsingContext && !prompt.browser)) {
        return;
      }
      const dialog = this._queueIncomingDialog(prompt);
      if (dialog) {
        prompt.dialog_id = dialog.dialog_id;
        prompt.response = dialog.response;
        if (typeof prompt.resolve === "function") {
          dialog.response.then(result => prompt.resolve(result)).catch(console.error);
        }
      }
      return;
    }
    if (["brandbrowser-agent-webauthn", "brandbrowser-agent-auth", "brandbrowser-agent-blocked-action"].includes(topic)) {
      this.noteBlockedAction({
        kind: topic.replace(/^brandbrowser-agent-/u, ""),
        subject,
        data,
      });
    }
  },

  QueryInterface: ChromeUtils.generateQI(["nsIObserver", "nsIContentPolicy", "nsIChannelEventSink"]),

  _registerNavigationPolicy() {
    const registrar = Components.manager.QueryInterface(Ci.nsIComponentRegistrar);
    const cid = Components.ID("{bde51554-4b37-43d4-b8e5-320014317ac3}");
    const contract = "@brandbrowser/agent-navigation-policy;1";
    const factory = { createInstance: iid => this.QueryInterface(iid) };
    registrar.registerFactory(cid, "Profile Agent Navigation Policy", contract, factory);
    const categories = ["content-policy", "net-channel-event-sinks"];
    for (const category of categories) {
      Services.catMan.addCategoryEntry(category, contract, contract, false, true);
    }
    this._unregisterNavigationPolicy = () => {
      for (const category of categories) {
        Services.catMan.deleteCategoryEntry(category, contract, false);
      }
      registrar.unregisterFactory(cid, factory);
    };
  },

  _mayLoadDocument(uri, info) {
    if (!info || ![Ci.nsIContentPolicy.TYPE_DOCUMENT, Ci.nsIContentPolicy.TYPE_SUBDOCUMENT]
        .includes(info.externalContentPolicyType)) {
      return true;
    }
    const context = info.targetBrowsingContext ?? info.frameBrowsingContext ?? info.browsingContext;
    const owner = context?.top?.agentJobOwnerId;
    if (!owner) {
      return true;
    }
    const session = this._jobOwnerIds.get(owner);
    if (!session || !this.isLeaseCurrent(owner)) {
      return false;
    }
    const record = [...session.tabs.values()].find(tab => tab.browser.browsingContext === context.top);
    return isOriginAllowed(uri?.spec, originsForTab(session, record));
  },

  shouldLoad(uri, info) {
    return this._mayLoadDocument(uri, info) ? Ci.nsIContentPolicy.ACCEPT : Ci.nsIContentPolicy.REJECT_REQUEST;
  },

  shouldProcess(uri, info) {
    return this.shouldLoad(uri, info);
  },

  asyncOnChannelRedirect(oldChannel, newChannel, flags, callback) {
    let result = Cr.NS_ERROR_ABORT;
    try {
      if (this._mayLoadDocument(newChannel.URI, oldChannel.loadInfo) &&
          this._mayLoadDocument(newChannel.URI, newChannel.loadInfo)) {
        result = Cr.NS_OK;
      } else {
        oldChannel.cancel(result);
      }
    } catch (ex) {
      result = Cr.NS_ERROR_ABORT;
      console.error("BrandAgentManager: redirect verification failed", ex);
    }
    callback.onRedirectVerifyCallback(result);
  },

  isWindowAuthorized(global) {
    const context = global?.browsingContext;
    const session = this._jobOwnerIds.get(context?.top?.agentJobOwnerId);
    if (!session || context.currentWindowGlobal !== global || !this.isLeaseCurrent(session.jobOwnerId)) {
      return false;
    }
    const principal = global.documentPrincipal;
    const url = global.documentURI?.spec;
    const record = [...session.tabs.values()].find(tab => tab.browser.browsingContext === context.top);
    const origins = originsForTab(session, record);
    return !!record &&
      !!principal && !principal.isSystemPrincipal && !principal.originAttributes.privateBrowsingId &&
      principal.originAttributes.userContextId === session.userContextId &&
      isOriginAllowed(url, origins) &&
      ((url === "about:blank" && principal.isNullPrincipal) ||
       isOriginAllowed(principal.originNoSuffix, origins));
  },

  _allocateJobOwnerId() {
    this._nextJobOwnerId += 1;
    if (!Number.isSafeInteger(this._nextJobOwnerId) || this._nextJobOwnerId < 1) {
      throw agentError("job_owner_exhausted", "No safe job owner identifiers remain");
    }
    return this._nextJobOwnerId;
  },

  _allocateLeaseEpoch() {
    this._nextLeaseEpoch += 1;
    if (!Number.isSafeInteger(this._nextLeaseEpoch) || this._nextLeaseEpoch < 1) {
      throw agentError("lease_epoch_exhausted", "No safe lease epochs remain");
    }
    return this._nextLeaseEpoch;
  },

  isLeaseCurrent(jobOwnerId, leaseEpoch = null) {
    const session = this._jobOwnerIds.get(numberOrZero(jobOwnerId));
    if (!session || session.expiresAt <= Date.now() || session.status == "stopped" || session.status == "taken-over") {
      return false;
    }
    return leaseEpoch == null || numberOrZero(leaseEpoch) === session.leaseEpoch;
  },

  sessionForToken(token) {
    const value = String(token ?? "");
    if (!value) {
      return null;
    }
    for (const session of this._sessions.values()) {
      if (constantTimeEqual(session.token, value) && this.isLeaseCurrent(session.jobOwnerId)) {
        return session;
      }
    }
    return null;
  },

  _touchSession(session) {
    if (!session || ["stopped", "taken-over"].includes(session.status)) {
      return;
    }
    const now = Date.now();
    renewSessionExpiry(session, { now });
    this._rescheduleSessionExpiry(session);
  },

  _rescheduleSessionExpiry(session) {
    clearTimeout(session.expiryTimer);
    const delay = Math.max(1, session.expiresAt - Date.now());
    session.expiryTimer = setTimeout(() => {
      this.expireSession(session.id).catch((ex) =>
        console.error("BrandAgentManager: session expiry failed", ex),
      );
    }, Math.min(delay, 0x7fffffff));
  },

  bindConnectionToSession(sessionId, connectionId, { sendEvent = null } = {}) {
    const session = this._sessions.get(String(sessionId ?? ""));
    if (!session || ["stopped", "taken-over"].includes(session.status)) {
      return false;
    }
    if (session.orphanTimer != null) {
      clearTimeout(session.orphanTimer);
      session.orphanTimer = null;
    }
    session.orphanDeadlineAt = null;
    session.connectionId = connectionId ?? null;
    session._unbindEventListener?.();
    session._unbindEventListener = typeof sendEvent === "function"
      ? session.events.addListener(sendEvent)
      : null;
    return true;
  },

  onConnectionClosed(connectionId) {
    if (!connectionId) {
      return;
    }
    for (const session of Array.from(this._sessions.values())) {
      if (session.connectionId !== connectionId || ["stopped", "taken-over"].includes(session.status)) {
        continue;
      }
      session._unbindEventListener?.();
      session._unbindEventListener = null;
      session.connectionId = null;
      const graceMs = Math.max(1000, (session.orphanGraceS ?? DEFAULT_ORPHAN_GRACE_S) * 1000);
      session.orphanDeadlineAt = Date.now() + graceMs;
      if (session.orphanTimer != null) {
        clearTimeout(session.orphanTimer);
      }
      session.orphanTimer = setTimeout(() => {
        session.orphanTimer = null;
        if (!session.connectionId && !["stopped", "taken-over"].includes(session.status)) {
          this._stopSession(session, { keepTabs: "handed_off", reason: "orphaned" }).catch(console.error);
        }
      }, Math.min(graceMs, 0x7fffffff));
      session.events.emit("connection_dropped", {
        session_id: session.id,
        orphan_deadline_at: session.orphanDeadlineAt,
      });
    }
  },

  _cancelTabObservers(record, reason = "tab_closed") {
    if (!record?.activeObservers) {
      return;
    }
    for (const cancel of Array.from(record.activeObservers)) {
      try {
        cancel(reason);
      } catch {}
    }
    record.activeObservers.clear();
  },

  _wakeBrandSlotWaiters(brandUuid) {
    const waiters = this._brandSlotWaiters.get(brandUuid);
    if (!waiters || !waiters.size) {
      return;
    }
    for (const wake of Array.from(waiters)) {
      waiters.delete(wake);
      wake();
    }
    if (!waiters.size) {
      this._brandSlotWaiters.delete(brandUuid);
    }
  },

  _waitForBrandSlot(brandUuid, deadline) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return Promise.resolve(false);
    }
    return new Promise(resolve => {
      if (!this._brandSlotWaiters.has(brandUuid)) {
        this._brandSlotWaiters.set(brandUuid, new Set());
      }
      const set = this._brandSlotWaiters.get(brandUuid);
      let settled = false;
      const done = woke => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        set.delete(onWake);
        if (!set.size) {
          this._brandSlotWaiters.delete(brandUuid);
        }
        resolve(woke);
      };
      const onWake = () => done(true);
      const timer = setTimeout(() => done(false), Math.min(remaining, 0x7fffffff));
      set.add(onWake);
    });
  },

  _wakeTabClaimWaiters(tabId) {
    const waiters = this._tabClaimWaiters.get(tabId);
    if (!waiters || !waiters.size) {
      return;
    }
    for (const wake of Array.from(waiters)) {
      waiters.delete(wake);
      wake();
    }
    if (!waiters.size) {
      this._tabClaimWaiters.delete(tabId);
    }
  },

  _waitForTabClaim(tabId, deadline) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return Promise.resolve(false);
    }
    return new Promise(resolve => {
      if (!this._tabClaimWaiters.has(tabId)) {
        this._tabClaimWaiters.set(tabId, new Set());
      }
      const set = this._tabClaimWaiters.get(tabId);
      let settled = false;
      const done = woke => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        set.delete(onWake);
        if (!set.size) {
          this._tabClaimWaiters.delete(tabId);
        }
        resolve(woke);
      };
      const onWake = () => done(true);
      const timer = setTimeout(() => done(false), Math.min(remaining, 0x7fffffff));
      set.add(onWake);
    });
  },

  isContextLeased(userContextId) {
    for (const session of this._sessions.values()) {
      if (
        session.userContextId === numberOrZero(userContextId) &&
        !["stopped", "taken-over"].includes(session.status)
      ) {
        return true;
      }
    }
    return false;
  },

  async dispatch(method, params = {}, meta = {}) {
    const validation = validateRpcParams(method, params);
    if (!validation.ok) {
      throw agentError("invalid_params", validation.errors.join("; "), { rpcCode: -32602 });
    }
    // Optional nulls from JSON clients use the same handler defaults as omitted fields.
    params = Object.fromEntries(Object.entries(params).filter(([, value]) => value != null));
    const controlLane = isControlLaneMethod(method) || meta.controlLane === true;
    const observerLane = isObserverLaneMethod(method);
    const mutate = (operation, { control = controlLane, captureTabDelta = false } = {}) =>
      this._withSessionMutation(params.session_id, control, operation, params.tab_id, { captureTabDelta });
    switch (method) {
      case "brands.list":
        return this.listAgentBrands();
      case "session.start":
        return this.startSession(params, meta);
      case "session.attach":
        return this.attachSession(params, meta);
      case "session.status":
        return this.sessionStatus(params.session_id);
      case "session.heartbeat":
        return this.heartbeatSession(params.session_id);
      case "session.renew":
        return this.renewSession(params.session_id, params);
      case "session.stop":
        return this.stopSession(params.session_id, params);
      case "session.force_stop":
        return this.forceStopSession(params, meta);
      case "events.poll":
        return this.pollEvents(params.session_id, params);
      case "brand.lock":
        return this.handleBrandLock(params);
      case "tab.open":
        return mutate(session =>
          this.openTab(session, params),
        );
      case "tab.list":
        return this.listTabs(params.session_id, params);
      case "tab.claim":
        return this.claimTab(params);
      case "tab.close":
        return mutate(session =>
          this.closeTab(session, params.tab_id),
        );
      case "tab.release":
        return mutate(session => {
          const record = this._tab(session, params.tab_id);
          const target = params.to ?? "human";
          return this._releaseTab(session, record, null, { to: target });
        }, { control: false });
      case "tab.navigate":
        return mutate(session =>
          this.navigateTab(session, params),
        { captureTabDelta: true });
      case "page.snapshot":
        return mutate(session =>
          this.capturePageSnapshot(session, params),
        );
      case "page.extract":
      case "page.fetch":
        return mutate(session =>
          this._readPage(session, method, params), { control: false });
      case "input.batch":
        params.deadline_ms = Math.min(params.deadline_ms ?? Infinity, Date.now() + (params.timeout_ms ?? 60000));
        return mutate(session =>
          this._inputBatch(session, params), { control: false, captureTabDelta: true });
      case "page.screenshot":
        return mutate(session =>
          this.capturePageScreenshot(session, params),
        );
      case "input.click":
      case "input.hover":
      case "input.drag":
      case "input.scroll":
      case "input.fill":
      case "input.insert_text":
      case "input.press_key":
      case "input.select_option":
        return mutate(session =>
          this.performInput(session, method.slice("input.".length), params),
        { captureTabDelta: true });
      case "file.stage":
        return mutate(session =>
          this.stageFile(session, params.path),
        );
      case "file.upload":
        return mutate(session =>
          this.uploadFiles(session, params),
        { captureTabDelta: true });
      case "page.wait_for": {
        const session = this._session(params.session_id);
        this._touchSession(session);
        if (!observerLane) {
          this._assertSessionMutable(session);
        }
        return this.waitFor(session, params);
      }
      case "dialog.handle":
        return this.handleDialog(params);
      case "handoff.request": {
        // Serialize entry into handoff. Waiting for the operator must happen
        // outside the queue that takeover itself drains.
        const { response } = await mutate(session => ({
          response: this.requestHumanHandoff(session, params),
        }), { control: false });
        return response;
      }
      default:
        throw agentError("method_not_found", `Unknown agent RPC method: ${method}`, { rpcCode: -32601 });
    }
  },

  handleRpc(method, params = {}, meta = {}) {
    return this.dispatch(method, params, meta);
  },

  _isShareableTab(tab) {
    const browser = tab?.linkedBrowser;
    const attrs = browser?.browsingContext?.originAttributes;
    return tab?.isConnected && !tab.closing && browser?.isConnected &&
      attrs?.userContextId >= MIN_USER_CONTEXT_ID && attrs.privateBrowsingId === 0;
  },

  _sharedTabsForBrand(userContextId, windows = Services.wm.getEnumerator("navigator:browser")) {
    const tabs = [];
    for (const window of windows) {
      for (const tab of window.gBrowser?.tabs ?? []) {
        if (this._sharedTabs.get(tab) === userContextId && this._isShareableTab(tab) && tabUserContextId(tab) === userContextId) {
          tabs.push(tab);
        }
      }
    }
    return tabs;
  },

  getTabAgentState(tab) {
    const record = this._tabByElement.get(tab);
    const session = record?.ownerSessionId
      ? this._sessions.get(record.ownerSessionId)
      : this._jobOwnerIds.get(tabJobOwnerId(tab));
    if (session && this.isLeaseCurrent(session.jobOwnerId) &&
        [...session.tabs.values()].some(item => item.tab === tab)) {
      if (record?.state === "handoff") {
        return "handoff";
      }
      return session.status;
    }
    return this._isShareableTab(tab) && this._sharedTabs.get(tab) === tabUserContextId(tab) ? "shared" : null;
  },

  getTabAgentHolder(tab) {
    const record = this._tabByElement.get(tab);
    const session = record?.ownerSessionId
      ? this._sessions.get(record.ownerSessionId)
      : this._jobOwnerIds.get(tabJobOwnerId(tab));
    if (session && this.isLeaseCurrent(session.jobOwnerId)) {
      return summarizeHolder(session);
    }
    return null;
  },

  _createTabRecord(session, {
    id = "tab-" + randomHexToken(6),
    tab,
    browser,
    window = tab?.ownerGlobal,
    viewport = DEFAULT_VIEWPORT,
    blockMedia = false,
    url = "about:blank",
    sharedByUser = false,
    sharedOrigin = null,
    sharedContextId = null,
    openerTabId = null,
    popup = false,
  }) {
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
      viewport,
      blockMedia,
      url,
      openedAt: Date.now(),
      snapshotGen: 0,
      sharedByUser,
      sharedOrigin,
      sharedContextId,
      openerTabId,
      popup,
      state: "active",
      actionQueue: new TabActionQueue(),
      activeObservers: new Set(),
    };
    session.tabs.set(id, record);
    this._tabsById.set(id, record);
    if (tab) {
      this._tabByElement.set(tab, record);
    }
    return record;
  },

  _attachSharedTab(session, tab) {
    const browser = tab.linkedBrowser;
    this._verifyRouteReady(BrandCatalog.getCachedBrand(session.brandUuid));
    const url = browser.currentURI?.spec;
    const rect = browser.getBoundingClientRect?.();
    const viewport = rect?.width > 0 && rect.height > 0 ? normalizeViewport(rect) : DEFAULT_VIEWPORT;
    const origin = /^https?:\/\//iu.test(url) ? new URL(url).origin : null;
    this._leaseBrowser(session, browser, null);
    return this._createTabRecord(session, {
      tab,
      browser,
      window: tab.ownerGlobal,
      viewport,
      url,
      sharedByUser: true,
      sharedOrigin: origin,
      sharedContextId: browser.browsingContext.id,
    });
  },

  _removeSessionTab(session, record, { keepInRegistry = false } = {}) {
    if (!session.tabs.delete(record.id)) {
      return;
    }
    this._cancelTabObservers(record, keepInRegistry ? "released" : "tab_closed");
    if (!keepInRegistry) {
      this._tabsById.delete(record.id);
      this._poolTabs.delete(record.id);
      if (record.tab) {
        this._tabByElement.delete(record.tab);
      }
    }
    if (record.sharedByUser || record.blockMedia) {
      this._publishContentPolicies();
    }
  },

  async toggleTabAgentShare(tab) {
    if (this._releasingTabs.has(tab)) {
      await this._releasingTabs.get(tab);
      return { shared: false, state: null };
    }
    const owner = this._jobOwnerIds.get(tabJobOwnerId(tab));
    const record = owner && [...owner.tabs.values()].find(item => item.tab === tab);
    if (record) {
      await this._releaseTab(owner, record, record.pendingAction);
      return { shared: false, state: null };
    }
    if (this._sharedTabs.delete(tab)) {
      BrandCatalog.notifyListeners("status");
      return { shared: false, state: null };
    }
    if (!this._isShareableTab(tab)) {
      throw agentError("tab_unavailable", "Sharing requires a live non-private Profile tab");
    }
    const brand = BrandCatalog.getCachedBrandByContextId(tabUserContextId(tab));
    if (!brand || brand.archived || brand.deletionState || tabJobOwnerId(tab)) {
      throw agentError("tab_unavailable", "This tab cannot be shared");
    }
    if (brand.agentAllowed !== true || BrandCatalog.isDeletionPendingCached(brand.uuid)) {
      throw agentError("agent_not_allowed", "This Profile does not allow agent sharing");
    }
    const session = this._sessionForBrand(brand.uuid);
    if (session && this.isLeaseCurrent(session.jobOwnerId)) {
      this._attachSharedTab(session, tab);
      this._publishContentPolicies();
    }
    this._sharedTabs.set(tab, brand.userContextId);
    BrandCatalog.notifyListeners("status");
    return { shared: true, state: this.getTabAgentState(tab) };
  },

  async _releaseTab(session, record, drain = null, { to = "human" } = {}) {
    const dest = to === "brand" ? "brand" : "human";
    record.cancelFetch?.();
    this._removeSessionTab(session, record, { keepInRegistry: dest === "brand" });
    if (dest === "human") {
      this._sharedTabs.delete(record.tab);
    }
    for (const dialog of Array.from(session.pendingDialogs.values())) {
      if (dialog.tabId === record.id) {
        this._resolveDialog(dialog, { accept: false, promptText: "" });
      }
    }
    const release = (async () => {
      await drain?.catch(() => {});
      await this._releaseTabInput(session, record).catch(console.error);
      if (dest === "brand") {
        record.ownerSessionId = null;
        record.sessionId = null;
        record.jobOwnerId = 0;
        record.state = "pool";
        try {
          if (record.browser?.browsingContext) {
            record.browser.browsingContext.agentJobOwnerId = 0;
          }
          delete record.browser._brandAgentJobOwnerId;
        } catch {}
        this._poolTabs.set(record.id, record);
        this._wakeTabClaimWaiters(record.id);
      } else {
        this._clearAgentTabLease(record);
        markAgentTabAttributes(record.tab, { owned: false, ephemeral: false });
        try {
          const win = record.tab?.ownerGlobal ?? record.window;
          lazy.BrandWindowController.forWindow(win)?.filterTab?.(record.tab);
        } catch {}
        this._wakeTabClaimWaiters(record.id);
      }
      BrandCatalog.notifyListeners("status");
    })();
    session.tabReleases.add(release);
    this._releasingTabs.set(record.tab, release);
    try {
      await release;
    } finally {
      this._releasingTabs.delete(record.tab);
      session.tabReleases.delete(release);
    }
    return { ok: true, released: true, released_to: dest };
  },

  _maxSessionsForBrand(brand) {
    let prefDefault = DEFAULT_MAX_SESSIONS_PER_BRAND;
    try {
      prefDefault = Services.prefs?.getIntPref?.(
        "stratacat.agent.maxSessionsPerBrand",
        DEFAULT_MAX_SESSIONS_PER_BRAND,
      ) ?? DEFAULT_MAX_SESSIONS_PER_BRAND;
    } catch {}
    return clampInt(brand?.agentMaxSessions ?? prefDefault, DEFAULT_MAX_SESSIONS_PER_BRAND, 1, MAX_SESSIONS_PER_BRAND_CAP);
  },

  _sessionsForBrand(uuid) {
    const list = [];
    for (const session of this._sessions.values()) {
      if (session.brandUuid == uuid && !["stopped", "taken-over"].includes(session.status)) {
        list.push(session);
      }
    }
    return list;
  },

  async listAgentBrands() {
    await BrandCatalog.init();
    const brands = await BrandCatalog.listBrands();
    return {
      brands: brands.map((brand) => {
        const sessions = this._sessionsForBrand(brand.uuid);
        const primary = sessions[0] ?? null;
        const holders = sessions.map(summarizeHolder);
        const shared = brand.agentAllowed ? this._sharedTabsForBrand(brand.userContextId) : [];
        return {
          shared_tab_count: shared.length,
          shared_tabs: shared.map(tab => ({
            url: tab.linkedBrowser.currentURI?.spec ?? "",
            title: tab.linkedBrowser.contentTitle ?? tab.label ?? "",
          })),
          uuid: brand.uuid,
          name: brand.name,
          slug: brand.slug ?? brand.uuid,
          accent: brand.accent ?? "",
          agent_allowed: brand.agentAllowed === true,
          allowed_origins: Array.isArray(brand.allowedOrigins) ? [...brand.allowedOrigins] : [],
          upload_root: resolveBrandUploadRoot(brand.uuid) ?? brand.uploadDir ?? "",
          active_session_id: primary?.id ?? null,
          active_sessions_count: sessions.length,
          max_sessions: this._maxSessionsForBrand(brand),
          holder: holders[0] ?? null,
          holders,
          status: snakeBrandStatus(brand),
        };
      }),
    };
  },

  _findBrand(selector) {
    const text = String(selector ?? "").trim();
    if (!text) {
      return null;
    }
    const brands = BrandCatalog.getCachedBrands();
    return brands.find((brand) =>
      brand.uuid == text ||
      brand.slug == text ||
      brand.name.toLowerCase() == text.toLowerCase(),
    ) ?? null;
  },

  async startSession({
    brand,
    allowed_origins,
    ttl_ms,
    ttl_s,
    orphan_grace_s = DEFAULT_ORPHAN_GRACE_S,
    client_name = "",
    client_id = "",
    purpose = "",
    if_busy = "error",
    wait_timeout_s = 30,
    force = false,
  }, meta = {}) {
    await BrandCatalog.init();
    if (meta.stillConnected && !meta.stillConnected()) {
      throw agentError("connection_closed", "The agent listener closed");
    }
    const record = this._findBrand(brand);
    if (!record) {
      throw agentError("brand_not_found", `Unknown profile: ${brand}`);
    }
    if (record.archived || record.deletionState || BrandCatalog.isDeletionPendingCached(record.uuid)) {
      throw agentError("brand_unavailable", "Archived or deleting profiles cannot start agent sessions");
    }
    if (record.agentAllowed !== true) {
      throw agentError("brand_agent_denied", `Profile ${record.name} does not allow agent automation`);
    }
    const allowedOrigins = intersectPolicyOrigins(record.allowedOrigins, allowed_origins);
    let uploadRoot = resolveBrandUploadRoot(record.uuid) ?? record.uploadDir ?? "";
    try {
      const roots = await ensureBrandRoots(record.uuid);
      if (roots?.uploadRoot) {
        uploadRoot = roots.uploadRoot;
      }
    } catch (ex) {
      console.error("BrandAgentManager: lazy ensureBrandRoots failed", ex);
    }

    const maxSessions = this._maxSessionsForBrand(record);
    const waitDeadline = Date.now() + clampInt(wait_timeout_s, 30, 1, 300) * 1000;

    for (;;) {
      if (meta.stillConnected && !meta.stillConnected()) {
        throw agentError("connection_closed", "The agent listener closed");
      }
      if (this._sessions.size >= MAX_GLOBAL_SESSIONS) {
        throw agentError("session_exists", `Global concurrent agent session cap (${MAX_GLOBAL_SESSIONS}) reached`, {
          agentData: { max_global_sessions: MAX_GLOBAL_SESSIONS, active_sessions: this._sessions.size },
        });
      }
      const existing = this._sessionsForBrand(record.uuid);
      if (existing.length < maxSessions) {
        break;
      }
      if (if_busy === "wait") {
        const woke = await this._waitForBrandSlot(record.uuid, waitDeadline);
        if (!woke && this._sessionsForBrand(record.uuid).length >= maxSessions) {
          throw agentError("timeout", `Timed out waiting for a session slot on ${record.name}`, {
            agentData: { holders: this._sessionsForBrand(record.uuid).map(summarizeHolder), max_sessions: maxSessions },
          });
        }
        continue;
      }
      if (if_busy === "takeover") {
        const victim = selectTakeoverCandidate(existing, {
          force: Boolean(force),
          takeoverIdleMs: DEFAULT_TAKEOVER_IDLE_S * 1000,
        });
        if (!victim) {
          throw agentError("session_exists", `All ${maxSessions} session slot(s) on ${record.name} are actively busy`, {
            agentData: {
              holders: existing.map(summarizeHolder),
              max_sessions: maxSessions,
            },
          });
        }
        victim.events?.emit("session_taken_over", {
          session_id: victim.id,
          by_client: String(client_name || meta.clientName || client_id || "another-client"),
        });
        await this._stopSession(victim, {
          keepTabs: "handed_off",
          reason: "session_taken_over",
          finalStatus: "taken-over",
        });
        continue;
      }
      throw agentError("session_exists", `Profile ${record.name} reached max concurrent sessions (${maxSessions})`, {
        agentData: {
          holders: existing.map(summarizeHolder),
          max_sessions: maxSessions,
        },
      });
    }

    const timings = computeSessionTimings({
      ttlMs: ttl_ms,
      ttlS: ttl_s,
      orphanGraceS: orphan_grace_s,
    });
    const id = "ba-" + randomHexToken(12);
    const jobOwnerId = this._allocateJobOwnerId();
    const leaseEpoch = this._allocateLeaseEpoch();
    const session = {
      id,
      token: randomHexToken(32),
      jobOwnerId,
      leaseEpoch,
      brandUuid: record.uuid,
      brandName: record.name,
      userContextId: record.userContextId,
      uploadRoot,
      allowedOrigins,
      policyOrigins: [...allowedOrigins],
      createdAt: timings.createdAt,
      lastActivityAt: timings.lastActivityAt,
      idleTtlMs: timings.idleTtlMs,
      expiresAt: timings.expiresAt,
      hardExpiresAt: timings.hardExpiresAt,
      orphanGraceS: timings.orphanGraceS,
      orphanDeadlineAt: null,
      orphanTimer: null,
      connectionId: meta.connectionId ?? null,
      peerPid: Number.isInteger(meta.peerPid) ? meta.peerPid : null,
      clientName: String(client_name || meta.clientName || ""),
      clientId: String(client_id ?? ""),
      purpose: String(purpose ?? ""),
      status: "active",
      paused: false,
      handoff: null,
      handoffWaiters: new Set(),
      tabs: new Map(),
      tabReleases: new Set(),
      stagedAssets: new Map(),
      pendingDialogs: new Map(),
      blockedPrompts: [],
      events: new SessionEventRing(),
      _unbindEventListener: null,
      sessionQueue: new TabActionQueue(),
      expiryTimer: null,
    };
    this._sessions.set(id, session);
    this._jobOwnerIds.set(jobOwnerId, session);
    this._rescheduleSessionExpiry(session);
    if (meta.connectionId || typeof meta.sendEvent === "function") {
      this.bindConnectionToSession(id, meta.connectionId, { sendEvent: meta.sendEvent });
    }
    try {
      for (const tab of this._sharedTabsForBrand(session.userContextId)) {
        if (!this._tabByElement.has(tab)) {
          this._attachSharedTab(session, tab);
        }
      }
    } catch (error) {
      await this._stopSession(session);
      throw error;
    }
    this._publishContentPolicies();
    BrandCatalog.notifyListeners("status");
    return {
      session_id: session.id,
      session_token: session.token,
      tabs: Array.from(session.tabs.values(), tab => this._summarizeTab(tab)),
      job_owner_id: session.jobOwnerId,
      brand_uuid: session.brandUuid,
      brand_name: session.brandName,
      user_context_id: session.userContextId,
      upload_root: session.uploadRoot,
      allowed_origins: [...session.allowedOrigins],
      expires_at: session.expiresAt,
      hard_expires_at: session.hardExpiresAt,
      orphan_grace_s: session.orphanGraceS,
      holder: summarizeHolder(session),
    };
  },

  attachSession({ session_id, session_token }, meta = {}) {
    const session = this._sessions.get(String(session_id ?? ""));
    if (!session || ["stopped", "taken-over"].includes(session.status)) {
      throw agentError("session_not_found", "Unknown or expired agent session");
    }
    if (!constantTimeEqual(session.token, session_token)) {
      throw agentError("invalid_session_token", "Invalid per-session token", { rpcCode: -32001 });
    }
    if (session.expiresAt <= Date.now()) {
      this.expireSession(session.id).catch(() => {});
      throw agentError("session_not_found", "Agent session has expired");
    }
    this.bindConnectionToSession(session.id, meta.connectionId ?? null, { sendEvent: meta.sendEvent });
    this._touchSession(session);
    return {
      ok: true,
      ...this.sessionStatus(session.id),
    };
  },

  heartbeatSession(sessionId) {
    const session = this._session(sessionId);
    const updated = renewSessionExpiry(session, { now: Date.now() });
    this._rescheduleSessionExpiry(session);
    this._publishContentPolicies();
    return {
      ok: true,
      session_id: session.id,
      expires_at: updated.expiresAt,
      hard_expires_at: updated.hardExpiresAt,
      last_activity_at: updated.lastActivityAt,
    };
  },

  renewSession(sessionId, { ttl_s = null, ttl_ms = null } = {}) {
    const session = this._session(sessionId);
    const updated = renewSessionExpiry(session, { now: Date.now(), ttlS: ttl_s, ttlMs: ttl_ms });
    this._rescheduleSessionExpiry(session);
    this._publishContentPolicies();
    return {
      ok: true,
      session_id: session.id,
      expires_at: updated.expiresAt,
      hard_expires_at: updated.hardExpiresAt,
      last_activity_at: updated.lastActivityAt,
    };
  },

  async forceStopSession({ target_session_id, keep_tabs = "none", reason = "force-stop" } = {}, meta = {}) {
    if (meta.authScope && meta.authScope !== "management") {
      throw agentError("unauthorized_scope", "session.force_stop requires management scope", { rpcCode: -32001 });
    }
    const session = this._sessions.get(String(target_session_id ?? ""));
    if (!session || ["stopped", "taken-over"].includes(session.status)) {
      throw agentError("session_not_found", "Unknown or already stopped session");
    }
    await this._stopSession(session, {
      keepTabs: normalizeKeepTabs(keep_tabs, "none"),
      reason: String(reason || "force-stop"),
    });
    return { ok: true, session_id: session.id };
  },

  pollEvents(sessionId, { since_seq = 0, limit = 50 } = {}) {
    const session = this._session(sessionId);
    this._touchSession(session);
    return session.events.poll({ sinceSeq: since_seq, limit });
  },

  handleBrandLock({ session_id, name, action = "acquire", ttl_s = 60, wait_timeout_s = 0 } = {}) {
    const session = this._session(session_id);
    this._touchSession(session);
    const lockName = String(name ?? "").trim();
    if (!lockName) {
      throw agentError("invalid_params", "lock name must be non-empty", { rpcCode: -32602 });
    }
    const holder = summarizeHolder(session);
    if (action === "release") {
      return this._brandLocks.release({ brandUuid: session.brandUuid, name: lockName, sessionId: session.id });
    }
    if (action === "renew") {
      return this._brandLocks.renew({ brandUuid: session.brandUuid, name: lockName, sessionId: session.id, ttlS: ttl_s });
    }
    return this._brandLocks.acquire({
      brandUuid: session.brandUuid,
      name: lockName,
      sessionId: session.id,
      holder,
      ttlS: ttl_s,
      waitTimeoutS: wait_timeout_s,
      isAlive: () => this.isLeaseCurrent(session.jobOwnerId),
    });
  },

  async claimTab({ session_id, tab_id, if_busy = "error", wait_timeout_s = 30 } = {}) {
    const session = this._session(session_id);
    this._assertSessionMutable(session);
    this._touchSession(session);
    const id = String(tab_id ?? "");
    const deadline = Date.now() + clampInt(wait_timeout_s, 30, 1, 300) * 1000;

    for (;;) {
      if (!this.isLeaseCurrent(session.jobOwnerId)) {
        throw agentError("lease_revoked", "Claiming session is no longer active");
      }
      this._assertSessionMutable(session);
      const record = this._tabsById.get(id);
      if (!record || record.tab?.closing || record.browser?.isConnected === false) {
        throw agentError("tab_not_found", `Unknown agent tab: ${id}`);
      }
      if (this._releasingTabs.has(record.tab)) {
        await this._releasingTabs.get(record.tab).catch(() => {});
        continue;
      }
      if (record.brandUuid !== session.brandUuid) {
        throw agentError("tab_not_owned", "Tab belongs to a different brand profile");
      }
      if (record.ownerSessionId === session.id) {
        return { ok: true, tab_id: record.id, lease_epoch: record.leaseEpoch };
      }
      if (!record.ownerSessionId || record.state === "pool") {
        if (record.sharedOrigin && !isOriginAllowed(record.sharedOrigin, session.allowedOrigins)) {
          record.sharedOrigin = null;
        }
        this._poolTabs.delete(record.id);
        record.ownerSessionId = session.id;
        record.sessionId = session.id;
        record.jobOwnerId = session.jobOwnerId;
        record.leaseEpoch = this._allocateLeaseEpoch();
        record.state = "active";
        session.tabs.set(record.id, record);
        this._leaseBrowser(session, record.browser, record.sharedByUser ? null : record.viewport);
        if (!record.sharedByUser) {
          markAgentTabAttributes(record.tab, { owned: true, ephemeral: true });
        }
        this._publishContentPolicies();
        BrandCatalog.notifyListeners("status");
        return { ok: true, tab_id: record.id, lease_epoch: record.leaseEpoch };
      }
      const currentOwner = this._sessions.get(record.ownerSessionId);
      if (!currentOwner || ["stopped", "taken-over"].includes(currentOwner.status)) {
        record.ownerSessionId = null;
        record.state = "pool";
        continue;
      }
      if (if_busy === "wait") {
        const woke = await this._waitForTabClaim(id, deadline);
        if (!woke) {
          throw agentError("timeout", `Timed out waiting to claim tab ${id}`, {
            agentData: { tab_id: id, holder: summarizeHolder(currentOwner) },
          });
        }
        continue;
      }
      if (if_busy === "takeover") {
        record.cancelFetch?.();
        this._cancelTabObservers(record, "tab_taken_over");
        for (const dialog of Array.from(currentOwner.pendingDialogs.values())) {
          if (dialog.tabId === record.id) {
            this._resolveDialog(dialog, { accept: false, promptText: "" });
          }
        }
        await record.actionQueue?.drain?.().catch(() => {});
        await this._releaseTabInput(currentOwner, record).catch(console.error);
        currentOwner.tabs.delete(record.id);
        currentOwner.events?.emit("tab_taken_over", {
          tab_id: record.id,
          by_session_id: session.id,
          by_client: session.clientName || session.clientId || session.id,
        });
        record.ownerSessionId = null;
        record.state = "pool";
        continue;
      }
      throw agentError("tab_busy", `Tab ${id} is currently owned by another session`, {
        agentData: { tab_id: id, holder: summarizeHolder(currentOwner) },
      });
    }
  },

  _publishContentPolicies() {
    // Content-process-only navigations cannot all be seen by the parent
    // channel observer. An unknown nonzero owner always fails closed.
    const policies = new Map();
    for (const session of this._sessions.values()) {
      if (this.isLeaseCurrent(session.jobOwnerId)) {
        policies.set(session.jobOwnerId, {
          origins: session.allowedOrigins,
          sharedOrigins: new Map(Array.from(session.tabs.values())
            .filter(record => record.sharedByUser && record.sharedOrigin && record.sharedContextId &&
              record.sharedContextId === record.browser.browsingContext?.id)
            .map(record => [record.sharedContextId, record.sharedOrigin])),
          expiresAt: session.expiresAt,
          blockMediaBrowsers: new Set(Array.from(session.tabs.values())
            .filter(record => record.blockMedia)
            .map(({ browser }) => browser.browsingContext?.browserId ?? browser.browsingContext?.id)
            .filter(Boolean)),
        });
      }
    }
    Services.ppmm.sharedData.set("BrandBrowser:AgentPolicies", policies);
    Services.ppmm.sharedData.flush();
  },

  _sessionForBrand(uuid) {
    for (const session of this._sessions.values()) {
      if (session.brandUuid == uuid && !["stopped", "taken-over"].includes(session.status)) {
        return session;
      }
    }
    return null;
  },

  _session(sessionId) {
    const session = this._sessions.get(String(sessionId ?? ""));
    if (!session || ["stopped", "taken-over"].includes(session.status)) {
      sessionErrorSession();
    }
    if (session.expiresAt <= Date.now()) {
      this.expireSession(session.id).catch(() => {});
      sessionErrorSession();
    }
    return session;
  },

  _assertSessionMutable(session) {
    if (session.paused || session.status == "paused") {
      throw agentError("session_paused", "Agent session is paused");
    }
    if (session.handoff || session.status == "handoff") {
      throw agentError("session_handoff", "Agent session is waiting for human handoff");
    }
    if (session.status != "active") {
      throw agentError("session_inactive", `Agent session is ${session.status}`);
    }
  },

  _withSessionMutation(sessionId, controlLane, operation, tabId = null, { captureTabDelta = false } = {}) {
    const session = this._session(sessionId);
    this._touchSession(session);
    if (!controlLane) {
      this._assertSessionMutable(session);
    }
    if (controlLane) {
      return Promise.resolve().then(() => operation(session));
    }
    const epoch = session.leaseEpoch;
    const record = tabId != null ? this._tab(session, tabId) : null;
    const queue = record ? record.actionQueue : session.sessionQueue;
    const task = async () => {
      if (!this.isLeaseCurrent(session.jobOwnerId, epoch)) {
        throw agentError("lease_revoked", "The action belongs to a released lease");
      }
      this._assertSessionMutable(session);
      const seqBefore = captureTabDelta ? session.events.seq : 0;
      let outcome;
      if (record) {
        if (record.ownerSessionId !== session.id) {
          throw agentError("tab_not_owned", `Tab ${record.id} is no longer owned by this session`);
        }
        record.pendingAction = result;
        try {
          outcome = await operation(session);
        } finally {
          delete record.pendingAction;
        }
      } else {
        outcome = await operation(session);
      }
      if (captureTabDelta && outcome && typeof outcome === "object") {
        const { newTabs, closedTabs } = session.events.tabDeltaSince(seqBefore);
        if (newTabs.length) {
          outcome.new_tabs = newTabs;
        }
        if (closedTabs.length) {
          outcome.closed_tabs = closedTabs;
        }
      }
      return outcome;
    };
    const result = queue.enqueue(task, () =>
      agentError("queue_full", "Per-tab action queue depth limit (32) reached"),
    );
    return result;
  },

  _summarizeTab(record) {
    const browser = record?.browser;
    const owner = record?.ownerSessionId ? this._sessions.get(record.ownerSessionId) : null;
    return {
      tab_id: record?.id ?? "",
      browsing_context_id: numberOrZero(browser?.browsingContext?.id),
      url: browser?.currentURI?.spec ?? record?.url ?? "",
      title: browser?.contentTitle ?? record?.tab?.label ?? "",
      shared_by_user: record?.sharedByUser === true,
      opener_tab_id: record?.openerTabId ?? null,
      state: record?.state ?? "active",
      owner_session_id: record?.ownerSessionId ?? null,
      holder: owner ? summarizeHolder(owner) : null,
      viewport: { ...record?.viewport ?? DEFAULT_VIEWPORT },
      active: !!record && !record.tab?.closing && record.browser?.isConnected !== false,
    };
  },

  sessionStatus(sessionId) {
    const session = this._session(sessionId);
    return {
      session_id: session.id,
      status: session.status,
      brand_uuid: session.brandUuid,
      brand_name: session.brandName,
      paused: session.paused,
      connected: Boolean(session.connectionId),
      orphan_grace_s: session.orphanGraceS ?? DEFAULT_ORPHAN_GRACE_S,
      orphan_deadline_at: session.orphanDeadlineAt ?? null,
      holder: summarizeHolder(session),
      handoff: session.handoff ? { ...session.handoff } : null,
      tabs: Array.from(session.tabs.values(), (record) => this._summarizeTab(record)),
      pending_dialogs: Array.from(session.pendingDialogs.values(), summarizeDialog),
      blocked_prompts: [...(session.blockedPrompts ?? [])],
      staged_assets: Array.from(session.stagedAssets.values(), (asset) => ({
        asset_id: asset.asset_id,
        name: asset.name,
        size: asset.size,
        sha256: asset.sha256,
      })),
      last_activity_at: session.lastActivityAt ?? session.createdAt,
      expires_at: session.expiresAt,
      hard_expires_at: session.hardExpiresAt ?? (session.createdAt + MAX_SESSION_TTL_MS),
    };
  },

  async stopSession(sessionId, { keep_tabs = "handed_off" } = {}) {
    const session = this._session(sessionId);
    const keepTabs = normalizeKeepTabs(keep_tabs, "handed_off");
    const result = await this._stopSession(session, { keepTabs, reason: "client-request" });
    return { ok: true, closed_tabs: result?.closed_tabs ?? 0, kept_tabs: result?.kept_tabs ?? 0 };
  },

  async expireSession(sessionId) {
    const session = this._sessions.get(sessionId);
    if (!session || ["stopped", "taken-over"].includes(session.status)) {
      return { ok: true };
    }
    return this._stopSession(session, { keepTabs: "handed_off", reason: "expired" });
  },

  _stopSession(session, options = {}) {
    return (session.stopPromise ??= this._finishSession(session, options));
  },

  async _finishSession(session, { closeTabs = true, keepTabs = null, reason = "stopped", finalStatus = "stopped" } = {}) {
    if (["stopped", "taken-over"].includes(session.status)) {
      return { ok: true, closed_tabs: 0, kept_tabs: 0 };
    }
    const mode = keepTabs != null ? normalizeKeepTabs(keepTabs, "handed_off") : (closeTabs ? "handed_off" : "all");
    session.status = finalStatus;
    this._publishContentPolicies();
    session.stopReason = reason;
    session.paused = true;
    clearTimeout(session.expiryTimer);
    if (session.orphanTimer != null) {
      clearTimeout(session.orphanTimer);
      session.orphanTimer = null;
    }
    session._unbindEventListener?.();
    session._unbindEventListener = null;
    this._brandLocks.releaseAllForSession(session.id);
    BrandAgentFileBroker.cancelChooserGrants(session.jobOwnerId);
    for (const dialog of Array.from(session.pendingDialogs.values())) {
      this._resolveDialog(dialog, { accept: false, promptText: "" });
    }
    const tabRecords = Array.from(session.tabs.values());
    for (const record of tabRecords) {
      record.cancelFetch?.();
      this._cancelTabObservers(record, reason);
    }
    await Promise.allSettled([
      session.sessionQueue?.drain?.() ?? Promise.resolve(),
      ...tabRecords.map(record => record.actionQueue?.drain?.() ?? Promise.resolve()),
      ...Array.from(session.tabReleases),
    ]);
    let closedTabs = 0;
    let keptTabs = 0;
    await Promise.all(Array.from(session.tabs.values(), async (record) => {
      await this._releaseTabInput(session, record).catch(console.error);
      if (!session.tabs.has(record.id)) {
        return;
      }
      this._tabsById.delete(record.id);
      this._poolTabs.delete(record.id);
      if (record.tab) {
        this._tabByElement.delete(record.tab);
      }
      const isHandedOff = record.state === "handoff" || session.handoff?.tab_id === record.id;
      const shouldKeep =
        record.sharedByUser ||
        mode === "all" ||
        (mode === "handed_off" && isHandedOff);
      if (shouldKeep) {
        keptTabs += 1;
        this._clearAgentTabLease(record);
        markAgentTabAttributes(record.tab, { owned: false, ephemeral: false });
        try {
          const win = record.tab?.ownerGlobal ?? record.window;
          lazy.BrandWindowController.forWindow(win)?.filterTab?.(record.tab);
        } catch {}
      } else {
        closedTabs += 1;
        this._clearAgentTabLease(record);
        this._safeCloseAgentTab(record.tab);
      }
      this._wakeTabClaimWaiters(record.id);
    }));
    session.tabs.clear();
    await BrandAgentFileBroker.cleanupSession(session.id).catch(console.error);
    this._sessions.delete(session.id);
    this._jobOwnerIds.delete(session.jobOwnerId);
    this._wakeBrandSlotWaiters(session.brandUuid);
    for (const waiter of Array.from(session.handoffWaiters)) {
      waiter.resolve({ ok: false, reason });
    }
    session.handoffWaiters.clear();
    BrandCatalog.notifyListeners("status");
    return { ok: true, closed_tabs: closedTabs, kept_tabs: keptTabs };
  },

  _verifyRouteReady(brand) {
    const route = brand?.route;
    if (!route || route.type == "direct" || (route.mandatory ?? route.failClosed) === false) {
      return;
    }
    const status = BrandTunnelManager.getTunnelStatus(brand.uuid);
    if (status != "connected") {
      throw agentError(
        "route_unavailable",
        `Mandatory route for ${brand.name} is ${status ?? "unavailable"}`,
      );
    }
  },

  _validateNavigation(session, url, record = null) {
    if (!isOriginAllowed(url, originsForTab(session, record))) {
      throw agentError("origin_not_allowed", `Navigation is outside the session allowlist: ${url}`);
    }
  },

  _browserWindow() {
    try {
      const tracked = lazy.BrowserWindowTracker.getTopWindow({ private: false });
      if (tracked?.gBrowser) {
        return tracked;
      }
    } catch (ex) {}
    return null;
  },

  async openTab(session, { url, viewport, block_media = false } = {}) {
    this._assertSessionMutable(session);
    const brand = BrandCatalog.getCachedBrand(session.brandUuid);
    if (!brand?.agentAllowed || BrandCatalog.isDeletionPendingCached(session.brandUuid)) {
      throw agentError("brand_not_found", "The session profile no longer exists");
    }
    this._verifyRouteReady(brand);
    this._validateNavigation(session, url);
    const window = this._browserWindow();
    if (!window?.gBrowser) {
      throw agentError("window_unavailable", "No browser window can host an agent tab");
    }
    const size = normalizeViewport(viewport);
    const principal = Services.scriptSecurityManager.createNullPrincipal({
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
    markAgentTabAttributes(tab, { owned: true, ephemeral: true });
    try {
      lazy.BrandWindowController.forWindow(window)?.filterTab?.(tab);
    } catch {}
    const browser = tab.linkedBrowser;
    const record = this._createTabRecord(session, {
      tab,
      browser,
      window,
      viewport: size,
      blockMedia: block_media,
      url,
    });
    try {
      this._leaseBrowser(session, browser, size);
      if (block_media) {
        this._publishContentPolicies();
      }
      if (url !== "about:blank") {
        browser.loadURI(Services.io.newURI(url), { triggeringPrincipal: principal });
      }
    } catch (ex) {
      this._removeSessionTab(session, record);
      this._safeCloseAgentTab(tab);
      throw ex;
    }
    BrandCatalog.notifyListeners("status");
    return this._summarizeTab(record);
  },

  _leaseBrowser(session, browser, viewport = DEFAULT_VIEWPORT) {
    if (!browser?.browsingContext || !("agentJobOwnerId" in browser.browsingContext)) {
      throw agentError("tab_unavailable", "The tab has no browser element");
    }
    try {
      browser.browsingContext.agentJobOwnerId = session.jobOwnerId;
    } catch (ex) {
      throw agentError(
        "agent_lease_unavailable",
        "BrowsingContext agent leases are unavailable in this build",
      );
    }
    browser._brandAgentKeepAlive = true;
    browser._brandAgentJobOwnerId = session.jobOwnerId;
    if (viewport === null) {
      return;
    }
    try {
      browser.mute?.();
      if (browser.audioMuted !== undefined) {
        browser.audioMuted = true;
      }
    } catch (ex) {}
    try {
      browser.docShellIsActive = true;
      browser.renderLayers = true;
    } catch (ex) {}
    this._applyViewport(browser, viewport);
  },

  _applyViewport(browser, viewport) {
    const size = normalizeViewport(viewport);
    const stack = browser.parentElement;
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
        stack: stack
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
      if (stack) {
        stack.style[property] = value;
      }
    }
    browser.style.flex = "none";
  },

  _restoreViewport(browser) {
    const saved = browser?._brandAgentViewportRestore;
    if (!browser || !saved) {
      return;
    }
    for (const [property, value] of Object.entries(saved.browser)) {
      browser.style[property] = value;
    }
    const stack = browser.parentElement;
    if (stack && saved.stack) {
      for (const [property, value] of Object.entries(saved.stack)) {
        stack.style[property] = value;
      }
    }
    delete browser._brandAgentViewportRestore;
  },

  _clearAgentTabLease(record) {
    const browser = record?.browser;
    if (!browser) {
      return;
    }
    try {
      browser.browsingContext.agentJobOwnerId = 0;
    } catch (ex) {}
    browser._brandAgentKeepAlive = false;
    delete browser._brandAgentJobOwnerId;
    if (record.sharedByUser) {
      return;
    }
    try {
      browser.unmute?.();
      if (browser.audioMuted !== undefined) {
        browser.audioMuted = false;
      }
    } catch (ex) {}
    this._restoreViewport(browser);
  },

  listTabs(sessionId, { include_pool = false } = {}) {
    const session = this._session(sessionId);
    const tabs = Array.from(session.tabs.values(), (record) => this._summarizeTab(record));
    if (include_pool) {
      for (const record of this._poolTabs.values()) {
        if (record.brandUuid === session.brandUuid && !record.tab?.closing && record.browser?.isConnected !== false) {
          tabs.push(this._summarizeTab(record));
        }
      }
    }
    return { tabs };
  },

  _tab(session, tabId) {
    const id = String(tabId ?? "");
    const record = session.tabs.get(id);
    if (!record) {
      const globalRecord = this._tabsById.get(id);
      if (globalRecord && globalRecord.ownerSessionId !== session.id) {
        const owner = globalRecord.ownerSessionId ? this._sessions.get(globalRecord.ownerSessionId) : null;
        throw agentError("tab_not_owned", `Tab ${id} is leased to another session`, {
          agentData: { tab_id: id, holder: owner ? summarizeHolder(owner) : null },
        });
      }
      throw agentError("tab_not_found", `Unknown agent tab: ${id}`);
    }
    if (record.tab?.closing || record.tab?.linkedBrowser !== record.browser || !record.browser?.isConnected ||
        record.browser.browsingContext?.agentJobOwnerId !== session.jobOwnerId ||
        tabUserContextId(record.tab) !== session.userContextId) {
      throw agentError("tab_not_found", `Unknown agent tab: ${id}`);
    }
    return record;
  },

  async closeTab(session, tabId) {
    const record = this._tab(session, tabId);
    if (record.sharedByUser) {
      return this._releaseTab(session, record);
    }
    await this._releaseTabInput(session, record).catch(() => {});
    this._tab(session, tabId);
    this._removeSessionTab(session, record);
    this._clearAgentTabLease(record);
    this._safeCloseAgentTab(record.tab);
    this._wakeTabClaimWaiters(record.id);
    BrandCatalog.notifyListeners("status");
    return { ok: true };
  },

  async navigateTab(session, { tab_id, url, action = "goto" } = {}) {
    const record = this._tab(session, tab_id);
    const browser = record.browser;
    const operation = action ?? "goto";
    this._verifyRouteReady(BrandCatalog.getCachedBrand(session.brandUuid));
    if (operation == "goto") {
      this._validateNavigation(session, url, record);
      const principal = Services.scriptSecurityManager.createNullPrincipal({
        userContextId: session.userContextId,
      });
      browser.loadURI(Services.io.newURI(url), { triggeringPrincipal: principal });
    } else if (operation == "back" || operation == "forward") {
      const history = browser.browsingContext.sessionHistory;
      const index = history && history.index + (operation === "back" ? -1 : 1);
      if (!history || index < 0 || index >= history.count) {
        return { ...this._summarizeTab(record), action: operation, outcome: "history_boundary" };
      }
      const entry = history.getEntryAtIndex(index);
      this._validateNavigation(session, entry?.URI?.spec, record);
      if (operation === "back") {
        browser.goBack();
      } else {
        browser.goForward();
      }
    } else if (operation == "reload") {
      this._validateNavigation(session, browser.currentURI?.spec, record);
      browser.reload();
    } else {
      throw agentError("invalid_params", `Unsupported navigation action: ${operation}`, { rpcCode: -32602 });
    }
    return {
      ...this._summarizeTab(record),
      action: operation,
    };
  },

  _validateChannelNavigation(channel) {
    channel = channel.QueryInterface(Ci.nsIChannel);
    if (!this._mayLoadDocument(channel.URI, channel.loadInfo)) {
      channel.cancel(Cr.NS_ERROR_ABORT);
    }
  },

  _actorForTab(record) {
    try {
      return record?.browser?.browsingContext?.currentWindowGlobal?.getActor?.(ACTOR_NAME) ?? null;
    } catch (ex) {
      return null;
    }
  },

  _actorContext(session) {
    return {
      jobOwnerId: session.jobOwnerId,
      leaseEpoch: session.leaseEpoch,
    };
  },

  async _readPage(session, method, params) {
    const record = this._tab(session, params.tab_id);
    const context = this._actorContext(session);
    if (method === "page.fetch") {
      if (!isOriginAllowed(params.url, originsForTab(session, record))) {
        return { outcome: "origin_not_allowed" };
      }
      this._verifyRouteReady(BrandCatalog.getCachedBrand(session.brandUuid));
    }
    const actor = this._actorForTab(record);
    if (!actor) {
      throw agentError("actor_unavailable", "The agent actor is not ready for this tab");
    }
    if (method === "page.extract") {
      return actor.extractPage(params, { ...context, snapshotGen: record.snapshotGen });
    }
    record.cancelFetch = () => actor.cancelFetch(context).catch(console.error);
    let result;
    try {
      result = await actor.fetchPage({ ...params, url: new URL(params.url).href }, {
        ...context, allowedOrigins: originsForTab(session, record), expiresAt: session.expiresAt,
        userContextId: session.userContextId,
      });
    } finally {
      delete record.cancelFetch;
    }
    if (!session.tabs.has(record.id) || !this.isLeaseCurrent(session.jobOwnerId, context.leaseEpoch)) {
      return { outcome: "lease_revoked" };
    }
    if (!isOriginAllowed(params.url, originsForTab(session, record))) {
      return { outcome: "origin_not_allowed" };
    }
    if ((result.outcome === "done" || result.url != null) &&
        (!/^https?:\/\//iu.test(result.url) || !isOriginAllowed(result.url, originsForTab(session, record)))) {
      return { outcome: "origin_not_allowed" };
    }
    return result;
  },

  async _inputBatch(session, params) {
    const results = [];
    const deadline = params.deadline_ms ?? Date.now() + (params.timeout_ms ?? 60000);
    let failure;
    for (const { action, ...fields } of params.steps) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        failure ??= "timeout";
        break;
      }
      this._assertSessionMutable(session);
      this._tab(session, params.tab_id);
      const args = Object.fromEntries(Object.entries(fields.params ?? fields).filter(([, value]) => value != null));
      args.tab_id = params.tab_id;
      if (action === "wait_for") {
        args.timeout_ms = Math.min(remaining, Number(args.timeout_ms) || 10000);
      }
      const result = action === "wait_for"
        ? await this.waitFor(session, args)
        : await this.performInput(session, action, args);
      results.push(result);
      if (result.outcome !== "done") {
        failure ??= result.outcome;
        if (!params.continue_on_error) {
          break;
        }
      }
    }
    const response = {
      outcome: failure ?? "done",
      completed_steps: results.filter(result => result.outcome === "done").length,
      total_steps: params.steps.length, results,
    };
    if (params.snapshot_after) {
      if (Date.now() >= deadline) {
        response.outcome = failure ?? "timeout";
        return response;
      }
      this._assertSessionMutable(session);
      response.snapshot = await this.capturePageSnapshot(session, {
        tab_id: params.tab_id, interactive_only: params.interactive_only,
      });
    }
    return response;
  },

  async capturePageSnapshot(session, params) {
    const record = this._tab(session, params.tab_id);
    const actor = this._actorForTab(record);
    if (!actor) {
      throw agentError("actor_unavailable", "The agent actor is not ready for this tab");
    }
    const snapshot = await actor.captureSnapshot({
      ...params,
      ...this._actorContext(session),
      pending_dialogs: this._pendingDialogsForTab(session, record.id),
    });
    if (snapshot.snapshot_gen != null) {
      record.snapshotGen = snapshot.snapshot_gen;
    }
    return snapshot;
  },

  async capturePageScreenshot(session, {
    tab_id,
    ref = null,
    annotate = false,
    format = "png",
    quality = 0.85,
  }) {
    const record = this._tab(session, tab_id);
    const global = record.browser?.browsingContext?.currentWindowGlobal;
    if (!global?.drawSnapshot) {
      throw agentError("screenshot_unavailable", "drawSnapshot is unavailable for this tab");
    }
    const canCapture = () => record.browser.browsingContext?.currentWindowGlobal === global &&
      global.browsingContext.agentJobOwnerId === session.jobOwnerId && this.isWindowAuthorized(global);
    if (!canCapture()) {
      throw agentError("origin_not_allowed", "The tab document is outside this lease");
    }
    const actor = this._actorForTab(record);
    let annotations = [];
    let crop = null;
    if (ref) {
      const inspected = await actor?.inspectRef({ ref, scrollIntoView: true }, {
        ...this._actorContext(session),
        snapshotGen: record.snapshotGen,
      });
      if (inspected?.outcome !== "ready" || !inspected.box) {
        return { outcome: inspected?.outcome ?? "stale_ref" };
      }
      crop = inspected.box;
      if (annotate && inspected.interactive) {
        annotations.push({ ref, box: crop });
      }
    } else if (annotate && actor) {
      annotations = await actor.collectAnnotations(this._actorContext(session));
    }
    if (!canCapture()) {
      throw agentError("lease_revoked", "Document changed before capture");
    }
    const bitmap = await global.drawSnapshot(null, 1, "white");
    try {
      if (!canCapture()) {
        throw agentError("lease_revoked", "Document changed during capture");
      }
      const sourceWidth = bitmap.width;
      const sourceHeight = bitmap.height;
      const sx = crop ? Math.max(0, crop.x) : 0;
      const sy = crop ? Math.max(0, crop.y) : 0;
      const right = crop ? Math.min(sourceWidth, crop.x + crop.width) : sourceWidth;
      const bottom = crop ? Math.min(sourceHeight, crop.y + crop.height) : sourceHeight;
      if (right <= sx || bottom <= sy) {
        return { outcome: "not_visible" };
      }
      const sw = right - sx;
      const sh = bottom - sy;
      const width = Math.max(1, Math.round(sw));
      const height = Math.max(1, Math.round(sh));
      const hostWindow = record.window ?? Services.wm.getMostRecentBrowserWindow();
      const hostDoc = hostWindow?.document ?? null;
      let canvas;
      if (hostDoc) {
        canvas = hostDoc.createElementNS("http://www.w3.org/1999/xhtml", "canvas");
        canvas.width = width;
        canvas.height = height;
      } else if (typeof OffscreenCanvas == "function") {
        canvas = new OffscreenCanvas(width, height);
      } else {
        throw agentError("screenshot_unavailable", "No canvas available for screenshot capture");
      }
      const context = canvas.getContext("2d");
      context.drawImage(bitmap, sx, sy, sw, sh, 0, 0, width, height);
      if (annotations.length) {
        let canDrawLabels = true;
        try {
          context.font = "12px sans-serif";
        } catch (ex) {
          canDrawLabels = false;
        }
        for (const node of annotations) {
          const x = node.box.x - sx;
          const y = node.box.y - sy;
          context.strokeStyle = "#e52a4d";
          context.lineWidth = 2;
          context.strokeRect(x, y, node.box.width, node.box.height);
          if (canDrawLabels) {
            context.fillStyle = "#a61634";
            context.fillRect(x, y, context.measureText(node.ref).width + 6, 16);
            context.fillStyle = "white";
            context.fillText(node.ref, x + 3, y + 12);
          }
        }
      }
      const mimeType = format == "webp" ? "image/webp" : "image/png";
      const blob = canvas.convertToBlob
        ? await canvas.convertToBlob({ type: mimeType, quality: Number(quality) || 0.85 })
        : await new Promise((resolve) => canvas.toBlob(resolve, mimeType, Number(quality) || 0.85));
      const bytes = new Uint8Array(await blob.arrayBuffer());
      return {
        mime_type: blob.type || mimeType,
        width,
        height,
        data_base64: base64EncodeBytes(bytes),
      };
    } finally {
      try {
        bitmap.close();
      } catch (ex) {}
    }
  },

  async performInput(session, action, params, chooserGrant = null) {
    const record = this._tab(session, params.tab_id);
    const actor = this._actorForTab(record);
    if (!actor) {
      throw agentError("actor_unavailable", "The agent actor is not ready for this tab");
    }
    const before = {
      url: record.browser?.currentURI?.spec ?? "",
      title: record.browser?.contentTitle ?? "",
    };
    const result = await actor.performInput(action, params, {
      chooserGrant,
      ...this._actorContext(session),
      snapshotGen: record.snapshotGen,
    });
    if (result?.outcome == "done") {
      const after = {
        url: record.browser?.currentURI?.spec ?? "",
        title: record.browser?.contentTitle ?? "",
      };
      if (before.url != after.url || before.title != after.title) {
        result.delta = {
          url_before: before.url,
          url_after: after.url,
          title_before: before.title,
          title_after: after.title,
        };
      }
    }
    return result ?? { outcome: "input_failed", detail: "no actor response" };
  },

  async stageFile(session, path) {
    const usedBytes = [...session.stagedAssets.values()].reduce((sum, asset) => sum + asset.size, 0);
    const remaining = MAX_STAGED_BYTES - usedBytes;
    if (session.stagedAssets.size >= MAX_STAGED_FILES || remaining <= 0) {
      throw agentError("staging_quota", "Session staging quota exhausted");
    }
    const asset = await BrandAgentFileBroker.stageFile(session, path, remaining);
    if (asset.size > remaining) {
      await BrandAgentFileBroker.removeAsset(session.id, asset);
      throw agentError("staging_quota", "Session staging quota exceeded");
    }
    session.stagedAssets.set(asset.asset_id, asset);
    return {
      asset_id: asset.asset_id,
      name: asset.name,
      size: asset.size,
      sha256: asset.sha256,
    };
  },

  async _assetPayload(asset) {
    const data = await IOUtils.read(asset.path, { maxBytes: asset.size + 1 });
    if (data.length !== asset.size) {
      throw agentError("asset_changed", "Staged asset size changed");
    }
    let type = "";
    try {
      type = Cc["@mozilla.org/mime;1"].getService(Ci.nsIMIMEService)
        .getTypeFromFile(new FileUtils.File(asset.path));
    } catch {
      // Files without a registered MIME type use the File API default.
    }
    return { name: asset.name, bytes: data, type };
  },

  async uploadFiles(session, params) {
    const record = this._tab(session, params.tab_id);
    const assetIds = new Set(Array.isArray(params.asset_ids) ? params.asset_ids.map(String) : []);
    const paths = [
      ...(typeof params.path === "string" && params.path ? [params.path] : []),
      ...(Array.isArray(params.paths) ? params.paths : []),
    ];
    if (!assetIds.size && !paths.length) {
      throw agentError("invalid_params", "file.upload requires path, paths, or asset_ids", { rpcCode: -32602 });
    }
    const assets = [];
    for (const assetId of assetIds) {
      const asset = session.stagedAssets.get(assetId);
      if (!asset) {
        throw agentError("asset_not_found", `Unknown staged asset: ${assetId}`);
      }
      assets.push(asset);
    }
    const actor = this._actorForTab(record);
    if (!actor) {
      throw agentError("actor_unavailable", "The agent actor is not ready for this tab");
    }
    const inspected = await actor.inspectRef({ ref: params.ref }, {
      ...this._actorContext(session),
      snapshotGen: record.snapshotGen,
    });
    if (inspected?.outcome !== "ready") {
      return inspected ?? { outcome: "stale_ref" };
    }
    if (inspected.is_file_input && !inspected.multiple && assets.length + paths.length > 1) {
      return { outcome: "multiple_not_allowed" };
    }
    const added = [];
    let completed = false;
    let uploadThrew = false;
    try {
      for (const path of paths) {
        this._assertSessionMutable(session);
        this._tab(session, params.tab_id);
        const { asset_id } = await this.stageFile(session, path);
        const asset = session.stagedAssets.get(asset_id);
        added.push(asset);
        assets.push(asset);
      }
      this._tab(session, params.tab_id);
      const result = await this._uploadStagedFiles(session, record, actor, inspected, params, assets);
      completed = result?.outcome === "done";
      return result;
    } catch (ex) {
      uploadThrew = true;
      throw ex;
    } finally {
      if (!completed) {
        const cleanups = await Promise.allSettled(added.map(async asset => {
          await BrandAgentFileBroker.removeAsset(session.id, asset);
          session.stagedAssets.delete(asset.asset_id);
        }));
        for (const cleanup of cleanups) {
          if (cleanup.status === "rejected") {
            if (!uploadThrew) {
              throw cleanup.reason;
            }
            console.error("Failed to remove staged upload", cleanup.reason);
          }
        }
      }
    }
  },

  async _uploadStagedFiles(session, record, actor, inspected, params, assets) {
    const files = assets.map(({ asset_id, name, size, sha256 }) => ({ asset_id, name, size, sha256 }));
    if (inspected.is_file_input && assets.reduce((total, asset) => total + asset.size, 0) <= MAX_DIRECT_UPLOAD_BYTES) {
      const payloads = await Promise.all(assets.map(asset => this._assetPayload(asset)));
      this._assertSessionMutable(session);
      this._tab(session, params.tab_id);
      const direct = await actor.directUpload({ ref: params.ref, assets: payloads }, {
        ...this._actorContext(session),
        snapshotGen: record.snapshotGen,
      });
      if (direct.outcome !== "unsupported") {
        return direct.outcome === "done" ? { outcome: "done", files } : direct;
      }
    }
    this._assertSessionMutable(session);
    const grant = BrandAgentFileBroker.armChooserGrant({
      jobOwnerId: session.jobOwnerId,
      leaseEpoch: session.leaseEpoch,
      userContextId: session.userContextId,
      browsingContextId: inspected.browsing_context_id,
      innerWindowId: numberOrZero(inspected.inner_window_id),
      principalOrigin: inspected.principal_origin ?? "",
      actionId: BrandAgentFileBroker.makeActionId(),
      paths: assets.map((asset) => asset.path),
    });
    try {
      const clicked = await this.performInput(session, "click", params, grant);
      if (clicked?.outcome !== "done") {
        return clicked;
      }
      return { outcome: "done", files };
    } finally {
      BrandAgentFileBroker.cancelChooserGrants(session.jobOwnerId);
    }
  },

  async waitFor(session, {
    tab_id,
    ref = null,
    text = null,
    url_pattern = null,
    state = null,
    value = null,
    timeout_ms = 10000,
  }) {
    const timeout = Math.max(1, Math.min(120000, Number(timeout_ms) || 10000));
    const deadline = Date.now() + timeout;
    const normalizedState = state === "load" ? "complete" : state;
    const initialRecord = this._tab(session, tab_id);
    let abortedReason = null;
    let wakeSleep = null;
    const cancelObserver = reason => {
      abortedReason = reason || "tab_closed";
      wakeSleep?.();
    };
    initialRecord.activeObservers.add(cancelObserver);
    let lastState = null;
    try {
      while (Date.now() <= deadline) {
        if (abortedReason) {
          throw agentError("lease_revoked", `Wait cancelled: ${abortedReason}`);
        }
        this._assertSessionMutable(session);
        const record = this._tab(session, tab_id);
        const actor = this._actorForTab(record);
        lastState = actor
          ? await actor.pageState({ ref }, {
              ...this._actorContext(session),
              snapshotGen: record.snapshotGen,
            })
          : null;
        if (abortedReason) {
          throw agentError("lease_revoked", `Wait cancelled: ${abortedReason}`);
        }
        const currentUrl = record.browser?.currentURI?.spec ?? lastState?.url ?? "";
        const element = lastState?.element;
        const detached = (element?.outcome ?? lastState?.outcome) === "stale_ref";
        let matched = lastState?.outcome === "ready" || detached;
        if (url_pattern != null) {
          try {
            matched &&= new RegExp(url_pattern).test(currentUrl);
          } catch (ex) {
            matched &&= currentUrl.includes(String(url_pattern));
          }
        }
        if (text != null) {
          matched &&= String(lastState?.text ?? "").includes(String(text));
        }
        if (DOCUMENT_WAIT_STATES.includes(normalizedState)) {
          matched &&= lastState?.ready_state === normalizedState;
        }
        if (ref) {
          if (normalizedState === "detached") {
            matched &&= detached;
          } else if (normalizedState === "hidden") {
            matched &&= detached || (element?.outcome === "ready" && !element.visible);
          } else {
            matched &&= element?.outcome === "ready";
            if (normalizedState === "enabled") {
              matched &&= !element.disabled;
            } else if (normalizedState && normalizedState !== "attached" && !DOCUMENT_WAIT_STATES.includes(normalizedState)) {
              matched &&= element[normalizedState] === true;
            }
          }
        }
        if (value != null) {
          matched &&= element?.value === value;
        }
        if (matched) {
          return {
            outcome: "done",
            url: currentUrl,
            title: record.browser?.contentTitle ?? lastState?.title ?? "",
            ready_state: lastState?.ready_state ?? "",
          };
        }
        const sleepMs = Math.min(WAIT_POLL_MS, Math.max(1, deadline - Date.now()));
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            wakeSleep = null;
            resolve();
          }, sleepMs);
          wakeSleep = () => {
            clearTimeout(timer);
            wakeSleep = null;
            resolve();
          };
        });
      }
      return {
        outcome: "timeout",
        url: lastState?.url ?? "",
        title: lastState?.title ?? "",
        ready_state: lastState?.ready_state ?? "",
      };
    } finally {
      initialRecord.activeObservers.delete(cancelObserver);
    }
  },

  _pendingDialogsForTab(session, tabId) {
    return Array.from(session.pendingDialogs.values())
      .filter((dialog) => dialog.tabId == tabId)
      .map(summarizeDialog);
  },

  _queueIncomingDialog(input = {}) {
    if (!input) {
      return null;
    }
    const browsingContext = input.browsingContext ?? input.browser?.browsingContext ?? input.context ?? null;
    const top = browsingContext?.top ?? browsingContext;
    const jobOwnerId = numberOrZero(top?.agentJobOwnerId ?? input.agentJobOwnerId);
    if (!jobOwnerId) {
      return null;
    }
    const session = this._jobOwnerIds.get(jobOwnerId);
    if (!session) {
      return null;
    }
    const tabRecord = Array.from(session.tabs.values()).find((record) =>
      record.browser == input.browser ||
      numberOrZero(record.browser?.browsingContext?.id) == numberOrZero(top?.id),
    );
    if (!tabRecord || !this.isLeaseCurrent(jobOwnerId)) {
      return null;
    }
    const type = String(input.type ?? input.promptType ?? "alert").toLowerCase();
    const id = input.dialog_id ?? input.dialogId ?? "dialog-" + randomHexToken(6);
    let resolveResponse;
    const response = new Promise((resolve) => {
      resolveResponse = resolve;
    });
    const dialog = {
      id,
      type,
      message: String(input.message ?? input.text ?? ""),
      defaultValue: String(input.defaultValue ?? input.default_value ?? ""),
      url: String(input.url ?? tabRecord?.browser?.currentURI?.spec ?? ""),
      sessionId: session.id,
      tabId: tabRecord?.id ?? "",
      createdAt: Date.now(),
      respond: resolveResponse,
    };
    session.pendingDialogs.set(id, dialog);
    BrandCatalog.notifyListeners("status");
    return { dialog_id: id, response, wait: response };
  },

  handleIncomingPrompt(input = {}, promptArgs = undefined) {
    if (promptArgs && typeof promptArgs === "object") {
      const isBeforeUnload = Boolean(promptArgs.inPermitUnload);
      const queued = this._queueIncomingDialog({
        browsingContext: input,
        type: isBeforeUnload ? "beforeunload" : (promptArgs.promptType ?? "alert"),
        message: promptArgs.text ?? promptArgs.message ?? "",
        defaultValue: promptArgs.value ?? promptArgs.defaultValue ?? "",
      });
      if (!queued) {
        return null;
      }
      return queued.response.then((resolved) => {
        const accepted = !!resolved?.accept;
        const promptText = resolved?.promptText ?? resolved?.prompt_text;
        return {
          ...promptArgs,
          ok: accepted,
          buttonNumClicked: accepted ? 0 : 1,
          value: accepted && promptText !== undefined ? String(promptText) : promptArgs.value,
          promptAborted: false,
        };
      });
    }
    return this._queueIncomingDialog(input);
  },

  handleBeforeUnload(input = {}) {
    if (input && !input.browsingContext && !input.browser && "top" in input && "agentJobOwnerId" in input) {
      const queued = this._queueIncomingDialog({ browsingContext: input, type: "beforeunload" });
      if (!queued) {
        return true;
      }
      return queued.response.then((resolved) => !!resolved?.accept);
    }
    return this._queueIncomingDialog({ ...input, type: "beforeunload" });
  },

  _resolveDialog(dialog, response) {
    if (!dialog || dialog.resolved) {
      return false;
    }
    dialog.resolved = true;
    const session = this._sessions.get(dialog.sessionId);
    session?.pendingDialogs.delete(dialog.id);
    dialog.respond?.({
      accept: !!response.accept,
      promptText: response.promptText ?? response.prompt_text ?? "",
      prompt_text: response.promptText ?? response.prompt_text ?? "",
    });
    BrandCatalog.notifyListeners("status");
    return true;
  },

  handleDialog({ session_id, tab_id, dialog_id = null, accept, prompt_text = "" }) {
    const session = this._session(session_id);
    this._assertSessionMutable(session);
    let dialog = null;
    if (dialog_id) {
      dialog = session.pendingDialogs.get(String(dialog_id)) ?? null;
    } else {
      dialog = Array.from(session.pendingDialogs.values()).find((candidate) => candidate.tabId == tab_id) ?? null;
    }
    if (!dialog || dialog.tabId !== tab_id) {
      throw agentError("dialog_not_found", "No matching pending agent dialog");
    }
    this._resolveDialog(dialog, { accept, promptText: prompt_text });
    return { ok: true, dialog_id: dialog.id };
  },

  async requestHumanHandoff(session, {
    tab_id,
    reason,
    wait = false,
    timeout_ms = 30000,
  }) {
    const record = this._tab(session, tab_id);
    record.state = "handoff";
    session.status = "handoff";
    session.handoff = {
      reason: String(reason ?? ""),
      tab_id: record.id,
      requested_at: Date.now(),
    };
    BrandCatalog.notifyListeners("status");
    Services.obs.notifyObservers(null, "brandbrowser-agent-handoff-requested", JSON.stringify({
      session_id: session.id,
      brand_uuid: session.brandUuid,
      tab_id: record.id,
      reason: session.handoff.reason,
    }));
    if (!wait) {
      return { ok: true, status: "handoff" };
    }
    const timeout = Math.min(session.expiresAt - Date.now(), Math.max(1, Number(timeout_ms) || 30000));
    const outcome = await new Promise(resolve => {
      const waiter = {
        resolve(value) {
          clearTimeout(timer);
          session.handoffWaiters.delete(waiter);
          resolve(value);
        },
      };
      const timer = setTimeout(() => waiter.resolve({ ok: false, reason: "timeout" }), timeout);
      session.handoffWaiters.add(waiter);
    });
    return {
      ok: !!outcome.ok,
      status: outcome.ok ? "taken-over" : session.status,
      reason: outcome.reason ?? "",
    };
  },

  noteBlockedAction(details = {}) {
    try {
      Services.console.logStringMessage(
        `BrandAgentManager blocked agent action: ${details.kind ?? "unknown"} ${details.reason ?? ""}`,
      );
    } catch (ex) {}
  },

  isAgentDownload(input = {}) {
    const browsingContext =
      input.browsingContext ??
      input.loadInfo?.browsingContext ??
      input.source?.browsingContext ??
      input.browser?.browsingContext ??
      null;
    const owner = numberOrZero(
      browsingContext?.top?.agentJobOwnerId ?? input.top?.agentJobOwnerId ?? input.agentJobOwnerId,
    );
    return !!owner;
  },

  registerOpenedPopupTab(tab) {
    if (this._openingManagedTab) {
      return null;
    }
    const browser = tab?.linkedBrowser;
    const browsingContext = browser?.browsingContext;
    if (!browser || !browsingContext) {
      return null;
    }
    const opener = browsingContext.opener ?? browsingContext.crossGroupOpener ?? null;
    const owner = tabJobOwnerId(tab) || numberOrZero(opener?.top?.agentJobOwnerId);
    if (!owner) {
      return null;
    }
    const session = this._jobOwnerIds.get(owner);
    const existing = this._tabByElement.get(tab) ??
      (session && [...session.tabs.values()].find(record => record.tab === tab));
    if (existing) {
      return existing;
    }
    const openerContextId = numberOrZero(opener?.top?.id);
    const openerRecord = session && openerContextId
      ? [...session.tabs.values()].find(r => numberOrZero(r.browser?.browsingContext?.id) === openerContextId)
      : null;
    markAgentTabAttributes(tab, { owned: true, ephemeral: true });
    try {
      if (!session || !this.isLeaseCurrent(owner) || session.userContextId !== tabUserContextId(tab)) {
        throw agentError("lease_revoked", "Popup does not belong to the current container lease");
      }
      if (openerRecord?.state === "handoff") {
        // Human operator opened a popup (e.g. OAuth consent) during handoff — keep it visible.
        markAgentTabAttributes(tab, { owned: false, ephemeral: false });
        return null;
      }
      this._assertSessionMutable(session);
      this._validateNavigation(session, browser.currentURI?.spec ?? "about:blank");
      this._verifyRouteReady(BrandCatalog.getCachedBrand(session.brandUuid));
      this._leaseBrowser(session, browser, DEFAULT_VIEWPORT);
    } catch (ex) {
      const win = tab.ownerGlobal;
      try {
        browser.stop();
      } catch (error) {
        console.error("BrandAgentManager: unable to stop blocked popup", error);
      }
      win.queueMicrotask(() => {
        this._safeCloseAgentTab(tab);
      });
      this.noteBlockedAction({ kind: "popup", reason: ex.message });
      return null;
    }
    const url = browser.currentURI?.spec ?? "about:blank";
    const record = this._createTabRecord(session, {
      tab,
      browser,
      window: tab.ownerGlobal,
      viewport: { ...DEFAULT_VIEWPORT },
      url,
      openerTabId: openerRecord?.id ?? null,
      popup: true,
    });
    try {
      lazy.BrandWindowController.forWindow(tab.ownerGlobal)?.filterTab?.(tab);
    } catch {}
    session.events?.emit("tab_opened", {
      tab_id: record.id,
      opener_tab_id: record.openerTabId,
      url,
    });
    BrandCatalog.notifyListeners("status");
    return record;
  },

  _noteTabClosed(tab) {
    const wasShared = this._sharedTabs.delete(tab);
    const record = this._tabByElement.get(tab);
    if (record) {
      this._tabByElement.delete(tab);
      this._tabsById.delete(record.id);
      this._poolTabs.delete(record.id);
      this._cancelTabObservers(record, "tab_closed");
      const session = record.ownerSessionId ? this._sessions.get(record.ownerSessionId) : null;
      if (session) {
        this._removeSessionTab(session, record);
        for (const dialog of Array.from(session.pendingDialogs.values())) {
          if (dialog.tabId == record.id) {
            this._resolveDialog(dialog, { accept: false, promptText: "" });
          }
        }
        session.events?.emit("tab_closed", {
          tab_id: record.id,
          opener_tab_id: record.openerTabId ?? null,
          url: record.browser?.currentURI?.spec ?? record.url ?? "",
        });
      }
      this._wakeTabClaimWaiters(record.id);
      BrandCatalog.notifyListeners("status");
      return;
    }
    for (const session of this._sessions.values()) {
      for (const item of Array.from(session.tabs.values())) {
        if (item.tab == tab) {
          this._removeSessionTab(session, item);
          for (const dialog of Array.from(session.pendingDialogs.values())) {
            if (dialog.tabId == item.id) {
              this._resolveDialog(dialog, { accept: false, promptText: "" });
            }
          }
          session.events?.emit("tab_closed", {
            tab_id: item.id,
            opener_tab_id: item.openerTabId ?? null,
            url: item.browser?.currentURI?.spec ?? item.url ?? "",
          });
          this._wakeTabClaimWaiters(item.id);
          BrandCatalog.notifyListeners("status");
          return;
        }
      }
    }
    if (wasShared) {
      BrandCatalog.notifyListeners("status");
    }
  },

  async _releaseTabInput(session, record) {
    const actor = this._actorForTab(record);
    if (!actor) {
      return { outcome: "done" };
    }
    let timer;
    try {
      return await Promise.race([
        actor.releaseInput({
          ...this._actorContext(session),
          snapshotGen: record.snapshotGen,
        }),
        new Promise(resolve => {
          timer = setTimeout(() => resolve({ outcome: "timeout" }), RELEASE_INPUT_TIMEOUT_MS);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  },

  _statusForBrand(uuid) {
    const sessions = this._sessionsForBrand(uuid);
    if (!sessions.length) {
      return { agent: "idle", agentReason: "", agentTabCount: 0, agentSessionCount: 0, holders: [] };
    }
    const handoffSession = sessions.find(s => s.status == "handoff");
    const activeSession = sessions.find(s => !s.paused && s.status == "active");
    const primary = handoffSession ?? activeSession ?? sessions[0];
    const agent = handoffSession
      ? "handoff"
      : activeSession
        ? "active"
        : "paused";
    const totalTabs = sessions.reduce((sum, s) => sum + s.tabs.size, 0);
    return {
      agent,
      agentReason: primary.handoff?.reason ?? primary.pauseReason ?? "",
      agentTabCount: totalTabs,
      agentSessionCount: sessions.length,
      holders: sessions.map(summarizeHolder),
    };
  },

  getAgentBrandSnapshot(uuid) {
    const sessions = this._sessionsForBrand(uuid);
    const session = sessions[0] ?? null;
    const brand = BrandCatalog.getCachedBrand(uuid);
    if (!session) {
      return {
        uuid,
        brand: brand ?? null,
        agent: "idle",
        agentReason: "",
        agentTabCount: 0,
        agentSessionCount: 0,
        session_id: null,
        sessions: [],
        holders: [],
        tabs: [],
        handoff: null,
      };
    }
    const status = this._statusForBrand(uuid);
    return {
      uuid,
      brand: brand ?? null,
      ...status,
      session_id: session.id,
      sessions: sessions.map(s => ({
        session_id: s.id,
        status: s.status,
        holder: summarizeHolder(s),
        tab_count: s.tabs.size,
        expires_at: s.expiresAt,
      })),
      status: session.status,
      expires_at: session.expiresAt,
      tabs: sessions.flatMap(s => Array.from(s.tabs.values(), (record) => this._summarizeTab(record))),
      pending_dialogs: sessions.flatMap(s => Array.from(s.pendingDialogs.values(), summarizeDialog)),
      handoff: session.handoff ? { ...session.handoff } : null,
    };
  },

  async captureAgentWatchFrame(uuid, tabId = null) {
    const sessions = this._sessionsForBrand(uuid);
    if (!sessions.length) {
      return null;
    }
    let session = sessions[0];
    let record = null;
    if (tabId) {
      for (const candidate of sessions) {
        if (candidate.tabs.has(String(tabId))) {
          session = candidate;
          record = candidate.tabs.get(String(tabId));
          break;
        }
      }
    } else {
      for (const candidate of sessions) {
        record = Array.from(candidate.tabs.values())[0] ?? null;
        if (record) {
          session = candidate;
          break;
        }
      }
    }
    if (!record) {
      return null;
    }
    return this.capturePageScreenshot(session, {
      session_id: session.id,
      tab_id: record.id,
      format: "webp",
      quality: 0.72,
    });
  },

  pauseBrandAgent(uuid, reason = "operator-request") {
    const sessions = this._sessionsForBrand(uuid);
    if (!sessions.length) {
      return this.getAgentBrandSnapshot(uuid);
    }
    for (const session of sessions) {
      BrandAgentFileBroker.cancelChooserGrants(session.jobOwnerId);
      session.paused = true;
      session.pauseReason = String(reason ?? "");
      session.status = "paused";
    }
    BrandCatalog.notifyListeners("status");
    return this.getAgentBrandSnapshot(uuid);
  },

  resumeBrandAgent(uuid) {
    const sessions = this._sessionsForBrand(uuid);
    if (!sessions.length) {
      return this.getAgentBrandSnapshot(uuid);
    }
    for (const session of sessions) {
      session.paused = false;
      session.pauseReason = "";
      session.handoff = null;
      session.status = "active";
      for (const record of session.tabs.values()) {
        if (record.state === "handoff") {
          record.state = "active";
        }
      }
      for (const waiter of session.handoffWaiters) {
        waiter.resolve({ ok: false, reason: "resumed" });
      }
    }
    BrandCatalog.notifyListeners("status");
    return this.getAgentBrandSnapshot(uuid);
  },

  async stopBrandAgent(uuid) {
    const sessions = this._sessionsForBrand(uuid);
    if (!sessions.length) {
      return { ok: true, agent: "idle" };
    }
    await Promise.all(sessions.map(session =>
      this._stopSession(session, { keepTabs: "none", reason: "operator-stop" }),
    ));
    return { ok: true, agent: "idle" };
  },

  async takeOverBrandAgent(uuid, tabId = null, targetWindow = null) {
    const sessions = this._sessionsForBrand(uuid);
    if (!sessions.length) {
      return { ok: false, agent: "idle", reason: "no-active-session" };
    }
    let session = sessions.find(s => s.handoff) ?? sessions[0];
    if (tabId) {
      session = sessions.find(s => s.tabs.has(String(tabId))) ?? session;
    }
    const records = Array.from(session.tabs.values());
    const selected = tabId
      ? records.find(record => record.id === tabId)
      : records.find(record => record.id === session.handoff?.tab_id) ?? records[0];
    if (tabId && !selected) {
      throw agentError("tab_not_found", "Unknown handoff tab");
    }
    session.leaseEpoch = this._allocateLeaseEpoch();
    session.status = "taken-over";
    this._publishContentPolicies();
    BrandAgentFileBroker.cancelChooserGrants(session.jobOwnerId);
    for (const dialog of session.pendingDialogs.values()) {
      this._resolveDialog(dialog, { accept: false, promptText: "" });
    }
    for (const record of session.tabs.values()) {
      record.cancelFetch?.();
      this._cancelTabObservers(record, "taken-over");
    }
    await Promise.allSettled([
      session.sessionQueue?.drain?.() ?? Promise.resolve(),
      ...Array.from(session.tabs.values(), record => record.actionQueue?.drain?.() ?? Promise.resolve()),
      ...Array.from(session.tabReleases),
    ]);
    for (const record of session.tabs.values()) {
      await this._releaseTabInput(session, record).catch(console.error);
      this._clearAgentTabLease(record);
      markAgentTabAttributes(record.tab, { owned: false, ephemeral: false });
      this._tabsById.delete(record.id);
      this._poolTabs.delete(record.id);
      if (record.tab) {
        this._tabByElement.delete(record.tab);
      }
      this._sharedTabs.delete(record.tab);
      this._wakeTabClaimWaiters(record.id);
    }
    clearTimeout(session.expiryTimer);
    if (session.orphanTimer != null) {
      clearTimeout(session.orphanTimer);
      session.orphanTimer = null;
    }
    session._unbindEventListener?.();
    this._brandLocks.releaseAllForSession(session.id);
    this._sessions.delete(session.id);
    this._jobOwnerIds.delete(session.jobOwnerId);
    this._wakeBrandSlotWaiters(session.brandUuid);
    let revealed = !selected;
    try {
      if (selected?.tab?.isConnected) {
        const window = selected.tab.ownerGlobal ?? targetWindow;
        const controller = lazy.BrandWindowController.forWindow(window);
        if (controller?.switchBrand(uuid)) {
          window.gBrowser.showTab(selected.tab);
          window.gBrowser.selectedTab = selected.tab;
          revealed = window.gBrowser.selectedTab === selected.tab;
          if (revealed) {
            window.focus();
          }
        }
      }
    } finally {
      for (const waiter of session.handoffWaiters) {
        waiter.resolve({ ok: revealed, reason: revealed ? "" : "tab_unavailable" });
      }
      await BrandAgentFileBroker.cleanupSession(session.id).catch(console.error);
      BrandCatalog.notifyListeners("status");
    }
    if (!revealed) {
      throw agentError("handoff_failed", "Could not reveal the selected agent tab");
    }
    return {
      ok: true,
      agent: "idle",
      tab_id: selected?.id ?? null,
      browsing_context_id: numberOrZero(selected?.browser?.browsingContext?.id),
    };
  },

  async stopAllSessions() {
    await Promise.all([...this._sessions.values()].map(session => this._stopSession(session)));
  },

  async shutdown() {
    if (!this._initialized && !this._initPromise) {
      return;
    }
    await this._initPromise?.catch(() => {});
    this._initialized = false;
    if (this._observerRegistered) {
      this._observerRegistered = false;
      for (const topic of [
        "domwindowopened",
        "http-on-modify-request",
        "brandbrowser-agent-prompt",
        "brandbrowser-agent-webauthn",
        "brandbrowser-agent-auth",
        "brandbrowser-agent-blocked-action",
      ]) {
        try {
          Services.obs.removeObserver(this, topic);
        } catch (ex) {}
      }
    }
    for (const window of Services.wm.getEnumerator("navigator:browser")) {
      this.detachWindow(window);
    }
    this._unsubscribePolicy?.();
    this._unregisterStatusProvider?.();
    this._unregisterStatusProvider = null;
    await Promise.all(Array.from(this._sessions.values(), (session) =>
      this._stopSession(session, { keepTabs: "none", reason: "shutdown" }).catch((ex) =>
        console.error("BrandAgentManager: session shutdown failed", ex),
      ),
    ));
    for (const record of Array.from(this._poolTabs.values())) {
      this._safeCloseAgentTab(record.tab);
    }
    this._poolTabs.clear();
    this._tabsById.clear();
    this._brandLocks.clearAll();
    for (const brandUuid of Array.from(this._brandSlotWaiters.keys())) {
      this._wakeBrandSlotWaiters(brandUuid);
    }
    for (const tabId of Array.from(this._tabClaimWaiters.keys())) {
      this._wakeTabClaimWaiters(tabId);
    }
    this._brandSlotWaiters.clear();
    this._tabClaimWaiters.clear();
    BrandAgentFileBroker.setLeaseValidator(null);
    await BrandAgentFileBroker.shutdown();
    this._unregisterNavigationPolicy?.();
    if (this._actorRegistered) {
      try {
        ChromeUtils.unregisterWindowActor(ACTOR_NAME);
      } catch (ex) {}
      this._actorRegistered = false;
    }
    this._initPromise = null;
  },
};
