import { setTimeout, clearTimeout } from "resource://gre/modules/Timer.sys.mjs";
import {
  agentError,
  markAgentTabAttributes,
  numberOrZero,
  randomHexToken,
  tabWindow,
} from "resource:///modules/brandbrowser/agent/BrandAgentCommon.sys.mjs";
import { BrandAgentRegistry } from "resource:///modules/brandbrowser/agent/BrandAgentRegistry.sys.mjs";
import { BrandAgentPolicyEnforcer } from "resource:///modules/brandbrowser/agent/BrandAgentPolicyEnforcer.sys.mjs";
import { BrandAgentTabController } from "resource:///modules/brandbrowser/agent/BrandAgentTabController.sys.mjs";
import { BrandAgentLeaseController } from "resource:///modules/brandbrowser/agent/BrandAgentLeaseController.sys.mjs";
import { BrandCatalog } from "resource:///modules/brandbrowser/BrandCatalog.sys.mjs";
import { BrandAgentFileBroker } from "resource:///modules/brandbrowser/BrandAgentFileBroker.sys.mjs";
import {
  AGENT_HANDOFF_ATTR,
  clampInt,
} from "resource:///modules/brandbrowser/core/BrandAgentLifecycle.mjs";
import {
  isBrandAllowedByAcl,
} from "resource:///modules/brandbrowser/core/BrandAgentAuthLogic.mjs";

const lazy = {};
if (typeof ChromeUtils !== "undefined" && typeof ChromeUtils.defineESModuleGetters === "function") {
  ChromeUtils.defineESModuleGetters(lazy, {
    BrandWindowController: "resource:///modules/brandbrowser/BrandWindowController.sys.mjs",
    BrowserWindowTracker: "resource:///modules/BrowserWindowTracker.sys.mjs",
  });
}

export const VALID_HANDOFF_REASONS = Object.freeze([
  "captcha",
  "2fa_sms",
  "2fa_app",
  "passkey",
  "primary_password",
  "login",
  "payment",
  "review",
  "other",
]);

const VALID_HANDOFF_REASON_SET = new Set(VALID_HANDOFF_REASONS);
const MAX_RESOLVED_HANDOFFS = 200;
const TAKEOVER_DRAIN_TIMEOUT_MS = 4500;

export class BrandAgentHandoffService {
  constructor({
    registry = null,
    policyEnforcer = null,
    tabController = null,
    leaseController = null,
    catalog = null,
    fileBroker = null,
    stopSession = null,
    getBrandSnapshot = null,
    resolveDialog = null,
    clearSecretNonces = null,
    syncBrandGeoOverride = null,
    persistSessionRegistry = null,
    wakeBrandSlotWaiters = null,
    touchSession = null,
    extendSessionForHandoff = null,
    observeTab = null,
    cancelSessionWork = null,
    isHeadless = null,
    now = () => Date.now(),
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = id => clearTimeout(id),
  } = {}) {
    this.registry = registry ?? new BrandAgentRegistry({ now, setTimer, clearTimer });
    this.policyEnforcer = policyEnforcer ?? new BrandAgentPolicyEnforcer({ registry: this.registry, catalog });
    this.tabController = tabController ?? new BrandAgentTabController({
      registry: this.registry,
      policyEnforcer: this.policyEnforcer,
      catalog,
      now,
      setTimer,
      clearTimer,
    });
    this.catalog = catalog ?? BrandCatalog;
    this.fileBroker = fileBroker ?? BrandAgentFileBroker;
    this._stopSession = typeof stopSession === "function" ? stopSession : null;
    this._getBrandSnapshot = typeof getBrandSnapshot === "function" ? getBrandSnapshot : null;
    this._resolveDialog = typeof resolveDialog === "function" ? resolveDialog : null;
    this._clearSecretNonces = typeof clearSecretNonces === "function" ? clearSecretNonces : () => {};
    this._syncBrandGeoOverride = typeof syncBrandGeoOverride === "function" ? syncBrandGeoOverride : () => {};
    this._persistSessionRegistry = typeof persistSessionRegistry === "function" ? persistSessionRegistry : () => Promise.resolve();
    this._wakeBrandSlotWaiters = typeof wakeBrandSlotWaiters === "function" ? wakeBrandSlotWaiters : () => {};
    this._touchSession = typeof touchSession === "function"
      ? touchSession
      : session => { if (session) session.lastActivityAt = this._now(); };
    this._extendSessionForHandoff = typeof extendSessionForHandoff === "function"
      ? extendSessionForHandoff
      : (session, target) => {
        if (!session || this.registry.isTerminalSession(session)) {
          return;
        }
        const hardLimit = session.hardExpiresAt != null ? numberOrZero(session.hardExpiresAt) : Infinity;
        const desired = Math.min(hardLimit, numberOrZero(target));
        if (desired > numberOrZero(session.expiresAt)) {
          session.expiresAt = desired;
          // Existing embedders reschedule the expiry timer through touchSession.
          this._touchSession(session);
          this.policyEnforcer.publishContentPolicies();
        }
      };
    this._observeTab = observeTab;
    this._cancelSessionWork = typeof cancelSessionWork === "function" ? cancelSessionWork : () => {};
    this._isHeadlessOverride = typeof isHeadless === "function" ? isHeadless : null;
    this._now = now;
    this._setTimer = setTimer;
    this._clearTimer = clearTimer;
    this._webhookTimers = new Set();
    this._webhookControllers = new Set();
    this._drainTimers = new Set();
    this._softYieldTimers = new Map();
    this.leaseController = leaseController ?? new BrandAgentLeaseController({
      registry: this.registry,
      policyEnforcer: this.policyEnforcer,
      tabController: this.tabController,
      fileBroker: this.fileBroker,
      resolveDialog: this._resolveDialog,
      clearSecretNonces: this._clearSecretNonces,
      cancelSessionWork: this._cancelSessionWork,
      persistSessionRegistry: this._persistSessionRegistry,
      notifyStatus: () => this._notifyStatus(),
      now: this._now,
      setTimer: this._setTimer,
      clearTimer: this._clearTimer,
    });
  }

  _notifyStatus() {
    try {
      this.catalog?.notifyListeners?.("status");
    } catch {}
  }

  _browserWindow() {
    try {
      const tracked = lazy.BrowserWindowTracker?.getTopWindow?.({ private: false });
      if (tracked?.gBrowser) {
        return tracked;
      }
    } catch {}
    return this.tabController?._browserWindow?.() ?? null;
  }

  _isHeadless() {
    if (this._isHeadlessOverride) {
      return Boolean(this._isHeadlessOverride());
    }
    try {
      if (typeof Cc !== "undefined" && typeof Ci !== "undefined" && Cc?.["@mozilla.org/gfx/info;1"] && Ci?.nsIGfxInfo) {
        return Boolean(Cc["@mozilla.org/gfx/info;1"].getService(Ci.nsIGfxInfo)?.isHeadless);
      }
    } catch {}
    return false;
  }

  _surfaceHandoff(record) {
    if (this._isHeadless()) {
      return "headless_unavailable";
    }
    const win = tabWindow(record?.tab) ?? record?.window ?? this._browserWindow();
    if (win?.gBrowser) {
      try {
        lazy.BrandWindowController?.forWindow?.(win)?.filterTab?.(record.tab);
      } catch {}
      return "surfaced";
    }
    // Headful mode with no open browser window: try opening about:stratacat-agents.
    try {
      if (typeof Services !== "undefined" && typeof Services.ww?.openWindow === "function") {
        let arg = null;
        try {
          if (typeof Cc !== "undefined" && typeof Ci !== "undefined" &&
              Cc?.["@mozilla.org/supports-string;1"] && Ci?.nsISupportsString) {
            arg = Cc["@mozilla.org/supports-string;1"].createInstance(Ci.nsISupportsString);
            arg.data = "about:stratacat-agents";
          }
        } catch {}
        Services.ww.openWindow(
          null,
          "chrome://browser/content/browser.xhtml",
          "_blank",
          "chrome,dialog=no,all",
          arg,
        );
        return "handoff_window";
      }
    } catch {}
    return "headless_unavailable";
  }

  _sanitizeNotificationText(text, maxLen = 500) {
    return String(text ?? "").replace(/[\x00-\x1f\x7f]+/gu, " ").trim().slice(0, maxLen);
  }

  _isPrivateOrLocalHost(hostname) {
    const host = String(hostname ?? "").trim().toLowerCase().replace(/^\[|\]$/gu, "");
    if (!host) {
      return true;
    }
    if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
      return true;
    }
    // IPv4 literal check (including single-integer / hex / octal shorthand).
    if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/iu.test(host)) {
      return true;
    }
    const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    if (ipv4) {
      const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
      if (a === 0 || a === 10 || a === 127) return true;
      if (a === 169 && b === 254) return true;
      if (a === 172 && b >= 16 && b <= 31) return true;
      if (a === 192 && b === 168) return true;
      if (a === 100 && b >= 64 && b <= 127) return true;
      return false;
    }
    // IPv6 loopback, unspecified, link-local (fe80::/10), unique-local (fc00::/7), IPv4-mapped.
    if (host.includes(":")) {
      if (host === "::" || host === "::1" || host.startsWith("fe8") || host.startsWith("fe9") ||
          host.startsWith("fea") || host.startsWith("feb") || host.startsWith("fc") || host.startsWith("fd") ||
          host.startsWith("::ffff:")) {
        return true;
      }
    }
    return false;
  }

  _validateWebhookUrl(rawUrl) {
    const clean = String(rawUrl ?? "").trim();
    if (!clean || /[\x00-\x1f\x7f]/u.test(clean)) {
      return null;
    }
    let parsed;
    try {
      parsed = new URL(clean);
    } catch {
      return null;
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }
    if (parsed.username || parsed.password) {
      return null;
    }
    let allowPrivate = false;
    try {
      allowPrivate = Services?.prefs?.getBoolPref?.("stratacat.agent.handoff.allowPrivateWebhook", false) === true;
    } catch {}
    if (!allowPrivate && this._isPrivateOrLocalHost(parsed.hostname)) {
      return null;
    }
    if (parsed.protocol === "http:" && !allowPrivate) {
      return null;
    }
    return parsed.href;
  }

  _sanitizeVncUrl(rawUrl) {
    const clean = String(rawUrl ?? "").trim();
    if (!clean || /[\x00-\x1f\x7f]/u.test(clean)) {
      return "";
    }
    try {
      const parsed = new URL(clean);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:" && parsed.protocol !== "vnc:") {
        return "";
      }
      if (parsed.username || parsed.password) {
        return "";
      }
      return parsed.href;
    } catch {
      return "";
    }
  }

  _bumpHandoffEpoch(session, record = null) {
    if (!session) {
      return 0;
    }
    const singleTab = !record || (session.tabs?.size ?? 0) <= 1;
    const epoch = singleTab
      ? this.registry.bumpLeaseEpoch(session)
      : this.registry.bumpLeaseEpoch(session, record);
    if (record) {
      record.leaseEpoch = epoch;
    }
    return epoch;
  }

  serializeHandoff(handoff) {
    if (!handoff) {
      return null;
    }
    const base = this.registry.serializeHandoff(handoff);
    const session = this.registry.getSession(handoff.sessionId);
    const record = session?.tabs?.get?.(handoff.tabId) ?? null;
    const leaseEpoch = numberOrZero(handoff.leaseEpoch) ||
      numberOrZero(record?.leaseEpoch) ||
      numberOrZero(session?.leaseEpoch);
    return {
      ...base,
      lease_epoch: leaseEpoch,
      ...(handoff.surface ? { surface: handoff.surface } : {}),
    };
  }

  syncSessionHandoffSummary(session) {
    if (!session) {
      return;
    }
    let pendingHandoff = null;
    for (const record of session.tabs?.values?.() ?? []) {
      if (record.state === "handoff" && record.handoffId) {
        const candidate = this.registry.handoffs.get(record.handoffId);
        if (candidate && candidate.status === "pending") {
          pendingHandoff = candidate;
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
        ...(pendingHandoff.surface ? { surface: pendingHandoff.surface } : {}),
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
  }

  _pruneResolvedHandoffs(maxEntries = MAX_RESOLVED_HANDOFFS) {
    if (this.registry.handoffs.size <= maxEntries) {
      return;
    }
    for (const [id, handoff] of this.registry.handoffs.entries()) {
      if (this.registry.handoffs.size <= maxEntries) {
        break;
      }
      if (handoff.status !== "pending") {
        this.registry.handoffs.delete(id);
      }
    }
  }

  _sendHandoffNotifications(handoff, notifyChannels = null) {
    const channels = Array.isArray(notifyChannels) && notifyChannels.length
      ? new Set(notifyChannels)
      : new Set(["desktop", "webhook"]);
    const title = this._sanitizeNotificationText(
      `Stratacat: ${handoff.clientName || "Agent"} needs help (${handoff.brandName})`,
      200,
    );
    const body = this._sanitizeNotificationText(
      handoff.message
        ? `[${handoff.reason}] ${handoff.message}`
        : `Human intervention requested (${handoff.reason})`,
      500,
    );

    if (channels.has("desktop")) {
      try {
        const alerts = typeof Cc !== "undefined" && typeof Ci !== "undefined"
          ? Cc?.["@mozilla.org/alerts-service;1"]?.getService?.(Ci.nsIAlertsService)
          : null;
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
      let rawWebhookUrl = "";
      let rawVncUrl = "";
      try {
        rawWebhookUrl = Services?.prefs?.getStringPref?.("stratacat.agent.handoff.webhook", "").trim() ?? "";
        rawVncUrl = Services?.prefs?.getStringPref?.("stratacat.agent.handoff.vncUrl", "").trim() ?? "";
      } catch {}
      const webhookUrl = this._validateWebhookUrl(rawWebhookUrl);
      const vncUrl = this._sanitizeVncUrl(rawVncUrl);
      if (webhookUrl && typeof fetch === "function") {
        const controller = typeof AbortController === "function" ? new AbortController() : null;
        let timer = null;
        if (controller) {
          this._webhookControllers.add(controller);
          timer = this._setTimer(() => {
            this._webhookTimers.delete(timer);
            controller.abort();
          }, 5000);
          this._webhookTimers.add(timer);
        }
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
            surface: handoff.surface ?? "surfaced",
            timeout_at: handoff.timeoutAt,
            ...(vncUrl ? { vnc_url: vncUrl } : {}),
          }),
          ...(controller ? { signal: controller.signal } : {}),
        })).catch(error => {
          console.error?.("BrandAgentHandoffService: handoff webhook POST failed", error);
        }).finally(() => {
          if (timer != null) {
            this._clearTimer(timer);
            this._webhookTimers.delete(timer);
          }
          if (controller) {
            this._webhookControllers.delete(controller);
          }
        });
      }
    }
  }

  resolveHandoffRecord(handoff, outcome, { notifyBrand = true } = {}) {
    if (!handoff || handoff.status !== "pending") {
      return handoff ?? null;
    }
    if (handoff.timer != null) {
      this._clearTimer(handoff.timer);
      handoff.timer = null;
    }
    handoff.status = outcome;
    handoff.resolvedAt = this._now();

    const session = this.registry.getSession(handoff.sessionId);
    if (session && !this.registry.isTerminalSession(session)) {
      const record = session.tabs?.get?.(handoff.tabId) ?? null;
      let nextEpoch = null;
      if (record) {
        if (record.handoffId === handoff.id) {
          record.handoffId = null;
        }
        if (outcome === "returned") {
          // Only explicit human return restores agent ownership.
          nextEpoch = this.leaseController.restoreLease(session, record, {
            reason: "returned",
            notifyBrand: false,
          });
        } else {
          // Timeout, cancellation, or superseding handoff fails closed into human/suspended.
          const revoked = this.leaseController.revoke(session, {
            tabs: record,
            cause: outcome,
            destination: { ownership: "human", phase: "suspended", state: "suspended" },
            skipQueueDrain: true,
            releaseInput: false,
          });
          nextEpoch = revoked.epochs[0] ?? this._bumpHandoffEpoch(session, record);
        }
      } else {
        nextEpoch = this._bumpHandoffEpoch(session, null);
      }
      handoff.leaseEpoch = nextEpoch ?? numberOrZero(record?.leaseEpoch ?? session.leaseEpoch);
      this.syncSessionHandoffSummary(session);
      if (outcome === "returned") {
        this._touchSession(session);
      }
      this.policyEnforcer.publishContentPolicies();
      session.events?.emit?.(outcome === "timed_out" ? "handoff_timed_out" : "handoff_completed", {
        handoff_id: handoff.id,
        tab_id: handoff.tabId,
        status: outcome,
        tab_state: record?.state ?? null,
        lease_epoch: handoff.leaseEpoch,
      });
    }

    const payload = this.serializeHandoff(handoff);
    for (const waiter of Array.from(handoff.waiters ?? [])) {
      try {
        waiter.resolve(payload);
      } catch {}
    }
    handoff.waiters?.clear?.();
    this._pruneResolvedHandoffs();

    try {
      Services?.obs?.notifyObservers?.(null, "brandbrowser-agent-handoff-resolved", JSON.stringify(payload));
    } catch {}
    if (notifyBrand) {
      this._notifyStatus();
    }
    return handoff;
  }

  async enterHumanHandoff(session, {
    tab_id,
    reason,
    message = "",
    notify = null,
    timeout_s = null,
    timeout_ms = null,
  } = {}) {
    const normalizedReason = String(reason ?? "").trim();
    if (!VALID_HANDOFF_REASON_SET.has(normalizedReason)) {
      throw agentError(
        "invalid_params",
        `Invalid handoff reason "${normalizedReason}"; expected one of: ${VALID_HANDOFF_REASONS.join(", ")}`,
        { rpcCode: -32602 },
      );
    }
    const record = this.registry.getTabRecord(session, tab_id);
    if (record.handoffId) {
      const existing = this.registry.handoffs.get(record.handoffId);
      if (existing && existing.status === "pending") {
        this.resolveHandoffRecord(existing, "cancelled", { notifyBrand: false });
      }
    }
    // Atomically revoke agent lease (0 awaits before revocation, skipQueueDrain to avoid self-deadlock inside actionQueue).
    const revoked = this.leaseController.revoke(session, {
      tabs: record,
      cause: "handoff",
      destination: { ownership: "human", phase: "handoff", state: "handoff" },
      skipQueueDrain: true,
    });
    const startEpoch = revoked.epochs[0] ?? this._bumpHandoffEpoch(session, record);
    await revoked.cleanup;

    const effectiveTimeoutMs = timeout_s != null
      ? clampInt(timeout_s, 300, 1, 3600) * 1000
      : clampInt(timeout_ms ?? 300000, 300000, 1000, 3600000);
    const now = this._now();
    const handoffId = `ho-${randomHexToken(8)}`;
    // Keep handoff state and DOM attribute set BEFORE surfacing so filterTab reveals the tab.
    record.state = "handoff";
    record.phase = "handoff";
    record.ownership = "human";
    record.handoffId = handoffId;
    record.tab?.setAttribute?.(AGENT_HANDOFF_ATTR, "1");
    const surface = this._surfaceHandoff(record);
    const handoff = {
      id: handoffId,
      sessionId: session.id,
      brandUuid: session.brandUuid,
      brandName: session.brandName,
      clientName: session.clientName || session.clientId || "agent",
      tabId: record.id,
      reason: normalizedReason,
      message: String(message ?? "").slice(0, 500),
      status: "pending",
      surface,
      requestedAt: now,
      timeoutAt: now + effectiveTimeoutMs,
      resolvedAt: null,
      leaseEpoch: startEpoch,
      waiters: new Set(),
      timer: null,
    };
    handoff.timer = this._setTimer(() => {
      handoff.timer = null;
      this.resolveHandoffRecord(handoff, "timed_out");
    }, effectiveTimeoutMs);

    this.registry.handoffs.set(handoffId, handoff);
    this.syncSessionHandoffSummary(session);
    this._extendSessionForHandoff(session, handoff.timeoutAt + 60000);
    this.policyEnforcer.publishContentPolicies();

    session.events?.emit?.("handoff_requested", {
      handoff_id: handoffId,
      tab_id: record.id,
      reason: handoff.reason,
      message: handoff.message,
      surface,
      timeout_at: handoff.timeoutAt,
    });
    this._notifyStatus();
    try {
      Services?.obs?.notifyObservers?.(null, "brandbrowser-agent-handoff-requested", JSON.stringify({
        handoff_id: handoffId,
        session_id: session.id,
        brand_uuid: session.brandUuid,
        brand_name: session.brandName,
        client_name: handoff.clientName,
        tab_id: record.id,
        reason: handoff.reason,
        message: handoff.message,
        surface,
        timeout_at: handoff.timeoutAt,
      }));
    } catch {}
    this._sendHandoffNotifications(handoff, notify);

    return {
      ok: true,
      handoff_id: handoffId,
      status: "pending",
      reason: handoff.reason,
      tab_id: record.id,
      surface,
      lease_epoch: startEpoch,
      timeout_at: handoff.timeoutAt,
      effective_timeout_s: Math.ceil(effectiveTimeoutMs / 1000),
    };
  }

  async finalizeHandoffRequest(sessionId, entered, wait = false, includeObservation = true) {
    if (!wait) {
      const { effective_timeout_s: _ignored, ...rest } = entered;
      return rest;
    }
    const resolved = await this.handoffWait({
      session_id: sessionId,
      handoff_id: entered.handoff_id,
      timeout_s: entered.effective_timeout_s,
      include_observation: includeObservation,
    });
    return {
      ok: resolved.status === "returned" || resolved.status === "taken_over",
      handoff_id: entered.handoff_id,
      status: resolved.status,
      lease_epoch: resolved.lease_epoch,
      surface: entered.surface,
      reason: resolved.reason ?? entered.reason,
      ...(resolved.observation ? { observation: resolved.observation } : {}),
    };
  }

  handoffStatus({ session_id, handoff_id } = {}) {
    const session = this.registry.requireSession(session_id);
    this._touchSession(session);
    const handoff = this.registry.handoffs.get(String(handoff_id ?? ""));
    if (!handoff || handoff.sessionId !== session.id) {
      throw agentError("handoff_not_found", `Unknown handoff_id: ${handoff_id}`);
    }
    return this.serializeHandoff(handoff);
  }

  async handoffWait({ session_id, handoff_id, timeout_s = 300, include_observation = true } = {}) {
    const session = this.registry.requireSession(session_id);
    const handoff = this.registry.handoffs.get(String(handoff_id ?? ""));
    if (!handoff || handoff.sessionId !== session.id) {
      throw agentError("handoff_not_found", `Unknown handoff_id: ${handoff_id}`);
    }
    let payload;
    if (handoff.status === "pending") {
      const now = this._now();
      const requestedWaitMs = clampInt(timeout_s, 300, 1, 3600) * 1000;
      const waitMs = session.hardExpiresAt == null ? requestedWaitMs :
        Math.min(requestedWaitMs, Math.max(0, numberOrZero(session.hardExpiresAt) - now));
      this._extendSessionForHandoff(session, now + waitMs + 60000);
      payload = await this._waitForHandoff(handoff, waitMs);
    } else {
      payload = this.serializeHandoff(handoff);
    }
    this._touchSession(session);
    if (payload.status === "returned" && include_observation !== false && typeof this._observeTab === "function") {
      const record = session.tabs?.get?.(handoff.tabId);
      if (record?.state === "active" && this.registry.isSessionLive(session) && !session.policyInvalid) {
        try {
          const obs = await this._observeTab(session, record);
          if (obs && typeof obs === "object" && !obs.outcome) {
            // Concurrent waiters share the resolution payload and can opt out individually.
            return { ...payload, observation: obs };
          }
        } catch {}
      }
    }
    return payload;
  }

  _waitForHandoff(handoff, waitMs) {
    return new Promise(resolve => {
      let settled = false;
      const waiter = {
        timer: null,
        resolve: payload => {
          if (settled) {
            return;
          }
          settled = true;
          if (waiter.timer != null) {
            this._clearTimer(waiter.timer);
            waiter.timer = null;
          }
          handoff.waiters.delete(waiter);
          resolve(payload);
        },
      };
      waiter.timer = this._setTimer(() => {
        waiter.timer = null;
        waiter.resolve(this.serializeHandoff(handoff));
      }, waitMs);
      handoff.waiters.add(waiter);
    });
  }

  completeHandoff({ handoff_id, outcome = "returned" } = {}, meta = {}) {
    const hasManagementScope =
      meta?.internal === true ||
      meta?.authScope === "management" ||
      (meta?.authScope === "client_acl" && meta?.clientAcl?.scopes?.includes("management"));
    if (!hasManagementScope) {
      throw agentError("unauthorized_scope", "handoff.complete requires management scope", { rpcCode: -32001 });
    }
    const handoff = this.registry.handoffs.get(String(handoff_id ?? ""));
    if (!handoff) {
      throw agentError("handoff_not_found", `Unknown handoff_id: ${handoff_id}`);
    }
    if (meta.clientAcl) {
      const brand = this.catalog?.getCachedBrand?.(handoff.brandUuid) ?? {
        uuid: handoff.brandUuid,
        name: handoff.brandName,
      };
      if (!isBrandAllowedByAcl(meta.clientAcl, brand)) {
        throw agentError("unauthorized_scope", `Client ${meta.clientAcl.client} is not authorized for profile ${handoff.brandName}`, {
          rpcCode: -32001,
        });
      }
    }
    const finalOutcome = outcome === "cancelled" ? "cancelled" : "returned";
    this.resolveHandoffRecord(handoff, finalOutcome);
    return {
      ok: true,
      ...this.serializeHandoff(handoff),
    };
  }

  returnBrandAgentHandoff(uuidOrHandoffId, tabId = null, outcome = "returned") {
    const key = String(uuidOrHandoffId ?? "");
    const finalOutcome = outcome === "cancelled" ? "cancelled" : "returned";
    const direct = this.registry.handoffs.get(key);
    if (direct) {
      this.resolveHandoffRecord(direct, finalOutcome);
      return { ok: true, ...this.serializeHandoff(direct) };
    }
    for (const handoff of this.registry.handoffs.values()) {
      if (handoff.brandUuid === key && handoff.status === "pending" && (!tabId || handoff.tabId === tabId)) {
        this.resolveHandoffRecord(handoff, finalOutcome);
        return { ok: true, ...this.serializeHandoff(handoff) };
      }
    }
    return { ok: false, reason: "no_pending_handoff" };
  }

  returnTab(brandUuidOrHandoffId, tabId = null, outcome = "returned") {
    const res = this.returnBrandAgentHandoff(brandUuidOrHandoffId, tabId, outcome);
    if (res?.ok) {
      return res;
    }
    // Also allow explicit human Return of a suspended/yielded tab by brand UUID or session ID.
    const key = String(brandUuidOrHandoffId ?? "");
    const directSession = this.registry.getSession(key);
    const sessions = directSession ? [directSession] : this.registry.sessionsForBrand(key);
    for (const session of sessions) {
      for (const record of session.tabs?.values?.() ?? []) {
        if (tabId && record.id !== String(tabId)) continue;
        if (record.state === "suspended" || record.phase === "suspended" || record.phase === "yielded") {
          const nextEpoch = this.leaseController.restoreLease(session, record, { reason: "returned" });
          this.syncSessionHandoffSummary(session);
          session.events?.emit?.("tab_resumed", {
            tab_id: record.id,
            lease_epoch: nextEpoch,
            rev_invalidated: true,
          });
          return { ok: true, tab_id: record.id, status: "returned", lease_epoch: nextEpoch };
        }
      }
    }
    return res;
  }

  noteHumanInput(browsingContext, { type = "input", leaseEpoch } = {}) {
    const found = this.registry.findTabByBrowsingContext(browsingContext);
    if (!found?.session || !found.record) {
      return { yielded: false };
    }
    const { session, record } = found;
    if (leaseEpoch !== undefined && leaseEpoch !== (record.leaseEpoch ?? session.leaseEpoch)) {
      return { yielded: false };
    }
    if (this.registry.isTerminalSession(session) || (session.softYield ?? "hold") === "off") {
      return { yielded: false };
    }
    const existingTimer = this._softYieldTimers.get(record.id);
    if (existingTimer != null) {
      this._clearTimer(existingTimer);
      this._softYieldTimers.delete(record.id);
    }
    const mode = session.softYield ?? "hold";
    if (!this.leaseController.isTabAgentOwned(record)) {
      // If already in auto-yield mode and human keeps interacting, push back quiet timer.
      if (mode === "auto" && record.phase === "yielded") {
        this._scheduleSoftYieldResume(session, record);
      }
      return { yielded: false };
    }
    if (mode === "auto") {
      this.leaseController.revoke(session, {
        tabs: [record],
        cause: `human_${type}`,
        destination: { ownership: "human", phase: "yielded", state: "suspended" },
        skipQueueDrain: true,
        clearOverrides: false,
      });
      session.events?.emit?.("tab_yielded", {
        tab_id: record.id,
        input_type: String(type || "input"),
        mode: "auto",
      });
      this._scheduleSoftYieldResume(session, record);
      return { yielded: true, mode: "auto", tab_id: record.id };
    }
    // Default ("hold"): yield to human/handoff until explicit Return to Bot.
    this.leaseController.revoke(session, {
      tabs: [record],
      cause: `human_${type}`,
      destination: { ownership: "human", phase: "handoff", state: "handoff" },
      skipQueueDrain: true,
      clearOverrides: false,
    });
    session.events?.emit?.("tab_yielded", {
      tab_id: record.id,
      input_type: String(type || "input"),
      mode: "hold",
    });
    this._notifyStatus();
    return { yielded: true, mode: "hold", tab_id: record.id };
  }

  _scheduleSoftYieldResume(session, record) {
    const existing = this._softYieldTimers.get(record.id);
    if (existing != null) {
      this._clearTimer(existing);
    }
    const expectedEpoch = numberOrZero(record.leaseEpoch);
    const timer = this._setTimer(() => {
      this._softYieldTimers.delete(record.id);
      if (this.registry.isTerminalSession(session) || session.paused) return;
      if (record.phase !== "yielded" || numberOrZero(record.leaseEpoch) !== expectedEpoch) return;
      const nextEpoch = this.leaseController.restoreLease(session, record, { reason: "soft_yield_auto_resume" });
      session.events?.emit?.("tab_resumed", {
        tab_id: record.id,
        lease_epoch: nextEpoch,
        reason: "soft_yield_quiet",
        rev_invalidated: true,
      });
    }, 3000);
    this._softYieldTimers.set(record.id, timer);
  }

  pauseSessionById(sessionId, reason = "operator-pause") {
    const session = this.registry.getSession(sessionId);
    if (!session || this.registry.isTerminalSession(session)) {
      return { ok: false };
    }
    session.paused = true;
    session.pauseReason = String(reason ?? "");
    if (session.status !== "handoff") {
      session.status = "paused";
    }
    // Atomically revoke currently agent-owned tabs so in-flight mutations abort immediately.
    const activeTabs = Array.from(session.tabs?.values?.() ?? []).filter(r => this.leaseController.isTabAgentOwned(r));
    if (activeTabs.length) {
      this.leaseController.revoke(session, {
        tabs: activeTabs,
        cause: session.pauseReason || "operator-pause",
        destination: { ownership: "human", phase: "suspended", state: "suspended" },
        recordPauseOrigin: true,
      });
    } else {
      this.fileBroker?.cancelChooserGrants?.(session.jobOwnerId);
    }
    this._notifyStatus();
    return { ok: true, session_id: session.id, status: session.status };
  }

  resumeSessionById(sessionId) {
    const session = this.registry.getSession(sessionId);
    if (!session || this.registry.isTerminalSession(session)) {
      return { ok: false };
    }
    session.paused = false;
    session.pauseReason = "";
    // Restore ONLY tabs paused from agent ownership; never auto-return human handoffs.
    for (const record of session.tabs?.values?.() ?? []) {
      if (record.pausedFromAgent && (record.state === "suspended" || record.phase === "suspended")) {
        this.leaseController.restoreLease(session, record, { reason: "resumed", notifyBrand: false });
      }
    }
    this.syncSessionHandoffSummary(session);
    if (session.status === "paused") {
      session.status = "active";
    }
    this._notifyStatus();
    return { ok: true, session_id: session.id, status: session.status };
  }

  async stopSessionById(sessionId, reason = "operator-stop") {
    const session = this.registry.getSession(sessionId);
    if (!session || this.registry.isTerminalSession(session)) {
      return { ok: true };
    }
    if (this._stopSession) {
      await this._stopSession(session, { keepTabs: "none", reason });
    }
    return { ok: true };
  }

  pauseBrandAgent(uuid, reason = "operator-request") {
    const sessions = this.registry.sessionsForBrand(uuid);
    for (const session of sessions) {
      this.pauseSessionById(session.id, reason);
    }
    return this._getBrandSnapshot ? this._getBrandSnapshot(uuid) : { ok: true, agent: sessions.length ? "paused" : "idle" };
  }

  resumeBrandAgent(uuid) {
    const sessions = this.registry.sessionsForBrand(uuid);
    for (const session of sessions) {
      this.resumeSessionById(session.id);
    }
    if (sessions.length) {
      this.policyEnforcer.publishContentPolicies();
      this._notifyStatus();
    }
    return this._getBrandSnapshot ? this._getBrandSnapshot(uuid) : { ok: true, agent: sessions.length ? "active" : "idle" };
  }

  async stopBrandAgent(uuid) {
    const sessions = this.registry.sessionsForBrand(uuid);
    if (!sessions.length) {
      return { ok: true, agent: "idle" };
    }
    if (this._stopSession) {
      await Promise.all(sessions.map(session =>
        this._stopSession(session, { keepTabs: "none", reason: "operator-stop" }),
      ));
    }
    return { ok: true, agent: "idle" };
  }

  async _drainBounded(promise, timeoutMs = TAKEOVER_DRAIN_TIMEOUT_MS) {
    let timer = null;
    try {
      await Promise.race([
        promise,
        new Promise(resolve => {
          timer = this._setTimer(() => {
            this._drainTimers.delete(timer);
            timer = null;
            resolve();
          }, timeoutMs);
          this._drainTimers.add(timer);
        }),
      ]);
    } finally {
      if (timer != null) {
        this._clearTimer(timer);
        this._drainTimers.delete(timer);
      }
    }
  }

  async takeOverBrandAgent(uuid, tabId = null, targetWindow = null, { hardStop = false } = {}) {
    const sessions = this.registry.sessionsForBrand(uuid);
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

    if (!hardStop && selected) {
      const preWin = tabWindow(selected.tab) ?? selected.window ?? targetWindow;
      const preController = lazy.BrandWindowController?.forWindow?.(preWin);
      if (!selected.tab?.isConnected || !preWin?.gBrowser || !preController?.switchBrand) {
        throw agentError("handoff_failed", "Could not reveal the selected agent tab");
      }
      const revoked = this.leaseController.revoke(session, {
        tabs: selected,
        cause: "human-takeover",
        destination: { ownership: "human", phase: "handoff", state: "handoff" },
      });
      const startEpoch = revoked.epochs[0] ?? this._bumpHandoffEpoch(session, selected);
      await revoked.cleanup;
      selected.state = "handoff";
      selected.phase = "handoff";
      selected.ownership = "human";
      selected.tab?.setAttribute?.(AGENT_HANDOFF_ATTR, "1");
      let handoff = selected.handoffId ? this.registry.handoffs.get(selected.handoffId) : null;
      const createdHandoff = !handoff || handoff.status !== "pending";
      if (createdHandoff) {
        const now = this._now();
        const handoffId = `ho-${randomHexToken(8)}`;
        handoff = {
          id: handoffId,
          sessionId: session.id,
          brandUuid: session.brandUuid,
          brandName: session.brandName,
          clientName: session.clientName || session.clientId || "agent",
          tabId: selected.id,
          reason: "review",
          message: "Paused by human operator",
          status: "pending",
          surface: "surfaced",
          requestedAt: now,
          timeoutAt: null,
          resolvedAt: null,
          leaseEpoch: startEpoch,
          waiters: new Set(),
          timer: null,
        };
        this.registry.handoffs.set(handoffId, handoff);
        selected.handoffId = handoffId;
      }
      this.syncSessionHandoffSummary(session);
      this.policyEnforcer.publishContentPolicies();

      let revealed = false;
      if (selected.tab?.isConnected) {
        const win = tabWindow(selected.tab) ?? selected.window ?? targetWindow;
        const controller = lazy.BrandWindowController?.forWindow?.(win);
        if (controller?.switchBrand?.(uuid)) {
          controller.filterTab?.(selected.tab);
          win?.gBrowser?.showTab?.(selected.tab);
          if (win?.gBrowser) {
            win.gBrowser.selectedTab = selected.tab;
            revealed = win.gBrowser.selectedTab === selected.tab;
          }
          if (revealed) {
            win?.focus?.();
          }
        }
      }
      if (!revealed) {
        if (createdHandoff) {
          this.resolveHandoffRecord(handoff, "cancelled", { notifyBrand: true });
        }
        throw agentError("handoff_failed", "Could not reveal the selected agent tab");
      }
      try {
        Services?.obs?.notifyObservers?.(null, "brandbrowser-agent-handoff-requested", JSON.stringify({
          handoff_id: handoff.id,
          session_id: session.id,
          brand_uuid: session.brandUuid,
          brand_name: session.brandName,
          client_name: handoff.clientName,
          tab_id: selected.id,
          reason: handoff.reason,
          message: handoff.message,
          surface: handoff.surface,
          timeout_at: handoff.timeoutAt,
        }));
      } catch {}
      this._notifyStatus();
      return {
        ok: true,
        agent: "handoff",
        handoff_id: handoff.id,
        tab_id: selected.id,
        browsing_context_id: numberOrZero(selected.browser?.browsingContext?.id),
      };
    }

    this.registry.bumpLeaseEpoch(session);
    session.status = "taken-over";
    this._cancelSessionWork(session.id);
    this.policyEnforcer.publishContentPolicies();
    this.fileBroker?.cancelChooserGrants?.(session.jobOwnerId);
    for (const dialog of Array.from(session.pendingDialogs?.values?.() ?? [])) {
      if (this._resolveDialog) {
        this._resolveDialog(dialog, { accept: false, promptText: "" });
      } else {
        dialog.resolved = true;
        session.pendingDialogs.delete(dialog.id);
        dialog.respond?.({ accept: false, promptText: "", prompt_text: "" });
      }
    }
    for (const record of session.tabs.values()) {
      if (record.beforeUnloadOverrideTimer != null) {
        this._clearTimer(record.beforeUnloadOverrideTimer);
        record.beforeUnloadOverrideTimer = null;
      }
      record.cancelFetch?.();
      this.tabController.cancelTabObservers(record, "taken-over");
    }
    await this._drainBounded(Promise.allSettled([
      session.sessionQueue?.drain?.() ?? Promise.resolve(),
      ...Array.from(session.tabs.values(), record => record.actionQueue?.drain?.() ?? Promise.resolve()),
      ...Array.from(session.tabReleases ?? []),
    ]));
    for (const record of Array.from(session.tabs.values())) {
      if (record.beforeUnloadOverrideTimer != null) {
        this._clearTimer(record.beforeUnloadOverrideTimer);
        record.beforeUnloadOverrideTimer = null;
      }
      await this.tabController.releaseTabInput(session, record).catch(console.error);
      this.tabController.clearAgentTabLease(record);
      markAgentTabAttributes(record.tab, { owned: false, ephemeral: false });
      this.registry.unregisterTab(session, record);
      if (record.tab) {
        this.registry.sharedTabs.delete(record.tab);
      }
      this.registry.wakeTabClaimWaiters(record.id, true);
    }
    session.tabs.clear();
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
    this.registry.brandLocks.releaseAllForSession(session.id);
    this.cancelHandoffsForSession(session.id, "taken_over", { notifyBrand: false });
    this.registry.unregisterSession(session);
    this._clearSecretNonces(session.id);
    this._syncBrandGeoOverride(session.brandUuid);
    this._persistSessionRegistry().catch(() => {});
    this._wakeBrandSlotWaiters(session.brandUuid);

    let revealed = !selected;
    try {
      if (selected?.tab?.isConnected) {
        const win = tabWindow(selected.tab) ?? selected.window ?? targetWindow;
        const controller = lazy.BrandWindowController?.forWindow?.(win);
        if (controller?.switchBrand?.(uuid)) {
          win?.gBrowser?.showTab?.(selected.tab);
          if (win?.gBrowser) {
            win.gBrowser.selectedTab = selected.tab;
            revealed = win.gBrowser.selectedTab === selected.tab;
          }
          if (revealed) {
            win?.focus?.();
          }
        }
      }
    } finally {
      await this.fileBroker?.cleanupSession?.(session.id)?.catch?.(console.error);
      this._notifyStatus();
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
  }

  cancelHandoffsForSession(sessionId, outcome = "cancelled", { notifyBrand = false } = {}) {
    const sid = String(sessionId ?? "");
    for (const handoff of Array.from(this.registry.handoffs.values())) {
      if (handoff.sessionId === sid && handoff.status === "pending") {
        this.resolveHandoffRecord(handoff, outcome, { notifyBrand });
      }
    }
  }

  shutdown() {
    for (const timer of Array.from(this._drainTimers)) {
      this._clearTimer(timer);
      this._drainTimers.delete(timer);
    }
    for (const timer of this._softYieldTimers.values()) {
      this._clearTimer(timer);
    }
    this._softYieldTimers.clear();
    for (const timer of Array.from(this._webhookTimers)) {
      this._clearTimer(timer);
      this._webhookTimers.delete(timer);
    }
    for (const controller of Array.from(this._webhookControllers)) {
      try {
        controller.abort();
      } catch {}
      this._webhookControllers.delete(controller);
    }
    for (const handoff of Array.from(this.registry.handoffs.values())) {
      if (handoff.timer != null) {
        this._clearTimer(handoff.timer);
        handoff.timer = null;
      }
      if (handoff.status === "pending") {
        handoff.status = "cancelled";
        handoff.resolvedAt = this._now();
      }
      const payload = this.serializeHandoff(handoff);
      for (const waiter of Array.from(handoff.waiters ?? [])) {
        if (waiter.timer != null) {
          this._clearTimer(waiter.timer);
          waiter.timer = null;
        }
        try {
          waiter.resolve(payload);
        } catch {}
      }
      handoff.waiters?.clear?.();
    }
    this.registry.handoffs.clear();
  }
}
