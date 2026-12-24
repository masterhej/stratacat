import { setTimeout, clearTimeout } from "resource://gre/modules/Timer.sys.mjs";
import {
  KeyedWaiterQueue,
  agentError,
  constantTimeEqual,
  effectiveTabUrl,
  markAgentTabAttributes,
  numberOrZero,
  randomHexToken,
  sha256HexString,
  summarizeDialog,
  tabJobOwnerId,
  tabUserContextId,
  tabWindow,
} from "resource:///modules/brandbrowser/agent/BrandAgentCommon.sys.mjs";
import {
  assertNotSymlink,
  sharedSerializedPathWriter,
} from "resource:///modules/brandbrowser/agent/BrandAgentStorageIO.sys.mjs";
import { BrandAgentRegistry } from "resource:///modules/brandbrowser/agent/BrandAgentRegistry.sys.mjs";
import {
  BrandAgentPolicyEnforcer,
  validateRequestedOriginPatterns,
} from "resource:///modules/brandbrowser/agent/BrandAgentPolicyEnforcer.sys.mjs";
import { BrandAgentTabController } from "resource:///modules/brandbrowser/agent/BrandAgentTabController.sys.mjs";
import { BrandAgentDialogsAndAuth } from "resource:///modules/brandbrowser/agent/BrandAgentDialogsAndAuth.sys.mjs";
import { BrandAgentCookiePersistence } from "resource:///modules/brandbrowser/agent/BrandAgentCookiePersistence.sys.mjs";
import { BrandAgentHandoffService } from "resource:///modules/brandbrowser/agent/BrandAgentHandoffService.sys.mjs";
import { BrandAgentArtifactsAndMedia } from "resource:///modules/brandbrowser/agent/BrandAgentArtifactsAndMedia.sys.mjs";
import { BrandCatalog } from "resource:///modules/brandbrowser/BrandCatalog.sys.mjs";
import { BrandAgentFileBroker } from "resource:///modules/brandbrowser/BrandAgentFileBroker.sys.mjs";
import {
  ensureBrandRoots,
  resolveBrandDownloadRoot,
  resolveBrandUploadRoot,
} from "resource:///modules/brandbrowser/BrandFileGuard.sys.mjs";
import { MIN_USER_CONTEXT_ID } from "resource:///modules/brandbrowser/core/BrandSchema.mjs";
import {
  AGENT_EPHEMERAL_ATTR,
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
  isBrandAllowedByAcl,
} from "resource:///modules/brandbrowser/core/BrandAgentAuthLogic.mjs";
import {
  normalizedBrandSlug,
} from "resource:///modules/brandbrowser/core/BrandAgentAdminLogic.mjs";
import {
  normalizeDialogPolicy,
} from "resource:///modules/brandbrowser/core/BrandAgentObservers.mjs";
import {
  normalizeAllowedOrigins,
  parseOriginPattern,
} from "resource:///modules/brandbrowser/core/BrandAgentProtocol.mjs";
import {
  normalizeSessionOverrides,
} from "resource:///modules/brandbrowser/core/BrandAgentAdminLogic.mjs";

const lazy = {};
if (typeof ChromeUtils !== "undefined" && typeof ChromeUtils.defineESModuleGetters === "function") {
  ChromeUtils.defineESModuleGetters(lazy, {
    BrandAgentAdmin: "resource:///modules/brandbrowser/BrandAgentAdmin.sys.mjs",
    BrandWindowController: "resource:///modules/brandbrowser/BrandWindowController.sys.mjs",
  });
}

const SESSION_DRAIN_TIMEOUT_MS = 4500;
const DIALOG_UNWIND_TIMEOUT_MS = 500;
const DAILY_BACKUP_INTERVAL_MS = 24 * 3600 * 1000;
const MEMORY_PROFILE_PREF = "stratacat.memory.profile";
const MEMORY_PROFILE_ENV = "STRATACAT_MEMORY_PROFILE";
const COMPACT_PROFILE_VALUE = "compact";
const STANDARD_PROFILE_VALUE = "standard";
const COMPACT_POOL_IDLE_MS = 5 * 60 * 1000;
const COMPACT_POOL_SWEEP_INTERVAL_MS = 30 * 1000;
const MEMORY_PRESSURE_TOPIC = "memory-pressure";

export function isCompactMemoryProfile() {
  try {
    const hasUserPref = Boolean(Services?.prefs?.prefHasUserValue?.(MEMORY_PROFILE_PREF));
    const prefVal = Services?.prefs?.getStringPref?.(MEMORY_PROFILE_PREF, "");
    const normalized = String(prefVal ?? "").trim().toLowerCase();
    if (normalized === COMPACT_PROFILE_VALUE) {
      return true;
    }
    if (hasUserPref && normalized === STANDARD_PROFILE_VALUE) {
      return false;
    }
  } catch {}
  try {
    const envVal = Services?.env?.get?.(MEMORY_PROFILE_ENV);
    if (String(envVal ?? "").trim().toLowerCase() === COMPACT_PROFILE_VALUE) {
      return true;
    }
  } catch {}
  try {
    if (typeof process !== "undefined" &&
        String(process?.env?.[MEMORY_PROFILE_ENV] ?? "").trim().toLowerCase() === COMPACT_PROFILE_VALUE) {
      return true;
    }
  } catch {}
  return false;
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

function joinSessionDir(downloadRoot, sessionId) {
  if (!downloadRoot) {
    return "";
  }
  if (typeof PathUtils !== "undefined" && typeof PathUtils.join === "function") {
    return PathUtils.join(downloadRoot, sessionId);
  }
  return `${downloadRoot}/${sessionId}`;
}

export class BrandAgentSessionService {
  constructor({
    registry = null,
    policyEnforcer = null,
    tabController = null,
    dialogsAndAuth = null,
    cookiePersistence = null,
    handoffService = null,
    artifactsService = null,
    catalog = null,
    fileBroker = null,
    writer = sharedSerializedPathWriter,
    ensureBrandRootsFn = ensureBrandRoots,
    clearSecretNonces = null,
    adminResolver = null,
    tabResolver = null,
    sharedTabsResolver = null,
    now = () => Date.now(),
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = id => clearTimeout(id),
  } = {}) {
    this.registry = registry ?? new BrandAgentRegistry({ now, setTimer, clearTimer });
    this.policyEnforcer = policyEnforcer ?? new BrandAgentPolicyEnforcer({ registry: this.registry, catalog, now, setTimer, clearTimer });
    this.tabController = tabController ?? new BrandAgentTabController({
      registry: this.registry,
      policyEnforcer: this.policyEnforcer,
      catalog,
      now,
      setTimer,
      clearTimer,
    });
    this.dialogsAndAuth = dialogsAndAuth ?? new BrandAgentDialogsAndAuth({
      registry: this.registry,
      policyEnforcer: this.policyEnforcer,
      now,
      setTimer,
      clearTimer,
    });
    this.cookiePersistence = cookiePersistence ?? new BrandAgentCookiePersistence({ catalog, writer, now });
    this.handoffService = handoffService ?? new BrandAgentHandoffService({
      registry: this.registry,
      policyEnforcer: this.policyEnforcer,
      tabController: this.tabController,
      touchSession: session => this.touchSession(session),
      extendSessionForHandoff: (session, target) => this.extendSessionForHandoff(session, target),
      catalog,
      fileBroker,
      now,
      setTimer,
      clearTimer,
    });
    this.artifactsService = artifactsService ?? new BrandAgentArtifactsAndMedia({
      registry: this.registry,
      policyEnforcer: this.policyEnforcer,
      tabController: this.tabController,
      dialogsAndAuth: this.dialogsAndAuth,
      catalog,
      fileBroker,
      writer,
      now,
    });
    this.catalog = catalog ?? BrandCatalog;
    this.fileBroker = fileBroker ?? BrandAgentFileBroker;
    this.writer = writer;
    this._ensureBrandRoots = typeof ensureBrandRootsFn === "function" ? ensureBrandRootsFn : ensureBrandRoots;
    this._clearSecretNonces = typeof clearSecretNonces === "function" ? clearSecretNonces : () => {};
    this._adminResolver = typeof adminResolver === "function" ? adminResolver : () => lazy.BrandAgentAdmin;
    this._tabResolver = typeof tabResolver === "function"
      ? tabResolver
      : (session, tabId) => this.registry.getTabRecord(session, tabId);
    this._sharedTabsResolver = typeof sharedTabsResolver === "function"
      ? sharedTabsResolver
      : userContextId => this._sharedTabsForBrand(userContextId);
    this._now = now;
    this._setTimer = setTimer;
    this._clearTimer = clearTimer;

    this._brandSlotWaiters = new KeyedWaiterQueue({ now, setTimer, clearTimer });
    this._dailyBackupTimer = null;
    this._poolReclaimTimer = null;
    this._memoryPressureObserver = null;
    this._downloadsObserverReady = null;
    this._shuttingDown = false;
    this._initialized = false;
  }

  async _ensureDownloadsObserver() {
    if (!this._downloadsObserverReady) {
      this._downloadsObserverReady = this.artifactsService.initDownloadsObserver().catch(console.error);
    }
    await this._downloadsObserverReady;
  }

  setInitialized(flag) {
    this._initialized = Boolean(flag);
    if (this._initialized) {
      this._shuttingDown = false;
      this.startPoolReclaimMonitor();
    } else {
      this.stopPoolReclaimMonitor();
    }
  }

  isCompactMemoryProfile() {
    return isCompactMemoryProfile();
  }

  _notifyStatus() {
    try {
      this.catalog?.notifyListeners?.("status");
    } catch {}
  }

  async _raceBounded(promise, timeoutMs) {
    let timer = null;
    try {
      return await Promise.race([
        promise,
        new Promise(resolve => {
          timer = this._setTimer(() => resolve(undefined), timeoutMs);
        }),
      ]);
    } finally {
      if (timer != null) {
        this._clearTimer(timer);
      }
    }
  }

  maxSessionsForBrand(brand) {
    let prefDefault = DEFAULT_MAX_SESSIONS_PER_BRAND;
    try {
      prefDefault = Services?.prefs?.getIntPref?.(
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
  }

  findBrand(selector) {
    const text = String(selector ?? "").trim();
    if (!text) {
      return null;
    }
    const brands = this.catalog?.getCachedBrands?.() ?? [];
    const lower = text.toLowerCase();
    return (
      brands.find(brand => brand.uuid === text) ??
      brands.find(brand => String(brand.uuid ?? "").toLowerCase() === lower) ??
      brands.find(brand => {
        const rawSlug = String(brand.slug ?? "").trim();
        return Boolean(
          rawSlug &&
          rawSlug.toLowerCase() !== String(brand.uuid ?? "").trim().toLowerCase() &&
          rawSlug.toLowerCase() === lower,
        );
      }) ??
      brands.find(brand => String(brand.name ?? "").toLowerCase() === lower) ??
      brands.find(brand => {
        const rawSlug = String(brand.slug ?? "").trim().toLowerCase();
        const uuid = String(brand.uuid ?? "").trim().toLowerCase();
        return (!rawSlug || rawSlug === uuid) && normalizedBrandSlug(brand.name) === lower;
      }) ??
      null
    );
  }

  _validateBrandForSession(brandSelector, meta = {}, { lostOnUnavailable = false } = {}) {
    const record = this.findBrand(brandSelector);
    if (!record) {
      if (lostOnUnavailable) {
        throw agentError("session_lost", "Recovered session profile is no longer available for agent automation");
      }
      throw agentError("brand_not_found", `Unknown profile: ${brandSelector}`);
    }
    if (record.archived || record.deletionState || this.catalog?.isDeletionPendingCached?.(record.uuid)) {
      if (lostOnUnavailable) {
        throw agentError("session_lost", "Recovered session profile is no longer available for agent automation");
      }
      throw agentError("brand_unavailable", "Archived or deleting profiles cannot start agent sessions");
    }
    const allBrands = this.catalog?.getCachedBrands?.() ?? [];
    if (meta.clientAcl && !isBrandAllowedByAcl(meta.clientAcl, record, allBrands)) {
      throw agentError("unauthorized_scope", `Client ${meta.clientAcl.client} is not authorized for profile ${record.name}`, {
        rpcCode: -32001,
      });
    }
    if (record.agentAllowed !== true) {
      if (lostOnUnavailable) {
        throw agentError("session_lost", "Recovered session profile is no longer available for agent automation");
      }
      throw agentError(
        "brand_agent_denied",
        `Profile ${record.name} does not allow agent automation. Enable it in the profile editor (and ensure the global runtime is enabled via --agent, STRATACAT_ENABLE_AGENT=1, or Settings > Tabs and browsing > stratacat.agent.enabled).`,
      );
    }
    return record;
  }

  _isShareableTab(tab) {
    const browser = tab?.linkedBrowser;
    const attrs = browser?.browsingContext?.originAttributes;
    return Boolean(
      tab?.isConnected &&
      !tab.closing &&
      browser?.isConnected !== false &&
      numberOrZero(attrs?.userContextId) >= MIN_USER_CONTEXT_ID &&
      numberOrZero(attrs?.privateBrowsingId) === 0,
    );
  }

  _sharedTabsForBrand(userContextId, windowsOverride = null) {
    const tabs = [];
    let windows = windowsOverride ?? [];
    if (!windowsOverride) {
      try {
        windows = Services?.wm?.getEnumerator?.("navigator:browser") ?? [];
      } catch {}
    }
    for (const win of windows) {
      for (const tab of win?.gBrowser?.tabs ?? []) {
        if (this.registry.sharedTabs.get(tab) === userContextId &&
            this._isShareableTab(tab) &&
            tabUserContextId(tab) === numberOrZero(userContextId)) {
          tabs.push(tab);
        }
      }
    }
    return tabs;
  }

  async listAgentBrands(meta = {}) {
    await this.catalog?.init?.();
    const allBrands = (await this.catalog?.listBrands?.()) ?? this.catalog?.getCachedBrands?.() ?? [];
    const brands = meta.clientAcl
      ? allBrands.filter(brand => isBrandAllowedByAcl(meta.clientAcl, brand))
      : allBrands;

    // Never expose holder.session_id or active_session_id on bootstrap / unowned queries (#16).
    const isManagement =
      meta?.authScope === "management" ||
      (meta?.authScope === "client_acl" && Boolean(meta?.clientAcl?.scopes?.includes("management")));
    const ownedSessionIds = new Set([
      ...(meta?.sessionId ? [String(meta.sessionId)] : []),
      ...(meta?.ownedSessionIds instanceof Set || Array.isArray(meta?.ownedSessionIds)
        ? Array.from(meta.ownedSessionIds, String)
        : []),
    ]);

    const formatPublicHolder = session => {
      const full = summarizeHolder(session);
      if (!full) {
        return null;
      }
      if (isManagement || ownedSessionIds.has(String(session.id))) {
        return full;
      }
      const { session_id: _redacted, ...sanitized } = full;
      return sanitized;
    };

    return {
      brands: brands.map(brand => {
        const sessions = this.registry.sessionsForBrand(brand.uuid);
        const primary = sessions[0] ?? null;
        const holders = sessions.map(formatPublicHolder).filter(Boolean);
        const shared = brand.agentAllowed ? this._sharedTabsResolver(brand.userContextId) : [];
        const canExposePrimaryId = isManagement || (primary && ownedSessionIds.has(String(primary.id)));
        const maxSessions = this.maxSessionsForBrand(brand);
        const permissions = brand.agentPermissions && typeof brand.agentPermissions === "object"
          ? { ...brand.agentPermissions }
          : {};
        const rawSlug = typeof brand.slug === "string" ? brand.slug.trim() : "";
        const uuid = String(brand.uuid ?? "").trim();
        const explicitSlug = rawSlug && rawSlug.toLowerCase() !== uuid.toLowerCase() ? rawSlug : "";
        const effectiveSlug = explicitSlug || normalizedBrandSlug(brand.name) || uuid;
        return {
          shared_tab_count: shared.length,
          shared_tabs: shared.map(tab => ({
            url: tab.linkedBrowser?.currentURI?.spec ?? "",
            title: tab.linkedBrowser?.contentTitle ?? tab.label ?? "",
          })),
          uuid: brand.uuid,
          name: brand.name,
          slug: effectiveSlug,
          accent: brand.accent ?? "",
          color: brand.accent ?? brand.color ?? "",
          icon: brand.icon ?? null,
          route: brand.route ?? { type: "direct" },
          locale: brand.localeDefaults ?? null,
          agent_allowed: brand.agentAllowed === true,
          agent_state: this.statusForBrand(brand.uuid).agent,
          allowed_origins: Array.isArray(brand.allowedOrigins) ? [...brand.allowedOrigins] : [],
          frame_allow: Array.isArray(brand.frameOrigins) ? [...brand.frameOrigins] : [],
          allow_known_embeds: brand.allowKnownEmbeds !== false,
          allow_session_origins: brand.allowSessionOrigins === true,
          allow_eval: brand.allowEval === true,
          allow_sensitive_reads: brand.allowSensitiveReads === true,
          allow_profile_passwords: brand.allowProfilePasswords === true,
          input_profile: brand.inputProfile === "natural" ? "natural" : "instant",
          permissions,
          default_ttl_s: brand.defaultTtlS ?? 600,
          persist_session_cookies: brand.persistSessionCookies === true,
          agent: {
            enabled: brand.agentAllowed === true,
            navigate_allow: Array.isArray(brand.allowedOrigins) ? [...brand.allowedOrigins] : [],
            frame_allow: Array.isArray(brand.frameOrigins) ? [...brand.frameOrigins] : [],
            allow_known_embeds: brand.allowKnownEmbeds !== false,
            allow_session_origins: brand.allowSessionOrigins === true,
            allow_eval: brand.allowEval === true,
            allow_sensitive_reads: brand.allowSensitiveReads === true,
            allow_profile_passwords: brand.allowProfilePasswords === true,
            input_profile: brand.inputProfile === "natural" ? "natural" : "instant",
            permissions,
            max_sessions: maxSessions,
            max_sessions_per_brand: maxSessions,
            default_ttl_s: brand.defaultTtlS ?? 600,
            persist_session_cookies: brand.persistSessionCookies === true,
          },
          upload_root: resolveBrandUploadRoot(brand.uuid) ?? brand.uploadDir ?? "",
          download_root: resolveBrandDownloadRoot(brand.uuid) ?? brand.downloadDir ?? "",
          ...(canExposePrimaryId ? { active_session_id: primary?.id ?? null } : {}),
          active_sessions_count: sessions.length,
          max_sessions: maxSessions,
          max_sessions_per_brand: maxSessions,
          holder: holders[0] ?? null,
          holders,
          status: snakeBrandStatus(brand),
        };
      }),
    };
  }

  createSessionRecord({
    id,
    token,
    brandRecord,
    uploadRoot,
    downloadRoot,
    requestedOriginPatterns = [],
    extraOrigins = [],
    extraOriginsExpiresAt = null,
    overrides,
    timings,
    dialogPolicy = null,
    trace = false,
    onErrorScreenshot = false,
    durable = false,
    inputProfile = "instant",
    softYield = "hold",
    clientName = "",
    clientId = "",
    purpose = "",
    connectionId = null,
    peerPid = null,
  }) {
    const normalizedInputProfile = inputProfile === "natural" ? "natural" : "instant";
    const normalizedSoftYield = softYield === "auto" || softYield === "off" ? softYield : "hold";
    const session = {
      id: String(id),
      token: String(token),
      jobOwnerId: 0,
      leaseEpoch: 0,
      brandUuid: brandRecord.uuid,
      brandName: brandRecord.name,
      brandSlug: brandRecord.slug ?? brandRecord.uuid,
      userContextId: brandRecord.userContextId,
      uploadRoot,
      downloadRoot,
      sessionDownloadDir: joinSessionDir(downloadRoot, id),
      overrides,
      trace: Boolean(trace),
      onErrorScreenshot: Boolean(onErrorScreenshot || trace),
      durable: Boolean(durable),
      inputProfile: normalizedInputProfile,
      softYield: normalizedSoftYield,
      downloads: new Map(),
      downloadsGen: 0,
      _traceLines: [],
      _traceArtifacts: [],
      _tracePath: null,
      allowedOrigins: [],
      policyOrigins: [],
      requestedOriginPatterns: Object.freeze([]),
      requestedNarrowOrigins: false,
      frameOrigins: Array.isArray(brandRecord.frameOrigins) ? [...brandRecord.frameOrigins] : [],
      allowKnownEmbeds: brandRecord.allowKnownEmbeds !== false,
      extraOrigins: [...extraOrigins],
      extraOriginsExpiresAt,
      createdAt: timings.createdAt,
      lastActivityAt: timings.lastActivityAt,
      idleTtlMs: timings.idleTtlMs,
      expiresAt: timings.expiresAt,
      hardExpiresAt: timings.hardExpiresAt,
      orphanGraceS: timings.orphanGraceS,
      orphanDeadlineAt: null,
      orphanTimer: null,
      connectionId: connectionId ?? null,
      peerPid: Number.isInteger(peerPid) ? peerPid : null,
      clientName: String(clientName || ""),
      clientId: String(clientId || ""),
      purpose: String(purpose || ""),
      status: "active",
      paused: false,
      pauseReason: "",
      handoff: null,
      tabs: new Map(),
      tabReleases: new Set(),
      stagedAssets: new Map(),
      pendingDialogs: new Map(),
      blockedPrompts: [],
      dialogPolicy: normalizeDialogPolicy(dialogPolicy),
      permissions: { ...(brandRecord.agentPermissions ?? {}) },
      events: new SessionEventRing({ now: this._now }),
      _unbindEventListener: null,
      sessionQueue: new TabActionQueue(),
      expiryTimer: null,
    };

    const validatedRequested = this.policyEnforcer.initializeSessionPolicy(
      session,
      brandRecord,
      requestedOriginPatterns,
    );
    session.requestedNarrowOrigins = validatedRequested.length > 0;
    return session;
  }

  async _ensureRootsHard(brandRecord) {
    let roots;
    try {
      roots = await this._ensureBrandRoots(brandRecord.uuid);
    } catch (ex) {
      if (ex?.agentCode) {
        throw ex;
      }
      throw agentError(
        "upload_root_missing",
        `Failed to initialize brand roots for ${brandRecord.name}: ${ex?.message ?? String(ex)}`,
        {
          brand_uuid: brandRecord.uuid,
          upload_root: resolveBrandUploadRoot(brandRecord.uuid) ?? brandRecord.uploadDir ?? "",
        },
      );
    }
    const uploadRoot = roots?.uploadRoot || resolveBrandUploadRoot(brandRecord.uuid) || brandRecord.uploadDir || "";
    const downloadRoot = roots?.downloadRoot || resolveBrandDownloadRoot(brandRecord.uuid) || brandRecord.downloadDir || "";
    if (!uploadRoot) {
      throw agentError("upload_root_missing", `Profile ${brandRecord.name} has no accessible upload_root`, {
        brand_uuid: brandRecord.uuid,
        upload_root: "",
      });
    }
    return { uploadRoot, downloadRoot };
  }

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
    durable = false,
    input_profile = null,
    soft_yield = "hold",
    claim_shared_tabs = true,
  } = {}, meta = {}) {
    await this.catalog?.init?.();
    if (meta.stillConnected && !meta.stillConnected()) {
      throw agentError("connection_closed", "The agent listener closed");
    }

    let record = this._validateBrandForSession(brand, meta);
    await this._ensureDownloadsObserver();
    const requestedOriginsInput = Array.isArray(allowed_origins) && allowed_origins.length ? allowed_origins : null;
    validateRequestedOriginPatterns(record.allowedOrigins ?? [], requestedOriginsInput);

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
        extraOriginsExpiresAt = this._now() + clampInt(extra_ttl, 600, 1, 28800) * 1000;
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

    // Hard invariant (#4): ensureBrandRoots failure MUST NEVER be swallowed!
    const { uploadRoot, downloadRoot } = await this._ensureRootsHard(record);

    // Re-validate brand state after await to eliminate TOCTOU.
    record = this._validateBrandForSession(record.uuid, meta);
    validateRequestedOriginPatterns(record.allowedOrigins ?? [], requestedOriginsInput);

    const waitDeadline = this._now() + clampInt(wait_timeout_s, 30, 1, 300) * 1000;
    for (;;) {
      if (meta.stillConnected && !meta.stillConnected()) {
        throw agentError("connection_closed", "The agent listener closed");
      }
      record = this._validateBrandForSession(record.uuid, meta);
      validateRequestedOriginPatterns(record.allowedOrigins ?? [], requestedOriginsInput);
      if (sessionExtraOrigins.length && record.allowSessionOrigins !== true) {
        throw agentError(
          "unauthorized_scope",
          `Profile ${record.name} does not permit per-session extra_origins (enable allow_session_origins on the profile first)`,
          { rpcCode: -32001 },
        );
      }
      const maxSessions = this.maxSessionsForBrand(record);
      const activeTotal = this.registry.listSessions().length;
      if (activeTotal >= MAX_GLOBAL_SESSIONS) {
        throw agentError("session_exists", `Global concurrent agent session cap (${MAX_GLOBAL_SESSIONS}) reached`, {
          max_global_sessions: MAX_GLOBAL_SESSIONS,
          active_sessions: activeTotal,
        });
      }
      const existing = this.registry.sessionsForBrand(record.uuid);
      if (existing.length < maxSessions) {
        break;
      }
      if (if_busy === "wait") {
        const remaining = waitDeadline - this._now();
        if (remaining <= 0) {
          throw agentError("timeout", `Timed out waiting for a session slot on ${record.name}`, {
            holders: existing.map(summarizeHolder),
            max_sessions: maxSessions,
          });
        }
        try {
          await this._brandSlotWaiters.wait(record.uuid, { timeoutMs: remaining });
        } catch (ex) {
          if (ex?.agentCode === "timeout") {
            throw agentError("timeout", `Timed out waiting for a session slot on ${record.name}`, {
              holders: this.registry.sessionsForBrand(record.uuid).map(summarizeHolder),
              max_sessions: maxSessions,
            });
          }
          throw ex;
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
          now: this._now(),
          force: Boolean(force),
          takeoverIdleMs: DEFAULT_TAKEOVER_IDLE_S * 1000,
        });
        if (!victim) {
          throw agentError("session_exists", `All ${maxSessions} session slot(s) on ${record.name} are actively busy`, {
            holders: existing.map(summarizeHolder),
            max_sessions: maxSessions,
          });
        }
        victim.events?.emit?.("session_taken_over", {
          session_id: victim.id,
          by_client: String(client_name || meta.clientName || client_id || "another-client"),
        });
        await this.stopSessionRecord(victim, {
          keepTabs: "handed_off",
          reason: "session_taken_over",
          finalStatus: "taken-over",
        });
        continue;
      }
      throw agentError("session_exists", `Profile ${record.name} reached max concurrent sessions (${maxSessions})`, {
        holders: existing.map(summarizeHolder),
        max_sessions: maxSessions,
      });
    }

    const timings = computeSessionTimings({
      now: this._now(),
      ttlMs: ttl_ms,
      ttlS: idle_ttl_s ?? ttl_s ?? record.defaultTtlS,
      hardTtlS: hard_ttl_s,
      orphanGraceS: orphan_grace_s,
    });
    const session = this.createSessionRecord({
      id: `ba-${randomHexToken(12)}`,
      token: randomHexToken(32),
      brandRecord: record,
      uploadRoot,
      downloadRoot,
      requestedOriginPatterns: requestedOriginsInput,
      extraOrigins: sessionExtraOrigins,
      extraOriginsExpiresAt,
      overrides: sessionOverrides,
      timings,
      dialogPolicy: dialog_policy,
      trace,
      onErrorScreenshot: on_error_screenshot,
      durable: Boolean(durable),
      inputProfile: input_profile ?? record.inputProfile ?? "instant",
      softYield: soft_yield ?? "hold",
      clientName: client_name || meta.clientName || "",
      clientId: client_id || meta.clientId || "",
      purpose,
      connectionId: meta.connectionId ?? null,
      peerPid: meta.peerPid,
    });

    this.registry.registerSession(session);
    this.syncBrandGeoOverride(record.uuid);
    this.rescheduleSessionExpiry(session);
    if (meta.connectionId || typeof meta.sendEvent === "function") {
      this.bindConnectionToSession(session.id, meta.connectionId ?? null, { sendEvent: meta.sendEvent });
    }
    try {
      if (claim_shared_tabs !== false) {
        for (const tab of this._sharedTabsResolver(session.userContextId)) {
          if (!this.registry.tabByElement.has(tab)) {
            this.tabController.attachSharedTab(session, tab);
          }
        }
      }
    } catch (error) {
      await this.stopSessionRecord(session);
      throw error;
    }
    this.policyEnforcer.publishContentPolicies();
    await this.persistSessionRegistry();
    this._notifyStatus();
    return {
      session_id: session.id,
      session_token: session.token,
      tabs: Array.from(session.tabs.values(), tab => this.summarizeTab(tab)),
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
      durable: Boolean(session.durable),
      input_profile: session.inputProfile,
      soft_yield: session.softYield,
      holder: summarizeHolder(session),
    };
  }

  _waitForStartupWindow(session) {
    const topic = "browser-delayed-startup-finished";
    return new Promise(resolve => {
      let timer;
      const finish = () => {
        if (session._cancelStartupWait !== finish) {
          return;
        }
        delete session._cancelStartupWait;
        if (timer != null) {
          this._clearTimer(timer);
        }
        try { Services.obs.removeObserver(finish, topic); } catch {}
        resolve();
      };
      session._cancelStartupWait = finish;
      try {
        timer = this._setTimer(finish, 2000);
        Services.obs.addObserver(finish, topic);
      } catch {
        // Fall through to the normal window check if startup observation is unavailable.
        finish();
      }
    });
  }

  async _restoreSessionTabs(session) {
    const lost = [];
    const pending = session._pendingRestoreTabs;
    if (!pending.length) {
      return lost;
    }
    if (typeof Services !== "undefined" && Services.startup?.startingUp &&
        Services.obs?.addObserver && !this.tabController._browserWindow()) {
      await this._waitForStartupWindow(session);
    }

    const seen = new Set();
    // Keep the current entry available to registry writes until its open attempt settles.
    for (; pending.length; pending.shift()) {
      this.requireSession(session.id);
      const saved = pending[0];
      const tab_id = typeof saved?.tab_id === "string" ? saved.tab_id : "";
      const url = typeof saved?.url === "string" ? saved.url : "";
      if (!tab_id) {
        lost.push({ tab_id, url, reason: "invalid_tab_id" });
        continue;
      }
      if (seen.has(tab_id)) {
        continue;
      }
      seen.add(tab_id);
      if (url !== "about:blank" && !/^https?:\/\//iu.test(url)) {
        lost.push({ tab_id, url, reason: "invalid_scheme" });
        continue;
      }
      let result;
      try {
        result = await this.tabController.openTab(session, {
          tab_id, url, viewport: saved.viewport, block_media: saved.block_media === true,
        });
      } catch (error) {
        lost.push({ tab_id, url, reason: error?.agentData?.reason ?? error?.agentCode ?? "tab_open_failed" });
        continue;
      }
      this.requireSession(session.id);
      const record = session.tabs.get(tab_id);
      let reason;
      if (!record) {
        reason = "tab_closed";
      } else if (result.outcome === "blocked" || result.blocked) {
        reason = result.blocked_reason ?? result.blocked?.reason ?? "origin_not_allowed";
      } else if (result.outcome === "error" || result.outcome === "timeout") {
        reason = result.outcome;
      } else if (!this.policyEnforcer.isNavigationAllowedForTab(session, record, effectiveTabUrl(record))) {
        reason = "origin_not_allowed";
      }
      if (reason) {
        if (record) {
          this.tabController.discardOpenedTab(session, record);
        }
        lost.push({ tab_id, url, reason });
      }
    }
    // Stop and expiry cancel pending navigation. Never return a partial attach in that case.
    this.requireSession(session.id);
    return lost;
  }

  async attachSession({ session_id, session_token } = {}, meta = {}) {
    const sid = String(session_id ?? "");
    const existing = this.registry.getSession(sid);
    if (existing && !this.registry.isTerminalSession(existing) && existing.expiresAt <= this._now()) {
      this.expireSession(sid).catch(() => {});
    }
    if (!existing || this.registry.isTerminalSession(existing)) {
      if (existing?.status === "expired" || existing?.stopReason === "expired") {
        this.registry.recordExpiredSession(existing);
      }
      const recovered = this.registry.recoveredSessions.get(sid);
      if (recovered && Number(recovered.expiresAt) <= this._now()) {
        this.registry.recordExpiredSession(recovered);
        this.registry.recoveredSessions.delete(sid);
      }
      if (this.registry.expiredTokenMatchesSession(sid, session_token)) {
        throw agentError("session_expired", "Agent session has expired", { rpcCode: -32001 });
      }
      if (recovered && Number(recovered.expiresAt) > this._now()) {
        const providedHash = sha256HexString(String(session_token ?? ""));
        if (!constantTimeEqual(recovered.tokenHash, providedHash)) {
          throw agentError("invalid_session_token", "Invalid per-session token", { rpcCode: -32001 });
        }
        let brandRecord;
        try {
          brandRecord = this._validateBrandForSession(recovered.brandUuid, meta, { lostOnUnavailable: true });
        } catch (ex) {
          if (ex?.agentCode === "session_lost") {
            this.registry.recoveredSessions.delete(sid);
          }
          throw ex;
        }
        const assertCapacity = () => {
          const activeTotal = this.registry.listSessions().length;
          if (activeTotal >= MAX_GLOBAL_SESSIONS) {
            throw agentError("session_exists", `Global concurrent agent session cap (${MAX_GLOBAL_SESSIONS}) reached`, {
              max_global_sessions: MAX_GLOBAL_SESSIONS,
              active_sessions: activeTotal,
            });
          }
          const maxSessions = this.maxSessionsForBrand(brandRecord);
          const brandSessions = this.registry.sessionsForBrand(brandRecord.uuid);
          if (brandSessions.length >= maxSessions) {
            throw agentError("session_exists", `Profile ${brandRecord.name} reached max concurrent sessions (${maxSessions})`, {
              holders: brandSessions.map(summarizeHolder),
              max_sessions: maxSessions,
            });
          }
        };
        assertCapacity();

        const { uploadRoot, downloadRoot } = await this._ensureRootsHard(brandRecord);
        await this._ensureDownloadsObserver();
        if (!this.registry.recoveredSessions.has(sid) || this.registry.getSession(sid)) {
          const live = this.registry.getSession(sid);
          if (live && !this.registry.isTerminalSession(live)) {
            return this.attachSession({ session_id: sid, session_token }, meta);
          }
          if (this.registry.expiredTokenMatchesSession(sid, session_token)) {
            throw agentError("session_expired", "Agent session has expired", { rpcCode: -32001 });
          }
          throw agentError("session_not_found", "Unknown agent session");
        }
        brandRecord = this._validateBrandForSession(brandRecord.uuid, meta, { lostOnUnavailable: true });
        assertCapacity();

        this.registry.recoveredSessions.delete(sid);
        const now = this._now();
        if (Number(recovered.expiresAt) <= now) {
          this.registry.recordExpiredSession(recovered);
          throw agentError("session_expired", "Agent session has expired", { rpcCode: -32001 });
        }
        const savedPatterns = Array.isArray(recovered.requestedOriginPatterns) && recovered.requestedOriginPatterns.length
          ? recovered.requestedOriginPatterns
          : recovered.requestedNarrowOrigins && Array.isArray(recovered.allowedOrigins) && recovered.allowedOrigins.length
            ? recovered.allowedOrigins
            : null;
        const filteredRequested = savedPatterns
          ? savedPatterns.filter(pattern => {
              try {
                validateRequestedOriginPatterns(brandRecord.allowedOrigins ?? [], [pattern]);
                return true;
              } catch {
                return false;
              }
            })
          : null;
        const idleTtlMs = Number(recovered.idleTtlMs) || 600000;
        const hardExpiresAt = Number(recovered.hardExpiresAt) || (now + MAX_SESSION_TTL_MS);
        const timings = {
          createdAt: Number(recovered.createdAt) || now,
          lastActivityAt: now,
          idleTtlMs,
          expiresAt: Math.min(hardExpiresAt, now + idleTtlMs),
          hardExpiresAt,
          orphanGraceS: Number(recovered.orphanGraceS) || DEFAULT_ORPHAN_GRACE_S,
        };
        const rehydrated = this.createSessionRecord({
          id: sid,
          token: String(session_token),
          brandRecord,
          uploadRoot,
          downloadRoot,
          requestedOriginPatterns: filteredRequested?.length ? filteredRequested : null,
          overrides: recovered.overrides ?? normalizeSessionOverrides({}, brandRecord.localeDefaults ?? null),
          timings,
          dialogPolicy: recovered.dialogPolicy ?? null,
          trace: Boolean(recovered.trace),
          onErrorScreenshot: Boolean(recovered.onErrorScreenshot),
          durable: Boolean(recovered.durable),
          inputProfile: recovered.inputProfile ?? brandRecord.inputProfile ?? "instant",
          softYield: recovered.softYield ?? "hold",
          clientName: recovered.clientName ?? meta.clientName ?? "",
          clientId: recovered.clientId ?? meta.clientId ?? "",
          purpose: recovered.purpose ?? "",
          connectionId: meta.connectionId ?? null,
          peerPid: meta.peerPid,
        });
        if ((recovered.requestedNarrowOrigins || savedPatterns) && !filteredRequested?.length) {
          // Keep the restriction on subsequent policy refreshes, even when no pattern currently matches.
          rehydrated.requestedOriginPatterns = Object.freeze([...(savedPatterns ?? [])]);
          rehydrated.requestedNarrowOrigins = true;
          rehydrated.allowedOrigins = [];
          rehydrated.policyOrigins = [];
        }

        rehydrated._pendingRestoreTabs = Array.isArray(recovered.tabs) ? [...recovered.tabs] : [];
        this.registry.registerSession(rehydrated);
        this.syncBrandGeoOverride(brandRecord.uuid);
        this.rescheduleSessionExpiry(rehydrated);
        if (meta.connectionId || typeof meta.sendEvent === "function") {
          this.bindConnectionToSession(sid, meta.connectionId ?? null, { sendEvent: meta.sendEvent });
        }
        this.policyEnforcer.publishContentPolicies();
        // Publish the promise before opening a tab can trigger synchronous browser callbacks.
        rehydrated.restorePromise = Promise.resolve().then(() => {
          this.requireSession(sid);
          return this._restoreSessionTabs(rehydrated);
        });
        let lostTabs;
        try {
          lostTabs = await rehydrated.restorePromise;
        } finally {
          delete rehydrated._pendingRestoreTabs;
          delete rehydrated.restorePromise;
        }
        await this.persistSessionRegistry();
        this._notifyStatus();
        return {
          ok: true,
          recovered: true,
          lost_tabs: lostTabs,
          ...this.sessionStatus(sid),
        };
      }
      throw agentError("session_not_found", "Unknown agent session");
    }

    if (!constantTimeEqual(existing.token, session_token)) {
      throw agentError("invalid_session_token", "Invalid per-session token", { rpcCode: -32001 });
    }
    if (meta.clientAcl) {
      const brandRecord = this.findBrand(existing.brandUuid) ?? {
        uuid: existing.brandUuid,
        name: existing.brandName,
        slug: existing.brandSlug,
      };
      if (!isBrandAllowedByAcl(meta.clientAcl, brandRecord)) {
        throw agentError("unauthorized_scope", `Client ${meta.clientAcl.client} is not authorized for profile ${existing.brandName}`, {
          rpcCode: -32001,
        });
      }
    }
    if (existing.restorePromise) {
      await existing.restorePromise;
    }
    this.requireSession(sid);
    this.bindConnectionToSession(existing.id, meta.connectionId ?? null, { sendEvent: meta.sendEvent });
    this.touchSession(existing);
    await this.persistSessionRegistry();
    return {
      ok: true,
      recovered: false,
      ...this.sessionStatus(existing.id),
    };
  }

  requireSession(sessionId) {
    const session = this.registry.getSession(sessionId);
    if (session && !this.registry.isTerminalSession(session) && numberOrZero(session.expiresAt) <= this._now()) {
      this.expireSession(session.id).catch(() => {});
      throw agentError("session_expired", "Agent session has expired", { rpcCode: -32001 });
    }
    return this.registry.requireSession(sessionId);
  }

  touchSession(session) {
    if (!session || this.registry.isTerminalSession(session)) {
      return;
    }
    renewSessionExpiry(session, { now: this._now() });
    this.rescheduleSessionExpiry(session);
  }

  extendSessionForHandoff(session, targetExpiresAt) {
    if (!session || this.registry.isTerminalSession(session)) {
      return;
    }
    const hardLimit = session.hardExpiresAt != null ? numberOrZero(session.hardExpiresAt) : Infinity;
    const desired = Math.min(hardLimit, Math.max(numberOrZero(session.expiresAt), numberOrZero(targetExpiresAt)));
    if (desired > numberOrZero(session.expiresAt)) {
      session.expiresAt = desired;
      session.lastActivityAt = this._now();
      this.rescheduleSessionExpiry(session);
      this.policyEnforcer.publishContentPolicies();
    }
  }

  rescheduleSessionExpiry(session) {
    if (session.expiryTimer != null) {
      this._clearTimer(session.expiryTimer);
      session.expiryTimer = null;
    }
    if (this._shuttingDown || this.registry.isTerminalSession(session)) {
      return;
    }
    const delay = Math.max(1, numberOrZero(session.expiresAt) - this._now());
    session.expiryTimer = this._setTimer(
      () => {
        session.expiryTimer = null;
        this.expireSession(session.id).catch(ex =>
          console.error?.("BrandAgentSessionService: session expiry failed", ex),
        );
      },
      Math.min(delay, 0x7fffffff),
    );
  }

  bindConnectionToSession(sessionId, connectionId, { sendEvent = null } = {}) {
    const session = this.registry.getSession(sessionId);
    if (!session || this.registry.isTerminalSession(session)) {
      return;
    }
    session.connectionId = connectionId ?? null;
    if (session.orphanTimer != null) {
      this._clearTimer(session.orphanTimer);
      session.orphanTimer = null;
    }
    session.orphanDeadlineAt = null;
    session._unbindEventListener?.();
    session._unbindEventListener = typeof sendEvent === "function" && session.events
      ? session.events.addListener(sendEvent)
      : null;
  }

  onConnectionClosed(connectionId) {
    if (!connectionId) {
      return;
    }
    for (const session of this.registry.sessions.values()) {
      if (session.connectionId !== connectionId || this.registry.isTerminalSession(session)) {
        continue;
      }
      session.connectionId = null;
      session._unbindEventListener?.();
      session._unbindEventListener = null;
      if (session.durable) {
        // Durable sessions survive socket disconnect until idle/hard TTL expiry.
        session.orphanDeadlineAt = null;
        if (session.orphanTimer != null) {
          this._clearTimer(session.orphanTimer);
          session.orphanTimer = null;
        }
        this._notifyStatus();
        continue;
      }
      const graceMs = clampInt(session.orphanGraceS, DEFAULT_ORPHAN_GRACE_S, 1, 300) * 1000;
      session.orphanDeadlineAt = this._now() + graceMs;
      if (session.orphanTimer != null) {
        this._clearTimer(session.orphanTimer);
      }
      session.orphanTimer = this._setTimer(() => {
        session.orphanTimer = null;
        if (!session.connectionId && !this.registry.isTerminalSession(session)) {
          this.stopSessionRecord(session, { keepTabs: "handed_off", reason: "orphan-timeout" }).catch(console.error);
        }
      }, graceMs);
      this._notifyStatus();
    }
  }

  async detachSession(sessionId, { ttl_s = null } = {}) {
    const session = this.requireSession(sessionId);
    session.durable = true;
    session.connectionId = null;
    session._unbindEventListener?.();
    session._unbindEventListener = null;
    if (session.orphanTimer != null) {
      this._clearTimer(session.orphanTimer);
      session.orphanTimer = null;
    }
    session.orphanDeadlineAt = null;
    if (ttl_s != null) {
      renewSessionExpiry(session, { now: this._now(), ttlS: ttl_s });
      this.rescheduleSessionExpiry(session);
    }
    await this.persistSessionRegistry();
    this._notifyStatus();
    return {
      ok: true,
      detached: true,
      session_id: session.id,
      durable: true,
      expires_at: session.expiresAt,
      hard_expires_at: session.hardExpiresAt,
    };
  }

  heartbeatSession(sessionId) {
    const session = this.requireSession(sessionId);
    const updated = renewSessionExpiry(session, { now: this._now() });
    this.rescheduleSessionExpiry(session);
    this.policyEnforcer.publishContentPolicies();
    return {
      ok: true,
      session_id: session.id,
      expires_at: updated.expiresAt,
      hard_expires_at: updated.hardExpiresAt,
      last_activity_at: updated.lastActivityAt,
    };
  }

  renewSession(sessionId, { ttl_s = null, ttl_ms = null } = {}) {
    const session = this.requireSession(sessionId);
    const updated = renewSessionExpiry(session, { now: this._now(), ttlS: ttl_s, ttlMs: ttl_ms });
    this.rescheduleSessionExpiry(session);
    this.policyEnforcer.publishContentPolicies();
    return {
      ok: true,
      session_id: session.id,
      expires_at: updated.expiresAt,
      hard_expires_at: updated.hardExpiresAt,
      last_activity_at: updated.lastActivityAt,
    };
  }

  pollEvents(sessionId, { since = undefined, since_seq = undefined, max_events = undefined, limit = undefined } = {}) {
    const session = this.requireSession(sessionId);
    this.touchSession(session);
    const sinceSeq = since_seq !== undefined ? since_seq : (since !== undefined ? since : 0);
    const maxLimit = limit !== undefined ? limit : (max_events !== undefined ? max_events : 50);
    return session.events.poll({ sinceSeq, limit: maxLimit });
  }

  handleBrandLock({ session_id, name, action = "acquire", ttl_s = 60, wait_timeout_s = 0 } = {}) {
    const session = this.requireSession(session_id);
    this.touchSession(session);
    const lockName = String(name ?? "").trim();
    if (!lockName) {
      throw agentError("invalid_params", "lock name must be non-empty", { rpcCode: -32602 });
    }
    const holder = summarizeHolder(session);
    if (action === "release") {
      return this.registry.brandLocks.release({ brandUuid: session.brandUuid, name: lockName, sessionId: session.id });
    }
    if (action === "renew") {
      return this.registry.brandLocks.renew({ brandUuid: session.brandUuid, name: lockName, sessionId: session.id, ttlS: ttl_s });
    }
    return this.registry.brandLocks.acquire({
      brandUuid: session.brandUuid,
      name: lockName,
      sessionId: session.id,
      holder,
      ttlS: ttl_s,
      waitTimeoutS: wait_timeout_s,
      isAlive: () => this.registry.isLeaseCurrent(session.jobOwnerId),
    });
  }

  assertSessionMutable(session, record = null, { allowDuringHandoff = false, allowBatchPending = false } = {}) {
    if (session.paused || session.status === "paused") {
      throw agentError("session_paused", "Agent session is paused");
    }
    if (record) {
      if (!allowDuringHandoff && record.state === "handoff") {
        throw agentError("handoff_pending", "Tab is waiting for human handoff", {
          handoff_id: record.handoffId ?? session.handoff?.handoff_id ?? null,
          tab_id: record.id,
        });
      }
      if (record.phase === "yielded") {
        throw agentError("tab_yielded", "Tab yielded to human interaction; wait for return or resume", {
          tab_id: record.id,
        });
      }
      if (record.state === "suspended" || record.phase === "suspended" || record.phase === "revoking" || record.ownership === "human") {
        throw agentError("human_owned", "Tab is currently controlled by the human operator", {
          tab_id: record.id,
        });
      }
      if (!allowBatchPending && record.batchContinuation) {
        throw agentError("batch_pending", "A resumable batch continuation is pending on this tab", {
          tab_id: record.id,
          batch_id: record.batchContinuation.batchId,
        });
      }
    } else if (!allowDuringHandoff && session.handoff && session.status === "handoff") {
      throw agentError("handoff_pending", "Agent session is waiting for human handoff", {
        handoff_id: session.handoff?.handoff_id ?? null,
        tab_id: session.handoff?.tab_id ?? null,
      });
    }
    if (session.status !== "active" && !(session.status === "handoff" && (allowDuringHandoff || (record && record.state !== "handoff")))) {
      throw agentError("session_inactive", `Agent session is ${session.status}`);
    }
  }

  async _drainSuspendedAction(record) {
    const suspended = record?.suspendedAction;
    if (!suspended) {
      return;
    }
    await this._raceBounded(suspended.catch(() => {}), DIALOG_UNWIND_TIMEOUT_MS);
    if (record.suspendedAction === suspended) {
      record.suspendedAction = null;
    }
  }

  async withSessionMutation(sessionId, controlLane, operation, tabId = null, { captureTabDelta = false, allowDuringHandoff = false, allowBatchPending = false } = {}) {
    const session = this.requireSession(sessionId);
    if (!controlLane && session.restorePromise) {
      await session.restorePromise;
      this.requireSession(sessionId);
    }
    this.touchSession(session);
    const record = tabId != null ? this._tabResolver(session, tabId) : null;
    if (!controlLane) {
      this.assertSessionMutable(session, record, { allowDuringHandoff, allowBatchPending });
    }
    if (controlLane) {
      return Promise.resolve().then(() => operation(session));
    }
    const epoch = record ? (numberOrZero(record.leaseEpoch) || session.leaseEpoch) : session.leaseEpoch;
    const queue = record?.actionQueue ?? session.sessionQueue;
    const task = async () => {
      const hasRecordEpoch = Boolean(record && numberOrZero(record.leaseEpoch) > 0);
      const leaseOk = hasRecordEpoch
        ? this.registry.isLeaseCurrent(session.jobOwnerId, epoch, record.id)
        : this.registry.isLeaseCurrent(session.jobOwnerId, epoch);
      if (!leaseOk) {
        throw agentError("lease_revoked", "The action belongs to a released lease");
      }
      this.assertSessionMutable(session, record, { allowDuringHandoff, allowBatchPending });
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
  }

  summarizeTab(record, { redactHumanOwned = false } = {}) {
    const base = this.registry.serializeTab(record, { redactHumanOwned });
    base.block_media = Boolean(record.blockMedia);
    if (record?.lastChallenge && !(redactHumanOwned && (record.state === "handoff" || record.state === "suspended" || record.ownership === "human"))) {
      return { ...base, challenge: record.lastChallenge };
    }
    return base;
  }

  sessionStatus(sessionId) {
    const session = this.requireSession(sessionId);
    const hiddenTabIds = new Set();
    for (const rec of session.tabs.values()) {
      if (rec.state === "handoff" || rec.state === "suspended" || rec.ownership === "human") {
        hiddenTabIds.add(rec.id);
      }
    }
    return {
      session_id: session.id,
      status: session.status,
      brand_uuid: session.brandUuid,
      brand_name: session.brandName,
      paused: Boolean(session.paused),
      connected: Boolean(session.connectionId),
      durable: Boolean(session.durable),
      input_profile: session.inputProfile ?? "instant",
      soft_yield: session.softYield ?? "hold",
      orphan_grace_s: session.orphanGraceS ?? DEFAULT_ORPHAN_GRACE_S,
      orphan_deadline_at: session.orphanDeadlineAt ?? null,
      holder: summarizeHolder(session),
      handoff: session.handoff ? { ...session.handoff } : null,
      tabs: Array.from(session.tabs.values(), record => this.summarizeTab(record, { redactHumanOwned: true })),
      pending_dialogs: Array.from(session.pendingDialogs?.values?.() ?? [])
        .filter(d => !hiddenTabIds.has(d.tabId))
        .map(summarizeDialog),
      blocked_prompts: (session.blockedPrompts ?? []).filter(p => !hiddenTabIds.has(p?.tab_id)),
      staged_assets: Array.from(session.stagedAssets?.values?.() ?? [], asset => ({
        asset_id: asset.asset_id,
        name: asset.name,
        size: asset.size,
        sha256: asset.sha256,
      })),
      last_activity_at: session.lastActivityAt ?? session.createdAt,
      expires_at: session.expiresAt,
      hard_expires_at: session.hardExpiresAt ?? (session.createdAt + MAX_SESSION_TTL_MS),
    };
  }

  async stopSession(sessionId, { keep_tabs = "handed_off" } = {}) {
    const session = this.requireSession(sessionId);
    const keepTabs = normalizeKeepTabs(keep_tabs, "handed_off");
    const result = await this.stopSessionRecord(session, { keepTabs, reason: "client-request" });
    return {
      ok: true,
      closed_tabs: result?.closed_tabs ?? 0,
      kept_tabs: result?.kept_tabs ?? 0,
      ...(result?.trace_archive ? { trace_archive: result.trace_archive } : {}),
    };
  }

  async forceStopSession({ target_session_id, keep_tabs = "none", reason = "force-stop" } = {}, meta = {}) {
    const hasManagementScope =
      !meta.authScope ||
      meta.authScope === "management" ||
      (meta.authScope === "client_acl" && meta.clientAcl?.scopes?.includes("management"));
    if (!hasManagementScope) {
      throw agentError("unauthorized_scope", "session.force_stop requires management scope", { rpcCode: -32001 });
    }
    const session = this.registry.getSession(target_session_id);
    if (!session || this.registry.isTerminalSession(session)) {
      throw agentError("session_not_found", "Unknown or already stopped session");
    }
    await this.stopSessionRecord(session, {
      keepTabs: normalizeKeepTabs(keep_tabs, "none"),
      reason: String(reason || "force-stop"),
    });
    return { ok: true, session_id: session.id };
  }

  async expireSession(sessionId) {
    const session = this.registry.getSession(sessionId);
    if (!session || this.registry.isTerminalSession(session)) {
      return { ok: true };
    }
    this.registry.recordExpiredSession(session);
    return this.stopSessionRecord(session, { keepTabs: "handed_off", reason: "expired", finalStatus: "expired" });
  }

  stopSessionRecord(session, options = {}) {
    if (!session) {
      return Promise.resolve({ ok: true, closed_tabs: 0, kept_tabs: 0 });
    }
    return (session.stopPromise ??= this._finishSession(session, options));
  }

  async _finishSession(session, { closeTabs = true, keepTabs = null, reason = "stopped", finalStatus = "stopped" } = {}) {
    if (this.registry.isTerminalSession(session)) {
      return { ok: true, closed_tabs: 0, kept_tabs: 0 };
    }
    const mode = keepTabs != null ? normalizeKeepTabs(keepTabs, "handed_off") : (closeTabs ? "handed_off" : "all");

    // Cancellation-first teardown (#1/#8): mark terminal, clear all timers, revoke policies & cancel in-flight work BEFORE drain.
    session.status = finalStatus;
    session.stopReason = reason;
    session.paused = true;
    session._cancelStartupWait?.();
    if (session.expiryTimer != null) {
      this._clearTimer(session.expiryTimer);
      session.expiryTimer = null;
    }
    if (session.orphanTimer != null) {
      this._clearTimer(session.orphanTimer);
      session.orphanTimer = null;
    }
    session._unbindEventListener?.();
    session._unbindEventListener = null;

    this.policyEnforcer.publishContentPolicies();
    this.registry.brandLocks.releaseAllForSession(session.id);
    this.fileBroker?.cancelChooserGrants?.(session.jobOwnerId);
    this.artifactsService.cancelSessionWork(session.id);
    this._clearSecretNonces(session.id);

    for (const dialog of Array.from(session.pendingDialogs?.values?.() ?? [])) {
      this.dialogsAndAuth.resolveDialog(dialog, { accept: false, promptText: "" });
    }
    this.handoffService.cancelHandoffsForSession(session.id, "cancelled", { notifyBrand: false });

    const tabRecords = Array.from(session.tabs.values());
    for (const record of tabRecords) {
      if (record.beforeUnloadOverrideTimer != null) {
        this._clearTimer(record.beforeUnloadOverrideTimer);
        record.beforeUnloadOverrideTimer = null;
      }
      record.cancelFetch?.();
      this.tabController.cancelTabObservers(record, reason);
    }

    // Bounded drain timeout (< 5s) so hung content actors can NEVER stall stop/expiry/orphan cleanup.
    await this._raceBounded(
      Promise.allSettled([
        session.sessionQueue?.drain?.() ?? Promise.resolve(),
        ...tabRecords.map(record => record.actionQueue?.drain?.() ?? Promise.resolve()),
        ...Array.from(session.tabReleases ?? []),
      ]),
      SESSION_DRAIN_TIMEOUT_MS,
    );

    let closedTabs = 0;
    let keptTabs = 0;
    await Promise.all(Array.from(session.tabs.values(), async record => {
      await this.tabController.releaseTabInput(session, record).catch(console.error);
      if (!session.tabs.has(record.id)) {
        return;
      }
      const isHandedOff =
        record.state === "handoff" ||
        record.state === "suspended" ||
        record.ownership === "human" ||
        session.handoff?.tab_id === record.id;
      const shouldKeep =
        record.sharedByUser ||
        mode === "all" ||
        (mode === "handed_off" && isHandedOff);
      this.registry.unregisterTab(session, record);
      if (shouldKeep) {
        keptTabs += 1;
        this.tabController.clearAgentTabLease(record);
        markAgentTabAttributes(record.tab, { owned: false, ephemeral: false });
        try {
          const win = tabWindow(record.tab) ?? record.window;
          lazy.BrandWindowController?.forWindow?.(win)?.filterTab?.(record.tab);
        } catch {}
      } else {
        closedTabs += 1;
        this.tabController.clearAgentTabLease(record);
        this.tabController.safeCloseAgentTab(record.tab);
      }
      this.registry.wakeTabClaimWaiters(record.id, true);
    }));
    session.tabs.clear();

    const traceArchive = session.trace
      ? await this._raceBounded(this.artifactsService.finalizeSessionTrace(session).catch(() => null), 2000)
      : null;

    await this.fileBroker?.cleanupSession?.(session.id)?.catch?.(console.error);
    this.registry.unregisterSession(session);
    this.syncBrandGeoOverride(session.brandUuid);
    if (reason !== "shutdown") {
      await this.persistSessionRegistry();
    }
    this.wakeBrandSlotWaiters(session.brandUuid);
    this._notifyStatus();
    return {
      ok: true,
      closed_tabs: closedTabs,
      kept_tabs: keptTabs,
      ...(traceArchive ? { trace_archive: traceArchive } : {}),
    };
  }

  async stopBrandSessions(brandUuid, reason = "brand-deleted") {
    const victims = this.registry.sessionsForBrand(brandUuid);
    await Promise.all(victims.map(s => this.stopSessionRecord(s, { keepTabs: "none", reason }).catch(() => {})));
  }

  async stopAllSessions({ reason = "stopped" } = {}) {
    await Promise.all(
      Array.from(this.registry.sessions.values(), session =>
        this.stopSessionRecord(session, { keepTabs: "none", reason }).catch(ex =>
          console.error?.("BrandAgentSessionService: session stop failed", ex),
        ),
      ),
    );
  }

  wakeBrandSlotWaiters(brandUuid) {
    return this._brandSlotWaiters.wakeAll(String(brandUuid ?? ""), true);
  }

  syncBrandGeoOverride(_brandUuid) {
    // Geolocation overrides are strictly scoped per leased BrowsingContext inside
    // BrandAgentTabController.applyTabOverrides() so human tabs in the same brand
    // never inherit an agent session's geolocation override.
  }

  _buildRegistryEntries() {
    const entries = [];
    const now = this._now();
    for (const s of this.registry.sessions.values()) {
      if (this.registry.isTerminalSession(s) || numberOrZero(s.expiresAt) <= now) {
        continue;
      }
      // Exclude human-shared tabs from agent recovery: SessionStore owns their persistence.
      const tabs = Array.from(s.tabs.values())
        .filter(t => !t.sharedByUser && t.provenance !== "human_shared")
        .map(t => ({
          tab_id: t.id,
          url: effectiveTabUrl(t),
          viewport: t.viewport,
          block_media: Boolean(t.blockMedia),
        }));
      // openTab registers the live record before its navigation finishes.
      for (const saved of s._pendingRestoreTabs ?? []) {
        if (!s.tabs.has(saved?.tab_id)) {
          tabs.push(saved);
        }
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
        durable: Boolean(s.durable),
        inputProfile: s.inputProfile ?? "instant",
        softYield: s.softYield ?? "hold",
        allowedOrigins: Array.isArray(s.allowedOrigins) ? [...s.allowedOrigins] : [],
        requestedOriginPatterns: Array.isArray(s.requestedOriginPatterns) ? [...s.requestedOriginPatterns] : [],
        requestedNarrowOrigins: Boolean(s.requestedNarrowOrigins),
        dialogPolicy: s.dialogPolicy ?? null,
        overrides: s.overrides ?? null,
        trace: Boolean(s.trace),
        onErrorScreenshot: Boolean(s.onErrorScreenshot),
        tabs,
      });
    }
    // A write for one session must not erase other sessions awaiting attachment.
    for (const recovered of this.registry.recoveredSessions.values()) {
      if (Number(recovered.expiresAt) > now && !this.registry.getSession(recovered.id)) {
        entries.push(recovered);
      }
    }
    return entries;
  }

  async persistSessionRegistry(overrideEntries = null) {
    if (typeof PathUtils === "undefined" || !PathUtils?.profileDir || typeof IOUtils?.write !== "function") {
      return;
    }
    const filePath = PathUtils.join(PathUtils.profileDir, "agent-sessions.json");
    const entries = Array.isArray(overrideEntries) ? overrideEntries : this._buildRegistryEntries();
    const payload = new TextEncoder().encode(JSON.stringify({ schema_version: 1, sessions: entries }, null, 2) + "\n");
    try {
      await this.writer.write(filePath, payload, { mode: 0o600, enforceParent0700: false });
    } catch (error) {
      console.error?.("BrandAgentSessionService: failed to persist session registry", error);
    }
  }

  async loadRecoveredSessions() {
    if (typeof PathUtils === "undefined" || !PathUtils?.profileDir || typeof IOUtils?.read !== "function") {
      return;
    }
    const filePath = PathUtils.join(PathUtils.profileDir, "agent-sessions.json");
    try {
      assertNotSymlink(filePath, "session registry");
      const raw = await IOUtils.read(filePath, { maxBytes: 2 * 1024 * 1024 });
      const parsed = JSON.parse(new TextDecoder("utf-8").decode(raw));
      const now = this._now();
      for (const entry of parsed?.sessions ?? []) {
        if (entry?.id && entry.tokenHash && Number(entry.expiresAt) <= now) {
          this.registry.recordExpiredSession(entry);
        } else if (entry?.id && entry.tokenHash && entry.brandUuid && Number(entry.expiresAt) > now) {
          this.registry.recoveredSessions.set(String(entry.id), entry);
        }
      }
    } catch {}
  }

  handleBrandsCatalogUpdate() {
    let policyUpdated = false;
    for (const session of Array.from(this.registry.sessions.values())) {
      if (this.registry.isTerminalSession(session)) {
        continue;
      }
      const brand = this.catalog?.getCachedBrand?.(session.brandUuid);
      if (!brand?.agentAllowed || brand.archived || this.catalog?.isDeletionPendingCached?.(session.brandUuid) ||
          resolveBrandUploadRoot(session.brandUuid) !== session.uploadRoot) {
        this.stopSessionRecord(session, { reason: "policy-changed" }).catch(console.error);
        continue;
      }
      this.policyEnforcer.recomputeSessionPolicy(session, brand);
      policyUpdated = true;
    }
    if (policyUpdated) {
      this.policyEnforcer.publishContentPolicies();
    }
    for (const record of Array.from(this.registry.poolTabs.values())) {
      const brand = this.catalog?.getCachedBrand?.(record.brandUuid);
      if (!brand?.agentAllowed || brand.archived || this.catalog?.isDeletionPendingCached?.(record.brandUuid)) {
        this.registry.unregisterTab(null, record);
        this.tabController.clearAgentTabLease(record);
        this.tabController.safeCloseAgentTab(record.tab);
        this.registry.wakeTabClaimWaiters(record.id, true);
      }
    }
  }

  sweepStrayAgentTabs(win) {
    if (!win?.gBrowser?.tabs) {
      return;
    }
    for (const tab of Array.from(win.gBrowser.tabs)) {
      if (tab?.getAttribute?.(AGENT_EPHEMERAL_ATTR) !== "1") {
        continue;
      }
      if (this.registry.tabByElement.has(tab)) {
        continue;
      }
      const owner = tabJobOwnerId(tab);
      if (owner && this.registry.isLeaseCurrent(owner)) {
        continue;
      }
      this.tabController.safeCloseAgentTab(tab);
    }
  }

  scheduleDailyCatalogBackup() {
    this.stopDailyCatalogBackup();
    if (this._shuttingDown) {
      return;
    }
    const run = () => {
      if (this._shuttingDown) {
        return;
      }
      try {
        this._adminResolver()?.rotateDailyCatalogBackup?.(7)?.catch?.(() => {});
      } catch {}
      if (!this._shuttingDown) {
        this._dailyBackupTimer = this._setTimer(run, DAILY_BACKUP_INTERVAL_MS);
      }
    };
    run();
  }

  stopDailyCatalogBackup() {
    if (this._dailyBackupTimer != null) {
      this._clearTimer(this._dailyBackupTimer);
      this._dailyBackupTimer = null;
    }
  }

  _isPoolRecordReclaimable(record) {
    if (!record) {
      return false;
    }
    if (record.sharedByUser === true || record.provenance === "human_shared") {
      return false;
    }
    if (
      record.state === "handoff" ||
      record.handoffId ||
      record.state === "suspended" ||
      record.ownership === "human"
    ) {
      return false;
    }
    if (
      record.ownerSessionId ||
      numberOrZero(record.jobOwnerId) > 0 ||
      numberOrZero(record.browser?.browsingContext?.agentJobOwnerId) > 0 ||
      Boolean(record.browser?._brandAgentJobOwnerId)
    ) {
      return false;
    }
    for (const session of this.registry.sessions.values()) {
      if (!this.registry.isTerminalSession(session) && session.tabs?.has?.(record.id)) {
        return false;
      }
    }
    return true;
  }

  async reclaimIdlePoolTabs({ now, maxIdleMs, force = false } = {}) {
    if (!this.isCompactMemoryProfile()) {
      return { reclaimed: 0, tab_ids: [] };
    }
    const currentNow = Number.isFinite(now) ? now : this._now();
    const idleLimitMs = Number.isFinite(maxIdleMs)
      ? Math.max(0, maxIdleMs)
      : COMPACT_POOL_IDLE_MS;
    const candidates = [];
    for (const record of Array.from(this.registry.poolTabs.values())) {
      if (!this._isPoolRecordReclaimable(record)) {
        continue;
      }
      if (!force) {
        const activityAt = numberOrZero(
          record.lastActivityAt ?? record.releasedAt ?? record.openedAt,
        );
        if (activityAt > 0 && currentNow - activityAt < idleLimitMs) {
          continue;
        }
      }
      candidates.push(record);
    }
    if (!candidates.length) {
      return { reclaimed: 0, tab_ids: [] };
    }
    const flushedBrands = new Set();
    const reclaimedIds = [];
    for (const record of candidates) {
      if (record.brandUuid && !flushedBrands.has(record.brandUuid)) {
        flushedBrands.add(record.brandUuid);
        const brand = this.catalog?.getCachedBrand?.(record.brandUuid);
        if (!brand || brand.persistSessionCookies) {
          try {
            await this.cookiePersistence?.flushBrandSessionCookies?.(record.brandUuid);
          } catch (ex) {
            console.error?.("BrandAgentSessionService: pool cookie flush failed", ex);
          }
        }
      }
      if (!this.registry.poolTabs.has(record.id) || !this._isPoolRecordReclaimable(record)) {
        continue;
      }
      this.registry.unregisterTab(null, record);
      this.tabController.clearAgentTabLease(record);
      this.tabController.safeCloseAgentTab(record.tab);
      this.registry.wakeTabClaimWaiters(record.id, true);
      reclaimedIds.push(record.id);
    }
    if (reclaimedIds.length) {
      this._notifyStatus();
    }
    return { reclaimed: reclaimedIds.length, tab_ids: reclaimedIds };
  }

  startPoolReclaimMonitor() {
    if (this._shuttingDown) {
      return;
    }
    if (!this._memoryPressureObserver && typeof Services !== "undefined" && typeof Services?.obs?.addObserver === "function") {
      const observer = {
        observe: (_subject, topic) => {
          if (topic === MEMORY_PRESSURE_TOPIC && !this._shuttingDown) {
            this.reclaimIdlePoolTabs({ force: true }).catch(ex =>
              console.error?.("BrandAgentSessionService: memory-pressure pool reclaim failed", ex),
            );
          }
        },
      };
      if (typeof ChromeUtils !== "undefined" && typeof ChromeUtils.generateQI === "function") {
        observer.QueryInterface = ChromeUtils.generateQI(["nsIObserver"]);
      }
      try {
        Services.obs.addObserver(observer, MEMORY_PRESSURE_TOPIC);
        this._memoryPressureObserver = observer;
      } catch {}
    }
    if (!this._memoryProfilePrefObserver && typeof Services?.prefs?.addObserver === "function") {
      const prefObserver = {
        observe: () => {
          this._syncPoolReclaimTimer();
        },
      };
      if (typeof ChromeUtils !== "undefined" && typeof ChromeUtils.generateQI === "function") {
        prefObserver.QueryInterface = ChromeUtils.generateQI(["nsIObserver"]);
      }
      try {
        Services.prefs.addObserver(MEMORY_PROFILE_PREF, prefObserver);
        this._memoryProfilePrefObserver = prefObserver;
      } catch {}
    }
    this._syncPoolReclaimTimer();
  }

  _syncPoolReclaimTimer() {
    if (this._shuttingDown || !this._initialized || !this.isCompactMemoryProfile()) {
      if (this._poolReclaimTimer != null) {
        this._clearTimer(this._poolReclaimTimer);
        this._poolReclaimTimer = null;
      }
      return;
    }
    if (this._poolReclaimTimer == null) {
      const scheduleNext = () => {
        if (this._shuttingDown) {
          return;
        }
        this._poolReclaimTimer = this._setTimer(() => {
          this._poolReclaimTimer = null;
          if (this._shuttingDown) {
            return;
          }
          this.reclaimIdlePoolTabs().catch(ex =>
            console.error?.("BrandAgentSessionService: periodic pool reclaim failed", ex),
          ).finally(() => {
            if (!this._shuttingDown && this._initialized && this.isCompactMemoryProfile()) {
              scheduleNext();
            }
          });
        }, COMPACT_POOL_SWEEP_INTERVAL_MS);
      };
      scheduleNext();
    }
  }

  stopPoolReclaimMonitor() {
    if (this._poolReclaimTimer != null) {
      this._clearTimer(this._poolReclaimTimer);
      this._poolReclaimTimer = null;
    }
    if (this._memoryProfilePrefObserver) {
      try {
        Services?.prefs?.removeObserver?.(MEMORY_PROFILE_PREF, this._memoryProfilePrefObserver);
      } catch {}
      this._memoryProfilePrefObserver = null;
    }
    if (this._memoryPressureObserver) {
      try {
        Services?.obs?.removeObserver?.(this._memoryPressureObserver, MEMORY_PRESSURE_TOPIC);
      } catch {}
      this._memoryPressureObserver = null;
    }
  }

  statusForBrand(uuid) {
    const sessions = this.registry.sessionsForBrand(uuid);
    if (!sessions.length) {
      return { agent: "idle", agentReason: "", agentTabCount: 0, agentSessionCount: 0, holders: [] };
    }
    const handoffSession = sessions.find(s => s.status === "handoff");
    const activeSession = sessions.find(s => !s.paused && s.status === "active");
    const primary = handoffSession ?? activeSession ?? sessions[0];
    const agent = handoffSession ? "handoff" : activeSession ? "active" : "paused";
    const totalTabs = sessions.reduce((sum, s) => sum + s.tabs.size, 0);
    return {
      agent,
      agentReason: primary.handoff?.reason ?? primary.pauseReason ?? "",
      agentTabCount: totalTabs,
      agentSessionCount: sessions.length,
      holders: sessions.map(summarizeHolder),
    };
  }

  getAgentBrandSnapshot(uuid) {
    const sessions = this.registry.sessionsForBrand(uuid);
    const session = sessions[0] ?? null;
    const brand = this.catalog?.getCachedBrand?.(uuid) ?? null;
    if (!session) {
      return {
        uuid,
        brand,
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
    const status = this.statusForBrand(uuid);
    return {
      uuid,
      brand,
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
      tabs: sessions.flatMap(s => Array.from(s.tabs.values(), record => this.summarizeTab(record))),
      pending_dialogs: sessions.flatMap(s => Array.from(s.pendingDialogs?.values?.() ?? [], summarizeDialog)),
      handoff: session.handoff ? { ...session.handoff } : null,
    };
  }

  getHealthSummary() {
    const activeSessions = this.registry.listSessions();
    const pendingHandoffs = Array.from(this.registry.handoffs.values()).filter(h => h.status === "pending").length;
    return {
      initialized: Boolean(this._initialized),
      sessions: activeSessions.length,
      active_sessions: activeSessions.length,
      tabs: this.registry.tabsById.size,
      pool_tabs: this.registry.poolTabs.size,
      handoffs: pendingHandoffs,
    };
  }

  getSessionSummary(sessionId) {
    const session = this.registry.getSession(sessionId);
    if (!session) {
      return null;
    }
    const tabUrls = new Map();
    for (const [tabId, rec] of session.tabs?.entries?.() ?? []) {
      tabUrls.set(tabId, rec?.browser?.currentURI?.spec ?? rec?.url ?? "");
    }
    return {
      id: session.id,
      session_id: session.id,
      status: session.status,
      brandUuid: session.brandUuid,
      brandName: session.brandName,
      brandSlug: session.brandSlug,
      userContextId: session.userContextId,
      jobOwnerId: session.jobOwnerId,
      leaseEpoch: session.leaseEpoch,
      tabUrls,
      tabs: session.tabs,
      holder: summarizeHolder(session),
    };
  }

  getTabElement(tabId) {
    return this.registry.getTabById(tabId)?.tab ?? null;
  }

  getTabHolderInfo(tab) {
    const record = this.registry.tabByElement.get(tab);
    if (!record?.ownerSessionId) {
      return null;
    }
    const session = this.registry.getSession(record.ownerSessionId);
    if (!session) {
      return null;
    }
    const handoff = record.handoffId ? this.registry.handoffs.get(record.handoffId) : null;
    return {
      session_id: session.id,
      tab_id: record.id,
      brand_uuid: session.brandUuid,
      brand_name: session.brandName,
      client_name: session.clientName || session.clientId || "Agent",
      purpose: session.purpose || "",
      state: record.state,
      handoff: handoff && handoff.status === "pending" ? this.handoffService.serializeHandoff(handoff) : null,
    };
  }

  async shutdown() {
    this._shuttingDown = true;
    this.stopDailyCatalogBackup();
    this.stopPoolReclaimMonitor();

    // Snapshot active sessions and their tabs before shutdown closes them.
    const shutdownSnapshot = this._buildRegistryEntries();

    // Clear every session expiry/orphan timer upfront, then run cancellation-first teardown.
    for (const session of this.registry.sessions.values()) {
      if (session.expiryTimer != null) {
        this._clearTimer(session.expiryTimer);
        session.expiryTimer = null;
      }
      if (session.orphanTimer != null) {
        this._clearTimer(session.orphanTimer);
        session.orphanTimer = null;
      }
    }

    await this.stopAllSessions({ reason: "shutdown" });

    for (const record of Array.from(this.registry.poolTabs.values())) {
      this.tabController.clearAgentTabLease(record);
      this.tabController.safeCloseAgentTab(record.tab);
    }
    this.registry.poolTabs.clear();
    this.registry.brandLocks.clearAll();
    this._brandSlotWaiters.cancelAll("shutdown");

    // Save the pre-shutdown snapshot for session.attach.
    await this.persistSessionRegistry(shutdownSnapshot).catch(() => {});
    await this.writer?.flush?.().catch(() => {});
    this._downloadsObserverReady = null;
    this._initialized = false;
  }
}
