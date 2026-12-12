import {
  setTimeout,
  clearTimeout,
} from "resource://gre/modules/Timer.sys.mjs";
import { BrandCatalog } from "resource:///modules/brandbrowser/BrandCatalog.sys.mjs";
import { MIN_USER_CONTEXT_ID } from "resource:///modules/brandbrowser/core/BrandSchema.mjs";
import { FileUtils } from "resource://gre/modules/FileUtils.sys.mjs";
import { BrandAgentFileBroker } from "resource:///modules/brandbrowser/BrandAgentFileBroker.sys.mjs";
import { BrandTunnelManager } from "resource:///modules/brandbrowser/BrandTunnelManager.sys.mjs";
import { resolveBrandUploadRoot } from "resource:///modules/brandbrowser/BrandFileGuard.sys.mjs";
import {
  DOCUMENT_WAIT_STATES,
  isControlLaneMethod,
  isOriginAllowed,
  normalizeAllowedOrigins,
  validateRpcParams,
} from "resource:///modules/brandbrowser/core/BrandAgentProtocol.mjs";

const ACTOR_NAME = "BrandAgent";
const DEFAULT_VIEWPORT = Object.freeze({ width: 1280, height: 800 });
const DEFAULT_SESSION_TTL_MS = 30 * 60 * 1000;
const MAX_SESSION_TTL_MS = 8 * 60 * 60 * 1000;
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
    }
    this._initialized = true;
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
      } else if (window?.addEventListener) {
        window.addEventListener("load", () => {
          if (window.gBrowser) {
            this.attachWindow(window);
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
      if (session.token === value && this.isLeaseCurrent(session.jobOwnerId)) {
        return session;
      }
    }
    return null;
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
    const mutate = (operation, control = controlLane) =>
      this._withSessionMutation(params.session_id, control, operation, params.tab_id);
    switch (method) {
      case "brands.list":
        return this.listAgentBrands();
      case "session.start":
        return this.startSession(params, meta);
      case "session.status":
        return this.sessionStatus(params.session_id);
      case "session.stop":
        return this.stopSession(params.session_id);
      case "tab.open":
        return mutate(session =>
          this.openTab(session, params),
        );
      case "tab.list":
        return this.listTabs(params.session_id);
      case "tab.close":
        return mutate(session =>
          this.closeTab(session, params.tab_id),
        );
      case "tab.release":
        return mutate(session => {
          const record = this._tab(session, params.tab_id);
          if (record.sharedByUser !== true) {
            throw agentError("tab_not_shared", "Only user-shared tabs can be released");
          }
          return this._releaseTab(session, record);
        }, false);
      case "tab.navigate":
        return mutate(session =>
          this.navigateTab(session, params),
        );
      case "page.snapshot":
        return mutate(session =>
          this.capturePageSnapshot(session, params),
        );
      case "page.extract":
      case "page.fetch":
        return mutate(session =>
          this._readPage(session, method, params), false);
      case "input.batch":
        params.deadline_ms = Math.min(params.deadline_ms ?? Infinity, Date.now() + (params.timeout_ms ?? 60000));
        return mutate(session =>
          this._inputBatch(session, params), false);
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
        );
      case "file.stage":
        return mutate(session =>
          this.stageFile(session, params.path),
        );
      case "file.upload":
        return mutate(session =>
          this.uploadFiles(session, params),
        );
      case "page.wait_for":
        return mutate(session =>
          this.waitFor(session, params),
        );
      case "dialog.handle":
        return this.handleDialog(params);
      case "handoff.request": {
        // Serialize entry into handoff. Waiting for the operator must happen
        // outside the queue that takeover itself drains.
        const { response } = await mutate(session => ({
          response: this.requestHumanHandoff(session, params),
        }), false);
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
    const session = this._jobOwnerIds.get(tabJobOwnerId(tab));
    if (session && this.isLeaseCurrent(session.jobOwnerId) &&
        [...session.tabs.values()].some(record => record.tab === tab)) {
      return session.status;
    }
    return this._isShareableTab(tab) && this._sharedTabs.get(tab) === tabUserContextId(tab) ? "shared" : null;
  },

  _attachSharedTab(session, tab) {
    const browser = tab.linkedBrowser;
    this._verifyRouteReady(BrandCatalog.getCachedBrand(session.brandUuid));
    const url = browser.currentURI?.spec;
    const id = "tab-" + randomHexToken(6);
    const rect = browser.getBoundingClientRect?.();
    const viewport = rect?.width > 0 && rect.height > 0 ? normalizeViewport(rect) : DEFAULT_VIEWPORT;
    const origin = /^https?:\/\//iu.test(url) ? new URL(url).origin : null;
    this._leaseBrowser(session, browser, null);
    session.tabs.set(id, {
      id, tab, browser, window: tab.ownerGlobal, viewport, url,
      sessionId: session.id, jobOwnerId: session.jobOwnerId, leaseEpoch: session.leaseEpoch,
      openedAt: Date.now(), snapshotGen: 0, sharedByUser: true, sharedOrigin: origin,
      sharedContextId: browser.browsingContext.id,
    });
  },

  _removeSessionTab(session, record) {
    if (!session.tabs.delete(record.id)) {
      return;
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

  async _releaseTab(session, record, drain = null) {
    record.cancelFetch?.();
    this._removeSessionTab(session, record);
    this._sharedTabs.delete(record.tab);
    for (const dialog of session.pendingDialogs.values()) {
      if (dialog.tabId === record.id) {
        this._resolveDialog(dialog, { accept: false, promptText: "" });
      }
    }
    const release = (async () => {
      await drain?.catch(() => {});
      await this._releaseTabInput(session, record).catch(console.error);
      this._clearAgentTabLease(record);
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
    return { ok: true, released: true };
  },

  async listAgentBrands() {
    await BrandCatalog.init();
    const brands = await BrandCatalog.listBrands();
    return {
      brands: brands.map((brand) => {
        const session = this._sessionForBrand(brand.uuid);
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
          active_session_id: session?.id ?? null,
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
    client_name = "",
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
      throw agentError("agent_not_allowed", `Profile ${record.name} does not allow agent automation`);
    }
    const allowedOrigins = intersectPolicyOrigins(record.allowedOrigins, allowed_origins);
    if ([...this._sessions.values()].some(session => session.brandUuid === record.uuid)) {
      throw agentError("session_exists", "This profile already has an active agent session");
    }

    const ttl = Math.max(
      1,
      Math.min(MAX_SESSION_TTL_MS, Number(ttl_ms) || DEFAULT_SESSION_TTL_MS),
    );
    const id = "ba-" + randomHexToken(12);
    const jobOwnerId = this._allocateJobOwnerId();
    const leaseEpoch = this._allocateLeaseEpoch();
    const expiresAt = Date.now() + ttl;
    const session = {
      id,
      token: randomHexToken(32),
      jobOwnerId,
      leaseEpoch,
      brandUuid: record.uuid,
      brandName: record.name,
      userContextId: record.userContextId,
      uploadRoot: resolveBrandUploadRoot(record.uuid) ?? record.uploadDir ?? "",
      allowedOrigins,
      policyOrigins: [...allowedOrigins],
      createdAt: Date.now(),
      expiresAt,
      ttlMs: ttl,
      clientName: String(client_name ?? ""),
      status: "active",
      paused: false,
      handoff: null,
      handoffWaiters: new Set(),
      tabs: new Map(),
      tabReleases: new Set(),
      stagedAssets: new Map(),
      pendingDialogs: new Map(),
      actionQueue: Promise.resolve(),
      expiryTimer: setTimeout(() => {
        this.expireSession(id).catch((ex) =>
          console.error("BrandAgentManager: session expiry failed", ex),
        );
      }, Math.min(ttl, 0x7fffffff)),
    };
    this._sessions.set(id, session);
    this._jobOwnerIds.set(jobOwnerId, session);
    try {
      for (const tab of this._sharedTabsForBrand(session.userContextId)) {
        this._attachSharedTab(session, tab);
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
    };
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

  _withSessionMutation(sessionId, controlLane, operation, tabId = null) {
    const session = this._session(sessionId);
    if (!controlLane) {
      this._assertSessionMutable(session);
    }
    if (controlLane) {
      return Promise.resolve().then(() => operation(session));
    }
    const epoch = session.leaseEpoch;
    const result = session.actionQueue.then(async () => {
      if (!this.isLeaseCurrent(session.jobOwnerId, epoch)) {
        throw agentError("lease_revoked", "The action belongs to a released lease");
      }
      this._assertSessionMutable(session);
      const record = session.tabs.get(tabId);
      if (!record) {
        return operation(session);
      }
      // An operator releasing this tab only needs to drain its in-flight action.
      record.pendingAction = result;
      try {
        return await operation(session);
      } finally {
        delete record.pendingAction;
      }
    });
    session.actionQueue = result.catch(() => {});
    return result;
  },

  _summarizeTab(record) {
    const browser = record?.browser;
    return {
      tab_id: record?.id ?? "",
      browsing_context_id: numberOrZero(browser?.browsingContext?.id),
      url: browser?.currentURI?.spec ?? record?.url ?? "",
      title: browser?.contentTitle ?? record?.tab?.label ?? "",
      shared_by_user: record?.sharedByUser === true,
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
      handoff: session.handoff ? { ...session.handoff } : null,
      tabs: Array.from(session.tabs.values(), (record) => this._summarizeTab(record)),
      pending_dialogs: Array.from(session.pendingDialogs.values(), summarizeDialog),
      staged_assets: Array.from(session.stagedAssets.values(), (asset) => ({
        asset_id: asset.asset_id,
        name: asset.name,
        size: asset.size,
        sha256: asset.sha256,
      })),
      expires_at: session.expiresAt,
    };
  },

  async stopSession(sessionId) {
    const session = this._session(sessionId);
    await this._stopSession(session, { closeTabs: true, reason: "client-request" });
    return { ok: true };
  },

  async expireSession(sessionId) {
    const session = this._sessions.get(sessionId);
    if (!session || ["stopped", "taken-over"].includes(session.status)) {
      return { ok: true };
    }
    return this._stopSession(session, { closeTabs: true, reason: "expired" });
  },

  _stopSession(session, options = {}) {
    return (session.stopPromise ??= this._finishSession(session, options));
  },

  async _finishSession(session, { closeTabs = true, reason = "stopped" } = {}) {
    if (["stopped", "taken-over"].includes(session.status)) {
      return { ok: true };
    }
    session.status = "stopped";
    this._publishContentPolicies();
    session.stopReason = reason;
    session.paused = true;
    clearTimeout(session.expiryTimer);
    BrandAgentFileBroker.cancelChooserGrants(session.jobOwnerId);
    for (const dialog of Array.from(session.pendingDialogs.values())) {
      this._resolveDialog(dialog, { accept: false, promptText: "" });
    }
    for (const record of session.tabs.values()) {
      record.cancelFetch?.();
    }
    await session.actionQueue;
    await Promise.all(session.tabReleases);
    await Promise.all(Array.from(session.tabs.values(), async (record) => {
      await this._releaseTabInput(session, record).catch(console.error);
      if (!session.tabs.has(record.id)) {
        return;
      }
      if (record.sharedByUser || !closeTabs) {
        this._clearAgentTabLease(record);
      } else if (!record.tab?.closing && record.tab?.isConnected) {
        try {
          record.tab.ownerGlobal.gBrowser.removeTab(record.tab, {
            skipPermitUnload: true, skipSessionStore: true, animate: false, closeWindowWithLastTab: false,
          });
        } catch (ex) {
          console.error("BrandAgentManager: unable to close agent tab", ex);
        }
      }
    }));
    session.tabs.clear();
    await BrandAgentFileBroker.cleanupSession(session.id).catch(console.error);
    this._sessions.delete(session.id);
    this._jobOwnerIds.delete(session.jobOwnerId);
    for (const waiter of Array.from(session.handoffWaiters)) {
      waiter.resolve({ ok: false, reason });
    }
    session.handoffWaiters.clear();
    BrandCatalog.notifyListeners("status");
    return { ok: true };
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
    const tab = window.gBrowser.addTab("about:blank", {
      userContextId: session.userContextId,
      inBackground: true,
      skipAnimation: true,
      triggeringPrincipal: principal,
    });
    const browser = tab.linkedBrowser;
    const id = "tab-" + randomHexToken(6);
    const record = {
      id,
      tab,
      browser,
      window,
      sessionId: session.id,
      jobOwnerId: session.jobOwnerId,
      leaseEpoch: session.leaseEpoch,
      viewport: size,
      blockMedia: block_media,
      url,
      openedAt: Date.now(),
      snapshotGen: 0,
    };
    session.tabs.set(id, record);
    try {
      this._leaseBrowser(session, browser, size);
      if (block_media) {
        this._publishContentPolicies();
      }
      if (url !== "about:blank") {
        browser.loadURI(Services.io.newURI(url), { triggeringPrincipal: principal });
      }
    } catch (ex) {
      session.tabs.delete(id);
      if (block_media) {
        this._publishContentPolicies();
      }
      try {
        window.gBrowser.removeTab(tab, {
          skipPermitUnload: true,
          skipSessionStore: true,
          animate: false,
          closeWindowWithLastTab: false,
        });
      } catch (closeError) {}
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

  listTabs(sessionId) {
    const session = this._session(sessionId);
    return {
      tabs: Array.from(session.tabs.values(), (record) => this._summarizeTab(record)),
    };
  },

  _tab(session, tabId) {
    const record = session.tabs.get(String(tabId ?? ""));
    if (!record || record.tab?.closing || record.tab?.linkedBrowser !== record.browser || !record.browser?.isConnected ||
        record.browser.browsingContext?.agentJobOwnerId !== session.jobOwnerId ||
        tabUserContextId(record.tab) !== session.userContextId) {
      throw agentError("tab_not_found", `Unknown agent tab: ${tabId}`);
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
    const window = record.window ?? record.tab?.ownerGlobal;
    try {
      window?.gBrowser?.removeTab(record.tab, {
        skipPermitUnload: true,
        skipSessionStore: true,
        animate: false,
        closeWindowWithLastTab: false,
      });
    } catch (ex) {
      if (!record.tab?.closing) {
        throw ex;
      }
    }
    this._removeSessionTab(session, record);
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
    let lastState = null;
    while (Date.now() <= deadline) {
      this._assertSessionMutable(session);
      const record = this._tab(session, tab_id);
      const actor = this._actorForTab(record);
      lastState = actor
        ? await actor.pageState({ ref }, {
            ...this._actorContext(session),
            snapshotGen: record.snapshotGen,
          })
        : null;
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
      if (DOCUMENT_WAIT_STATES.includes(state)) {
        matched &&= lastState?.ready_state === state;
      }
      if (ref) {
        if (state === "detached") {
          matched &&= detached;
        } else if (state === "hidden") {
          matched &&= detached || (element?.outcome === "ready" && !element.visible);
        } else {
          matched &&= element?.outcome === "ready";
          if (state === "enabled") {
            matched &&= !element.disabled;
          } else if (state && state !== "attached" && !DOCUMENT_WAIT_STATES.includes(state)) {
            matched &&= element[state] === true;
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
      await new Promise((resolve) => setTimeout(resolve, WAIT_POLL_MS));
    }
    return {
      outcome: "timeout",
      url: lastState?.url ?? "",
      title: lastState?.title ?? "",
      ready_state: lastState?.ready_state ?? "",
    };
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
    const existing = session && [...session.tabs.values()].find(record => record.tab === tab);
    if (existing) {
      return existing;
    }
    try {
      if (!session || !this.isLeaseCurrent(owner) || session.userContextId !== tabUserContextId(tab)) {
        throw agentError("lease_revoked", "Popup does not belong to the current container lease");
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
        if (tab.isConnected && !tab.closing) {
          win.gBrowser.removeTab(tab, {
            skipPermitUnload: true, skipSessionStore: true, animate: false, closeWindowWithLastTab: false,
          });
        }
      });
      this.noteBlockedAction({ kind: "popup", reason: ex.message });
      return null;
    }
    const id = "tab-" + randomHexToken(6);
    const record = {
      id,
      tab,
      browser,
      window: tab.ownerGlobal,
      sessionId: session.id,
      jobOwnerId: session.jobOwnerId,
      leaseEpoch: session.leaseEpoch,
      viewport: { ...DEFAULT_VIEWPORT },
      url: browser.currentURI?.spec ?? "about:blank",
      openedAt: Date.now(),
      snapshotGen: 0,
      popup: true,
    };
    session.tabs.set(id, record);
    BrandCatalog.notifyListeners("status");
    return record;
  },

  _noteTabClosed(tab) {
    const wasShared = this._sharedTabs.delete(tab);
    for (const session of this._sessions.values()) {
      for (const record of Array.from(session.tabs.values())) {
        if (record.tab == tab) {
          this._removeSessionTab(session, record);
          for (const dialog of Array.from(session.pendingDialogs.values())) {
            if (dialog.tabId == record.id) {
              this._resolveDialog(dialog, { accept: false, promptText: "" });
            }
          }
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
    return actor.releaseInput({
      ...this._actorContext(session),
      snapshotGen: record.snapshotGen,
    });
  },

  _statusForBrand(uuid) {
    const session = this._sessionForBrand(uuid);
    if (!session) {
      return { agent: "idle", agentReason: "", agentTabCount: 0 };
    }
    const agent = session.status == "handoff"
      ? "handoff"
      : session.paused || session.status == "paused"
        ? "paused"
        : "active";
    return {
      agent,
      agentReason: session.handoff?.reason ?? session.pauseReason ?? "",
      agentTabCount: session.tabs.size,
    };
  },

  getAgentBrandSnapshot(uuid) {
    const session = this._sessionForBrand(uuid);
    const brand = BrandCatalog.getCachedBrand(uuid);
    if (!session) {
      return {
        uuid,
        brand: brand ?? null,
        agent: "idle",
        agentReason: "",
        agentTabCount: 0,
        session_id: null,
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
      status: session.status,
      expires_at: session.expiresAt,
      tabs: Array.from(session.tabs.values(), (record) => this._summarizeTab(record)),
      pending_dialogs: Array.from(session.pendingDialogs.values(), summarizeDialog),
      handoff: session.handoff ? { ...session.handoff } : null,
    };
  },

  async captureAgentWatchFrame(uuid, tabId = null) {
    const session = this._sessionForBrand(uuid);
    if (!session) {
      return null;
    }
    const record = tabId
      ? session.tabs.get(String(tabId))
      : Array.from(session.tabs.values())[0];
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
    const session = this._sessionForBrand(uuid);
    if (!session) {
      return this.getAgentBrandSnapshot(uuid);
    }
    BrandAgentFileBroker.cancelChooserGrants(session.jobOwnerId);
    session.paused = true;
    session.pauseReason = String(reason ?? "");
    session.status = "paused";
    BrandCatalog.notifyListeners("status");
    return this.getAgentBrandSnapshot(uuid);
  },

  resumeBrandAgent(uuid) {
    const session = this._sessionForBrand(uuid);
    if (!session) {
      return this.getAgentBrandSnapshot(uuid);
    }
    session.paused = false;
    session.pauseReason = "";
    session.handoff = null;
    session.status = "active";
    for (const waiter of session.handoffWaiters) {
      waiter.resolve({ ok: false, reason: "resumed" });
    }
    BrandCatalog.notifyListeners("status");
    return this.getAgentBrandSnapshot(uuid);
  },

  async stopBrandAgent(uuid) {
    const session = this._sessionForBrand(uuid);
    if (!session) {
      return { ok: true, agent: "idle" };
    }
    await this._stopSession(session, { closeTabs: true, reason: "operator-stop" });
    return { ok: true, agent: "idle" };
  },

  async takeOverBrandAgent(uuid, tabId = null, targetWindow = null) {
    const session = this._sessionForBrand(uuid);
    if (!session) {
      return { ok: false, agent: "idle", reason: "no-active-session" };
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
    }
    await session.actionQueue;
    await Promise.all(session.tabReleases);
    for (const record of session.tabs.values()) {
      await this._releaseTabInput(session, record).catch(console.error);
      this._clearAgentTabLease(record);
      this._sharedTabs.delete(record.tab);
    }
    clearTimeout(session.expiryTimer);
    this._sessions.delete(session.id);
    this._jobOwnerIds.delete(session.jobOwnerId);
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
      this._stopSession(session, { closeTabs: true, reason: "shutdown" }).catch((ex) =>
        console.error("BrandAgentManager: session shutdown failed", ex),
      ),
    ));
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
