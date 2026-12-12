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
  ensureBrandDownloadRoot,
  ensureBrandRoots,
  resolveBrandDownloadRoot,
  resolveBrandUploadRoot,
} from "resource:///modules/brandbrowser/BrandFileGuard.sys.mjs";
import {
  normalizeCookieRecord,
  normalizeSessionOverrides,
  sanitizeTraceEvent,
} from "resource:///modules/brandbrowser/core/BrandAgentAdminLogic.mjs";
import {
  AGENT_EPHEMERAL_ATTR,
  AGENT_HANDOFF_ATTR,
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
  constantTimeStringEqual,
  isBrandAllowedByAcl,
} from "resource:///modules/brandbrowser/core/BrandAgentAuthLogic.mjs";
import {
  TabConsoleRing,
  TabNavigationTracker,
  TabNetworkRing,
  classifyResourceType,
  extractUrlOrigin,
  formatBlockAttribution,
  matchUrlPattern,
  normalizeDialogPolicy,
  nsResultName,
  parseWwwAuthenticate,
  resolveDialogPolicyDecision,
} from "resource:///modules/brandbrowser/core/BrandAgentObservers.mjs";
import {
  DOCUMENT_WAIT_STATES,
  intersectOriginPolicies,
  isControlLaneMethod,
  isDomAccessAllowed,
  isNavigationAllowed,
  isObserverLaneMethod,
  isOriginAllowed,
  isSubframeAllowed,
  normalizeAllowedOrigins,
  parseOriginPattern,
  validateRpcParams,
} from "resource:///modules/brandbrowser/core/BrandAgentProtocol.mjs";

const ACTOR_NAME = "BrandAgent";
const DEFAULT_VIEWPORT = Object.freeze({ width: 1280, height: 800 });
const RELEASE_INPUT_TIMEOUT_MS = 500;
const MAX_DIRECT_UPLOAD_BYTES = 64 * 1024 * 1024;
const MAX_STAGED_FILES = 64;
const MAX_STAGED_BYTES = 512 * 1024 * 1024;
const WAIT_POLL_MS = 50;
const DIALOG_UNWIND_TIMEOUT_MS = 500;
const NETWORK_IDLE_DEFAULT_MS = 500;
const MAX_BLOCKED_PROMPTS = 50;
const AUTH_PROMPT_TIMEOUT_MS = 60000;

function extractBrowsingContextFromSubject(subject) {
  if (!subject) {
    return null;
  }
  try {
    if (typeof Ci !== "undefined" && Ci.nsIPropertyBag2 && typeof subject.QueryInterface === "function") {
      try {
        const bag = subject.QueryInterface(Ci.nsIPropertyBag2);
        const bc = bag.getProperty("browsingContext");
        if (bc) {
          return bc;
        }
      } catch {}
    }
  } catch {}
  const unwrapped = subject.wrappedJSObject ?? subject;
  if (unwrapped?.browsingContext) {
    return unwrapped.browsingContext;
  }
  if (unwrapped && "top" in unwrapped && "agentJobOwnerId" in unwrapped) {
    return unwrapped;
  }
  return null;
}

function readPropertyBagBool(subject, name, fallback = false) {
  try {
    if (typeof Ci !== "undefined" && Ci.nsIPropertyBag2 && typeof subject?.QueryInterface === "function") {
      return Boolean(subject.QueryInterface(Ci.nsIPropertyBag2).getPropertyAsBool(name));
    }
  } catch {}
  const unwrapped = subject?.wrappedJSObject ?? subject;
  return unwrapped && name in unwrapped ? Boolean(unwrapped[name]) : fallback;
}

function collectChannelHeaders(channel, kind = "request") {
  const list = [];
  const fn = kind === "response" ? "visitResponseHeaders" : "visitRequestHeaders";
  if (typeof channel?.[fn] !== "function") {
    return list;
  }
  try {
    channel[fn]({
      visitHeader(name, value) {
        list.push([name, value]);
      },
    });
  } catch {
    try {
      channel[fn]((name, value) => list.push([name, value]));
    } catch {}
  }
  return list;
}

function channelCorrelationKey(channel) {
  if (!channel) {
    return null;
  }
  try {
    if (typeof Ci !== "undefined" && Ci.nsIIdentChannel && channel instanceof Ci.nsIIdentChannel) {
      return channel.channelId;
    }
  } catch {}
  if (channel.channelId != null) {
    return channel.channelId;
  }
  return channel;
}

function isSuccessNsResult(status) {
  const num = Number(status ?? 0) >>> 0;
  if (num === 0) {
    return true;
  }
  try {
    if (typeof Components !== "undefined" && typeof Components.isSuccessCode === "function") {
      return Components.isSuccessCode(num);
    }
  } catch {}
  return (num & 0x80000000) === 0;
}

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  BrandAgentAdmin: "resource:///modules/brandbrowser/BrandAgentAdmin.sys.mjs",
  BrandAgentAudit: "resource:///modules/brandbrowser/BrandAgentAudit.sys.mjs",
  BrandRouter: "resource:///modules/brandbrowser/BrandRouter.sys.mjs",
  BrandWindowController: "resource:///modules/brandbrowser/BrandWindowController.sys.mjs",
  BrowserWindowTracker: "resource:///modules/BrowserWindowTracker.sys.mjs",
  Downloads: "resource://gre/modules/Downloads.sys.mjs",
});

function sha256HexString(value) {
  if (typeof Cc !== "undefined" && Cc?.["@mozilla.org/security/hash;1"] && typeof Ci !== "undefined" && Ci?.nsICryptoHash) {
    if (!tokenEncoder) {
      tokenEncoder = new TextEncoder();
    }
    const hasher = Cc["@mozilla.org/security/hash;1"].createInstance(Ci.nsICryptoHash);
    hasher.init(Ci.nsICryptoHash.SHA256);
    const bytes = value instanceof Uint8Array ? value : tokenEncoder.encode(String(value ?? ""));
    hasher.update(bytes, bytes.length);
    const raw = hasher.finish(false);
    let hex = "";
    for (let i = 0; i < raw.length; i++) {
      hex += raw.charCodeAt(i).toString(16).padStart(2, "0");
    }
    return hex;
  }
  // Fallback for Node VM tests without XPCOM nsICryptoHash.
  const str = value instanceof Uint8Array ? new TextDecoder().decode(value) : String(value ?? "");
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (ch + i), 0x85ebca6b) >>> 0;
  }
  return (h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0")).repeat(4);
}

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

let tokenEncoder = null;

function sha256Digest(value) {
  if (typeof Cc !== "undefined" && Cc?.["@mozilla.org/security/hash;1"] && typeof Ci !== "undefined" && Ci?.nsICryptoHash) {
    if (!tokenEncoder) {
      tokenEncoder = new TextEncoder();
    }
    const hasher = Cc["@mozilla.org/security/hash;1"].createInstance(Ci.nsICryptoHash);
    hasher.init(Ci.nsICryptoHash.SHA256);
    const bytes = tokenEncoder.encode(String(value ?? ""));
    hasher.update(bytes, bytes.length);
    return hasher.finish(false);
  }
  return String(value ?? "");
}

function constantTimeEqual(a, b) {
  const sa = String(a ?? "");
  const sb = String(b ?? "");
  if (!sa || !sb) {
    return false;
  }
  return constantTimeStringEqual(sha256Digest(sa), sha256Digest(sb));
}

function tabWindow(tab, fallback = null) {
  return tab?.ownerGlobal ?? tab?.ownerDocument?.defaultView ?? fallback;
}

function markAgentTabAttributes(tab, { owned = true, ephemeral = true, handoff = false } = {}) {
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
  if (handoff) {
    tab.setAttribute(AGENT_HANDOFF_ATTR, "1");
  } else {
    tab.removeAttribute?.(AGENT_HANDOFF_ATTR);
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

function policyForTab(session, record) {
  const sharedOrigins = [];
  if (record?.sharedByUser && record.sharedOrigin && record.sharedContextId &&
      record.sharedContextId === record.browser?.browsingContext?.id) {
    sharedOrigins.push(record.sharedOrigin);
  }
  return {
    navigateAllow: session?.allowedOrigins ?? [],
    frameAllow: session?.frameOrigins ?? [],
    allowKnownEmbeds: session?.allowKnownEmbeds !== false,
    extraOrigins: session?.extraOrigins ?? [],
    extraOriginsExpiresAt: session?.extraOriginsExpiresAt ?? null,
    sharedOrigins,
  };
}

function originsForTab(session, record) {
  const policy = policyForTab(session, record);
  const now = Date.now();
  const activeExtra = (policy.extraOrigins.length && (policy.extraOriginsExpiresAt == null || now < policy.extraOriginsExpiresAt))
    ? policy.extraOrigins
    : [];
  return [...policy.navigateAllow, ...activeExtra, ...policy.sharedOrigins];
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
  const intersected = intersectOriginPolicies(baseline, requested);
  if (intersected.length !== requested.length) {
    const allowedSet = new Set(intersected);
    const denied = requested.filter(origin => !allowedSet.has(origin));
    throw agentError(
      "origin_not_allowed",
      `Requested origins exceed the profile policy: ${denied.join(", ")}`,
    );
  }
  return intersected;
}

export const BrandAgentManager = {
  _initialized: false,
  _actorRegistered: false,
  _sessions: new Map(),
  _handoffs: new Map(),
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
  _recoveredSessions: new Map(),
  _secretNonces: new Map(),
  _downloadsList: null,
  _downloadsView: null,
  _trackedDownloads: new WeakMap(),
  _cookieFlushTimers: new Map(),
  _sessionCookieKey: null,
  _dailyBackupTimer: null,
  _nextDownloadSeq: 0,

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
      let policyUpdated = false;
      for (const session of this._sessions.values()) {
        const brand = BrandCatalog.getCachedBrand(session.brandUuid);
        if (!brand?.agentAllowed || brand.archived || BrandCatalog.isDeletionPendingCached(session.brandUuid) ||
            resolveBrandUploadRoot(session.brandUuid) !== session.uploadRoot) {
          this._stopSession(session, { reason: "policy-changed" }).catch(console.error);
          continue;
        }
        const brandNav = normalizeAllowedOrigins(brand.allowedOrigins);
        const brandFrames = normalizeAllowedOrigins(brand.frameOrigins ?? []);
        if (session.requestedNarrowOrigins) {
          // Narrowed session: keep its narrowed subset intersected with current brand policy.
          const narrowed = intersectOriginPolicies(brandNav, session.policyOrigins);
          session.allowedOrigins = [...narrowed];
          session.policyOrigins = [...narrowed];
        } else {
          // Non-narrowed session: live-propagate both additions and removals immediately (#10).
          session.allowedOrigins = [...brandNav];
          session.policyOrigins = [...brandNav];
        }
        session.frameOrigins = [...brandFrames];
        session.allowKnownEmbeds = brand.allowKnownEmbeds !== false;
        policyUpdated = true;
      }
      if (policyUpdated) {
        this._publishContentPolicies();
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
      Services.obs.addObserver(this, "http-on-examine-response");
      Services.obs.addObserver(this, "http-on-examine-cached-response");
      Services.obs.addObserver(this, "http-on-stop-request");
      Services.obs.addObserver(this, "brandbrowser-agent-prompt");
      Services.obs.addObserver(this, "brandbrowser-agent-webauthn");
      Services.obs.addObserver(this, "brandbrowser-agent-auth");
      Services.obs.addObserver(this, "brandbrowser-agent-blocked-action");
      Services.obs.addObserver(this, "cookie-changed");
      Services.obs.addObserver(this, "quit-application-granted");
    }
    for (const h of this._handoffs.values()) {
      clearTimeout(h.timer);
      h.timer = null;
    }
    this._handoffs.clear();
    for (const window of Services.wm.getEnumerator("navigator:browser")) {
      this.attachWindow(window);
      this._sweepStrayAgentTabs(window);
    }
    await this._initDownloadsObserver().catch(console.error);
    await this._loadRecoveredSessions().catch(console.error);
    await this._restoreAllPersistedSessionCookies().catch(console.error);
    this._scheduleDailyCatalogBackup();
    this._initialized = true;
  },

  _safeCloseAgentTab(tab) {
    const win = tabWindow(tab);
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
      Cu.reportError?.(ex);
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
          events: {
            DOMWindowCreated: { capture: true },
            DOMContentLoaded: { capture: true },
          },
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
      this._onHttpModifyRequest(subject);
      return;
    }
    if (topic == "http-on-examine-response" || topic == "http-on-examine-cached-response") {
      this._onHttpExamineResponse(subject);
      return;
    }
    if (topic == "http-on-stop-request") {
      this._onHttpStopRequest(subject);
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
    if (topic == "brandbrowser-agent-webauthn" || topic == "brandbrowser-agent-auth") {
      this._handleBlockedPromptObserver(topic, subject, data);
      return;
    }
    if (topic == "brandbrowser-agent-blocked-action") {
      this.noteBlockedAction({
        kind: "blocked-action",
        subject,
        data,
      });
      return;
    }
    if (topic == "cookie-changed") {
      this._onCookieChanged(subject);
      return;
    }
    if (topic == "quit-application-granted") {
      this._flushAllPersistedSessionCookies().catch(() => {});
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
    const isTopDoc = info?.externalContentPolicyType === Ci.nsIContentPolicy.TYPE_DOCUMENT;
    const isSubDoc = info?.externalContentPolicyType === Ci.nsIContentPolicy.TYPE_SUBDOCUMENT;
    if (!info || (!isTopDoc && !isSubDoc)) {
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
    const policy = policyForTab(session, record);
    return isSubDoc
      ? isSubframeAllowed(uri?.spec, policy)
      : isNavigationAllowed(uri?.spec, policy);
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
      const found = this._findTabForChannel(oldChannel) ?? this._findTabForChannel(newChannel);
      const oldKey = channelCorrelationKey(oldChannel);
      const newUrl = newChannel?.URI?.spec ?? "";
      const isDoc = oldChannel?.loadInfo?.externalContentPolicyType === Ci.nsIContentPolicy.TYPE_DOCUMENT;
      const isSubdoc = oldChannel?.loadInfo?.externalContentPolicyType === Ci.nsIContentPolicy.TYPE_SUBDOCUMENT;
      if (this._mayLoadDocument(newChannel.URI, oldChannel.loadInfo) &&
          this._mayLoadDocument(newChannel.URI, newChannel.loadInfo)) {
        result = Cr.NS_OK;
        if (found) {
          let redirectStatus = null;
          try {
            redirectStatus = oldChannel.QueryInterface?.(Ci.nsIHttpChannel)?.responseStatus ?? null;
          } catch {}
          found.record.network?.recordFinished({ key: oldKey, status: redirectStatus });
          if (isDoc) {
            found.record.activeNavigation?.noteRedirect(newUrl);
          }
        }
      } else {
        if (found) {
          const stage = isSubdoc ? "subframe" : "redirect";
          const attribution = formatBlockAttribution({ url: newUrl, stage });
          found.record.network?.recordBlocked({
            key: oldKey,
            url: newUrl,
            reason: attribution.reason,
            stage,
            type: isSubdoc ? "subdocument" : "document",
          });
          if (isDoc) {
            found.record.activeNavigation?.noteBlocked(attribution);
          }
        }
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
    // Security invariant (#10): DOM refs and page.evaluate are NEVER allowed inside
    // KNOWN_EMBEDS or frame_allow-only third-party frames unless explicitly in navigate_allow.
    const policy = policyForTab(session, record);
    if (!record || !principal || principal.isSystemPrincipal ||
        principal.originAttributes.privateBrowsingId ||
        principal.originAttributes.userContextId !== session.userContextId ||
        !isDomAccessAllowed(url, policy)) {
      return false;
    }
    if (url === "about:blank") {
      return Boolean(principal.isNullPrincipal || isDomAccessAllowed(principal.originNoSuffix, policy));
    }
    let parsedUrlOrigin = "";
    try {
      parsedUrlOrigin = new URL(url).origin;
    } catch {
      return false;
    }
    // Verify principal origin matches the already-authorized document URL origin so
    // path-prefixed navigate_allow rules (e.g. https://example.com/app/*) succeed (#10).
    return principal.originNoSuffix === parsedUrlOrigin;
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
    let matched = null;
    for (const session of this._sessions.values()) {
      const equal = constantTimeEqual(session.token, value);
      if (equal && this.isLeaseCurrent(session.jobOwnerId) && !matched) {
        matched = session;
      }
    }
    return matched;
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
    if (!record) {
      return;
    }
    if (record.pendingAuthPrompt) {
      const pending = record.pendingAuthPrompt;
      record.pendingAuthPrompt = null;
      pending.resolve?.({ ok: false, username: "", password: "" });
    }
    record.pendingAuthChallenge = null;
    if (record.beforeUnloadOverrideTimer != null) {
      clearTimeout(record.beforeUnloadOverrideTimer);
      record.beforeUnloadOverrideTimer = null;
    }
    record.beforeUnloadOverride = null;
    if (!record.activeObservers) {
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
    const startedAt = Date.now();
    const validation = validateRpcParams(method, params);
    if (!validation.ok) {
      throw agentError("invalid_params", validation.errors.join("; "), { rpcCode: -32602 });
    }
    // Optional nulls from JSON clients use the same handler defaults as omitted fields.
    params = Object.fromEntries(Object.entries(params).filter(([, value]) => value != null));
    let result;
    try {
      result = await this._dispatchCore(method, params, meta);
    } catch (err) {
      const traceSession = params.session_id ? this._sessions.get(String(params.session_id)) : null;
      if (traceSession && (traceSession.trace || traceSession.onErrorScreenshot)) {
        const isSecretMethod = method === "input.fill_secret" ||
          method === "input.inspect_secret_target" ||
          method === "input.fill_http_auth";
        const errShot = (method !== "page.screenshot" && !isSecretMethod)
          ? await this._maybeAttachErrorScreenshot(traceSession, method, params).catch(() => null)
          : null;
        if (errShot && err && typeof err === "object") {
          err.agentData = { ...(err.agentData ?? {}), error_screenshot: errShot };
        }
        if (traceSession.trace) {
          this._recordTraceAction(traceSession, {
            method,
            tab_id: params.tab_id ?? null,
            ref: params.ref ?? null,
            url: params.tab_id ? (traceSession.tabs.get(String(params.tab_id))?.browser?.currentURI?.spec ?? "") : "",
            outcome: "error",
            error_code: err?.agentCode ?? "internal_error",
            detail: err?.message ?? String(err),
            ms: Date.now() - startedAt,
            ...(errShot ? { error_screenshot: errShot } : {}),
          }).catch(() => {});
        }
      }
      throw err;
    }
    const traceSession = params.session_id ? this._sessions.get(String(params.session_id)) : null;
    if (traceSession && (traceSession.trace || traceSession.onErrorScreenshot)) {
      const failedOutcome = result && typeof result === "object" && typeof result.outcome === "string" &&
        !["done", "ready", "matched", "ok", "filled"].includes(result.outcome);
      const isSecretMethod = method === "input.fill_secret" ||
        method === "input.inspect_secret_target" ||
        method === "input.fill_http_auth";
      let errShot = null;
      if (failedOutcome && method !== "page.screenshot" && !isSecretMethod) {
        errShot = await this._maybeAttachErrorScreenshot(traceSession, method, params).catch(() => null);
        if (errShot) {
          result.error_screenshot = errShot;
        }
      }
      if (traceSession.trace) {
        const rec = params.tab_id ? traceSession.tabs.get(String(params.tab_id)) : null;
        this._recordTraceAction(traceSession, {
          method,
          tab_id: params.tab_id ?? null,
          ref: params.ref ?? null,
          url: rec?.browser?.currentURI?.spec ?? result?.url ?? "",
          outcome: result?.outcome ?? "ok",
          detail: failedOutcome ? (result?.detail ?? "") : "",
          ms: Date.now() - startedAt,
          ...(errShot ? { error_screenshot: errShot } : {}),
          ...(method === "page.snapshot" && result?.compact_tree ? { snapshot_lines: result.compact_tree } : {}),
          ...(rec?.network ? {
            network_summary: {
              total: rec.network.entries?.length ?? 0,
              in_flight: rec.network.inFlight?.size ?? 0,
            },
          } : {}),
        }).catch(() => {});
      }
    }
    return result;
  },

  async _dispatchCore(method, params = {}, meta = {}) {
    const controlLane = isControlLaneMethod(method) || meta.controlLane === true;
    const observerLane = isObserverLaneMethod(method);
    const mutate = (operation, { control = controlLane, captureTabDelta = false, allowDuringHandoff = false } = {}) =>
      this._withSessionMutation(params.session_id, control, operation, params.tab_id, { captureTabDelta, allowDuringHandoff });
    switch (method) {
      case "brands.list":
        return this.listAgentBrands(meta);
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
      case "page.find": {
        const session = this._session(params.session_id);
        this._touchSession(session);
        if (!observerLane) {
          this._assertSessionMutable(session);
        }
        return this.findElements(session, params);
      }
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
        { allowDuringHandoff: true });
      case "page.save_pdf":
        return mutate(session =>
          this.savePagePdf(session, params),
        );
      case "page.evaluate":
        return mutate(session =>
          this.evaluatePage(session, params),
        );
      case "downloads.list": {
        const session = this._session(params.session_id);
        this._touchSession(session);
        return this.listDownloads(session, params);
      }
      case "downloads.read": {
        const session = this._session(params.session_id);
        this._touchSession(session);
        return this.readDownload(session, params);
      }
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
      case "input.inspect_secret_target":
        return mutate(session =>
          this.inspectSecretTarget(session, params),
        );
      case "input.fill_secret":
        return mutate(session =>
          this.fillSecret(session, params),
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
      case "input.fill_http_auth":
        return this.fillHttpAuth(params);
      case "network.log":
        return this.networkLog(params);
      case "network.capture":
        return this.networkCapture(params);
      case "network.body":
        return this.networkBody(params);
      case "console.log":
        return this.consoleLog(params);
      case "handoff.request": {
        // Await handoff entry INSIDE mutate so record.actionQueue stays locked until
        // agentJobOwnerId=0 and record.state="handoff" are committed; only the optional
        // long-poll wait runs outside the queue (#13).
        const entered = await mutate(session =>
          this._enterHumanHandoff(session, params),
        { control: false });
        if (!params.wait) {
          const { effective_timeout_s: _ignored, ...rest } = entered;
          return rest;
        }
        const resolved = await this.handoffWait({
          session_id: params.session_id,
          handoff_id: entered.handoff_id,
          timeout_s: entered.effective_timeout_s,
        });
        return {
          ok: resolved.status === "returned" || resolved.status === "taken_over",
          handoff_id: entered.handoff_id,
          status: resolved.status,
          lease_epoch: resolved.lease_epoch,
          reason: resolved.status,
        };
      }
      case "handoff.status":
        return this.handoffStatus(params);
      case "handoff.wait":
        return this.handoffWait(params);
      case "handoff.complete":
        return this.completeHandoff(params, meta);
      case "brand.policy.add_origin":
        return this.modifyBrandPolicyOrigin("add", params, meta);
      case "brand.policy.remove_origin":
        return this.modifyBrandPolicyOrigin("remove", params, meta);
      case "brand.create":
        return this._admin().createBrand(params, this._adminHooks(meta));
      case "brand.update":
        return this._admin().updateBrand(params, this._adminHooks(meta));
      case "brand.clone":
        return this._admin().cloneBrand(params, this._adminHooks(meta));
      case "brand.delete":
        return this._admin().deleteBrand(params, this._adminHooks(meta));
      case "brand.export":
        return this._admin().exportBrand(params, this._adminHooks(meta));
      case "brand.import":
        return this._admin().importBrand(params, this._adminHooks(meta));
      case "brand.cookies.export":
        return this._admin().exportCookies(params, this._adminHooks(meta));
      case "brand.cookies.import":
        return this._admin().importCookies(params, this._adminHooks(meta));
      case "brand.storage.export":
        return this._admin().exportStorage(params, this._adminHooks(meta));
      case "brand.storage.import":
        return this._admin().importStorage(params, this._adminHooks(meta));
      case "catalog.backup":
        return this._admin().backupCatalog(params, this._adminHooks(meta));
      case "catalog.restore":
        return this._admin().restoreCatalog(params, this._adminHooks(meta));
      default:
        throw agentError("method_not_found", `Unknown agent RPC method: ${method}`, { rpcCode: -32601 });
    }
  },

  _admin() {
    return this._adminOverride ?? lazy.BrandAgentAdmin;
  },

  _adminHooks(meta = {}) {
    return {
      meta,
      stopBrandSessions: (brandUuid, reason) => this._stopBrandSessions(brandUuid, reason),
      stopAllSessions: () => this.stopAllSessions(),
      notifyLiveSessions: () => this._publishContentPolicies(),
    };
  },

  async _stopBrandSessions(brandUuid, reason = "brand-deleted") {
    const victims = [...this._sessions.values()].filter(s => s.brandUuid === brandUuid);
    await Promise.all(victims.map(s => this._stopSession(s, { keepTabs: "none", reason }).catch(() => {})));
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
    window = tabWindow(tab),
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
      network: new TabNetworkRing(),
      console: new TabConsoleRing(),
      dialogWaiters: new Set(),
      promptBlockedWaiters: new Set(),
      suspendedAction: null,
      activeNavigation: null,
      beforeUnloadOverride: null,
      beforeUnloadOverrideTimer: null,
      lastAutoHandledDialog: null,
      autoDialogSeq: 0,
      pendingAuthChallenge: null,
      pendingAuthPrompt: null,
      _progressListener: null,
      _onDomContentLoaded: null,
    };
    session.tabs.set(id, record);
    this._tabsById.set(id, record);
    if (tab) {
      this._tabByElement.set(tab, record);
    }
    this._attachTabListeners(record);
    return record;
  },

  _attachTabListeners(record) {
    const browser = record?.browser;
    if (!browser || record._progressListener) {
      return;
    }
    if (typeof browser.addProgressListener === "function") {
      const listener = {
        QueryInterface: ChromeUtils.generateQI(["nsIWebProgressListener", "nsISupportsWeakReference"]),
        onLocationChange(webProgress, request, location) {
          if (!webProgress?.isTopLevel) {
            return;
          }
          const spec = location?.spec ?? browser.currentURI?.spec ?? "";
          record.url = spec || record.url;
          record.activeNavigation?.noteCommit(spec);
        },
        onStateChange(webProgress, request, stateFlags, status) {
          if (!webProgress?.isTopLevel) {
            return;
          }
          const STATE_START = Ci?.nsIWebProgressListener?.STATE_START ?? 0x1;
          const STATE_STOP = Ci?.nsIWebProgressListener?.STATE_STOP ?? 0x10;
          const STATE_IS_WINDOW = Ci?.nsIWebProgressListener?.STATE_IS_WINDOW ?? 0x80000;
          const STATE_IS_NETWORK = Ci?.nsIWebProgressListener?.STATE_IS_NETWORK ?? 0x40000;
          if ((stateFlags & STATE_START) && ((stateFlags & STATE_IS_WINDOW) || (stateFlags & STATE_IS_NETWORK))) {
            record.activeNavigation?.noteStart();
            return;
          }
          if (!(stateFlags & STATE_STOP) || !((stateFlags & STATE_IS_WINDOW) || (stateFlags & STATE_IS_NETWORK))) {
            return;
          }
          const currentUrl = browser.currentURI?.spec ?? "";
          const currentTitle = browser.contentTitle ?? record.tab?.label ?? "";
          if (!isSuccessNsResult(status)) {
            const errName = nsResultName(status);
            // Ignore aborts caused by explicit allowlist block (already attributed) or superseding loads.
            if (errName && errName !== "NS_BINDING_ABORTED" && !record.activeNavigation?.blocked) {
              record.activeNavigation?.noteNetError(errName);
            }
            return;
          }
          if (record.activeNavigation?.requestedUrl && record.activeNavigation.requestedUrl !== "about:blank" && currentUrl === "about:blank") {
            return;
          }
          record.url = currentUrl || record.url;
          record.activeNavigation?.noteLoad(currentUrl, currentTitle);
        },
        onProgressChange() {},
        onStatusChange() {},
        onSecurityChange() {},
        onContentBlockingEvent() {},
      };
      try {
        const mask = Ci?.nsIWebProgress?.NOTIFY_STATE_WINDOW
          ? (Ci.nsIWebProgress.NOTIFY_STATE_WINDOW | Ci.nsIWebProgress.NOTIFY_STATE_NETWORK | Ci.nsIWebProgress.NOTIFY_LOCATION)
          : 0xff;
        browser.addProgressListener(listener, mask);
        record._progressListener = listener;
      } catch {}
    }
    if (typeof browser.addEventListener === "function") {
      const onDcl = () => {
        const currentUrl = browser.currentURI?.spec ?? "";
        const currentTitle = browser.contentTitle ?? record.tab?.label ?? "";
        record.activeNavigation?.noteDomContentLoaded(currentUrl, currentTitle);
      };
      try {
        browser.addEventListener("DOMContentLoaded", onDcl, true);
        record._onDomContentLoaded = onDcl;
      } catch {}
    }
  },

  _detachTabListeners(record) {
    if (!record) {
      return;
    }
    const browser = record.browser;
    if (record._progressListener && typeof browser?.removeProgressListener === "function") {
      try {
        browser.removeProgressListener(record._progressListener);
      } catch {}
    }
    record._progressListener = null;
    if (record._onDomContentLoaded && typeof browser?.removeEventListener === "function") {
      try {
        browser.removeEventListener("DOMContentLoaded", record._onDomContentLoaded, true);
      } catch {}
    }
    record._onDomContentLoaded = null;
    if (record.pendingAuthPrompt) {
      const pending = record.pendingAuthPrompt;
      record.pendingAuthPrompt = null;
      pending.resolve?.({ ok: false, username: "", password: "" });
    }
    record.network?.clearInFlight();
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
      window: tabWindow(tab),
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
    if (record.handoffId) {
      const pending = this._handoffs.get(record.handoffId);
      if (pending && pending.status === "pending") {
        this._resolveHandoffRecord(pending, "cancelled", { notifyBrand: false });
      }
    }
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
        this._clearTabOverrides(record.browser);
        this._poolTabs.set(record.id, record);
        this._wakeTabClaimWaiters(record.id);
      } else {
        this._clearAgentTabLease(record);
        markAgentTabAttributes(record.tab, { owned: false, ephemeral: false });
        try {
          const win = tabWindow(record.tab, record.window);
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
    return clampInt(
      brand?.maxSessions ?? brand?.agentMaxSessions ?? prefDefault,
      DEFAULT_MAX_SESSIONS_PER_BRAND,
      1,
      MAX_SESSIONS_PER_BRAND_CAP,
    );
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

  async listAgentBrands(meta = {}) {
    await BrandCatalog.init();
    const allBrands = await BrandCatalog.listBrands();
    const brands = meta.clientAcl
      ? allBrands.filter(brand => isBrandAllowedByAcl(meta.clientAcl, brand))
      : allBrands;
    const hideSessionIds = meta.authScope === "bootstrap" || meta.authScope === "client_acl";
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
          frame_allow: Array.isArray(brand.frameOrigins) ? [...brand.frameOrigins] : [],
          allow_known_embeds: brand.allowKnownEmbeds !== false,
          allow_session_origins: brand.allowSessionOrigins === true,
          allow_eval: brand.allowEval === true,
          upload_root: resolveBrandUploadRoot(brand.uuid) ?? brand.uploadDir ?? "",
          ...(hideSessionIds ? {} : { active_session_id: primary?.id ?? null }),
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
    extra_origins = null,
    extra_ttl = null,
    ttl_ms,
    ttl_s,
    idle_ttl_s,
    hard_ttl_s,
    orphan_grace_s = DEFAULT_ORPHAN_GRACE_S,
    client_name = "",
    client_id = "",
    purpose = "",
    if_busy = "error",
    wait_timeout_s = 30,
    force = false,
    dialog_policy = null,
    geo = null,
    timezone = null,
    accept_language = null,
    viewport = null,
    device = null,
    user_agent = null,
    trace = false,
    on_error_screenshot = false,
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
    if (meta.clientAcl && !isBrandAllowedByAcl(meta.clientAcl, record)) {
      throw agentError("unauthorized_scope", `Client ${meta.clientAcl.client} is not authorized for profile ${record.name}`, {
        rpcCode: -32001,
      });
    }
    if (record.agentAllowed !== true) {
      throw agentError(
        "brand_agent_denied",
        `Profile ${record.name} does not allow agent automation. Enable it in the profile editor (and ensure the global runtime is enabled via --agent, STRATACAT_ENABLE_AGENT=1, or Settings > Tabs and browsing > stratacat.agent.enabled).`,
      );
    }
    const allowedOrigins = intersectPolicyOrigins(record.allowedOrigins, allowed_origins);
    let sessionExtraOrigins = [];
    let extraOriginsExpiresAt = null;
    if (Array.isArray(extra_origins) && extra_origins.length) {
      if (record.allowSessionOrigins !== true) {
        throw agentError(
          "unauthorized_scope",
          `Profile ${record.name} does not permit per-session extra_origins (enable allow_session_origins on the profile first)`,
          { rpcCode: -32001 },
        );
      }
      // Validate every entry before deduplicating so duplicate valid origins do not fail (#10).
      for (const rawOrigin of extra_origins) {
        const parsed = parseOriginPattern(rawOrigin);
        if (!parsed) {
          throw agentError("invalid_params", `Invalid or unsafe extra_origins pattern: ${rawOrigin}`, { rpcCode: -32602 });
        }
        if (parsed.canonical === "*") {
          throw agentError("origin_not_allowed", "extra_origins cannot include global wildcard '*'");
        }
      }
      sessionExtraOrigins = normalizeAllowedOrigins(extra_origins);
      if (extra_ttl != null) {
        extraOriginsExpiresAt = Date.now() + clampInt(extra_ttl, 600, 1, 28800) * 1000;
      }
    }
    let sessionOverrides;
    try {
      sessionOverrides = normalizeSessionOverrides(
        { geo, timezone, accept_language, viewport, device, user_agent },
        record.localeDefaults ?? null,
      );
    } catch (ex) {
      throw agentError("invalid_params", ex.message, { rpcCode: -32602 });
    }
    let uploadRoot = resolveBrandUploadRoot(record.uuid) ?? record.uploadDir ?? "";
    let downloadRoot = resolveBrandDownloadRoot(record.uuid) ?? record.downloadDir ?? "";
    try {
      const roots = await ensureBrandRoots(record.uuid);
      if (roots?.uploadRoot) {
        uploadRoot = roots.uploadRoot;
      }
      if (roots?.downloadRoot) {
        downloadRoot = roots.downloadRoot;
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
        if (meta.clientAcl &&
            !meta.clientAcl.scopes?.includes("session") &&
            !meta.clientAcl.scopes?.includes("management")) {
          throw agentError("unauthorized_scope", `Read-only client ${meta.clientAcl.client} cannot take over active sessions`, {
            rpcCode: -32001,
          });
        }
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
      ttlS: idle_ttl_s ?? ttl_s ?? record.defaultTtlS,
      hardTtlS: hard_ttl_s,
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
      brandSlug: record.slug ?? record.uuid,
      userContextId: record.userContextId,
      uploadRoot,
      downloadRoot,
      sessionDownloadDir: downloadRoot ? (typeof PathUtils !== "undefined" ? PathUtils.join(downloadRoot, id) : `${downloadRoot}/${id}`) : "",
      overrides: sessionOverrides,
      trace: Boolean(trace),
      onErrorScreenshot: Boolean(on_error_screenshot || trace),
      downloads: new Map(),
      downloadsGen: 0,
      allowedOrigins,
      policyOrigins: [...allowedOrigins],
      requestedNarrowOrigins: Array.isArray(allowed_origins) && allowed_origins.length > 0,
      frameOrigins: Array.isArray(record.frameOrigins) ? [...record.frameOrigins] : [],
      allowKnownEmbeds: record.allowKnownEmbeds !== false,
      extraOrigins: sessionExtraOrigins,
      extraOriginsExpiresAt,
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
      clientId: String(client_id || meta.clientId || ""),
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
      dialogPolicy: normalizeDialogPolicy(dialog_policy),
      permissions: { ...(record.agentPermissions ?? {}) },
      events: new SessionEventRing(),
      _unbindEventListener: null,
      sessionQueue: new TabActionQueue(),
      expiryTimer: null,
    };
    this._sessions.set(id, session);
    this._jobOwnerIds.set(jobOwnerId, session);
    this._syncBrandGeoOverride(record.uuid);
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
    this._persistSessionRegistry().catch(() => {});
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
      download_root: session.downloadRoot,
      allowed_origins: [...session.allowedOrigins],
      expires_at: session.expiresAt,
      hard_expires_at: session.hardExpiresAt,
      orphan_grace_s: session.orphanGraceS,
      holder: summarizeHolder(session),
    };
  },

  async attachSession({ session_id, session_token }, meta = {}) {
    const sid = String(session_id ?? "");
    const session = this._sessions.get(sid);
    if (!session || ["stopped", "taken-over"].includes(session.status)) {
      const recovered = this._recoveredSessions?.get(sid);
      if (recovered && recovered.expiresAt > Date.now()) {
        const providedHash = sha256HexString(String(session_token ?? ""));
        if (!constantTimeStringEqual(recovered.tokenHash, providedHash)) {
          throw agentError("invalid_session_token", "Invalid per-session token", { rpcCode: -32001 });
        }
        const brandRecord = this._findBrand(recovered.brandUuid);
        if (!brandRecord?.agentAllowed || brandRecord.archived || BrandCatalog.isDeletionPendingCached(brandRecord.uuid)) {
          this._recoveredSessions.delete(sid);
          throw agentError("session_lost", "Recovered session profile is no longer available for agent automation");
        }
        if (meta.clientAcl && !isBrandAllowedByAcl(meta.clientAcl, brandRecord)) {
          throw agentError("unauthorized_scope", `Client ${meta.clientAcl.client} is not authorized for profile ${brandRecord.name}`, {
            rpcCode: -32001,
          });
        }
        this._recoveredSessions.delete(sid);
        const jobOwnerId = this._allocateJobOwnerId();
        const leaseEpoch = this._allocateLeaseEpoch();
        const now = Date.now();
        const uploadRoot = resolveBrandUploadRoot(brandRecord.uuid) ?? brandRecord.uploadDir ?? "";
        const downloadRoot = resolveBrandDownloadRoot(brandRecord.uuid) ?? brandRecord.downloadDir ?? "";
        const policyOrigins = normalizeAllowedOrigins(brandRecord.allowedOrigins);
        const savedAllowed = Array.isArray(recovered.allowedOrigins)
          ? normalizeAllowedOrigins(recovered.allowedOrigins)
          : null;
        const requestedNarrowOrigins = Boolean(recovered.requestedNarrowOrigins && savedAllowed?.length);
        const allowedOrigins = requestedNarrowOrigins
          ? savedAllowed.filter(origin => isOriginAllowed(origin, policyOrigins))
          : policyOrigins;
        const rehydrated = {
          id: sid,
          token: String(session_token),
          jobOwnerId,
          leaseEpoch,
          brandUuid: brandRecord.uuid,
          brandName: brandRecord.name,
          brandSlug: brandRecord.slug ?? brandRecord.uuid,
          userContextId: brandRecord.userContextId,
          uploadRoot,
          downloadRoot,
          sessionDownloadDir: downloadRoot ? (typeof PathUtils !== "undefined" ? PathUtils.join(downloadRoot, sid) : `${downloadRoot}/${sid}`) : "",
          overrides: recovered.overrides ?? normalizeSessionOverrides({}, brandRecord.localeDefaults ?? null),
          trace: Boolean(recovered.trace),
          onErrorScreenshot: Boolean(recovered.onErrorScreenshot),
          downloads: new Map(),
          downloadsGen: 0,
          allowedOrigins,
          policyOrigins: [...policyOrigins],
          requestedNarrowOrigins,
          frameOrigins: Array.isArray(brandRecord.frameOrigins) ? [...brandRecord.frameOrigins] : [],
          allowKnownEmbeds: brandRecord.allowKnownEmbeds !== false,
          extraOrigins: [],
          extraOriginsExpiresAt: null,
          createdAt: recovered.createdAt ?? now,
          lastActivityAt: now,
          idleTtlMs: recovered.idleTtlMs ?? 600000,
          expiresAt: Math.min(recovered.hardExpiresAt ?? (now + 600000), now + (recovered.idleTtlMs ?? 600000)),
          hardExpiresAt: recovered.hardExpiresAt ?? (now + 28800000),
          orphanGraceS: recovered.orphanGraceS ?? DEFAULT_ORPHAN_GRACE_S,
          orphanDeadlineAt: null,
          orphanTimer: null,
          connectionId: meta.connectionId ?? null,
          peerPid: Number.isInteger(meta.peerPid) ? meta.peerPid : null,
          clientName: recovered.clientName ?? String(meta.clientName || ""),
          clientId: recovered.clientId ?? String(meta.clientId || ""),
          purpose: recovered.purpose ?? "",
          status: "active",
          paused: false,
          handoff: null,
          handoffWaiters: new Set(),
          tabs: new Map(),
          tabReleases: new Set(),
          stagedAssets: new Map(),
          pendingDialogs: new Map(),
          blockedPrompts: [],
          dialogPolicy: normalizeDialogPolicy(recovered.dialogPolicy ?? null),
          permissions: { ...(brandRecord.agentPermissions ?? {}) },
          events: new SessionEventRing(),
          _unbindEventListener: null,
          sessionQueue: new TabActionQueue(),
          expiryTimer: null,
        };
        this._sessions.set(sid, rehydrated);
        this._jobOwnerIds.set(jobOwnerId, rehydrated);
        this._syncBrandGeoOverride(brandRecord.uuid);
        this._rescheduleSessionExpiry(rehydrated);
        if (meta.connectionId || typeof meta.sendEvent === "function") {
          this.bindConnectionToSession(sid, meta.connectionId ?? null, { sendEvent: meta.sendEvent });
        }
        this._publishContentPolicies();
        this._persistSessionRegistry().catch(() => {});
        BrandCatalog.notifyListeners("status");
        return {
          ok: true,
          recovered: true,
          lost_tabs: Array.isArray(recovered.tabs) ? recovered.tabs : [],
          ...this.sessionStatus(sid),
        };
      }
      throw agentError("session_not_found", "Unknown or expired agent session");
    }
    if (!constantTimeEqual(session.token, session_token)) {
      throw agentError("invalid_session_token", "Invalid per-session token", { rpcCode: -32001 });
    }
    if (meta.clientAcl) {
      const brandRecord = this._findBrand(session.brandUuid) ?? {
        uuid: session.brandUuid,
        name: session.brandName,
        slug: session.brandSlug,
      };
      if (!isBrandAllowedByAcl(meta.clientAcl, brandRecord)) {
        throw agentError("unauthorized_scope", `Client ${meta.clientAcl.client} is not authorized for profile ${session.brandName}`, {
          rpcCode: -32001,
        });
      }
    }
    if (session.expiresAt <= Date.now()) {
      this.expireSession(session.id).catch(() => {});
      throw agentError("session_not_found", "Agent session has expired");
    }
    this.bindConnectionToSession(session.id, meta.connectionId ?? null, { sendEvent: meta.sendEvent });
    this._touchSession(session);
    return {
      ok: true,
      recovered: false,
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
    const hasManagementScope =
      !meta.authScope ||
      meta.authScope === "management" ||
      (meta.authScope === "client_acl" && meta.clientAcl?.scopes?.includes("management"));
    if (!hasManagementScope) {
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
        this._attachTabListeners(record);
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
          frameAllow: session.frameOrigins ?? [],
          allowKnownEmbeds: session.allowKnownEmbeds !== false,
          extraOrigins: session.extraOrigins ?? [],
          extraOriginsExpiresAt: session.extraOriginsExpiresAt ?? null,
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

  _assertSessionMutable(session, record = null, { allowDuringHandoff = false } = {}) {
    if (session.paused || session.status == "paused") {
      throw agentError("session_paused", "Agent session is paused");
    }
    if (!allowDuringHandoff) {
      if (record?.state === "handoff") {
        throw agentError("handoff_pending", "Tab is waiting for human handoff", {
          agentData: {
            handoff_id: record.handoffId ?? session.handoff?.handoff_id ?? null,
            tab_id: record.id,
          },
        });
      }
      if (!record && session.handoff && session.status === "handoff") {
        throw agentError("handoff_pending", "Agent session is waiting for human handoff", {
          agentData: {
            handoff_id: session.handoff?.handoff_id ?? null,
            tab_id: session.handoff?.tab_id ?? null,
          },
        });
      }
    }
    if (session.status !== "active" && !(session.status === "handoff" && (allowDuringHandoff || (record && record.state !== "handoff")))) {
      throw agentError("session_inactive", `Agent session is ${session.status}`);
    }
  },

  _withSessionMutation(sessionId, controlLane, operation, tabId = null, { captureTabDelta = false, allowDuringHandoff = false } = {}) {
    const session = this._session(sessionId);
    this._touchSession(session);
    const record = tabId != null ? this._tab(session, tabId) : null;
    if (!controlLane) {
      this._assertSessionMutable(session, record, { allowDuringHandoff });
    }
    if (controlLane) {
      return Promise.resolve().then(() => operation(session));
    }
    const epoch = session.leaseEpoch;
    const queue = record?.actionQueue ?? session.sessionQueue;
    const task = async () => {
      if (!this.isLeaseCurrent(session.jobOwnerId, epoch)) {
        throw agentError("lease_revoked", "The action belongs to a released lease");
      }
      this._assertSessionMutable(session, record, { allowDuringHandoff });
      const seqBefore = captureTabDelta ? session.events.seq : 0;
      let outcome;
      if (record) {
        if (record.ownerSessionId !== session.id) {
          throw agentError("tab_not_owned", `Tab ${record.id} is no longer owned by this session`);
        }
        if (record.suspendedAction) {
          await this._drainSuspendedAction(record);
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
      ...(record?.handoffId ? { handoff_id: record.handoffId } : {}),
      ...(record?.lastChallenge ? { challenge: record.lastChallenge } : {}),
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
          const win = tabWindow(record.tab, record.window);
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
    for (const handoff of Array.from(this._handoffs.values())) {
      if (handoff.sessionId === session.id && handoff.status === "pending") {
        this._resolveHandoffRecord(handoff, "cancelled", { notifyBrand: false });
      }
    }
    this._sessions.delete(session.id);
    this._jobOwnerIds.delete(session.jobOwnerId);
    this._clearSecretNoncesForSession(session.id);
    this._syncBrandGeoOverride(session.brandUuid);
    if (reason !== "shutdown") {
      this._persistSessionRegistry().catch(() => {});
    }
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
      const blocked = formatBlockAttribution({ url, stage: "document" });
      throw agentError("origin_not_allowed", `Navigation is outside the session allowlist: ${url}`, {
        agentData: blocked,
      });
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

  async _drainSuspendedAction(record) {
    const suspended = record?.suspendedAction;
    if (!suspended) {
      return;
    }
    let settled = false;
    let timer;
    try {
      await Promise.race([
        suspended.then(() => { settled = true; }, () => { settled = true; }),
        new Promise(resolve => {
          timer = setTimeout(resolve, DIALOG_UNWIND_TIMEOUT_MS);
        }),
      ]);
    } finally {
      clearTimeout(timer);
      if (settled && record.suspendedAction === suspended) {
        record.suspendedAction = null;
      }
    }
  },

  async _raceWithTabSignals(session, record, actionOrFactory, { allowSuspended = true } = {}) {
    const autoBefore = record.autoDialogSeq ?? 0;
    let cleanup = () => {};
    let earlySignal = null;
    const signalPromise = new Promise((resolve, reject) => {
      const onDialog = dialog => {
        cleanup();
        earlySignal = { _signal: "dialog_opened", dialog };
        resolve(earlySignal);
      };
      const onPromptBlocked = prompt => {
        cleanup();
        earlySignal = { _signal: "prompt_blocked", prompt };
        resolve(earlySignal);
      };
      const onCancel = reason => {
        cleanup();
        reject(agentError("lease_revoked", `Action interrupted: ${reason || "tab_closed"}`));
      };
      record.dialogWaiters?.add(onDialog);
      record.promptBlockedWaiters?.add(onPromptBlocked);
      record.activeObservers?.add(onCancel);
      cleanup = () => {
        record.dialogWaiters?.delete(onDialog);
        record.promptBlockedWaiters?.delete(onPromptBlocked);
        record.activeObservers?.delete(onCancel);
      };
    });
    signalPromise.catch(() => {});

    let actionPromise;
    try {
      actionPromise = typeof actionOrFactory === "function"
        ? Promise.resolve(actionOrFactory())
        : Promise.resolve(actionOrFactory);
    } catch (ex) {
      cleanup();
      throw ex;
    }

    try {
      const winner = earlySignal ?? await Promise.race([
        actionPromise.then(value => ({ _signal: "action", value })),
        signalPromise,
      ]);
      cleanup();
      if (winner._signal === "dialog_opened") {
        const tracked = actionPromise.catch(() => {});
        if (allowSuspended) {
          record.suspendedAction = tracked;
          tracked.finally(() => {
            if (record.suspendedAction === tracked) {
              record.suspendedAction = null;
            }
          });
        }
        return { outcome: "dialog_opened", dialog: winner.dialog };
      }
      if (winner._signal === "prompt_blocked") {
        const tracked = actionPromise.catch(() => {});
        if (allowSuspended) {
          record.suspendedAction = tracked;
          tracked.finally(() => {
            if (record.suspendedAction === tracked) {
              record.suspendedAction = null;
            }
          });
        }
        return { outcome: "prompt_blocked", prompt: winner.prompt };
      }
      const value = winner.value;
      if (value && typeof value === "object" && record.lastAutoHandledDialog && (record.autoDialogSeq ?? 0) > autoBefore) {
        value.dialog_auto_handled = {
          type: record.lastAutoHandledDialog.type,
          message: record.lastAutoHandledDialog.message,
          action: record.lastAutoHandledDialog.action,
        };
      }
      return value;
    } catch (ex) {
      cleanup();
      actionPromise?.catch(() => {});
      throw ex;
    }
  },

  async _awaitNavigation(session, record, tracker, { timeoutMs = 30000 } = {}) {
    const browser = record.browser;
    const autoBefore = record.autoDialogSeq ?? 0;
    const attachAutoDialog = res => {
      if (record.lastAutoHandledDialog && (record.autoDialogSeq ?? 0) > autoBefore) {
        res.dialog_auto_handled = {
          type: record.lastAutoHandledDialog.type,
          message: record.lastAutoHandledDialog.message,
          action: record.lastAutoHandledDialog.action,
        };
      }
      return res;
    };
    if (tracker.waitUntil === "none" || typeof browser?.addProgressListener !== "function") {
      return attachAutoDialog(tracker.buildResult({
        fallbackUrl: browser?.currentURI?.spec ?? record.url ?? "",
        fallbackTitle: browser?.contentTitle ?? record.tab?.label ?? "",
      }));
    }
    const deadline = Date.now() + Math.max(1, Math.min(120000, Number(timeoutMs) || 30000));
    return new Promise((resolve, reject) => {
      let settled = false;
      let timeoutTimer = null;
      let idleTimer = null;
      let unsubTracker = () => {};
      let unsubNet = () => {};
      const cleanup = () => {
        clearTimeout(timeoutTimer);
        clearTimeout(idleTimer);
        unsubTracker();
        unsubNet();
        record.dialogWaiters.delete(onDialog);
        record.promptBlockedWaiters.delete(onPromptBlocked);
        record.activeObservers.delete(onCancel);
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
        const out = attachAutoDialog(result);
        // Cheap passive challenge detection (#33) once DOM has loaded.
        const actor = this._actorForTab(record);
        if (actor && typeof actor.detectChallenge === "function" &&
            !out.blocked && !out.net_error && out.outcome !== "dialog_opened") {
          actor.detectChallenge(this._actorContext(session)).then(res => {
            if (res?.challenge) {
              record.lastChallenge = res.challenge;
              out.challenge = res.challenge;
            } else if (record.lastChallenge?.indicator !== "webauthn_prompt") {
              record.lastChallenge = null;
            }
            if (!out.challenge && record.lastChallenge) {
              out.challenge = record.lastChallenge;
            }
            resolve(out);
          }).catch(() => resolve(out));
          return;
        }
        if (record.lastChallenge) {
          out.challenge = record.lastChallenge;
        }
        resolve(out);
      };
      const check = () => {
        if (settled) {
          return;
        }
        clearTimeout(idleTimer);
        if (tracker.isMilestoneReached(record.network, Date.now(), NETWORK_IDLE_DEFAULT_MS)) {
          finish(tracker.buildResult({
            fallbackUrl: browser?.currentURI?.spec ?? record.url ?? "",
            fallbackTitle: browser?.contentTitle ?? record.tab?.label ?? "",
          }));
          return;
        }
        if (tracker.waitUntil === "networkidle" && tracker.loaded && record.network?.inFlightCount === 0) {
          const waitMore = Math.max(1, NETWORK_IDLE_DEFAULT_MS - record.network.idleDurationMs(Date.now()));
          idleTimer = setTimeout(check, waitMore);
        }
      };
      const onDialog = dialog => {
        finish({
          ...tracker.buildResult({
            fallbackUrl: browser?.currentURI?.spec ?? record.url ?? "",
            fallbackTitle: browser?.contentTitle ?? record.tab?.label ?? "",
          }),
          outcome: "dialog_opened",
          dialog,
        });
      };
      const onPromptBlocked = prompt => {
        finish({
          ...tracker.buildResult({
            fallbackUrl: browser?.currentURI?.spec ?? record.url ?? "",
            fallbackTitle: browser?.contentTitle ?? record.tab?.label ?? "",
          }),
          outcome: "prompt_blocked",
          prompt,
        });
      };
      const onCancel = reason => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(agentError("lease_revoked", `Navigation cancelled: ${reason || "tab_closed"}`));
      };
      record.dialogWaiters.add(onDialog);
      record.promptBlockedWaiters.add(onPromptBlocked);
      record.activeObservers.add(onCancel);
      unsubTracker = tracker.onUpdate(check);
      unsubNet = record.network ? record.network.onActivityChange(check) : () => {};
      timeoutTimer = setTimeout(() => {
        finish(tracker.buildResult({
          fallbackUrl: browser?.currentURI?.spec ?? record.url ?? "",
          fallbackTitle: browser?.contentTitle ?? record.tab?.label ?? "",
          timedOut: true,
        }));
      }, Math.max(1, deadline - Date.now()));
      check();
    });
  },

  async openTab(session, { url, viewport, block_media = false, wait_until = "load", timeout_ms = 30000 } = {}) {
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
    const size = normalizeViewport(viewport ?? session.overrides?.viewport ?? DEFAULT_VIEWPORT);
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
    const tracker = new TabNavigationTracker({
      requestedUrl: url,
      action: "open",
      waitUntil: url === "about:blank" ? "none" : wait_until,
    });
    record.activeNavigation = tracker;
    let waitPromise = null;
    try {
      this._leaseBrowser(session, browser, size);
      if (block_media) {
        this._publishContentPolicies();
      }
      waitPromise = this._awaitNavigation(session, record, tracker, { timeoutMs: timeout_ms });
      if (url !== "about:blank") {
        browser.loadURI(Services.io.newURI(url), { triggeringPrincipal: principal });
      }
    } catch (ex) {
      record.activeNavigation = null;
      this._detachTabListeners(record);
      this._removeSessionTab(session, record);
      this._safeCloseAgentTab(tab);
      waitPromise?.catch(() => {});
      throw ex;
    }
    BrandCatalog.notifyListeners("status");
    const navResult = await waitPromise;
    return {
      ...this._summarizeTab(record),
      ...navResult,
    };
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
    this._applyTabOverrides(session, browser);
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
    const size = normalizeViewport(viewport ?? DEFAULT_VIEWPORT);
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
    this._detachTabListeners(record);
    const browser = record?.browser;
    if (!browser) {
      return;
    }
    try {
      browser.browsingContext.agentJobOwnerId = 0;
    } catch (ex) {}
    this._clearTabOverrides(browser);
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
        (record.state !== "handoff" && record.browser.browsingContext?.agentJobOwnerId !== session.jobOwnerId) ||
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

  async navigateTab(session, { tab_id, url, action = "goto", wait_until = "load", timeout_ms = 30000, beforeunload = null } = {}) {
    const record = this._tab(session, tab_id);
    const browser = record.browser;
    const operation = action ?? "goto";
    this._verifyRouteReady(BrandCatalog.getCachedBrand(session.brandUuid));
    let requestedUrl = url ?? browser?.currentURI?.spec ?? "";
    if (operation == "goto") {
      this._validateNavigation(session, url, record);
    } else if (operation == "back" || operation == "forward") {
      const history = browser.browsingContext.sessionHistory;
      const index = history && history.index + (operation === "back" ? -1 : 1);
      if (!history || index < 0 || index >= history.count) {
        return { ...this._summarizeTab(record), action: operation, outcome: "history_boundary" };
      }
      const entry = history.getEntryAtIndex(index);
      requestedUrl = entry?.URI?.spec ?? "";
      this._validateNavigation(session, requestedUrl, record);
    } else if (operation == "reload") {
      requestedUrl = browser.currentURI?.spec ?? "";
      this._validateNavigation(session, requestedUrl, record);
    } else {
      throw agentError("invalid_params", `Unsupported navigation action: ${operation}`, { rpcCode: -32602 });
    }

    const tracker = new TabNavigationTracker({
      requestedUrl,
      action: operation,
      waitUntil: wait_until,
    });
    record.activeNavigation = tracker;
    if (record.beforeUnloadOverrideTimer != null) {
      clearTimeout(record.beforeUnloadOverrideTimer);
      record.beforeUnloadOverrideTimer = null;
    }
    const prevOverride = record.beforeUnloadOverride;
    record.beforeUnloadOverride = beforeunload ?? null;
    try {
      const waitPromise = this._awaitNavigation(session, record, tracker, { timeoutMs: timeout_ms });
      if (operation == "goto") {
        const principal = Services.scriptSecurityManager.createNullPrincipal({
          userContextId: session.userContextId,
        });
        browser.loadURI(Services.io.newURI(url), { triggeringPrincipal: principal });
      } else if (operation == "back") {
        browser.goBack();
      } else if (operation == "forward") {
        browser.goForward();
      } else if (operation == "reload") {
        browser.reload();
      }
      const navResult = await waitPromise;
      return {
        ...this._summarizeTab(record),
        ...navResult,
      };
    } finally {
      if (wait_until === "none" && beforeunload != null) {
        const expectedOverride = record.beforeUnloadOverride;
        record.beforeUnloadOverrideTimer = setTimeout(() => {
          record.beforeUnloadOverrideTimer = null;
          if (record.beforeUnloadOverride === expectedOverride) {
            record.beforeUnloadOverride = null;
          }
        }, 2000);
      } else {
        record.beforeUnloadOverride = prevOverride;
      }
      if (record.activeNavigation === tracker) {
        record.activeNavigation = null;
      }
    }
  },

  _findTabForChannel(channel) {
    try {
      const info = channel?.loadInfo;
      const context = info?.targetBrowsingContext ?? info?.frameBrowsingContext ?? info?.browsingContext;
      const top = context?.top ?? context;
      const owner = numberOrZero(top?.agentJobOwnerId);
      if (!owner) {
        return null;
      }
      const session = this._jobOwnerIds.get(owner);
      if (!session) {
        return null;
      }
      const record = [...session.tabs.values()].find(tab =>
        tab.browser?.browsingContext === top ||
        numberOrZero(tab.browser?.browsingContext?.id) === numberOrZero(top?.id),
      );
      return record ? { session, record, info, top } : null;
    } catch {
      return null;
    }
  },

  _onHttpModifyRequest(subject) {
    let channel;
    try {
      channel = typeof subject?.QueryInterface === "function"
        ? subject.QueryInterface(Ci.nsIChannel)
        : subject;
    } catch {
      return;
    }
    const found = this._findTabForChannel(channel);
    const info = channel?.loadInfo;
    const policyType = info?.externalContentPolicyType;
    const isDoc = policyType === Ci.nsIContentPolicy.TYPE_DOCUMENT;
    const isSubdoc = policyType === Ci.nsIContentPolicy.TYPE_SUBDOCUMENT;
    const url = channel?.URI?.spec ?? "";
    const key = channelCorrelationKey(channel);
    if (!this._mayLoadDocument(channel.URI, info)) {
      if (found) {
        const stage = isSubdoc ? "subframe" : "document";
        const attribution = formatBlockAttribution({ url, stage });
        found.record.network?.recordBlocked({
          key,
          url,
          reason: attribution.reason,
          stage,
          method: channel.requestMethod ?? "GET",
          type: classifyResourceType(policyType),
        });
        if (isDoc) {
          found.record.activeNavigation?.noteBlocked(attribution);
        }
      }
      try {
        channel.cancel(Cr.NS_ERROR_ABORT);
      } catch {}
      return;
    }
    if (!found) {
      return;
    }
    let httpChan = channel;
    try {
      if (typeof Ci !== "undefined" && Ci.nsIHttpChannel && typeof channel.QueryInterface === "function") {
        httpChan = channel.QueryInterface(Ci.nsIHttpChannel);
      }
    } catch {}
    if (found.session?.overrides?.acceptLanguage && typeof httpChan?.setRequestHeader === "function") {
      try {
        httpChan.setRequestHeader("Accept-Language", found.session.overrides.acceptLanguage, false);
      } catch {}
    }
    if (found.session?.overrides?.userAgent && typeof httpChan?.setRequestHeader === "function") {
      try {
        httpChan.setRequestHeader("User-Agent", found.session.overrides.userAgent, false);
      } catch {}
    }
    found.record.network?.recordRequestStart({
      key,
      method: httpChan?.requestMethod ?? "GET",
      url,
      type: classifyResourceType(policyType),
      requestHeaders: collectChannelHeaders(httpChan, "request"),
    });
  },

  _installResponseBodyTee(channel, record, entryId, maxBodyBytes, mime) {
    if (!channel || typeof channel.setNewListener !== "function") {
      return;
    }
    try {
      let traceable = channel;
      if (typeof Ci !== "undefined" && Ci.nsITraceableChannel && typeof channel.QueryInterface === "function") {
        traceable = channel.QueryInterface(Ci.nsITraceableChannel);
      }
      const chunks = [];
      let total = 0;
      let truncated = false;
      const listener = {
        originalListener: null,
        onStartRequest(request) {
          this.originalListener?.onStartRequest(request);
        },
        onDataAvailable(request, inputStream, offset, count) {
          let outStream = inputStream;
          let outLen = count;
          let readConsumed = false;
          try {
            const binaryIn = Cc["@mozilla.org/binaryinputstream;1"].createInstance(Ci.nsIBinaryInputStream);
            binaryIn.setInputStream(inputStream);
            const data = binaryIn.readByteArray(count);
            readConsumed = true;
            outLen = data.length;
            const storage = Cc["@mozilla.org/storagestream;1"].createInstance(Ci.nsIStorageStream);
            storage.init(8192, Math.max(1, outLen), null);
            const binaryOut = Cc["@mozilla.org/binaryoutputstream;1"].createInstance(Ci.nsIBinaryOutputStream);
            binaryOut.setOutputStream(storage.getOutputStream(0));
            if (outLen > 0) {
              binaryOut.writeByteArray(data);
              const bytes = new Uint8Array(data);
              const remaining = Math.max(0, maxBodyBytes - total);
              if (remaining > 0) {
                const slice = bytes.byteLength > remaining ? bytes.subarray(0, remaining) : bytes;
                chunks.push(slice);
                total += slice.byteLength;
              }
              if (bytes.byteLength > remaining) {
                truncated = true;
              }
            }
            binaryOut.close();
            outStream = storage.newInputStream(0);
          } catch (copyError) {
            if (readConsumed) {
              throw copyError;
            }
          }
          if (outLen > 0 || !readConsumed) {
            this.originalListener?.onDataAvailable(request, outStream, offset, outLen);
          }
        },
        onStopRequest(request, statusCode) {
          try {
            if (chunks.length) {
              const merged = new Uint8Array(total);
              let pos = 0;
              for (const chunk of chunks) {
                merged.set(chunk, pos);
                pos += chunk.byteLength;
              }
              const text = new TextDecoder("utf-8", { fatal: false }).decode(merged);
              record.network?.recordResponseBody(entryId, text, { mime, truncated });
            }
          } catch {}
          this.originalListener?.onStopRequest(request, statusCode);
        },
        QueryInterface: ChromeUtils.generateQI(["nsIStreamListener", "nsIRequestObserver"]),
      };
      listener.originalListener = traceable.setNewListener(listener);
    } catch {}
  },

  _onHttpExamineResponse(subject) {
    let httpChan = subject;
    try {
      if (typeof Ci !== "undefined" && Ci.nsIHttpChannel && typeof subject?.QueryInterface === "function") {
        httpChan = subject.QueryInterface(Ci.nsIHttpChannel);
      }
    } catch {
      return;
    }
    const found = this._findTabForChannel(httpChan);
    if (!found) {
      return;
    }
    const { record, info } = found;
    const key = channelCorrelationKey(httpChan);
    let status = 0;
    let mime = "";
    let bytes = 0;
    try { status = httpChan.responseStatus; } catch {}
    try { mime = httpChan.contentType ?? ""; } catch {}
    try { bytes = Math.max(0, Number(httpChan.contentLength) || 0); } catch {}
    const responseHeaders = collectChannelHeaders(httpChan, "response");
    const entry = record.network?.recordResponse({
      key,
      status,
      mime,
      responseHeaders,
      bytes,
    });
    const isDoc = info?.externalContentPolicyType === Ci.nsIContentPolicy.TYPE_DOCUMENT;
    if (isDoc && status > 0) {
      record.activeNavigation?.noteResponseStatus(status);
    }
    if (isDoc && status === 401) {
      let wwwAuth = "";
      try {
        wwwAuth = httpChan.getResponseHeader("WWW-Authenticate") ?? "";
      } catch {
        const hdr = responseHeaders.find(([k]) => /^www-authenticate$/iu.test(k));
        wwwAuth = hdr ? hdr[1] : "";
      }
      const parsed = parseWwwAuthenticate(wwwAuth);
      const urlStr = httpChan.URI?.spec ?? "";
      try {
        const parsedUrl = new URL(urlStr);
        record.pendingAuthChallenge = {
          url: urlStr,
          origin: parsedUrl.origin,
          scheme: parsedUrl.protocol.replace(/:$/u, ""),
          host: parsedUrl.hostname,
          port: parsedUrl.port ? Number(parsedUrl.port) : (parsedUrl.protocol === "https:" ? 443 : 80),
          path: parsedUrl.pathname || "/",
          authType: parsed.authType,
          realm: parsed.realm,
          proxy: false,
          createdAt: Date.now(),
        };
      } catch {}
    }
    if (entry) {
      const rule = record.network?.shouldCapture(entry.url);
      const contentEncoding = (
        responseHeaders.find(([k]) => /^content-encoding$/iu.test(k))?.[1] ?? ""
      ).trim().toLowerCase();
      if (rule && (!contentEncoding || contentEncoding === "identity")) {
        this._installResponseBodyTee(httpChan, record, entry.id, rule.maxBodyBytes, mime);
      }
    }
  },

  _onHttpStopRequest(subject) {
    let channel = subject;
    try {
      if (typeof Ci !== "undefined" && Ci.nsIChannel && typeof subject?.QueryInterface === "function") {
        channel = subject.QueryInterface(Ci.nsIChannel);
      }
    } catch {
      return;
    }
    const found = this._findTabForChannel(channel);
    if (!found) {
      return;
    }
    const { record, info } = found;
    const key = channelCorrelationKey(channel);
    let status = null;
    let bytes = null;
    try { status = channel.responseStatus; } catch {}
    try {
      const sz = Number(channel.decodedBodySize ?? channel.transferSize ?? channel.contentLength);
      if (Number.isFinite(sz) && sz >= 0) {
        bytes = sz;
      }
    } catch {}
    const nsStatus = channel?.status ?? 0;
    const netError = !isSuccessNsResult(nsStatus) ? nsResultName(nsStatus) : null;
    record.network?.recordFinished({ key, status, bytes, netError });
    if (
      info?.externalContentPolicyType === Ci.nsIContentPolicy.TYPE_DOCUMENT &&
      netError &&
      netError !== "NS_BINDING_ABORTED" &&
      netError !== "NS_ERROR_ABORT" &&
      !record.activeNavigation?.blocked
    ) {
      record.activeNavigation?.noteNetError(netError);
    }
  },

  _validateChannelNavigation(channel) {
    this._onHttpModifyRequest(channel);
  },

  noteDomContentLoaded(browsingContext, { url = "", title = "" } = {}) {
    const top = browsingContext?.top ?? browsingContext;
    const owner = numberOrZero(top?.agentJobOwnerId);
    if (!owner) {
      return;
    }
    const session = this._jobOwnerIds.get(owner);
    if (!session || !this.isLeaseCurrent(owner)) {
      return;
    }
    const record = [...session.tabs.values()].find(tab =>
      tab.browser?.browsingContext === top ||
      numberOrZero(tab.browser?.browsingContext?.id) === numberOrZero(top?.id),
    );
    if (!record) {
      return;
    }
    record.activeNavigation?.noteDomContentLoaded(
      url || record.browser?.currentURI?.spec || "",
      title || record.browser?.contentTitle || "",
    );
  },

  noteConsoleEvent(browsingContext, entry = {}) {
    const top = browsingContext?.top ?? browsingContext;
    const owner = numberOrZero(top?.agentJobOwnerId);
    if (!owner) {
      return null;
    }
    const session = this._jobOwnerIds.get(owner);
    if (!session || !this.isLeaseCurrent(owner)) {
      return null;
    }
    const record = [...session.tabs.values()].find(tab =>
      tab.browser?.browsingContext === top ||
      numberOrZero(tab.browser?.browsingContext?.id) === numberOrZero(top?.id),
    );
    if (!record) {
      return null;
    }
    return record.console.push(entry);
  },

  _recordBlockedPrompt(session, record, { type, origin = "", detail = "" }) {
    const prompt = {
      type: String(type || "permission"),
      tab_id: record.id,
      origin: String(origin || extractUrlOrigin(record.browser?.currentURI?.spec ?? record.url ?? "")),
      detail: String(detail || ""),
      created_at: Date.now(),
    };
    session.blockedPrompts.push(prompt);
    while (session.blockedPrompts.length > MAX_BLOCKED_PROMPTS) {
      session.blockedPrompts.shift();
    }
    session.events?.emit("prompt_blocked", prompt);
    if (record?.promptBlockedWaiters) {
      for (const waiter of Array.from(record.promptBlockedWaiters)) {
        record.promptBlockedWaiters.delete(waiter);
        try {
          waiter(prompt);
        } catch {}
      }
    }
    BrandCatalog.notifyListeners("status");
    return prompt;
  },

  _handleBlockedPromptObserver(topic, subject, data) {
    const bc = extractBrowsingContextFromSubject(subject);
    const top = bc?.top ?? bc;
    const owner = numberOrZero(top?.agentJobOwnerId);
    if (!owner) {
      this.noteBlockedAction({ kind: topic.replace(/^brandbrowser-agent-/u, ""), subject, data });
      return;
    }
    const session = this._jobOwnerIds.get(owner);
    const record = session && [...session.tabs.values()].find(tab =>
      tab.browser?.browsingContext === top ||
      numberOrZero(tab.browser?.browsingContext?.id) === numberOrZero(top?.id),
    );
    if (!session || !record || !this.isLeaseCurrent(owner)) {
      return;
    }
    const currentUrl = record.browser?.currentURI?.spec ?? record.url ?? "";
    const origin = extractUrlOrigin(currentUrl);
    if (topic === "brandbrowser-agent-webauthn") {
      record.lastChallenge = Object.freeze({
        type: "passkey",
        confidence: 0.98,
        indicator: "webauthn_prompt",
      });
      this._recordBlockedPrompt(session, record, {
        type: "webauthn",
        origin,
        detail: String(data || "passkey"),
      });
      return;
    }
    if (topic === "brandbrowser-agent-auth") {
      // PromptParent emits this topic right before calling handleIncomingAuth, which records the prompt.
      if (data === "promptUserAndPass" || data === "promptPassword") {
        return;
      }
      const proxy = readPropertyBagBool(subject, "proxy", false);
      if (!proxy && !record.pendingAuthChallenge && /^https?:\/\//iu.test(currentUrl)) {
        try {
          const parsedUrl = new URL(currentUrl);
          record.pendingAuthChallenge = {
            url: currentUrl,
            origin: parsedUrl.origin,
            scheme: parsedUrl.protocol.replace(/:$/u, ""),
            host: parsedUrl.hostname,
            port: parsedUrl.port ? Number(parsedUrl.port) : (parsedUrl.protocol === "https:" ? 443 : 80),
            path: parsedUrl.pathname || "/",
            authType: "basic",
            realm: "",
            proxy: false,
            createdAt: Date.now(),
          };
        } catch {}
      }
      this._recordBlockedPrompt(session, record, {
        type: "http_auth",
        origin: record.pendingAuthChallenge?.origin || origin,
        detail: String(data || (proxy ? "proxy_auth" : "http_auth")),
      });
    }
  },

  handlePermissionPrompt({ browsingContext, permissionKey = "", principal = null } = {}) {
    const top = browsingContext?.top ?? browsingContext;
    const owner = numberOrZero(top?.agentJobOwnerId);
    if (!owner) {
      return "deny";
    }
    const session = this._jobOwnerIds.get(owner);
    const record = session && [...session.tabs.values()].find(tab =>
      tab.browser?.browsingContext === top ||
      numberOrZero(tab.browser?.browsingContext?.id) === numberOrZero(top?.id),
    );
    if (!session || !record || !this.isLeaseCurrent(owner)) {
      return "deny";
    }
    const key = String(permissionKey || "").toLowerCase();
    const normalizedKey = key === "desktop-notification" ? "notifications" : key === "geo" ? "geolocation" : key;
    const perms = session.permissions ?? {};
    const decision = perms[normalizedKey] ?? perms[key] ?? "deny";
    if (decision === "allow") {
      return "allow";
    }
    const origin = principal?.originNoSuffix ?? extractUrlOrigin(principal?.URI?.spec ?? record.browser?.currentURI?.spec ?? "");
    this._recordBlockedPrompt(session, record, {
      type: "permission",
      origin,
      detail: normalizedKey || "permission",
    });
    return "deny";
  },

  handleIncomingAuth(browsingContext, promptArgs = {}) {
    const top = browsingContext?.top ?? browsingContext;
    const owner = numberOrZero(top?.agentJobOwnerId);
    if (!owner) {
      return null;
    }
    const session = this._jobOwnerIds.get(owner);
    const record = session && [...session.tabs.values()].find(tab =>
      tab.browser?.browsingContext === top ||
      numberOrZero(tab.browser?.browsingContext?.id) === numberOrZero(top?.id),
    );
    if (!session || !record || !this.isLeaseCurrent(owner)) {
      return null;
    }
    if (record.pendingAuthPrompt) {
      const prev = record.pendingAuthPrompt;
      record.pendingAuthPrompt = null;
      prev.resolve?.({ ok: false, username: "", password: "" });
    }
    // Derive authenticating origin strictly from the auth prompt/channel principal
    // (never blindly from the top-level tab URL, which could be spoofed by a cross-origin
    // subresource or iframe 401). Fail closed with "" if no verified http(s) origin exists.
    let origin = "";
    const candidates = [
      promptArgs?.promptPrincipal?.isNullPrincipal ? "" : promptArgs?.promptPrincipal?.originNoSuffix,
      promptArgs?.authOrigin,
      promptArgs?.origin,
      extractUrlOrigin(promptArgs?.uri ?? promptArgs?.channel?.URI?.spec ?? ""),
    ];
    for (const c of candidates) {
      const s = String(c ?? "").trim();
      if (s && s !== "null" && /^https?:\/\//iu.test(s)) {
        origin = extractUrlOrigin(s);
        break;
      }
    }
    this._recordBlockedPrompt(session, record, {
      type: "http_auth",
      origin,
      detail: String(promptArgs?.text || promptArgs?.promptType || "http_auth"),
    });
    const timeoutMs = Math.max(1, Math.min(AUTH_PROMPT_TIMEOUT_MS, session.expiresAt - Date.now()));
    return new Promise(resolve => {
      let settled = false;
      const done = ({ ok = false, username = "", password = "" } = {}) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        if (record.pendingAuthPrompt?.resolve === done) {
          record.pendingAuthPrompt = null;
        }
        resolve({
          ...promptArgs,
          ok: Boolean(ok),
          user: ok ? String(username ?? "") : promptArgs.user,
          pass: ok ? String(password ?? "") : promptArgs.pass,
          buttonNumClicked: ok ? 0 : 1,
          promptAborted: false,
        });
      };
      const timer = setTimeout(() => done({ ok: false }), timeoutMs);
      record.pendingAuthPrompt = { resolve: done, createdAt: Date.now(), origin };
    });
  },

  async fillHttpAuth({ session_id, tab_id, username = "", password = "", cancel = false, expected_origin = "" } = {}) {
    const session = this._session(session_id);
    this._touchSession(session);
    const record = this._tab(session, tab_id);
    this._assertSessionMutable(session, record);
    if (record.pendingAuthPrompt) {
      const pending = record.pendingAuthPrompt;
      if (!cancel && expected_origin && (!pending.origin || pending.origin !== expected_origin)) {
        throw agentError(
          "secret_origin_mismatch",
          `HTTP auth prompt origin (${pending.origin || "unverified"}) does not match expected origin (${expected_origin})`,
        );
      }
      record.pendingAuthPrompt = null;
      pending.resolve({ ok: !cancel, username: String(username ?? ""), password: String(password ?? "") });
      session.blockedPrompts = session.blockedPrompts.filter(
        p => !(p.tab_id === record.id && p.type === "http_auth"),
      );
      BrandCatalog.notifyListeners("status");
      return { ok: true, outcome: cancel ? "cancelled" : "done" };
    }
    const challenge = record.pendingAuthChallenge;
    if (!challenge) {
      throw agentError("auth_prompt_not_found", "No pending or blocked HTTP auth prompt on this tab");
    }
    const challengeOrigin = extractUrlOrigin(challenge.url ?? "");
    if (!cancel && expected_origin && (!challengeOrigin || challengeOrigin !== expected_origin)) {
      throw agentError(
        "secret_origin_mismatch",
        `HTTP auth challenge origin (${challengeOrigin || "unverified"}) does not match expected origin (${expected_origin})`,
      );
    }
    record.pendingAuthChallenge = null;
    session.blockedPrompts = session.blockedPrompts.filter(
      p => !(p.tab_id === record.id && p.type === "http_auth"),
    );
    BrandCatalog.notifyListeners("status");
    if (cancel) {
      return { ok: true, outcome: "cancelled" };
    }
    if (challenge.proxy) {
      throw agentError("auth_unsupported", "Proxy authentication cannot be seeded via tab HTTP auth");
    }
    this._validateNavigation(session, challenge.url, record);
    const authManager = Cc?.["@mozilla.org/network/http-auth-manager;1"]?.getService?.(Ci.nsIHttpAuthManager);
    if (!authManager?.setAuthIdentity) {
      throw agentError("auth_unavailable", "HTTP auth manager is unavailable in this runtime");
    }
    const uri = Services.io.newURI(challenge.url);
    const principal = Services.scriptSecurityManager.createContentPrincipal(uri, {
      userContextId: session.userContextId,
    });
    authManager.setAuthIdentity(
      challenge.scheme,
      challenge.host,
      challenge.port,
      challenge.authType || "basic",
      challenge.realm || "",
      challenge.path || "/",
      "",
      String(username ?? ""),
      String(password ?? ""),
      false,
      principal,
    );
    const nav = await this._withSessionMutation(
      session.id,
      false,
      s => this.navigateTab(s, {
        tab_id: record.id,
        url: challenge.url,
        action: "goto",
        wait_until: "load",
        timeout_ms: 15000,
      }),
      record.id,
    );
    return {
      ok: nav.outcome === "loaded",
      outcome: nav.outcome === "loaded" ? "done" : nav.outcome,
      url: nav.url,
      http_status: nav.http_status,
    };
  },

  networkLog({ session_id, tab_id, since_gen = 0, filter = null, include_bodies = false, max_entries = 50 } = {}) {
    const session = this._session(session_id);
    this._touchSession(session);
    const record = this._tab(session, tab_id);
    return record.network.query({
      sinceGen: since_gen,
      filter,
      includeBodies: Boolean(include_bodies),
      maxEntries: max_entries,
    });
  },

  networkCapture({ session_id, tab_id, url_glob = null, max_body_bytes = 65536, clear = false } = {}) {
    const session = this._session(session_id);
    this._touchSession(session);
    const record = this._tab(session, tab_id);
    this._assertSessionMutable(session, record);
    if (clear) {
      return { ok: true, rules: record.network.clearCaptureRules() };
    }
    if (url_glob) {
      return {
        ok: true,
        rules: record.network.addCaptureRule({ urlGlob: url_glob, maxBodyBytes: max_body_bytes }),
      };
    }
    return { ok: true, rules: record.network.listCaptureRules() };
  },

  networkBody({ session_id, tab_id, id, max_bytes = 20000 } = {}) {
    const session = this._session(session_id);
    this._touchSession(session);
    const record = this._tab(session, tab_id);
    const body = record.network.getBody(id, { maxBytes: max_bytes });
    if (!body) {
      throw agentError("not_found", `No captured response body for network entry ${id}`);
    }
    return body;
  },

  consoleLog({ session_id, tab_id, since_gen = 0, levels = null, max_entries = 50 } = {}) {
    const session = this._session(session_id);
    this._touchSession(session);
    const record = this._tab(session, tab_id);
    return record.console.query({
      sinceGen: since_gen,
      levels,
      maxEntries: max_entries,
    });
  },

  _actorForTab(record) {
    try {
      return record?.browser?.browsingContext?.currentWindowGlobal?.getActor?.(ACTOR_NAME) ?? null;
    } catch (ex) {
      return null;
    }
  },

  _actorContext(session, record = null) {
    return {
      jobOwnerId: session.jobOwnerId,
      leaseEpoch: record?.leaseEpoch ?? session.leaseEpoch,
    };
  },

  async _readPage(session, method, params) {
    const record = this._tab(session, params.tab_id);
    const context = this._actorContext(session, record);
    if (method === "page.fetch") {
      if (!isOriginAllowed(params.url, originsForTab(session, record))) {
        const blocked = formatBlockAttribution({ url: params.url, stage: "fetch" });
        return { outcome: "blocked", ...blocked, blocked };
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
      const blocked = formatBlockAttribution({ url: params.url, stage: "fetch" });
      return { outcome: "blocked", ...blocked, blocked };
    }
    if (result?.outcome === "blocked") {
      return result;
    }
    if ((result.outcome === "done" || result.url != null) &&
        (!/^https?:\/\//iu.test(result.url) || !isOriginAllowed(result.url, originsForTab(session, record)))) {
      const blocked = formatBlockAttribution({ url: result.url ?? params.url, stage: "redirect" });
      return { outcome: "blocked", ...blocked, blocked };
    }
    return result;
  },

  async _inputBatch(session, params) {
    const results = [];
    const deadline = params.deadline_ms ?? Date.now() + (params.timeout_ms ?? 60000);
    let failure;
    let openedDialog = null;
    let blockedPrompt = null;
    for (const { action, ...fields } of params.steps) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        failure ??= "timeout";
        break;
      }
      const batchRecord = this._tab(session, params.tab_id);
      this._assertSessionMutable(session, batchRecord);
      const args = Object.fromEntries(Object.entries(fields.params ?? fields).filter(([, value]) => value != null));
      args.tab_id = params.tab_id;
      if (action === "wait_for") {
        args.timeout_ms = Math.min(remaining, Number(args.timeout_ms) || 10000);
      }
      const result = action === "wait_for"
        ? await this.waitFor(session, args)
        : await this.performInput(session, action, args);
      results.push(result);
      const succeeded = result.outcome === "done" || result.outcome === "matched";
      if (!succeeded) {
        failure ??= result.outcome;
        if (result.outcome === "dialog_opened") {
          openedDialog = result.dialog ?? null;
          break;
        }
        if (result.outcome === "prompt_blocked") {
          blockedPrompt = result.prompt ?? null;
          break;
        }
        if (!params.continue_on_error) {
          break;
        }
      }
    }
    const response = {
      outcome: failure ?? "done",
      completed_steps: results.filter(result => result.outcome === "done" || result.outcome === "matched").length,
      total_steps: params.steps.length, results,
      ...(openedDialog ? { dialog: openedDialog } : {}),
      ...(blockedPrompt ? { prompt: blockedPrompt } : {}),
    };
    if (params.snapshot_after && !openedDialog && !blockedPrompt) {
      if (Date.now() >= deadline) {
        response.outcome = failure ?? "timeout";
        return response;
      }
      const snapRecord = this._tab(session, params.tab_id);
      this._assertSessionMutable(session, snapRecord);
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
      ...this._actorContext(session, record),
      pending_dialogs: this._pendingDialogsForTab(session, record.id),
    });
    if (snapshot.snapshot_gen != null) {
      record.snapshotGen = snapshot.snapshot_gen;
    }
    if (snapshot.challenge) {
      record.lastChallenge = snapshot.challenge;
    } else if (record.lastChallenge?.indicator !== "webauthn_prompt") {
      record.lastChallenge = null;
    }
    if (!snapshot.challenge && record.lastChallenge) {
      snapshot.challenge = record.lastChallenge;
    }
    return snapshot;
  },

  async findElements(session, params) {
    const record = this._tab(session, params.tab_id);
    if (record.state === "handoff") {
      throw agentError("handoff_pending", "Tab is currently handed off to a human", {
        agentData: {
          tab_id: record.id,
          handoff_id: record.handoffId ?? null,
        },
      });
    }
    const actor = this._actorForTab(record);
    if (!actor) {
      throw agentError("actor_unavailable", "The agent actor is not ready for this tab");
    }
    return actor.findElements(params, {
      ...this._actorContext(session, record),
      snapshotGen: record.snapshotGen,
    });
  },

  async _ensureSessionDownloadDir(session) {
    let downloadRoot = "";
    try {
      downloadRoot = await ensureBrandDownloadRoot(session.brandUuid);
    } catch {
      downloadRoot = resolveBrandDownloadRoot(session.brandUuid) ??
        BrandCatalog.getCachedBrand(session.brandUuid)?.downloadDir ?? "";
    }
    if (!downloadRoot) {
      throw agentError("download_root_unavailable", "Brand download_root is not configured");
    }
    const safeSessionId = String(session.id ?? "").replace(/[^a-zA-Z0-9_-]/gu, "");
    if (!safeSessionId) {
      throw agentError("invalid_params", "Invalid session identifier", { rpcCode: -32602 });
    }
    const sessionDir = PathUtils.join(downloadRoot, safeSessionId);
    await IOUtils.makeDirectory(sessionDir, { ignoreExisting: true, permissions: 0o700 });
    try {
      await IOUtils.setPermissions(sessionDir, 0o700);
    } catch {}
    return sessionDir;
  },

  async _resolveConfinedArtifactPath(session, relPath, fallbackName) {
    const sessionDir = await this._ensureSessionDownloadDir(session);
    let basePath;
    try {
      const base = new FileUtils.File(sessionDir);
      if (typeof base.isSymlink === "function" && base.isSymlink()) {
        throw agentError("path_outside_root", "Session download directory cannot be a symlink");
      }
      base.normalize();
      basePath = base.path;
    } catch (ex) {
      if (ex?.agentCode) {
        throw ex;
      }
      throw agentError("path_outside_root", `Unable to canonicalize download directory: ${ex?.message ?? String(ex)}`);
    }

    const assertInsideBase = (candidatePath, { rejectSymlink = true } = {}) => {
      try {
        const f = new FileUtils.File(candidatePath);
        if (rejectSymlink && typeof f.isSymlink === "function" && f.isSymlink()) {
          throw agentError("path_outside_root", "Symlinks are not permitted inside artifact paths");
        }
        if (typeof f.exists === "function" ? f.exists() : true) {
          f.normalize();
          if (f.path !== basePath && !f.path.startsWith(basePath + "/")) {
            throw agentError("path_outside_root", "Resolved artifact path escapes download_root");
          }
        }
      } catch (ex) {
        if (ex?.agentCode) {
          throw ex;
        }
        throw agentError("path_outside_root", `Unable to verify path confinement: ${ex?.message ?? String(ex)}`);
      }
    };

    const raw = String(relPath ?? "").trim() || fallbackName;
    if (!raw || raw.startsWith("/") || raw.includes("\\") || raw.includes("\0")) {
      throw agentError("path_outside_root", "Artifact path must be a relative path inside download_root", { rpcCode: -32602 });
    }
    const segments = raw.split("/");
    for (const seg of segments) {
      if (!seg || seg === "." || seg === ".." || /[\x00-\x1f]/u.test(seg)) {
        throw agentError("path_outside_root", "Artifact path contains disallowed path segments", { rpcCode: -32602 });
      }
    }
    let currentDir = basePath;
    for (let i = 0; i < segments.length - 1; i++) {
      currentDir = PathUtils.join(currentDir, segments[i]);
      assertInsideBase(currentDir, { rejectSymlink: true });
      let info = null;
      try {
        info = await IOUtils.stat(currentDir);
      } catch {}
      if (info && info.type !== "directory") {
        throw agentError("path_outside_root", "Artifact parent path is not a directory");
      }
      if (!info) {
        await IOUtils.makeDirectory(currentDir, { ignoreExisting: true, permissions: 0o700 });
      }
      assertInsideBase(currentDir, { rejectSymlink: true });
    }
    const targetPath = PathUtils.join(currentDir, segments[segments.length - 1]);
    assertInsideBase(targetPath, { rejectSymlink: true });
    return targetPath;
  },

  async capturePageScreenshot(session, {
    tab_id,
    ref = null,
    full_page = false,
    annotate = false,
    format = "png",
    quality = 0.85,
    max_width = null,
    save_to = "inline",
    filename = null,
  }) {
    const record = this._tab(session, tab_id);
    const inHandoff = record.state === "handoff";
    const global = record.browser?.browsingContext?.currentWindowGlobal;
    if (!global?.drawSnapshot) {
      throw agentError("screenshot_unavailable", "drawSnapshot is unavailable for this tab");
    }
    const canCapture = () => {
      if (record.browser.browsingContext?.currentWindowGlobal !== global) {
        return false;
      }
      if (inHandoff) {
        const principal = global.documentPrincipal;
        const spec = global.documentURI?.spec ?? "";
        // Restrict handoff screenshots to http(s) documents within nav/subframe/embed policy
        // so moz-extension://, about:, or unrelated private banking/password pages are never captured (#13).
        return !!principal && !principal.isSystemPrincipal &&
          !principal.originAttributes?.privateBrowsingId &&
          principal.originAttributes?.userContextId === session.userContextId &&
          /^https?:\/\//iu.test(spec) &&
          isSubframeAllowed(spec, policyForTab(session, record));
      }
      return global.browsingContext.agentJobOwnerId === session.jobOwnerId &&
        this.isWindowAuthorized(global);
    };
    if (!canCapture()) {
      throw agentError("origin_not_allowed", "The tab document is outside this lease");
    }
    const actor = inHandoff ? null : this._actorForTab(record);
    let annotations = [];
    let crop = null;
    let snapshotRect = null;
    let fullPageScroll = { x: 0, y: 0 };
    if (ref) {
      const inspected = await actor?.inspectRef({ ref, scrollIntoView: true }, {
        ...this._actorContext(session, record),
        snapshotGen: record.snapshotGen,
      });
      if (inspected?.outcome !== "ready" || !inspected.box) {
        return { outcome: inspected?.outcome ?? "stale_ref" };
      }
      crop = inspected.box;
      if (annotate && inspected.interactive) {
        annotations.push({ ref, box: crop });
      }
    } else {
      if (full_page && actor) {
        const dims = await actor.scrollDimensions(this._actorContext(session, record));
        if (dims?.outcome === "ready" && dims.width > 0 && dims.height > 0) {
          const capW = Math.min(16384, Math.max(1, Math.round(dims.width)));
          const capH = Math.min(16384, Math.max(1, Math.round(dims.height)));
          fullPageScroll = { x: numberOrZero(dims.scroll_x), y: numberOrZero(dims.scroll_y) };
          const RectCtor = record.window?.DOMRect ?? globalThis.DOMRect;
          snapshotRect = RectCtor
            ? new RectCtor(0, 0, capW, capH)
            : { x: 0, y: 0, width: capW, height: capH, left: 0, top: 0, right: capW, bottom: capH };
        }
      }
      if (annotate && actor) {
        annotations = await actor.collectAnnotations(this._actorContext(session, record));
      }
    }
    if (!canCapture()) {
      throw agentError("lease_revoked", "Document changed before capture");
    }
    const bitmap = await global.drawSnapshot(snapshotRect, 1, "white");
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
      let width = Math.max(1, Math.round(sw));
      let height = Math.max(1, Math.round(sh));
      let scale = 1;
      const requestedMaxWidth = Number.isInteger(max_width) && max_width >= 16 ? max_width : null;
      if (requestedMaxWidth && width > requestedMaxWidth) {
        scale = requestedMaxWidth / width;
        width = requestedMaxWidth;
        height = Math.max(1, Math.round(sh * scale));
      }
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
        const offsetX = snapshotRect ? fullPageScroll.x : 0;
        const offsetY = snapshotRect ? fullPageScroll.y : 0;
        for (const node of annotations) {
          const x = (node.box.x + offsetX - sx) * scale;
          const y = (node.box.y + offsetY - sy) * scale;
          const w = node.box.width * scale;
          const h = node.box.height * scale;
          context.strokeStyle = "#e52a4d";
          context.lineWidth = 2;
          context.strokeRect(x, y, w, h);
          if (canDrawLabels) {
            context.fillStyle = "#a61634";
            context.fillRect(x, y, context.measureText(node.ref).width + 6, 16);
            context.fillStyle = "white";
            context.fillText(node.ref, x + 3, y + 12);
          }
        }
      }
      const mimeType = format === "jpeg"
        ? "image/jpeg"
        : format === "webp"
          ? "image/webp"
          : "image/png";
      const encQuality = Math.min(1, Math.max(0.1, Number(quality) || 0.85));
      const blob = canvas.convertToBlob
        ? await canvas.convertToBlob({ type: mimeType, quality: encQuality })
        : await new Promise((resolve) => canvas.toBlob(resolve, mimeType, encQuality));
      const bytes = new Uint8Array(await blob.arrayBuffer());
      const resolvedMime = blob.type || mimeType;
      if (save_to === "download_root") {
        const ext = format === "jpeg" ? "jpg" : format === "webp" ? "webp" : "png";
        const defaultName = `screenshot-${Date.now()}.${ext}`;
        const targetPath = await this._resolveConfinedArtifactPath(session, filename, defaultName);
        const tmpPath = `${targetPath}.tmp-${randomHexToken(6)}`;
        await IOUtils.write(tmpPath, bytes);
        try {
          await IOUtils.setPermissions(tmpPath, 0o600);
        } catch {}
        if (typeof IOUtils.move === "function") {
          await IOUtils.move(tmpPath, targetPath);
        } else {
          await IOUtils.write(targetPath, bytes);
          try { await IOUtils.remove?.(tmpPath, { ignoreAbsent: true }); } catch {}
        }
        try {
          await IOUtils.setPermissions(targetPath, 0o600);
        } catch {}
        return {
          mime_type: resolvedMime,
          width,
          height,
          bytes: bytes.byteLength,
          path: targetPath,
        };
      }
      return {
        mime_type: resolvedMime,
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

  async savePagePdf(session, {
    tab_id,
    path_in_download_root,
    print_backgrounds = true,
  }) {
    const record = this._tab(session, tab_id);
    const bc = record.browser?.browsingContext;
    const global = bc?.currentWindowGlobal;
    if (!bc || typeof bc.print !== "function" || !global) {
      throw agentError("pdf_unavailable", "Print-to-PDF backend is unavailable for this tab");
    }
    const canPrint = () =>
      record.browser?.browsingContext?.currentWindowGlobal === global &&
      global.browsingContext.agentJobOwnerId === session.jobOwnerId &&
      this.isWindowAuthorized(global);
    if (!canPrint()) {
      throw agentError("origin_not_allowed", "The tab document is outside this lease");
    }
    const targetPath = await this._resolveConfinedArtifactPath(session, path_in_download_root, `page-${Date.now()}.pdf`);
    if (!canPrint()) {
      throw agentError("lease_revoked", "Document changed before PDF render");
    }
    const pss = Cc["@mozilla.org/gfx/printsettings-service;1"].getService(Ci.nsIPrintSettingsService);
    const settings = pss.createNewPrintSettings();
    settings.outputDestination = Ci.nsIPrintSettings.kOutputDestinationFile;
    settings.outputFormat = Ci.nsIPrintSettings.kOutputFormatPDF;
    settings.toFileName = targetPath;
    settings.printSilent = true;
    settings.showPrintProgress = false;
    settings.printBGColors = Boolean(print_backgrounds);
    settings.printBGImages = Boolean(print_backgrounds);
    await bc.print(settings);
    if (!canPrint()) {
      try {
        await IOUtils.remove?.(targetPath, { ignoreAbsent: true });
      } catch {}
      throw agentError("lease_revoked", "Document changed during PDF render");
    }
    try {
      await IOUtils.setPermissions(targetPath, 0o600);
    } catch {}
    let bytes = 0;
    try {
      const stat = await IOUtils.stat(targetPath);
      bytes = Number(stat.size) || 0;
    } catch {}
    return {
      ok: true,
      path: targetPath,
      bytes,
    };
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
    const result = await this._raceWithTabSignals(
      session,
      record,
      () => actor.performInput(action, params, {
        chooserGrant,
        ...this._actorContext(session, record),
        snapshotGen: record.snapshotGen,
      }),
      { allowSuspended: true },
    );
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
    let type = "application/octet-stream";
    try {
      type = Cc["@mozilla.org/mime;1"].getService(Ci.nsIMIMEService)
        .getTypeFromFile(new FileUtils.File(asset.path)) || "application/octet-stream";
    } catch {
      // Files without a registered MIME type use the default binary type.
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
      ...this._actorContext(session, record),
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
        const curRecord = this._tab(session, params.tab_id);
        this._assertSessionMutable(session, curRecord);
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
    const totalBytes = assets.reduce((total, asset) => total + asset.size, 0);
    const inferMime = asset => {
      try {
        return Cc["@mozilla.org/mime;1"].getService(Ci.nsIMIMEService)
          .getTypeFromFile(new FileUtils.File(asset.path)) || "application/octet-stream";
      } catch {
        return "application/octet-stream";
      }
    };
    const files = assets.map(asset => ({
      asset_id: asset.asset_id,
      name: asset.name,
      bytes: asset.size,
      size: asset.size,
      mime: inferMime(asset),
      sha256: asset.sha256,
    }));
    if (params.drop) {
      if (totalBytes > MAX_DIRECT_UPLOAD_BYTES) {
        throw agentError("staging_quota", "Total drop upload size exceeds direct upload limit");
      }
      const payloads = await Promise.all(assets.map(asset => this._assetPayload(asset)));
      const dropRec = this._tab(session, params.tab_id);
      this._assertSessionMutable(session, dropRec);
      const dropped = await this._raceWithTabSignals(
        session,
        record,
        () => actor.directUpload({ ref: params.ref, assets: payloads, drop: true }, {
          ...this._actorContext(session, record),
          snapshotGen: record.snapshotGen,
        }),
        { allowSuspended: true },
      );
      return dropped?.outcome === "done" ? { outcome: "done", dropped: true, files } : dropped;
    }
    if (inspected.is_file_input && totalBytes <= MAX_DIRECT_UPLOAD_BYTES) {
      const payloads = await Promise.all(assets.map(asset => this._assetPayload(asset)));
      const directRec = this._tab(session, params.tab_id);
      this._assertSessionMutable(session, directRec);
      const direct = await this._raceWithTabSignals(
        session,
        record,
        () => actor.directUpload({ ref: params.ref, assets: payloads, drop: false }, {
          ...this._actorContext(session, record),
          snapshotGen: record.snapshotGen,
        }),
        { allowSuspended: true },
      );
      if (direct?.outcome !== "unsupported") {
        return direct?.outcome === "done" ? { outcome: "done", files } : direct;
      }
    }
    this._assertSessionMutable(session, record);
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
    selector = null,
    text = null,
    in: inScope = null,
    url = null,
    url_pattern = null,
    match = "glob",
    state = null,
    load = null,
    value = null,
    network_idle_ms = null,
    dialog = null,
    new_tab = null,
    download = null,
    any_of = null,
    timeout_ms = 10000,
  }) {
    const startTime = Date.now();
    const timeout = Math.max(1, Math.min(120000, Number(timeout_ms) || 10000));
    const deadline = startTime + timeout;
    const initialRecord = this._tab(session, tab_id);
    const seqStart = session.events?.seq ?? 0;
    const isModernWait = Boolean(
      Array.isArray(any_of) ||
      selector != null ||
      url != null ||
      network_idle_ms != null ||
      load != null ||
      dialog != null ||
      new_tab != null ||
      download != null,
    );
    const flattenCriteria = (list, depth = 0) => {
      const out = [];
      for (const item of list) {
        if (!item || typeof item !== "object") {
          continue;
        }
        if (Array.isArray(item.any_of) && item.any_of.length && depth < 4) {
          out.push(...flattenCriteria(item.any_of, depth + 1));
        } else {
          out.push(item);
        }
      }
      return out;
    };
    const criteria = Array.isArray(any_of) && any_of.length
      ? flattenCriteria(any_of)
      : [{
          ref,
          selector,
          text,
          in: inScope,
          url,
          url_pattern,
          match,
          state,
          load,
          value,
          network_idle_ms,
          dialog,
          new_tab,
          download,
        }];
    const expectsDialog = criteria.some(c => c && c.dialog === true);

    if (!expectsDialog) {
      const existingDialogs = this._pendingDialogsForTab(session, initialRecord.id);
      if (existingDialogs.length) {
        return {
          outcome: "dialog_opened",
          dialog: existingDialogs[0],
          url: initialRecord.browser?.currentURI?.spec ?? "",
          title: initialRecord.browser?.contentTitle ?? "",
          elapsed_ms: 0,
        };
      }
    }

    let abortedReason = null;
    let wakeSleep = null;
    let interruptedDialog = null;
    let interruptedPrompt = null;
    const wakeNow = () => {
      wakeSleep?.();
    };
    const cancelObserver = reason => {
      abortedReason = reason || "tab_closed";
      wakeNow();
    };
    const onDialog = d => {
      if (!expectsDialog) {
        interruptedDialog = d;
      }
      wakeNow();
    };
    const onPromptBlocked = p => {
      interruptedPrompt = p;
      wakeNow();
    };
    initialRecord.activeObservers.add(cancelObserver);
    initialRecord.dialogWaiters.add(onDialog);
    initialRecord.promptBlockedWaiters.add(onPromptBlocked);
    const unsubNet = initialRecord.network ? initialRecord.network.onActivityChange(wakeNow) : () => {};
    const unsubEvents = session.events ? session.events.addListener(wakeNow) : () => {};

    let lastState = null;
    const evaluateCriterion = async (criterion, record, actor, pageStateCache) => {
      const currentUrl = record.browser?.currentURI?.spec ?? pageStateCache?.url ?? "";
      const currentTitle = record.browser?.contentTitle ?? pageStateCache?.title ?? "";

      if (criterion.dialog === true) {
        const pending = this._pendingDialogsForTab(session, record.id);
        if (pending.length) {
          return { matched: true, dialog: pending[0], url: currentUrl, title: currentTitle };
        }
        return { matched: false };
      }

      if (criterion.new_tab === true) {
        const delta = session.events?.tabDeltaSince?.(seqStart);
        if (delta?.newTabs?.length) {
          return { matched: true, new_tab: delta.newTabs[0], url: currentUrl, title: currentTitle };
        }
        return { matched: false };
      }

      if (criterion.download === true) {
        const polled = session.events?.poll?.({ sinceSeq: seqStart, limit: 200 });
        const dlEvent = polled?.events?.find(ev =>
          (ev.type === "download_started" || ev.type === "download_completed" || ev.type === "download") &&
          (!ev.tab_id || ev.tab_id === record.id),
        );
        if (dlEvent) {
          return { matched: true, download: dlEvent, url: currentUrl, title: currentTitle };
        }
        return { matched: false };
      }

      if (criterion.network_idle_ms != null) {
        const requiredMs = Math.max(1, Number(criterion.network_idle_ms) || 500);
        if (record.network && record.network.inFlightCount === 0 && record.network.idleDurationMs(Date.now()) >= requiredMs) {
          return { matched: true, url: currentUrl, title: currentTitle };
        }
        return { matched: false };
      }

      if (criterion.selector != null) {
        if (!actor?.matchSelector) {
          return { matched: false };
        }
        const res = await actor.matchSelector({
          selector: criterion.selector,
          state: criterion.state ?? null,
          value: criterion.value ?? null,
          in_ref: criterion.in ?? null,
        }, {
          ...this._actorContext(session),
          snapshotGen: record.snapshotGen,
        });
        if (res?.outcome === "ready" && res.matched) {
          return {
            matched: true,
            ref: res.ref ?? null,
            url: res.url || currentUrl,
            title: res.title || currentTitle,
            ready_state: res.ready_state ?? "",
          };
        }
        return { matched: false };
      }

      // Criteria that need document/element state.
      let stateSnap = pageStateCache;
      if (!stateSnap || (criterion.ref && stateSnap._ref !== criterion.ref)) {
        stateSnap = actor
          ? await actor.pageState({ ref: criterion.ref ?? null }, {
              ...this._actorContext(session),
              snapshotGen: record.snapshotGen,
            })
          : null;
        if (stateSnap) {
          stateSnap._ref = criterion.ref ?? null;
        }
      }
      if (stateSnap) {
        lastState = stateSnap;
      }

      const snapUrl = record.browser?.currentURI?.spec ?? stateSnap?.url ?? "";
      const snapTitle = record.browser?.contentTitle ?? stateSnap?.title ?? "";
      const readyState = stateSnap?.ready_state ?? "";

      if (criterion.url != null && criterion.text == null && criterion.state == null &&
          criterion.load == null && criterion.ref == null && criterion.value == null) {
        const ok = matchUrlPattern(snapUrl, criterion.url, criterion.match ?? "glob");
        return ok ? { matched: true, url: snapUrl, title: snapTitle, ready_state: readyState } : { matched: false };
      }

      if (criterion.load != null && criterion.text == null && criterion.url == null &&
          criterion.url_pattern == null && criterion.ref == null && criterion.state == null) {
        const targetLoad = String(criterion.load).toLowerCase();
        const ok = targetLoad === "domcontentloaded" || targetLoad === "interactive"
          ? (readyState === "interactive" || readyState === "complete")
          : readyState === "complete";
        return ok ? { matched: true, url: snapUrl, title: snapTitle, ready_state: readyState } : { matched: false };
      }

      if (criterion.text != null && criterion.in && criterion.in !== "body" && actor?.matchSelector) {
        const res = await actor.matchSelector({
          text: criterion.text,
          in_ref: criterion.in,
        }, {
          ...this._actorContext(session),
          snapshotGen: record.snapshotGen,
        });
        if (res?.outcome === "ready" && res.matched) {
          return {
            matched: true,
            ref: res.ref ?? criterion.in,
            url: res.url || snapUrl,
            title: res.title || snapTitle,
            ready_state: res.ready_state ?? readyState,
          };
        }
        return { matched: false };
      }

      const normalizedState = criterion.state === "load" ? "complete" : criterion.state;
      const element = stateSnap?.element;
      const detached = (element?.outcome ?? stateSnap?.outcome) === "stale_ref";
      let matched = stateSnap?.outcome === "ready" || detached;

      if (criterion.url != null) {
        matched &&= matchUrlPattern(snapUrl, criterion.url, criterion.match ?? "glob");
      }
      if (criterion.url_pattern != null) {
        try {
          matched &&= new RegExp(criterion.url_pattern).test(snapUrl);
        } catch {
          matched &&= snapUrl.includes(String(criterion.url_pattern));
        }
      }
      if (criterion.text != null) {
        matched &&= String(stateSnap?.text ?? "").includes(String(criterion.text));
      }
      if (criterion.load != null) {
        const targetLoad = String(criterion.load).toLowerCase();
        matched &&= targetLoad === "domcontentloaded" || targetLoad === "interactive"
          ? (readyState === "interactive" || readyState === "complete")
          : readyState === "complete";
      }
      if (DOCUMENT_WAIT_STATES.includes(normalizedState)) {
        matched &&= readyState === normalizedState;
      }
      if (criterion.ref) {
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
      if (criterion.value != null) {
        matched &&= element?.value === criterion.value;
      }
      if (matched) {
        return {
          matched: true,
          ...(criterion.ref ? { ref: criterion.ref } : {}),
          url: snapUrl,
          title: snapTitle,
          ready_state: readyState,
        };
      }
      return { matched: false };
    };

    try {
      while (Date.now() <= deadline) {
        if (abortedReason) {
          throw agentError("lease_revoked", `Wait cancelled: ${abortedReason}`);
        }
        if (interruptedDialog) {
          return {
            outcome: "dialog_opened",
            dialog: interruptedDialog,
            url: initialRecord.browser?.currentURI?.spec ?? lastState?.url ?? "",
            title: initialRecord.browser?.contentTitle ?? lastState?.title ?? "",
            elapsed_ms: Date.now() - startTime,
          };
        }
        if (interruptedPrompt) {
          return {
            outcome: "prompt_blocked",
            prompt: interruptedPrompt,
            url: initialRecord.browser?.currentURI?.spec ?? lastState?.url ?? "",
            title: initialRecord.browser?.contentTitle ?? lastState?.title ?? "",
            elapsed_ms: Date.now() - startTime,
          };
        }
        const record = this._tab(session, tab_id);
        this._assertSessionMutable(session, record);
        const actor = this._actorForTab(record);
        let sharedPageState = null;

        for (let idx = 0; idx < criteria.length; idx++) {
          const criterion = criteria[idx];
          if (!criterion || typeof criterion !== "object") {
            continue;
          }
          const needsDefaultState = !criterion.ref && !criterion.selector &&
            criterion.dialog !== true && criterion.new_tab !== true &&
            criterion.download !== true && criterion.network_idle_ms == null;
          if (needsDefaultState && !sharedPageState && actor?.pageState) {
            sharedPageState = await actor.pageState({ ref: null }, {
              ...this._actorContext(session),
              snapshotGen: record.snapshotGen,
            });
            if (sharedPageState) {
              lastState = sharedPageState;
            }
          }
          if (abortedReason) {
            throw agentError("lease_revoked", `Wait cancelled: ${abortedReason}`);
          }
          const check = await evaluateCriterion(criterion, record, actor, sharedPageState);
          if (check.matched) {
            const elapsed_ms = Date.now() - startTime;
            return {
              outcome: isModernWait ? "matched" : "done",
              matched_index: idx,
              ...(check.ref != null ? { ref: check.ref } : {}),
              ...(check.dialog ? { dialog: check.dialog } : {}),
              ...(check.new_tab ? { new_tab: check.new_tab } : {}),
              ...(check.download ? { download: check.download } : {}),
              url: check.url ?? record.browser?.currentURI?.spec ?? lastState?.url ?? "",
              title: check.title ?? record.browser?.contentTitle ?? lastState?.title ?? "",
              ready_state: check.ready_state ?? lastState?.ready_state ?? "",
              elapsed_ms,
            };
          }
        }

        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          break;
        }
        const sleepMs = Math.min(WAIT_POLL_MS, remaining);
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
        url: initialRecord.browser?.currentURI?.spec ?? lastState?.url ?? "",
        title: initialRecord.browser?.contentTitle ?? lastState?.title ?? "",
        ready_state: lastState?.ready_state ?? "",
        elapsed_ms: Date.now() - startTime,
      };
    } finally {
      initialRecord.activeObservers.delete(cancelObserver);
      initialRecord.dialogWaiters.delete(onDialog);
      initialRecord.promptBlockedWaiters.delete(onPromptBlocked);
      unsubNet();
      unsubEvents();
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
    const message = String(input.message ?? input.text ?? "");
    const defaultValue = String(input.defaultValue ?? input.default_value ?? "");
    const url = String(input.url ?? tabRecord?.browser?.currentURI?.spec ?? "");
    const id = input.dialog_id ?? input.dialogId ?? "dialog-" + randomHexToken(6);

    const decision = resolveDialogPolicyDecision(session.dialogPolicy, type, tabRecord.beforeUnloadOverride);
    if (decision.auto) {
      const autoAction = decision.accept ? "accept" : "dismiss";
      tabRecord.autoDialogSeq = (tabRecord.autoDialogSeq ?? 0) + 1;
      tabRecord.lastAutoHandledDialog = {
        dialog_id: id,
        tab_id: tabRecord.id,
        type,
        message,
        action: autoAction,
        url,
        at: Date.now(),
      };
      session.events?.emit("dialog_auto_handled", tabRecord.lastAutoHandledDialog);
      const response = Promise.resolve({
        accept: decision.accept,
        promptText: "",
        prompt_text: "",
      });
      return { dialog_id: id, response, wait: response, auto_handled: true };
    }

    let resolveResponse;
    const response = new Promise((resolve) => {
      resolveResponse = resolve;
    });
    const dialog = {
      id,
      type,
      message,
      defaultValue,
      url,
      sessionId: session.id,
      tabId: tabRecord?.id ?? "",
      createdAt: Date.now(),
      respond: resolveResponse,
    };
    session.pendingDialogs.set(id, dialog);
    const summary = summarizeDialog(dialog);
    session.events?.emit("dialog_opened", summary);
    if (tabRecord?.dialogWaiters) {
      for (const waiter of Array.from(tabRecord.dialogWaiters)) {
        tabRecord.dialogWaiters.delete(waiter);
        try {
          waiter(summary);
        } catch {}
      }
    }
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

  async handleDialog({ session_id, tab_id, dialog_id = null, accept, prompt_text = "" }) {
    const session = this._session(session_id);
    this._touchSession(session);
    const tabRec = session.tabs.get(String(tab_id ?? "")) ?? null;
    this._assertSessionMutable(session, tabRec);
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
    session.events?.emit("dialog_handled", {
      dialog_id: dialog.id,
      tab_id: dialog.tabId,
      type: dialog.type,
      accept: Boolean(accept),
    });
    const record = session.tabs.get(dialog.tabId);
    if (record?.suspendedAction) {
      await this._drainSuspendedAction(record);
    }
    return { ok: true, dialog_id: dialog.id };
  },

  async modifyBrandPolicyOrigin(action, { brand, pattern, list = "navigate_allow" } = {}, meta = {}) {
    const hasManagementScope =
      !meta.authScope ||
      meta.authScope === "management" ||
      (meta.authScope === "client_acl" && meta.clientAcl?.scopes?.includes("management"));
    if (!hasManagementScope) {
      throw agentError("unauthorized_scope", "brand.policy mutations require management scope", { rpcCode: -32001 });
    }
    await BrandCatalog.init();
    const record = this._findBrand(brand);
    if (!record) {
      throw agentError("brand_not_found", `Unknown profile: ${brand}`);
    }
    if (meta.clientAcl && !isBrandAllowedByAcl(meta.clientAcl, record)) {
      throw agentError("unauthorized_scope", `Client ${meta.clientAcl.client} is not authorized for profile ${record.name}`, {
        rpcCode: -32001,
      });
    }
    const parsed = parseOriginPattern(pattern);
    if (!parsed) {
      throw agentError("invalid_params", `Invalid or unsafe origin pattern: ${pattern}`, { rpcCode: -32602 });
    }
    const targetList = list === "frame_allow" ? "frame_allow" : "navigate_allow";
    const currentNav = Array.isArray(record.allowedOrigins) ? [...record.allowedOrigins] : [];
    const currentFrame = Array.isArray(record.frameOrigins) ? [...record.frameOrigins] : [];
    let nextNav = currentNav;
    let nextFrame = currentFrame;
    if (targetList === "frame_allow") {
      nextFrame = action === "add"
        ? normalizeAllowedOrigins([...currentFrame, parsed.canonical])
        : currentFrame.filter(item => item !== parsed.canonical);
    } else {
      nextNav = action === "add"
        ? normalizeAllowedOrigins([...currentNav, parsed.canonical])
        : currentNav.filter(item => item !== parsed.canonical);
    }
    const saved = await BrandCatalog.setBrandAgentPolicy(record.uuid, {
      allowedOrigins: nextNav,
      frameOrigins: nextFrame,
    });
    // Immediately propagate to live sessions (#10), respecting narrowed subsets on add
    // and re-intersecting on remove so narrower exact origins under a removed wildcard are revoked.
    let updatedSessions = 0;
    for (const session of this._sessionsForBrand(record.uuid)) {
      if (targetList === "frame_allow") {
        session.frameOrigins = [...saved.frameOrigins];
      } else if (action === "add") {
        if (!session.requestedNarrowOrigins) {
          session.allowedOrigins = [...saved.allowedOrigins];
          session.policyOrigins = [...saved.allowedOrigins];
        }
      } else {
        const intersected = intersectOriginPolicies(saved.allowedOrigins, session.allowedOrigins);
        session.allowedOrigins = [...intersected];
        session.policyOrigins = [...intersected];
      }
      updatedSessions++;
    }
    this._publishContentPolicies();
    return {
      ok: true,
      brand_uuid: record.uuid,
      brand_name: record.name,
      list: targetList,
      pattern: parsed.canonical,
      navigate_allow: saved.allowedOrigins,
      frame_allow: saved.frameOrigins,
      updated_sessions: updatedSessions,
    };
  },

  _serializeHandoff(handoff) {
    if (!handoff) {
      return null;
    }
    const session = this._sessions.get(handoff.sessionId);
    return {
      handoff_id: handoff.id,
      session_id: handoff.sessionId,
      brand_uuid: handoff.brandUuid,
      brand_name: handoff.brandName,
      tab_id: handoff.tabId,
      status: handoff.status,
      reason: handoff.reason,
      message: handoff.message,
      client_name: handoff.clientName,
      requested_at: handoff.requestedAt,
      timeout_at: handoff.timeoutAt,
      resolved_at: handoff.resolvedAt,
      lease_epoch: session?.leaseEpoch ?? handoff.leaseEpoch ?? 0,
    };
  },

  _syncSessionHandoffSummary(session) {
    let pendingHandoff = null;
    for (const record of session.tabs.values()) {
      if (record.state === "handoff" && record.handoffId) {
        const h = this._handoffs.get(record.handoffId);
        if (h && h.status === "pending") {
          pendingHandoff = h;
          break;
        }
      }
    }
    if (pendingHandoff) {
      session.handoff = {
        handoff_id: pendingHandoff.id,
        reason: pendingHandoff.reason,
        message: pendingHandoff.message,
        tab_id: pendingHandoff.tabId,
        requested_at: pendingHandoff.requestedAt,
        timeout_at: pendingHandoff.timeoutAt,
        status: pendingHandoff.status,
      };
      if (session.status === "active") {
        session.status = "handoff";
      }
    } else {
      session.handoff = null;
      if (session.status === "handoff") {
        session.status = session.paused ? "paused" : "active";
      }
    }
  },

  _resolveHandoffRecord(handoff, outcome, { notifyBrand = true } = {}) {
    if (!handoff || handoff.status !== "pending") {
      return handoff;
    }
    clearTimeout(handoff.timer);
    handoff.timer = null;
    handoff.status = outcome;
    handoff.resolvedAt = Date.now();

    const session = this._sessions.get(handoff.sessionId);
    if (session && !["stopped", "taken-over"].includes(session.status)) {
      const record = session.tabs.get(handoff.tabId);
      if (record) {
        if (record.handoffId === handoff.id) {
          record.handoffId = null;
        }
        if (record.state === "handoff") {
          record.state = "active";
          record.tab?.removeAttribute?.(AGENT_HANDOFF_ATTR);
          // Re-lease the tab to the agent with a bumped epoch & snapshot generation so
          // all pre-handoff DOM refs are invalidated cleanly (#13).
          try {
            if (record.browser?.browsingContext && record.browser.isConnected !== false) {
              record.browser.browsingContext.agentJobOwnerId = session.jobOwnerId;
              record.browser._brandAgentJobOwnerId = session.jobOwnerId;
              this._applyTabOverrides(session, record.browser);
              if (!record.sharedByUser && record.viewport) {
                this._applyViewport(record.browser, record.viewport);
              }
            }
          } catch {}
          try {
            const win = tabWindow(record.tab, record.window);
            const controller = lazy.BrandWindowController.forWindow(win);
            if (controller && record.tab?.isConnected) {
              controller.filterTab?.(record.tab);
              if (record.tab === win?.gBrowser?.selectedTab && !controller.isVisibleInBrand?.(record.tab)) {
                controller.ensureSelectedTab?.();
              }
            }
          } catch {}
          record.snapshotGen = (record.snapshotGen ?? 0) + 1;
          record.lastChallenge = null;
        }
      }
      session.leaseEpoch = this._allocateLeaseEpoch();
      handoff.leaseEpoch = session.leaseEpoch;
      this._syncSessionHandoffSummary(session);
      this._publishContentPolicies();
      session.events?.emit(outcome === "timed_out" ? "handoff_timed_out" : "handoff_completed", {
        handoff_id: handoff.id,
        tab_id: handoff.tabId,
        status: outcome,
        lease_epoch: session.leaseEpoch,
      });
      for (const waiter of Array.from(session.handoffWaiters)) {
        waiter.resolve({
          ok: outcome === "returned",
          status: outcome,
          reason: outcome,
          handoff_id: handoff.id,
          lease_epoch: session.leaseEpoch,
        });
      }
    }

    const payload = this._serializeHandoff(handoff);
    for (const waiter of Array.from(handoff.waiters)) {
      waiter.resolve(payload);
    }
    handoff.waiters.clear();
    this._pruneResolvedHandoffs();

    try {
      Services.obs.notifyObservers(null, "brandbrowser-agent-handoff-resolved", JSON.stringify(payload));
    } catch {}
    if (notifyBrand) {
      BrandCatalog.notifyListeners("status");
    }
    return handoff;
  },

  _sendHandoffNotifications(handoff, notifyChannels = null) {
    const channels = Array.isArray(notifyChannels) && notifyChannels.length
      ? new Set(notifyChannels)
      : new Set(["desktop", "webhook"]);
    const title = `Stratacat: ${handoff.clientName || "Agent"} needs help (${handoff.brandName})`;
    const body = handoff.message
      ? `[${handoff.reason}] ${handoff.message}`
      : `Human intervention requested (${handoff.reason})`;

    if (channels.has("desktop")) {
      try {
        const alerts = Cc?.["@mozilla.org/alerts-service;1"]?.getService?.(Ci.nsIAlertsService);
        alerts?.showAlertNotification?.(
          null,
          title,
          body,
          true,
          handoff.id,
          null,
          `stratacat-handoff-${handoff.id}`,
        );
      } catch {}
    }

    if (channels.has("webhook")) {
      let webhookUrl = "";
      let vncUrl = "";
      try {
        webhookUrl = Services.prefs.getStringPref("stratacat.agent.handoff.webhook", "").trim();
        vncUrl = Services.prefs.getStringPref("stratacat.agent.handoff.vncUrl", "").trim();
      } catch {}
      if (webhookUrl && /^https?:\/\//iu.test(webhookUrl) && typeof fetch === "function") {
        const controller = typeof AbortController === "function" ? new AbortController() : null;
        const timer = controller ? setTimeout(() => controller.abort(), 5000) : null;
        Promise.resolve().then(() => fetch(webhookUrl, {
          method: "POST",
          redirect: "error",
          credentials: "omit",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            event: "handoff_requested",
            handoff_id: handoff.id,
            session_id: handoff.sessionId,
            brand_uuid: handoff.brandUuid,
            brand_name: handoff.brandName,
            client_name: handoff.clientName,
            tab_id: handoff.tabId,
            reason: handoff.reason,
            message: handoff.message,
            timeout_at: handoff.timeoutAt,
            ...(vncUrl ? { vnc_url: vncUrl } : {}),
          }),
          ...(controller ? { signal: controller.signal } : {}),
        })).catch(ex => {
          console.error("BrandAgentManager: handoff webhook POST failed", ex);
        }).finally(() => {
          if (timer != null) {
            clearTimeout(timer);
          }
        });
      }
    }
  },

  _pruneResolvedHandoffs(maxEntries = 200) {
    if (this._handoffs.size <= maxEntries) {
      return;
    }
    for (const [id, h] of this._handoffs.entries()) {
      if (this._handoffs.size <= maxEntries) {
        break;
      }
      if (h.status !== "pending") {
        this._handoffs.delete(id);
      }
    }
  },

  async _enterHumanHandoff(session, {
    tab_id,
    reason,
    message = "",
    notify = null,
    timeout_s = null,
    timeout_ms = null,
  }) {
    const record = this._tab(session, tab_id);
    // Temporarily release agent containment & fixed viewport on this tab while the
    // human interacts (restored on Return to bot with bumped leaseEpoch + snapshotGen, #13).
    await this._releaseTabInput(session, record).catch(() => {});
    try {
      if (record.browser?.browsingContext) {
        record.browser.browsingContext.agentJobOwnerId = 0;
      }
    } catch {}
    this._clearTabOverrides(record.browser);
    if (!record.sharedByUser) {
      this._restoreViewport(record.browser);
    }

    const effectiveTimeoutMs = timeout_s != null
      ? clampInt(timeout_s, 300, 1, 3600) * 1000
      : clampInt(timeout_ms ?? 300000, 300000, 1000, 3600000);
    const now = Date.now();
    const handoffId = "ho-" + randomHexToken(8);
    const handoff = {
      id: handoffId,
      sessionId: session.id,
      brandUuid: session.brandUuid,
      brandName: session.brandName,
      clientName: session.clientName || session.clientId || "agent",
      tabId: record.id,
      reason: String(reason ?? "other"),
      message: String(message ?? "").slice(0, 500),
      status: "pending",
      requestedAt: now,
      timeoutAt: now + effectiveTimeoutMs,
      resolvedAt: null,
      leaseEpoch: session.leaseEpoch,
      waiters: new Set(),
      timer: null,
    };
    handoff.timer = setTimeout(() => {
      this._resolveHandoffRecord(handoff, "timed_out");
    }, effectiveTimeoutMs);

    this._handoffs.set(handoffId, handoff);
    record.state = "handoff";
    record.handoffId = handoffId;
    record.tab?.setAttribute?.(AGENT_HANDOFF_ATTR, "1");
    try {
      const win = tabWindow(record.tab, record.window);
      lazy.BrandWindowController.forWindow(win)?.filterTab?.(record.tab);
    } catch {}
    this._syncSessionHandoffSummary(session);
    this._publishContentPolicies();

    session.events?.emit("handoff_requested", {
      handoff_id: handoffId,
      tab_id: record.id,
      reason: handoff.reason,
      message: handoff.message,
      timeout_at: handoff.timeoutAt,
    });
    BrandCatalog.notifyListeners("status");
    try {
      Services.obs.notifyObservers(null, "brandbrowser-agent-handoff-requested", JSON.stringify({
        handoff_id: handoffId,
        session_id: session.id,
        brand_uuid: session.brandUuid,
        brand_name: session.brandName,
        client_name: handoff.clientName,
        tab_id: record.id,
        reason: handoff.reason,
        message: handoff.message,
        timeout_at: handoff.timeoutAt,
      }));
    } catch {}
    this._sendHandoffNotifications(handoff, notify);

    return {
      ok: true,
      handoff_id: handoffId,
      status: "pending",
      tab_id: record.id,
      timeout_at: handoff.timeoutAt,
      effective_timeout_s: Math.ceil(effectiveTimeoutMs / 1000),
    };
  },

  async requestHumanHandoff(session, params = {}) {
    const entered = await this._enterHumanHandoff(session, params);
    if (!params.wait) {
      const { effective_timeout_s: _ignored, ...rest } = entered;
      return rest;
    }
    const resolved = await this.handoffWait({
      session_id: session.id,
      handoff_id: entered.handoff_id,
      timeout_s: entered.effective_timeout_s,
    });
    return {
      ok: resolved.status === "returned" || resolved.status === "taken_over",
      handoff_id: entered.handoff_id,
      status: resolved.status,
      lease_epoch: resolved.lease_epoch,
      reason: resolved.status,
    };
  },

  handoffStatus({ session_id, handoff_id } = {}) {
    const session = this._session(session_id);
    this._touchSession(session);
    const handoff = this._handoffs.get(String(handoff_id ?? ""));
    if (!handoff || handoff.sessionId !== session.id) {
      throw agentError("handoff_not_found", `Unknown handoff_id: ${handoff_id}`);
    }
    return this._serializeHandoff(handoff);
  },

  async handoffWait({ session_id, handoff_id, timeout_s = 300 } = {}) {
    const session = this._session(session_id);
    this._touchSession(session);
    const handoff = this._handoffs.get(String(handoff_id ?? ""));
    if (!handoff || handoff.sessionId !== session.id) {
      throw agentError("handoff_not_found", `Unknown handoff_id: ${handoff_id}`);
    }
    if (handoff.status !== "pending") {
      return this._serializeHandoff(handoff);
    }
    const waitMs = Math.min(
      Math.max(100, (session.expiresAt ?? (Date.now() + 300000)) - Date.now()),
      clampInt(timeout_s, 300, 1, 3600) * 1000,
    );
    return new Promise(resolve => {
      const waiter = {
        resolve(payload) {
          clearTimeout(timer);
          handoff.waiters.delete(waiter);
          resolve(payload);
        },
      };
      const timer = setTimeout(() => {
        handoff.waiters.delete(waiter);
        resolve(this._serializeHandoff(handoff));
      }, waitMs);
      handoff.waiters.add(waiter);
    });
  },

  completeHandoff({ handoff_id, outcome = "returned" } = {}, meta = {}) {
    const hasManagementScope =
      !meta.authScope ||
      meta.authScope === "management" ||
      (meta.authScope === "client_acl" && meta.clientAcl?.scopes?.includes("management"));
    if (!hasManagementScope) {
      throw agentError("unauthorized_scope", "handoff.complete requires management scope", { rpcCode: -32001 });
    }
    const handoff = this._handoffs.get(String(handoff_id ?? ""));
    if (!handoff) {
      throw agentError("handoff_not_found", `Unknown handoff_id: ${handoff_id}`);
    }
    if (meta.clientAcl) {
      const brand = this._findBrand(handoff.brandUuid) ?? { uuid: handoff.brandUuid, name: handoff.brandName };
      if (!isBrandAllowedByAcl(meta.clientAcl, brand)) {
        throw agentError("unauthorized_scope", `Client ${meta.clientAcl.client} is not authorized for profile ${handoff.brandName}`, {
          rpcCode: -32001,
        });
      }
    }
    const finalOutcome = outcome === "cancelled" ? "cancelled" : "returned";
    this._resolveHandoffRecord(handoff, finalOutcome);
    return {
      ok: true,
      ...this._serializeHandoff(handoff),
    };
  },

  returnBrandAgentHandoff(uuidOrHandoffId, tabId = null, outcome = "returned") {
    const key = String(uuidOrHandoffId ?? "");
    const direct = this._handoffs.get(key);
    if (direct) {
      this._resolveHandoffRecord(direct, outcome === "cancelled" ? "cancelled" : "returned");
      return { ok: true, ...this._serializeHandoff(direct) };
    }
    for (const handoff of this._handoffs.values()) {
      if (handoff.brandUuid === key && handoff.status === "pending" && (!tabId || handoff.tabId === tabId)) {
        this._resolveHandoffRecord(handoff, outcome === "cancelled" ? "cancelled" : "returned");
        return { ok: true, ...this._serializeHandoff(handoff) };
      }
    }
    return { ok: false, reason: "no_pending_handoff" };
  },

  getLiveOverview() {
    const sessions = Array.from(this._sessions.values())
      .filter(s => !["stopped", "taken-over"].includes(s.status))
      .map(session => ({
        session_id: session.id,
        brand_uuid: session.brandUuid,
        brand_name: session.brandName,
        status: session.status,
        paused: session.paused,
        holder: summarizeHolder(session),
        connected: Boolean(session.connectionId),
        created_at: session.createdAt,
        last_activity_at: session.lastActivityAt ?? session.createdAt,
        expires_at: session.expiresAt,
        handoff: session.handoff ? { ...session.handoff } : null,
        tabs: Array.from(session.tabs.values(), record => this._summarizeTab(record)),
      }));
    const handoffs = Array.from(this._handoffs.values())
      .filter(h => h.status === "pending")
      .map(h => this._serializeHandoff(h));
    return { sessions, handoffs };
  },

  pauseSessionById(sessionId, reason = "operator-pause") {
    const session = this._sessions.get(String(sessionId ?? ""));
    if (!session || ["stopped", "taken-over"].includes(session.status)) {
      return { ok: false };
    }
    session.paused = true;
    session.pauseReason = String(reason ?? "");
    if (session.status !== "handoff") {
      session.status = "paused";
    }
    BrandCatalog.notifyListeners("status");
    return { ok: true, session_id: session.id, status: session.status };
  },

  resumeSessionById(sessionId) {
    const session = this._sessions.get(String(sessionId ?? ""));
    if (!session || ["stopped", "taken-over"].includes(session.status)) {
      return { ok: false };
    }
    session.paused = false;
    session.pauseReason = "";
    this._syncSessionHandoffSummary(session);
    if (session.status === "paused") {
      session.status = "active";
    }
    BrandCatalog.notifyListeners("status");
    return { ok: true, session_id: session.id, status: session.status };
  },

  async stopSessionById(sessionId, reason = "operator-stop") {
    const session = this._sessions.get(String(sessionId ?? ""));
    if (!session || ["stopped", "taken-over"].includes(session.status)) {
      return { ok: true };
    }
    await this._stopSession(session, { keepTabs: "none", reason });
    return { ok: true };
  },

  getTabElement(tabId) {
    return this._tabsById.get(String(tabId ?? ""))?.tab ?? null;
  },

  getTabHolderInfo(tab) {
    const record = this._tabByElement.get(tab);
    if (!record?.ownerSessionId) {
      return null;
    }
    const session = this._sessions.get(record.ownerSessionId);
    if (!session) {
      return null;
    }
    const handoff = record.handoffId ? this._handoffs.get(record.handoffId) : null;
    return {
      session_id: session.id,
      tab_id: record.id,
      brand_uuid: session.brandUuid,
      brand_name: session.brandName,
      client_name: session.clientName || session.clientId || "Agent",
      purpose: session.purpose || "",
      state: record.state,
      handoff: handoff && handoff.status === "pending" ? this._serializeHandoff(handoff) : null,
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
    if (!input) {
      return false;
    }
    if (this._trackedDownloads.has(input)) {
      return true;
    }
    const browsingContext =
      input.browsingContext ??
      input.loadInfo?.browsingContext ??
      input.source?.browsingContext ??
      input.browser?.browsingContext ??
      null;
    const owner = numberOrZero(
      browsingContext?.top?.agentJobOwnerId ?? input.top?.agentJobOwnerId ?? input.agentJobOwnerId,
    );
    if (owner) {
      return true;
    }
    return Boolean(this._sessionForDownload(input));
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
      this._leaseBrowser(session, browser, session.overrides?.viewport ?? DEFAULT_VIEWPORT);
    } catch (ex) {
      const win = tabWindow(tab);
      try {
        browser.stop();
      } catch (error) {
        console.error("BrandAgentManager: unable to stop blocked popup", error);
      }
      if (typeof win?.queueMicrotask === "function") {
        win.queueMicrotask(() => {
          this._safeCloseAgentTab(tab);
        });
      } else {
        Promise.resolve().then(() => {
          this._safeCloseAgentTab(tab);
        });
      }
      this.noteBlockedAction({ kind: "popup", reason: ex.message });
      return null;
    }
    const url = browser.currentURI?.spec ?? "about:blank";
    const record = this._createTabRecord(session, {
      tab,
      browser,
      window: tabWindow(tab),
      viewport: { ...(session.overrides?.viewport ?? DEFAULT_VIEWPORT) },
      url,
      openerTabId: openerRecord?.id ?? null,
      popup: true,
    });
    try {
      lazy.BrandWindowController.forWindow(tabWindow(tab))?.filterTab?.(tab);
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
      this._detachTabListeners(record);
      this._cancelTabObservers(record, "tab_closed");
      const session = record.ownerSessionId ? this._sessions.get(record.ownerSessionId) : null;
      if (record.handoffId) {
        const pending = this._handoffs.get(record.handoffId);
        if (pending && pending.status === "pending") {
          this._resolveHandoffRecord(pending, "cancelled", { notifyBrand: false });
        }
      }
      if (session) {
        this._removeSessionTab(session, record);
        this._syncSessionHandoffSummary(session);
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
      for (const record of session.tabs.values()) {
        if (record.state === "handoff" && record.handoffId) {
          const handoff = this._handoffs.get(record.handoffId);
          if (handoff && handoff.status === "pending") {
            this._resolveHandoffRecord(handoff, "returned", { notifyBrand: false });
            continue;
          }
        }
        if (record.state === "handoff") {
          record.state = "active";
          record.tab?.removeAttribute?.(AGENT_HANDOFF_ATTR);
          try {
            if (record.browser?.browsingContext) {
              record.browser.browsingContext.agentJobOwnerId = session.jobOwnerId;
            }
            this._applyTabOverrides(session, record.browser);
          } catch {}
          try {
            const win = tabWindow(record.tab, record.window);
            const controller = lazy.BrandWindowController.forWindow(win);
            if (controller && record.tab?.isConnected) {
              controller.filterTab?.(record.tab);
              if (record.tab === win?.gBrowser?.selectedTab && !controller.isVisibleInBrand?.(record.tab)) {
                controller.ensureSelectedTab?.();
              }
            }
          } catch {}
        }
      }
      this._syncSessionHandoffSummary(session);
      if (session.status === "paused") {
        session.status = "active";
      }
    }
    this._publishContentPolicies();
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

  async takeOverBrandAgent(uuid, tabId = null, targetWindow = null, { hardStop = false } = {}) {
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

    // Default (#13): non-destructive pause into human handoff so the operator can
    // interact natively (agentJobOwnerId temporarily 0) and later click "Return to bot".
    // Hard-ending the session remains available via hardStop: true or stopBrandAgent().
    if (!hardStop && selected) {
      session.leaseEpoch = this._allocateLeaseEpoch();
      BrandAgentFileBroker.cancelChooserGrants(session.jobOwnerId);
      for (const dialog of Array.from(session.pendingDialogs.values())) {
        if (dialog.tabId === selected.id) {
          this._resolveDialog(dialog, { accept: false, promptText: "" });
        }
      }
      selected.cancelFetch?.();
      this._cancelTabObservers(selected, "human-takeover");
      await Promise.allSettled([
        selected.actionQueue?.drain?.() ?? Promise.resolve(),
      ]);
      await this._releaseTabInput(session, selected).catch(console.error);
      try {
        if (selected.browser?.browsingContext) {
          selected.browser.browsingContext.agentJobOwnerId = 0;
        }
      } catch {}
      this._clearTabOverrides(selected.browser);
      if (!selected.sharedByUser) {
        this._restoreViewport(selected.browser);
      }
      selected.state = "handoff";
      let handoff = selected.handoffId ? this._handoffs.get(selected.handoffId) : null;
      if (!handoff || handoff.status !== "pending") {
        const now = Date.now();
        const handoffId = "ho-" + randomHexToken(8);
        handoff = {
          id: handoffId,
          sessionId: session.id,
          brandUuid: session.brandUuid,
          brandName: session.brandName,
          clientName: session.clientName || session.clientId || "agent",
          tabId: selected.id,
          reason: "human_takeover",
          message: "Paused by human operator",
          status: "pending",
          requestedAt: now,
          timeoutAt: null,
          resolvedAt: null,
          leaseEpoch: session.leaseEpoch,
          waiters: new Set(),
          timer: null,
        };
        this._handoffs.set(handoffId, handoff);
        selected.handoffId = handoffId;
      }
      this._syncSessionHandoffSummary(session);
      this._publishContentPolicies();

      let revealed = false;
      if (selected.tab?.isConnected) {
        selected.tab.setAttribute?.(AGENT_HANDOFF_ATTR, "1");
        const window = tabWindow(selected.tab, selected.window ?? targetWindow);
        const controller = lazy.BrandWindowController.forWindow(window);
        if (controller?.switchBrand(uuid)) {
          controller.filterTab?.(selected.tab);
          window.gBrowser.showTab(selected.tab);
          window.gBrowser.selectedTab = selected.tab;
          revealed = window.gBrowser.selectedTab === selected.tab;
          if (revealed) {
            window.focus();
          }
        }
      }
      // Emit handoff-requested so the window controller displays the "Return to Bot" infobar (#13).
      try {
        Services.obs.notifyObservers(null, "brandbrowser-agent-handoff-requested", JSON.stringify({
          handoff_id: handoff.id,
          session_id: session.id,
          brand_uuid: session.brandUuid,
          brand_name: session.brandName,
          client_name: handoff.clientName,
          tab_id: selected.id,
          reason: handoff.reason,
          message: handoff.message,
          timeout_at: handoff.timeoutAt,
        }));
      } catch {}
      BrandCatalog.notifyListeners("status");
      if (!revealed) {
        throw agentError("handoff_failed", "Could not reveal the selected agent tab");
      }
      return {
        ok: true,
        agent: "handoff",
        handoff_id: handoff.id,
        tab_id: selected.id,
        browsing_context_id: numberOrZero(selected.browser?.browsingContext?.id),
      };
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
    for (const h of Array.from(this._handoffs.values())) {
      if (h.sessionId === session.id && h.status === "pending") {
        this._resolveHandoffRecord(h, "taken_over", { notifyBrand: false });
      }
    }
    this._sessions.delete(session.id);
    this._jobOwnerIds.delete(session.jobOwnerId);
    this._clearSecretNoncesForSession(session.id);
    this._syncBrandGeoOverride(session.brandUuid);
    this._persistSessionRegistry().catch(() => {});
    this._wakeBrandSlotWaiters(session.brandUuid);
    let revealed = !selected;
    try {
      if (selected?.tab?.isConnected) {
        const window = tabWindow(selected.tab, selected.window ?? targetWindow);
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

  _pruneExpiredSecretNonces(now = Date.now()) {
    for (const [nonce, entry] of this._secretNonces.entries()) {
      if (entry.expiresAt <= now) {
        this._secretNonces.delete(nonce);
      }
    }
    while (this._secretNonces.size > 64) {
      const oldestKey = this._secretNonces.keys().next().value;
      if (!oldestKey) break;
      this._secretNonces.delete(oldestKey);
    }
  },

  _clearSecretNoncesForSession(sessionId) {
    for (const [nonce, entry] of this._secretNonces.entries()) {
      if (entry.sessionId === sessionId) {
        this._secretNonces.delete(nonce);
      }
    }
  },

  async inspectSecretTarget(session, params) {
    const record = this._tab(session, params.tab_id);
    const actor = this._actorForTab(record);
    if (!actor) {
      throw agentError("actor_unavailable", "The agent actor is not ready for this tab");
    }
    const res = await actor.inspectSecretTarget(
      { ref: params.ref },
      { ...this._actorContext(session, record), snapshotGen: record.snapshotGen },
    );
    if (!res || res.outcome !== "ready") {
      const code = res?.outcome === "stale_ref" ? "stale_ref" : "secret_target_invalid";
      throw agentError(code, res?.detail ?? `Target ref ${params.ref} is not valid for secret injection`);
    }
    this._pruneExpiredSecretNonces();
    const nonce = randomHexToken(16); // 128-bit single-use nonce (#12, 5s TTL)
    this._secretNonces.set(nonce, {
      sessionId: session.id,
      tabId: record.id,
      ref: String(params.ref),
      origin: String(res.origin),
      innerWindowId: numberOrZero(res.inner_window_id),
      isSensitive: Boolean(res.is_sensitive),
      inputType: String(res.input_type ?? ""),
      leaseEpoch: record.leaseEpoch ?? session.leaseEpoch,
      expiresAt: Date.now() + 5000,
    });
    return {
      origin: res.origin,
      url: res.url,
      input_type: res.input_type,
      is_sensitive: Boolean(res.is_sensitive),
      target_nonce: nonce,
    };
  },

  async fillSecret(session, params) {
    const record = this._tab(session, params.tab_id);
    const nonce = String(params.target_nonce ?? "");
    const expectedOrigin = String(params.expected_origin ?? "");
    const field = String(params.field ?? "password");
    // Atomically consume nonce BEFORE validation so replay is impossible (#12).
    const grant = nonce ? this._secretNonces.get(nonce) : null;
    if (nonce) {
      this._secretNonces.delete(nonce);
    }
    if (!grant || grant.expiresAt <= Date.now()) {
      throw agentError(
        "secret_target_invalid",
        "Missing, expired, or already-used secret target_nonce (use the Stratacat secret broker via fill_secret)",
      );
    }
    const currentLeaseEpoch = record.leaseEpoch ?? session.leaseEpoch;
    if (
      grant.sessionId !== session.id ||
      grant.tabId !== record.id ||
      grant.ref !== String(params.ref ?? "") ||
      grant.leaseEpoch !== currentLeaseEpoch
    ) {
      throw agentError("secret_target_invalid", "Secret target_nonce does not match target session, tab, ref, or lease");
    }
    if (field === "password" && !grant.isSensitive && grant.inputType !== "password") {
      throw agentError(
        "secret_target_invalid",
        "Password secrets can only be injected into password or sensitive credential inputs",
      );
    }
    if (!expectedOrigin || grant.origin !== expectedOrigin) {
      throw agentError(
        "secret_origin_mismatch",
        `Expected secret origin (${expectedOrigin || "none"}) does not match inspected origin (${grant.origin})`,
      );
    }
    if (typeof params.secret_value !== "string") {
      throw agentError(
        "secret_target_invalid",
        "fill_secret requires broker-resolved secret_value (call via stratacat-agent MCP/CLI)",
      );
    }
    const actor = this._actorForTab(record);
    if (!actor) {
      throw agentError("actor_unavailable", "The agent actor is not ready for this tab");
    }
    const res = await actor.fillSecretValue(
      {
        ref: params.ref,
        field,
        secret_value: params.secret_value,
        expected_origin: grant.origin,
        expected_inner_window_id: grant.innerWindowId,
        submit: Boolean(params.submit),
      },
      { ...this._actorContext(session, record), snapshotGen: record.snapshotGen },
    );
    if (res?.outcome === "secret_origin_mismatch") {
      throw agentError("secret_origin_mismatch", res.detail ?? "Document origin changed before secret injection");
    }
    if (res?.outcome === "secret_target_invalid") {
      throw agentError("secret_target_invalid", res.detail ?? "Target element is no longer valid for secret injection");
    }
    if (res?.outcome === "stale_ref") {
      throw agentError("stale_ref", "Target element ref is stale");
    }
    if (!res || res.outcome !== "filled") {
      throw agentError("input_failed", res?.detail ?? "Secret fill failed");
    }
    return {
      outcome: "filled",
      length: numberOrZero(res.length),
      field_type: String(res.field_type ?? "password"),
    };
  },

  async evaluatePage(session, params) {
    const brand = BrandCatalog.getCachedBrand(session.brandUuid);
    if (brand?.allowEval !== true) {
      throw agentError("eval_disabled", `Profile ${session.brandName} has page.evaluate disabled (set agent.allow_eval=true via management API to enable)`);
    }
    const record = this._tab(session, params.tab_id);
    const actor = this._actorForTab(record);
    if (!actor) {
      throw agentError("actor_unavailable", "The agent actor is not ready for this tab");
    }
    const res = await actor.evaluateScript(params, {
      ...this._actorContext(session, record),
      snapshotGen: record.snapshotGen,
    });
    if (res?.outcome === "timeout") {
      throw agentError("eval_timeout", res.detail ?? "JavaScript evaluation timed out");
    }
    return res;
  },

  _applyTabOverrides(session, browser) {
    const bc = browser?.browsingContext;
    if (!bc) {
      return;
    }
    if (session.sessionDownloadDir) {
      try {
        IOUtils.makeDirectory?.(session.sessionDownloadDir, { ignoreExisting: true, permissions: 0o700 })?.catch?.(() => {});
      } catch {}
      try {
        bc.downloadFolderOverride = session.sessionDownloadDir;
      } catch {}
    }
    const ov = session.overrides;
    if (!ov) {
      return;
    }
    try {
      if (ov.timezone && "timezoneOverride" in bc) {
        bc.timezoneOverride = ov.timezone;
      }
    } catch {}
    try {
      if (ov.acceptLanguage && "languageOverride" in bc) {
        bc.languageOverride = ov.acceptLanguage;
      }
    } catch {}
    try {
      if (ov.userAgent && "customUserAgent" in bc) {
        bc.customUserAgent = ov.userAgent;
      }
    } catch {}
    try {
      if (ov.dpr && "overrideDPPX" in bc) {
        bc.overrideDPPX = ov.dpr;
      }
    } catch {}
    try {
      if (ov.touch && "touchEventsOverride" in bc) {
        bc.touchEventsOverride = "enabled";
        bc.setRDMPaneMaxTouchPoints?.(ov.maxTouchPoints || 5);
      }
    } catch {}
    try {
      if (ov.geo && typeof bc.setGeolocationServiceOverride === "function") {
        bc.setGeolocationServiceOverride({
          coords: {
            latitude: ov.geo.latitude,
            longitude: ov.geo.longitude,
            accuracy: ov.geo.accuracy ?? 25,
            altitude: null,
            altitudeAccuracy: null,
            heading: null,
            speed: null,
          },
          timestamp: Date.now(),
        });
      }
    } catch {}
  },

  _clearTabOverrides(browser) {
    const bc = browser?.browsingContext;
    if (!bc) {
      return;
    }
    for (const [prop, emptyVal] of [
      ["downloadFolderOverride", ""],
      ["timezoneOverride", ""],
      ["languageOverride", ""],
      ["customUserAgent", ""],
      ["overrideDPPX", 0],
      ["touchEventsOverride", "none"],
    ]) {
      try {
        if (prop in bc) {
          bc[prop] = emptyVal;
        }
      } catch {}
    }
    try {
      bc.setRDMPaneMaxTouchPoints?.(0);
    } catch {}
    try {
      bc.setGeolocationServiceOverride?.(null);
    } catch {}
  },

  _syncBrandGeoOverride(brandUuid) {
    let activeGeo = null;
    for (const s of this._sessions.values()) {
      if (s.brandUuid === brandUuid && s.status === "active" && s.overrides?.geo) {
        activeGeo = s.overrides.geo;
      }
    }
    try {
      BrandCatalog.setTransientGeoOverride?.(brandUuid, activeGeo);
    } catch {}
  },

  async resolveAgentDownloadDirectory(browsingContext) {
    const ownerId = numberOrZero(browsingContext?.top?.agentJobOwnerId);
    if (!ownerId) {
      return "";
    }
    const session = this._jobOwnerIds.get(ownerId);
    if (!session) {
      return "";
    }
    return this._ensureSessionDownloadDir(session);
  },

  async _initDownloadsObserver() {
    if (this._downloadsView || !lazy.Downloads?.getList) {
      return;
    }
    try {
      const list = await lazy.Downloads.getList(lazy.Downloads.ALL);
      const view = {
        onDownloadAdded: download => { this._handleDownloadEvent(download, "added"); },
        onDownloadChanged: download => { this._handleDownloadEvent(download, "changed"); },
        onDownloadRemoved: () => {},
      };
      await list.addView(view);
      this._downloadsList = list;
      this._downloadsView = view;
    } catch (ex) {
      console.error("BrandAgentManager: unable to attach Downloads observer", ex);
    }
  },

  _sessionForDownload(download) {
    const bcId = numberOrZero(download?.source?.browsingContextId);
    if (bcId) {
      try {
        const bc = typeof BrowsingContext !== "undefined" ? BrowsingContext.get(bcId) : null;
        const ownerId = numberOrZero(bc?.top?.agentJobOwnerId);
        if (ownerId && this._jobOwnerIds.has(ownerId)) {
          return this._jobOwnerIds.get(ownerId);
        }
      } catch {}
    }
    const targetPath = String(download?.target?.path ?? "");
    if (targetPath) {
      for (const session of this._sessions.values()) {
        if (session.sessionDownloadDir && targetPath.startsWith(session.sessionDownloadDir + "/")) {
          return session;
        }
      }
    }
    return null;
  },

  _handleDownloadEvent(download, kind) {
    if (!download) {
      return;
    }
    let meta = this._trackedDownloads.get(download);
    let session = meta ? this._sessions.get(meta.sessionId) : this._sessionForDownload(download);
    if (!session) {
      return;
    }
    if (!meta) {
      const id = `d${++this._nextDownloadSeq}`;
      meta = { id, sessionId: session.id, completedNotified: false };
      this._trackedDownloads.set(download, meta);
    }
    const targetPath = String(download.target?.path ?? "");
    const filename = targetPath ? (typeof PathUtils !== "undefined" ? PathUtils.filename(targetPath) : targetPath.split("/").pop()) : "";
    const state = download.succeeded
      ? "complete"
      : download.canceled
        ? "canceled"
        : download.error
          ? "failed"
          : "in_progress";
    const entry = {
      id: meta.id,
      url: String(download.source?.url ?? ""),
      filename,
      path: targetPath,
      bytes: Number(download.currentBytes ?? download.totalBytes ?? 0) || 0,
      mime: String(download.contentType ?? "application/octet-stream"),
      state,
      sha256: session.downloads.get(meta.id)?.sha256 ?? null,
      gen: ++session.downloadsGen,
    };
    session.downloads.set(meta.id, entry);
    if (kind === "added") {
      session.events?.emit("download_started", { ...entry });
    }
    if (download.succeeded && !meta.completedNotified) {
      meta.completedNotified = true;
      (async () => {
        if (targetPath) {
          try {
            await IOUtils.setPermissions(targetPath, 0o600);
          } catch {}
          try {
            const stat = await IOUtils.stat(targetPath);
            entry.bytes = Number(stat.size) || entry.bytes;
            if (stat.size <= 50 * 1024 * 1024) {
              const raw = await IOUtils.read(targetPath);
              entry.sha256 = sha256HexString(raw);
            }
          } catch {}
        }
        entry.gen = ++session.downloadsGen;
        session.downloads.set(meta.id, entry);
        session.events?.emit("download_completed", { ...entry });
        try {
          lazy.BrandAgentAudit?.record?.({
            session: session.id,
            client: session.clientName || session.clientId || "",
            brand: session.brandName,
            method: "download.completed",
            url: entry.url,
            outcome: "ok",
          });
        } catch {}
      })();
    } else if ((download.error || download.canceled) && !meta.completedNotified) {
      meta.completedNotified = true;
      session.events?.emit("download_completed", { ...entry });
    }
  },

  listDownloads(session, { since_gen = 0 } = {}) {
    const threshold = Math.max(0, Number(since_gen) || 0);
    const downloads = [];
    for (const item of session.downloads?.values() ?? []) {
      if (item.gen > threshold) {
        downloads.push({ ...item });
      }
    }
    return {
      downloads,
      gen: session.downloadsGen ?? 0,
    };
  },

  async readDownload(session, { id, max_bytes = 65536 } = {}) {
    const entry = session.downloads?.get(String(id ?? ""));
    if (!entry || !entry.path) {
      throw agentError("not_found", `Unknown download id: ${String(id ?? "")}`);
    }
    const sessionDir = await this._ensureSessionDownloadDir(session);
    const base = new FileUtils.File(sessionDir);
    base.normalize();
    const target = new FileUtils.File(entry.path);
    if (typeof target.isSymlink === "function" && target.isSymlink()) {
      throw agentError("symlink_rejected", "Refusing symlink download artifact");
    }
    target.normalize();
    if (!target.path.startsWith(base.path + "/")) {
      throw agentError("path_outside_root", "Download file lies outside session download directory");
    }
    const cap = Math.min(524288, Math.max(1, Math.floor(Number(max_bytes) || 65536)));
    const stat = await IOUtils.stat(target.path);
    const raw = await IOUtils.read(target.path, { maxBytes: cap });
    const text = new TextDecoder("utf-8", { fatal: false }).decode(raw);
    return {
      id: entry.id,
      filename: entry.filename,
      mime: entry.mime,
      text,
      truncated: Number(stat.size) > raw.byteLength,
      bytes: Number(stat.size) || raw.byteLength,
    };
  },

  async _writePrivateFileAtomic(filePath, bytes) {
    const parent = typeof PathUtils?.parent === "function" ? PathUtils.parent(filePath) : "";
    const leaf = typeof PathUtils?.filename === "function" ? PathUtils.filename(filePath) : "agent";
    let tmpPath;
    if (typeof IOUtils.createUniqueFile === "function" && parent) {
      tmpPath = await IOUtils.createUniqueFile(parent, `.${leaf}.tmp`, 0o600);
      await IOUtils.write(tmpPath, bytes);
    } else {
      tmpPath = `${filePath}.tmp-${randomHexToken(6)}`;
      await IOUtils.write(tmpPath, bytes);
      try { await IOUtils.setPermissions(tmpPath, 0o600); } catch {}
    }
    try {
      if (typeof IOUtils.move === "function") {
        await IOUtils.move(tmpPath, filePath);
      } else {
        await IOUtils.write(filePath, bytes);
        try { await IOUtils.remove?.(tmpPath, { ignoreAbsent: true }); } catch {}
      }
      try { await IOUtils.setPermissions(filePath, 0o600); } catch {}
    } catch (ex) {
      try { await IOUtils.remove?.(tmpPath, { ignoreAbsent: true }); } catch {}
      throw ex;
    }
  },

  async _persistSessionRegistry() {
    if (typeof PathUtils === "undefined" || !PathUtils.profileDir || typeof IOUtils === "undefined") {
      return;
    }
    const filePath = PathUtils.join(PathUtils.profileDir, "agent-sessions.json");
    const entries = [];
    for (const s of this._sessions.values()) {
      if (["stopped", "taken-over"].includes(s.status) || s.expiresAt <= Date.now()) {
        continue;
      }
      entries.push({
        id: s.id,
        brandUuid: s.brandUuid,
        brandName: s.brandName,
        tokenHash: sha256HexString(s.token),
        clientName: s.clientName,
        clientId: s.clientId,
        purpose: s.purpose,
        createdAt: s.createdAt,
        idleTtlMs: s.idleTtlMs,
        expiresAt: s.expiresAt,
        hardExpiresAt: s.hardExpiresAt,
        orphanGraceS: s.orphanGraceS,
        allowedOrigins: Array.isArray(s.allowedOrigins) ? [...s.allowedOrigins] : [],
        requestedNarrowOrigins: Boolean(s.requestedNarrowOrigins),
        dialogPolicy: s.dialogPolicy ?? null,
        overrides: s.overrides ?? null,
        trace: Boolean(s.trace),
        onErrorScreenshot: Boolean(s.onErrorScreenshot),
        tabs: Array.from(s.tabs.values(), t => ({
          tab_id: t.id,
          url: t.browser?.currentURI?.spec ?? t.url ?? "",
        })),
      });
    }
    const payload = new TextEncoder().encode(JSON.stringify({ schema_version: 1, sessions: entries }, null, 2) + "\n");
    try {
      await this._writePrivateFileAtomic(filePath, payload);
    } catch {}
  },

  async _loadRecoveredSessions() {
    if (typeof PathUtils === "undefined" || !PathUtils.profileDir || typeof IOUtils === "undefined") {
      return;
    }
    const filePath = PathUtils.join(PathUtils.profileDir, "agent-sessions.json");
    try {
      const raw = await IOUtils.read(filePath, { maxBytes: 2 * 1024 * 1024 });
      const parsed = JSON.parse(new TextDecoder("utf-8").decode(raw));
      const now = Date.now();
      for (const entry of parsed?.sessions ?? []) {
        if (entry?.id && entry.tokenHash && entry.brandUuid && Number(entry.expiresAt) > now) {
          this._recoveredSessions.set(String(entry.id), entry);
        }
      }
    } catch {}
  },

  async _getOrCreateSessionCookieKey() {
    if (this._sessionCookieKey) {
      return this._sessionCookieKey;
    }
    if (typeof crypto === "undefined" || !crypto?.subtle) {
      return null;
    }
    const keyPath = PathUtils.join(PathUtils.profileDir, "agent-session-cookies.key");
    let rawKey = null;
    try {
      const existing = await IOUtils.read(keyPath, { maxBytes: 64 });
      if (existing.byteLength === 32) {
        rawKey = existing;
      }
    } catch {}
    if (!rawKey) {
      rawKey = new Uint8Array(32);
      crypto.getRandomValues(rawKey);
      await this._writePrivateFileAtomic(keyPath, rawKey);
    }
    this._sessionCookieKey = await crypto.subtle.importKey(
      "raw",
      rawKey,
      { name: "AES-GCM" },
      false,
      ["encrypt", "decrypt"],
    );
    return this._sessionCookieKey;
  },

  _onCookieChanged(subject) {
    try {
      const notification = subject?.QueryInterface?.(Ci.nsICookieNotification) ?? subject;
      const cookie = notification?.cookie;
      const uci = numberOrZero(cookie?.originAttributes?.userContextId);
      if (!uci || !cookie?.isSession) {
        return;
      }
      const brand = BrandCatalog.getCachedBrandByContextId(uci);
      if (!brand?.persistSessionCookies) {
        return;
      }
      this._scheduleCookieFlush(brand.uuid);
    } catch {}
  },

  _scheduleCookieFlush(brandUuid) {
    if (this._cookieFlushTimers.has(brandUuid)) {
      return;
    }
    const timer = setTimeout(() => {
      this._cookieFlushTimers.delete(brandUuid);
      this._flushBrandSessionCookies(brandUuid).catch(() => {});
    }, 1000);
    this._cookieFlushTimers.set(brandUuid, timer);
  },

  async _flushAllPersistedSessionCookies() {
    for (const [uuid, timer] of this._cookieFlushTimers.entries()) {
      clearTimeout(timer);
      this._cookieFlushTimers.delete(uuid);
      await this._flushBrandSessionCookies(uuid).catch(() => {});
    }
    for (const brand of BrandCatalog.getCachedBrands?.() ?? []) {
      if (brand?.persistSessionCookies) {
        await this._flushBrandSessionCookies(brand.uuid).catch(() => {});
      }
    }
  },

  async _flushBrandSessionCookies(brandUuid) {
    const brand = BrandCatalog.getCachedBrand(brandUuid);
    if (!brand?.persistSessionCookies || typeof Services?.cookies?.getCookiesWithOriginAttributes !== "function") {
      return 0;
    }
    const key = await this._getOrCreateSessionCookieKey();
    if (!key) {
      return 0;
    }
    const cookies = [];
    for (const c of Services.cookies.getCookiesWithOriginAttributes(JSON.stringify({ userContextId: Number(brand.userContextId) }))) {
      if (!c.isSession) continue;
      cookies.push({
        host: c.host,
        path: c.path,
        name: c.name,
        value: c.value,
        isSecure: Boolean(c.isSecure),
        isHttpOnly: Boolean(c.isHttpOnly),
        isSession: true,
        sameSite: c.sameSite,
      });
    }
    const storeDir = PathUtils.join(PathUtils.profileDir, "agent-session-cookies");
    await IOUtils.makeDirectory(storeDir, { ignoreExisting: true, permissions: 0o700 });
    const iv = new Uint8Array(12);
    crypto.getRandomValues(iv);
    const plaintext = new TextEncoder().encode(JSON.stringify({ schema_version: 1, cookies }));
    const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plaintext));
    const envelope = new Uint8Array(12 + ciphertext.byteLength);
    envelope.set(iv, 0);
    envelope.set(ciphertext, 12);
    const dest = PathUtils.join(storeDir, `${brand.uuid}.enc`);
    await this._writePrivateFileAtomic(dest, envelope);
    return cookies.length;
  },

  async _restoreAllPersistedSessionCookies() {
    if (typeof PathUtils === "undefined" || !PathUtils.profileDir || typeof Services?.cookies?.add !== "function") {
      return 0;
    }
    let restored = 0;
    const brands = (BrandCatalog.getCachedBrands?.() ?? []).filter(b => b?.persistSessionCookies);
    if (!brands.length) {
      return 0;
    }
    const key = await this._getOrCreateSessionCookieKey();
    if (!key) {
      return 0;
    }
    const storeDir = PathUtils.join(PathUtils.profileDir, "agent-session-cookies");
    for (const brand of brands) {
      if (lazy.BrandRouter?.isContextBlocked?.(brand.userContextId)) {
        continue;
      }
      const src = PathUtils.join(storeDir, `${brand.uuid}.enc`);
      try {
        const envelope = await IOUtils.read(src, { maxBytes: 10 * 1024 * 1024 });
        if (envelope.byteLength <= 12) continue;
        const iv = envelope.subarray(0, 12);
        const ciphertext = envelope.subarray(12);
        const plainBuf = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ciphertext);
        const parsed = JSON.parse(new TextDecoder("utf-8").decode(plainBuf));
        const attrs = { userContextId: Number(brand.userContextId) };
        for (const raw of parsed?.cookies ?? []) {
          const c = normalizeCookieRecord(raw);
          if (!c) continue;
          Services.cookies.add(
            c.host,
            c.path,
            c.name,
            c.value,
            c.isSecure,
            c.isHttpOnly,
            true,
            Date.now() + 24 * 3600 * 1000,
            attrs,
            c.sameSite,
            c.isSecure ? 2 : 1,
          );
          restored++;
        }
      } catch {}
    }
    return restored;
  },

  _scheduleDailyCatalogBackup() {
    if (this._dailyBackupTimer) {
      clearTimeout(this._dailyBackupTimer);
      this._dailyBackupTimer = null;
    }
    const run = () => {
      try {
        this._admin()?.rotateDailyCatalogBackup?.(7)?.catch?.(() => {});
      } catch {}
      this._dailyBackupTimer = setTimeout(run, 24 * 3600 * 1000);
    };
    run();
  },

  async _maybeAttachErrorScreenshot(session, method, params) {
    if (!params?.tab_id || !session.tabs.has(String(params.tab_id))) {
      return null;
    }
    const safeMethod = String(method ?? "err").replace(/[^a-zA-Z0-9_-]/gu, "_");
    const filename = `traces/err-${Date.now()}-${safeMethod}.jpg`;
    const shot = await this.capturePageScreenshot(session, {
      tab_id: params.tab_id,
      format: "jpeg",
      quality: 0.65,
      max_width: 800,
      save_to: "download_root",
      filename,
    });
    return shot?.path ?? null;
  },

  async _recordTraceAction(session, rawEvent) {
    const clean = sanitizeTraceEvent(rawEvent);
    const tracePath = await this._resolveConfinedArtifactPath(session, "traces/trace.jsonl", "traces/trace.jsonl");
    const line = new TextEncoder().encode(JSON.stringify(clean) + "\n");
    // Ensure initial file creation happens with 0600 permissions before appending.
    let exists = false;
    try {
      await IOUtils.stat(tracePath);
      exists = true;
    } catch {}
    if (!exists) {
      await this._writePrivateFileAtomic(tracePath, line);
    } else {
      await IOUtils.write(tracePath, line, { mode: "appendOrCreate" });
      try {
        await IOUtils.setPermissions(tracePath, 0o600);
      } catch {}
    }
    return tracePath;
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
        "http-on-examine-response",
        "http-on-examine-cached-response",
        "http-on-stop-request",
        "brandbrowser-agent-prompt",
        "brandbrowser-agent-webauthn",
        "brandbrowser-agent-auth",
        "brandbrowser-agent-blocked-action",
        "cookie-changed",
        "quit-application-granted",
      ]) {
        try {
          Services.obs.removeObserver(this, topic);
        } catch (ex) {}
      }
    }
    if (this._dailyBackupTimer) {
      clearTimeout(this._dailyBackupTimer);
      this._dailyBackupTimer = null;
    }
    await this._flushAllPersistedSessionCookies().catch(() => {});
    if (this._downloadsList && this._downloadsView) {
      try {
        await this._downloadsList.removeView(this._downloadsView);
      } catch {}
      this._downloadsList = null;
      this._downloadsView = null;
    }
    for (const h of this._handoffs.values()) {
      clearTimeout(h.timer);
      h.timer = null;
    }
    this._handoffs.clear();
    this._secretNonces.clear();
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
