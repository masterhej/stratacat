import { setTimeout, clearTimeout } from "resource://gre/modules/Timer.sys.mjs";
import {
  agentError,
  channelCorrelationKey,
  numberOrZero,
} from "resource:///modules/brandbrowser/agent/BrandAgentCommon.sys.mjs";
import { BrandAgentRegistry } from "resource:///modules/brandbrowser/agent/BrandAgentRegistry.sys.mjs";
import { BrandCatalog } from "resource:///modules/brandbrowser/BrandCatalog.sys.mjs";
import {
  intersectOriginPolicies,
  isAllowedSrcdocSubframe,
  isAllowedSystemErrorPage,
  isDomAccessAllowed,
  isNavigationAllowed,
  isSubframeAllowed,
  normalizeAllowedOrigins,
  validateOriginPattern,
} from "resource:///modules/brandbrowser/core/BrandAgentProtocol.mjs";
import {
  concreteMime,
  formatBlockAttribution,
} from "resource:///modules/brandbrowser/core/BrandAgentObservers.mjs";
import {
  isBrandAllowedByAcl,
} from "resource:///modules/brandbrowser/core/BrandAgentAuthLogic.mjs";

const TYPE_DOCUMENT = typeof Ci !== "undefined" && Ci?.nsIContentPolicy ? Ci.nsIContentPolicy.TYPE_DOCUMENT : 6;
const TYPE_SUBDOCUMENT = typeof Ci !== "undefined" && Ci?.nsIContentPolicy ? Ci.nsIContentPolicy.TYPE_SUBDOCUMENT : 7;
const CP_ACCEPT = typeof Ci !== "undefined" && Ci?.nsIContentPolicy ? Ci.nsIContentPolicy.ACCEPT : 1;
const CP_REJECT = typeof Ci !== "undefined" && Ci?.nsIContentPolicy ? Ci.nsIContentPolicy.REJECT_REQUEST : -1;
const STATUS_OK = typeof Cr !== "undefined" && Cr?.NS_OK != null ? Cr.NS_OK : 0;
const STATUS_ABORT = typeof Cr !== "undefined" && Cr?.NS_ERROR_ABORT != null ? Cr.NS_ERROR_ABORT : 0x80004004;
const CONTRACT_ID = "@brandbrowser/agent-navigation-policy;1";
const CID_TEXT = "{bde51554-4b37-43d4-b8e5-320014317ac3}";

function contentPolicyType(info) {
  return numberOrZero(info?.externalContentPolicyType);
}

function isDocumentType(type) {
  return type === TYPE_DOCUMENT || type === 6;
}

function isSubdocumentType(type) {
  return type === TYPE_SUBDOCUMENT || type === 7;
}

function statusOk() {
  return STATUS_OK;
}

function statusAbort() {
  return STATUS_ABORT;
}

export function immutableRequestedOriginPatterns(patterns = null) {
  if (!Array.isArray(patterns) || !patterns.length) {
    return Object.freeze([]);
  }
  return Object.freeze(normalizeAllowedOrigins(patterns));
}

export function computeEffectiveSessionOrigins(brandPatterns = [], requestedOriginPatterns = null) {
  const brand = normalizeAllowedOrigins(brandPatterns);
  const requested = Array.isArray(requestedOriginPatterns) ? Array.from(requestedOriginPatterns) : [];
  if (!requested.length) {
    return brand;
  }
  return intersectOriginPolicies(brand, requested);
}

function requireOriginPattern(pattern) {
  const result = validateOriginPattern(pattern);
  if (!result.ok) {
    const { reason, code } = result;
    const entry = typeof pattern === "string" ? ` "${pattern}"` : "";
    throw agentError("invalid_params", `Invalid or unsafe origin pattern${entry}. ${reason}`, {
      rpcCode: -32602,
      pattern,
      invalid: [{ pattern, reason, code }],
    });
  }
  return result.rule;
}

export function validateRequestedOriginPatterns(brandPatterns = [], requestedOriginPatterns = null) {
  if (!Array.isArray(requestedOriginPatterns) || !requestedOriginPatterns.length) {
    return Object.freeze([]);
  }
  const canonical = new Set();
  for (const raw of requestedOriginPatterns) {
    canonical.add(requireOriginPattern(raw).canonical);
  }
  const requested = Object.freeze([...canonical]);
  const effective = computeEffectiveSessionOrigins(brandPatterns, requested);
  if (effective.length !== requested.length) {
    const allowed = new Set(effective);
    const denied = requested.filter(pattern => !allowed.has(pattern));
    throw agentError("origin_not_allowed", `Requested origins exceed the profile policy: ${denied.join(", ")}`, {
      denied,
    });
  }
  return requested;
}

export class BrandAgentPolicyEnforcer {
  constructor({
    registry = null,
    catalog = null,
    now = () => Date.now(),
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = id => clearTimeout(id),
    publishCoalesceMs = 0,
  } = {}) {
    this.registry = registry ?? new BrandAgentRegistry({ now, setTimer, clearTimer });
    this.catalog = catalog ?? BrandCatalog;
    this._now = now;
    this._setTimer = setTimer;
    this._clearTimer = clearTimer;
    this._publishCoalesceMs = Math.max(0, Number(publishCoalesceMs) || 0);
    this._publishTimer = null;
    this._publishPromise = null;
    this._unregisterNavigationPolicy = null;
    this._unsubscribeCatalog = null;
    if (typeof ChromeUtils !== "undefined" && typeof ChromeUtils.generateQI === "function") {
      this.QueryInterface = ChromeUtils.generateQI(["nsIObserver", "nsIContentPolicy", "nsIChannelEventSink"]);
    } else {
      this.QueryInterface = () => this;
    }
  }

  initializeSessionPolicy(session, brand, requestedOriginPatterns = null) {
    if (!session || !brand) {
      throw agentError("invalid_params", "A session and brand are required to initialize agent policy");
    }
    const requested = validateRequestedOriginPatterns(brand.allowedOrigins ?? [], requestedOriginPatterns);
    const effective = computeEffectiveSessionOrigins(brand.allowedOrigins ?? [], requested);
    session.requestedOriginPatterns = requested;
    session.allowedOrigins = [...effective];
    session.policyOrigins = [...effective];
    session.frameOrigins = normalizeAllowedOrigins(brand.frameOrigins ?? []);
    session.allowKnownEmbeds = brand.allowKnownEmbeds !== false;
    return requested;
  }

  recomputeSessionPolicy(session, brand = null) {
    const record = brand ?? this.catalog?.getCachedBrand?.(session?.brandUuid);
    if (!session || !record) {
      return [];
    }
    if (!Array.isArray(session.requestedOriginPatterns)) {
      const legacyRequested = session.requestedNarrowOrigins && Array.isArray(session.allowedOrigins)
        ? session.allowedOrigins
        : [];
      session.requestedOriginPatterns = immutableRequestedOriginPatterns(legacyRequested);
    } else if (!Object.isFrozen(session.requestedOriginPatterns)) {
      session.requestedOriginPatterns = Object.freeze([...session.requestedOriginPatterns]);
    }
    const effective = computeEffectiveSessionOrigins(record.allowedOrigins ?? [], session.requestedOriginPatterns);
    session.allowedOrigins = [...effective];
    session.policyOrigins = [...effective];
    session.frameOrigins = normalizeAllowedOrigins(record.frameOrigins ?? []);
    session.allowKnownEmbeds = record.allowKnownEmbeds !== false;
    return session.allowedOrigins;
  }

  refreshSessionPolicies() {
    let updated = 0;
    for (const session of this.registry.listSessions()) {
      const brand = this.catalog?.getCachedBrand?.(session.brandUuid);
      if (!brand?.agentAllowed || brand.archived || this.catalog?.isDeletionPendingCached?.(session.brandUuid)) {
        session.policyInvalid = true;
        session.allowedOrigins = [];
        session.policyOrigins = [];
        session.frameOrigins = [];
        session.extraOrigins = [];
        session.allowKnownEmbeds = false;
        updated += 1;
        continue;
      }
      session.policyInvalid = false;
      this.recomputeSessionPolicy(session, brand);
      updated += 1;
    }
    if (updated) {
      this.publishContentPolicies();
    }
    return updated;
  }

  attachCatalogListener(catalog = this.catalog) {
    if (this._unsubscribeCatalog || typeof catalog?.subscribe !== "function") {
      return this._unsubscribeCatalog ?? (() => {});
    }
    this._unsubscribeCatalog = catalog.subscribe(topic => {
      if (topic === "brands") {
        this.refreshSessionPolicies();
      }
    });
    return this._unsubscribeCatalog;
  }

  detachCatalogListener() {
    try {
      this._unsubscribeCatalog?.();
    } finally {
      this._unsubscribeCatalog = null;
    }
  }

  policyForTab(session, record) {
    const sharedOrigins = [];
    if (record?.sharedByUser && record.sharedOrigin && record.sharedContextId &&
        record.sharedContextId === record.browser?.browsingContext?.id) {
      sharedOrigins.push(record.sharedOrigin);
    }
    return {
      navigateAllow: Array.isArray(session?.allowedOrigins) ? session.allowedOrigins : [],
      frameAllow: Array.isArray(session?.frameOrigins) ? session.frameOrigins : [],
      allowKnownEmbeds: session?.allowKnownEmbeds !== false,
      extraOrigins: Array.isArray(session?.extraOrigins) ? session.extraOrigins : [],
      extraOriginsExpiresAt: session?.extraOriginsExpiresAt ?? null,
      sharedOrigins,
    };
  }

  originsForTab(session, record, now = this._now()) {
    const policy = this.policyForTab(session, record);
    const activeExtra = policy.extraOrigins.length &&
        (policy.extraOriginsExpiresAt == null || now < policy.extraOriginsExpiresAt)
      ? policy.extraOrigins
      : [];
    return [...policy.navigateAllow, ...activeExtra, ...policy.sharedOrigins];
  }

  isNavigationAllowedForTab(session, record, url) {
    return isNavigationAllowed(url, this.policyForTab(session, record), this._now());
  }

  isSubframeAllowedForTab(session, record, url) {
    return isSubframeAllowed(url, this.policyForTab(session, record), this._now());
  }

  isDomAccessAllowedForTab(session, record, url) {
    return isDomAccessAllowed(url, this.policyForTab(session, record), this._now());
  }

  allowSensitiveReads(session) {
    if (!session || session.policyInvalid) {
      return false;
    }
    const brand = this.catalog?.getCachedBrand?.(session?.brandUuid);
    const perms = session?.permissions ?? session?.agentPermissions ?? {};
    const sessionExplicitDeny =
      session?.allowSensitiveReads === false ||
      perms.allow_sensitive_reads === false ||
      perms.allowSensitiveReads === false ||
      perms.sensitive_reads === false;
    if (sessionExplicitDeny) {
      return false;
    }
    const sessionAllow =
      session?.allowSensitiveReads === true ||
      perms.allow_sensitive_reads === true ||
      perms.allowSensitiveReads === true ||
      perms.sensitive_reads === true;
    if (brand) {
      const brandPerms = brand.agentPermissions ?? {};
      const brandAllow =
        brand.allowSensitiveReads === true ||
        brandPerms.allow_sensitive_reads === true ||
        brandPerms.allowSensitiveReads === true ||
        brandPerms.sensitive_reads === true;
      return brandAllow;
    }
    return sessionAllow;
  }

  permissionDecision(session, permissionKey) {
    if (!session || session.policyInvalid) {
      return "deny";
    }
    const key = String(permissionKey ?? "").toLowerCase();
    const normalized = key === "desktop-notification" ? "notifications" : key === "geo" ? "geolocation" : key;
    const sessionPerms = session?.permissions ?? session?.agentPermissions ?? {};
    const sessionVal = sessionPerms[normalized] ?? sessionPerms[key];
    if (sessionVal === "deny" || sessionVal === false) {
      return "deny";
    }
    const brand = this.catalog?.getCachedBrand?.(session?.brandUuid);
    if (brand) {
      const brandPerms = brand.agentPermissions ?? {};
      const brandVal = brandPerms[normalized] ?? brandPerms[key] ?? "deny";
      return brandVal === "allow" ? "allow" : "deny";
    }
    return sessionVal === "allow" ? "allow" : "deny";
  }

  _buildContentPolicies() {
    const policies = new Map();
    for (const session of this.registry.listSessions()) {
      if (session.policyInvalid || !this.registry.isLeaseCurrent(session.jobOwnerId)) {
        continue;
      }
      policies.set(session.jobOwnerId, {
        userContextId: numberOrZero(session.userContextId),
        origins: Array.isArray(session.allowedOrigins) ? [...session.allowedOrigins] : [],
        frameAllow: Array.isArray(session.frameOrigins) ? [...session.frameOrigins] : [],
        allowKnownEmbeds: session.allowKnownEmbeds !== false,
        extraOrigins: Array.isArray(session.extraOrigins) ? [...session.extraOrigins] : [],
        extraOriginsExpiresAt: session.extraOriginsExpiresAt ?? null,
        sharedOrigins: new Map(Array.from(session.tabs?.values?.() ?? [])
          .filter(record => record.sharedByUser && record.sharedOrigin && record.sharedContextId &&
            record.sharedContextId === record.browser?.browsingContext?.id)
          .map(record => [record.sharedContextId, record.sharedOrigin])),
        expiresAt: session.expiresAt,
        blockMediaBrowsers: new Set(Array.from(session.tabs?.values?.() ?? [])
          .filter(record => record.blockMedia)
          .map(({ browser }) => browser?.browsingContext?.browserId ?? browser?.browsingContext?.id)
          .filter(Boolean)),
      });
    }
    return policies;
  }

  _publishContentPoliciesNow() {
    const policies = this._buildContentPolicies();
    try {
      const sharedData = Services?.ppmm?.sharedData;
      if (typeof sharedData?.set === "function") {
        sharedData.set("BrandBrowser:AgentPolicies", policies);
        if (typeof sharedData.flush === "function") {
          sharedData.flush();
        }
      }
    } catch {}
    return policies;
  }

  publishContentPolicies({ immediate = true } = {}) {
    if (immediate || this._publishCoalesceMs < 0) {
      if (this._publishTimer != null) {
        this._clearTimer(this._publishTimer);
        this._publishTimer = null;
      }
      this._publishPromise = null;
      return Promise.resolve(this._publishContentPoliciesNow());
    }
    if (this._publishPromise) {
      return this._publishPromise;
    }
    this._publishPromise = new Promise(resolve => {
      this._publishTimer = this._setTimer(() => {
        this._publishTimer = null;
        const promise = this._publishPromise;
        this._publishPromise = null;
        resolve(this._publishContentPoliciesNow());
        if (promise !== this._publishPromise) {
          return;
        }
      }, this._publishCoalesceMs);
    });
    return this._publishPromise;
  }

  async flushContentPolicies() {
    if (this._publishTimer != null) {
      this._clearTimer(this._publishTimer);
      this._publishTimer = null;
    }
    this._publishPromise = null;
    return this._publishContentPoliciesNow();
  }

  registerNavigationPolicy({ registrar = null, categoryManager = null, cid = null } = {}) {
    if (this._unregisterNavigationPolicy) {
      return () => this.unregisterNavigationPolicy();
    }
    let reg = registrar;
    let componentId = cid;
    try {
      if (!reg && typeof Components !== "undefined") {
        reg = Components.manager?.QueryInterface?.(Ci.nsIComponentRegistrar) ?? Components.manager;
      }
      if (!componentId && typeof Components !== "undefined" && typeof Components.ID === "function") {
        componentId = Components.ID(CID_TEXT);
      }
    } catch {}
    if (!reg || !componentId) {
      throw agentError("internal_error", "Component registrar is unavailable");
    }
    const factory = { createInstance: iid => this.QueryInterface(iid) };
    let registeredFactory = false;
    const alreadyRegistered = typeof reg.isCIDRegistered === "function" && reg.isCIDRegistered(componentId);
    if (!alreadyRegistered) {
      reg.registerFactory(componentId, "Profile Agent Navigation Policy", CONTRACT_ID, factory);
      registeredFactory = true;
    }
    const catMan = categoryManager ?? (typeof Services !== "undefined" ? Services.catMan : null);
    const categories = ["content-policy", "net-channel-event-sinks"];
    for (const category of categories) {
      try {
        catMan?.addCategoryEntry?.(category, CONTRACT_ID, CONTRACT_ID, false, true);
      } catch {}
    }
    this._unregisterNavigationPolicy = () => {
      for (const category of categories) {
        try {
          catMan?.deleteCategoryEntry?.(category, CONTRACT_ID, false);
        } catch {}
      }
      if (registeredFactory) {
        try {
          reg.unregisterFactory(componentId, factory);
        } catch {}
      }
      this._unregisterNavigationPolicy = null;
    };
    return () => this.unregisterNavigationPolicy();
  }

  unregisterNavigationPolicy() {
    this._unregisterNavigationPolicy?.();
  }

  mayLoadDocument(uri, info, tracked = null) {
    const type = tracked?.policyType ?? contentPolicyType(info);
    const topDocument = isDocumentType(type);
    const subdocument = isSubdocumentType(type);
    if (!topDocument && !subdocument) {
      return true;
    }
    const context = info?.targetBrowsingContext ?? info?.frameBrowsingContext ?? info?.browsingContext;
    const top = context?.top ?? context;
    const owner = numberOrZero(tracked?.record?.jobOwnerId) || numberOrZero(top?.agentJobOwnerId);
    if (!owner) {
      return true;
    }
    const session = this.registry.getSessionByJobOwnerId(owner);
    if (!session || session.policyInvalid || !this.registry.isLeaseCurrent(owner)) {
      return false;
    }
    const found = this.registry.findTabByBrowsingContext(top);
    const record = tracked?.record ?? (found?.session === session ? found.record : null);
    const policy = this.policyForTab(session, record);
    const spec = uri?.spec ?? String(uri ?? "");
    const now = this._now();
    if (subdocument) {
      if (isSubframeAllowed(spec, policy, now)) {
        return true;
      }
      const triggeringPrincipal = info?.triggeringPrincipal ?? info?.loadingPrincipal;
      const userContextId = triggeringPrincipal?.originAttributes?.userContextId;
      return session.userContextId > 0 &&
        (userContextId == null || numberOrZero(userContextId) === numberOrZero(session.userContextId)) &&
        isAllowedSrcdocSubframe(spec, policy, info, now);
    }
    return isNavigationAllowed(spec, policy, now) ||
      isAllowedSystemErrorPage(spec, policy, info, now);
  }

  _mayLoadDocument(uri, info) {
    return this.mayLoadDocument(uri, info);
  }

  shouldLoad(uri, info) {
    return this.mayLoadDocument(uri, info) ? CP_ACCEPT : CP_REJECT;
  }

  shouldProcess(uri, info) {
    return this.shouldLoad(uri, info);
  }

  asyncOnChannelRedirect(oldChannel, newChannel, flags, callback) {
    let result = statusAbort();
    const key = channelCorrelationKey(oldChannel);
    const tracked = this.registry.findTabForChannelKey(key);
    try {
      const allowed = this.mayLoadDocument(newChannel?.URI, oldChannel?.loadInfo, tracked) &&
        this.mayLoadDocument(newChannel?.URI, newChannel?.loadInfo);
      const bc =
        oldChannel?.loadInfo?.targetBrowsingContext ??
        oldChannel?.loadInfo?.frameBrowsingContext ??
        oldChannel?.loadInfo?.browsingContext ??
        newChannel?.loadInfo?.targetBrowsingContext ??
        newChannel?.loadInfo?.frameBrowsingContext ??
        newChannel?.loadInfo?.browsingContext;
      const found = tracked ?? this.registry.findTabByBrowsingContext(bc);
      const type = tracked?.policyType ?? contentPolicyType(oldChannel?.loadInfo);
      const navigation = tracked ? tracked.navigation : found?.record?.activeNavigation;
      if (allowed) {
        result = statusOk();
        if (found?.record) {
          let redirectStatus = null;
          let redirectBytes = null;
          let redirectMime = "";
          let httpOldChannel = oldChannel;
          try {
            httpOldChannel = oldChannel.QueryInterface?.(Ci.nsIHttpChannel) ?? oldChannel;
          } catch {}
          try {
            redirectStatus = httpOldChannel?.responseStatus ?? oldChannel.responseStatus ?? null;
          } catch {}
          for (const read of [
            () => httpOldChannel?.contentLength,
            () => oldChannel.contentLength,
            () => httpOldChannel?.transferSize,
            () => oldChannel.transferSize,
          ]) {
            try {
              const value = Number(read());
              if (Number.isInteger(value) && value > 0) {
                redirectBytes = value;
                break;
              }
            } catch {}
          }
          try {
            redirectMime = concreteMime(httpOldChannel?.contentType);
          } catch {}
          if (!redirectMime) {
            try {
              redirectMime = concreteMime(oldChannel?.contentType);
            } catch {}
          }
          found.record.network?.recordFinished({
            key,
            status: redirectStatus,
            bytes: redirectBytes,
            mime: redirectMime,
          });
          if (isDocumentType(type)) {
            navigation?.noteDocChannelStop?.(key);
            navigation?.noteRedirect(newChannel?.URI?.spec ?? "");
          }
        }
      } else {
        if (found?.record) {
          const stage = isSubdocumentType(type) ? "subframe" : "redirect";
          const url = newChannel?.URI?.spec ?? "";
          const attribution = formatBlockAttribution({ url, stage });
          found.record.network?.recordBlocked({
            key,
            url,
            reason: attribution.reason,
            stage,
            type: isSubdocumentType(type) ? "subdocument" : "document",
          });
          if (isDocumentType(type)) {
            navigation?.noteDocChannelStop?.(key);
            navigation?.noteBlocked(attribution);
          }
        }
        try {
          oldChannel?.cancel?.(result);
        } catch {}
      }
    } catch {
      result = statusAbort();
      tracked?.navigation?.noteDocChannelStop?.(key);
      tracked?.record?.network?.recordFinished({ key });
    } finally {
      this.registry.untrackChannel(key);
    }
    callback?.onRedirectVerifyCallback?.(result);
  }

  isWindowAuthorized(global) {
    const context = global?.browsingContext;
    const top = context?.top ?? context;
    const owner = numberOrZero(top?.agentJobOwnerId);
    const session = this.registry.getSessionByJobOwnerId(owner);
    if (!session || session.policyInvalid || context.currentWindowGlobal !== global || !this.registry.isLeaseCurrent(session.jobOwnerId)) {
      return false;
    }
    const found = this.registry.findTabByBrowsingContext(top);
    const record = found?.session === session ? found.record : null;
    const principal = global.documentPrincipal;
    const url = global.documentURI?.spec;
    if (!record || !principal || principal.isSystemPrincipal ||
        principal.originAttributes?.privateBrowsingId ||
        numberOrZero(principal.originAttributes?.userContextId) !== numberOrZero(session.userContextId)) {
      return false;
    }
    if (url === "about:srcdoc") {
      return context !== top && session.userContextId > 0 && !principal.isNullPrincipal &&
        /^https?:\/\//iu.test(String(principal.originNoSuffix ?? "")) &&
        this.isDomAccessAllowedForTab(session, record, principal.originNoSuffix);
    }
    if (!this.isDomAccessAllowedForTab(session, record, url)) {
      return false;
    }
    if (url === "about:blank") {
      return Boolean(principal.isNullPrincipal || this.isDomAccessAllowedForTab(session, record, principal.originNoSuffix));
    }
    let parsedUrlOrigin = "";
    try {
      parsedUrlOrigin = new URL(url).origin;
    } catch {
      return false;
    }
    return principal.originNoSuffix === parsedUrlOrigin;
  }

  isSubframeUrlAllowed(global, url) {
    const context = global?.browsingContext;
    const top = context?.top ?? context;
    const owner = numberOrZero(top?.agentJobOwnerId);
    const session = this.registry.getSessionByJobOwnerId(owner);
    if (!session || session.policyInvalid || !this.registry.isLeaseCurrent(session.jobOwnerId)) {
      return { renderAllowed: false, domAllowed: false };
    }
    const found = this.registry.findTabByBrowsingContext(top);
    const record = found?.session === session ? found.record : null;
    if (!record) {
      return { renderAllowed: false, domAllowed: false };
    }
    return {
      renderAllowed: this.isSubframeAllowedForTab(session, record, url),
      domAllowed: this.isDomAccessAllowedForTab(session, record, url),
    };
  }

  async modifyBrandPolicyOrigin(action, { brand, pattern, list = "navigate_allow" } = {}, meta = {}) {
    const hasManagementScope =
      meta?.internal === true ||
      meta?.authScope === "management" ||
      (meta?.authScope === "client_acl" && meta?.clientAcl?.scopes?.includes("management"));
    if (!hasManagementScope) {
      throw agentError("unauthorized_scope", "brand.policy mutations require management scope", { rpcCode: -32001 });
    }
    if (!["add", "add_origin", "remove", "remove_origin"].includes(action)) {
      throw agentError("invalid_params", `Unsupported brand.policy action: ${String(action)}`, { rpcCode: -32602 });
    }
    if (list !== "navigate_allow" && list !== "frame_allow") {
      throw agentError("invalid_params", `Unsupported brand.policy list: ${String(list)}`, { rpcCode: -32602 });
    }
    if (typeof this.catalog?.init === "function") {
      await this.catalog.init();
    }
    const key = String(brand ?? "").trim();
    const record = this.catalog?.getCachedBrand?.(key) ?? this.catalog?.getCachedBrandByName?.(key);
    if (!record) {
      throw agentError("brand_not_found", `Unknown profile: ${brand}`);
    }
    if (meta.clientAcl && !isBrandAllowedByAcl(meta.clientAcl, record)) {
      throw agentError("unauthorized_scope", `Client ${meta.clientAcl.client} is not authorized for profile ${record.name}`, {
        rpcCode: -32001,
      });
    }
    const parsed = requireOriginPattern(pattern);
    const targetList = list;
    const currentNav = normalizeAllowedOrigins(record.allowedOrigins ?? []);
    const currentFrame = normalizeAllowedOrigins(record.frameOrigins ?? []);
    const adding = action === "add" || action === "add_origin";
    const nextNav = targetList === "navigate_allow"
      ? adding
        ? normalizeAllowedOrigins([...currentNav, parsed.canonical])
        : currentNav.filter(item => item !== parsed.canonical)
      : currentNav;
    const nextFrame = targetList === "frame_allow"
      ? adding
        ? normalizeAllowedOrigins([...currentFrame, parsed.canonical])
        : currentFrame.filter(item => item !== parsed.canonical)
      : currentFrame;
    const saved = typeof this.catalog?.setBrandAgentPolicy === "function"
      ? await this.catalog.setBrandAgentPolicy(record.uuid, {
          allowedOrigins: nextNav,
          frameOrigins: nextFrame,
        })
      : { allowedOrigins: nextNav, frameOrigins: nextFrame };
    const updatedBrand = {
      ...record,
      allowedOrigins: [...(saved.allowedOrigins ?? nextNav)],
      frameOrigins: [...(saved.frameOrigins ?? nextFrame)],
    };
    let updatedSessions = 0;
    for (const session of this.registry.sessionsForBrand(record.uuid)) {
      this.recomputeSessionPolicy(session, updatedBrand);
      updatedSessions += 1;
    }
    await this.flushContentPolicies().catch(() => {});
    return {
      ok: true,
      brand_uuid: record.uuid,
      brand_name: record.name,
      list: targetList,
      pattern: parsed.canonical,
      navigate_allow: [...(saved.allowedOrigins ?? nextNav)],
      frame_allow: [...(saved.frameOrigins ?? nextFrame)],
      updated_sessions: updatedSessions,
    };
  }
}
