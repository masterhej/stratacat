import { setTimeout, clearTimeout } from "resource://gre/modules/Timer.sys.mjs";
import {
  KeyedWaiterQueue,
  agentError,
  constantTimeEqual,
  effectiveTabUrl,
  numberOrZero,
  sha256HexString,
  summarizeDialog,
  tabJobOwnerId,
  tabUserContextId,
} from "resource:///modules/brandbrowser/agent/BrandAgentCommon.sys.mjs";
import {
  AdvisoryBrandLockManager,
  MAX_SESSION_TTL_MS,
  summarizeHolder,
} from "resource:///modules/brandbrowser/core/BrandAgentLifecycle.mjs";

const TERMINAL_STATUSES = new Set(["stopped", "taken-over", "expired"]);
const MAX_EXPIRED_SESSIONS = 256;
const EXPIRED_SESSION_RETENTION_MS = 24 * 60 * 60 * 1000;

function copyPlain(value) {
  if (value == null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(copyPlain);
  }
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    if (item == null || ["string", "number", "boolean"].includes(typeof item)) {
      out[key] = item;
    } else if (Array.isArray(item)) {
      out[key] = item.map(copyPlain);
    } else if (item instanceof Map || item instanceof Set || typeof item === "function") {
      continue;
    } else {
      out[key] = copyPlain(item);
    }
  }
  return out;
}

export class BrandAgentRegistry {
  constructor({
    now = () => Date.now(),
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = id => clearTimeout(id),
    brandLocks = null,
  } = {}) {
    this._now = now;
    this._setTimer = setTimer;
    this._clearTimer = clearTimer;
    this.sessions = new Map();
    this.jobOwnerIds = new Map();
    this.tabsById = new Map();
    this.inFlightChannels = new Map();
    this.tabByElement = new WeakMap();
    this.poolTabs = new Map();
    this.handoffs = new Map();
    this.sharedTabs = new WeakMap();
    this.releasingTabs = new WeakMap();
    this.recoveredSessions = new Map();
    this._expiredById = new Map();
    this._expiredByTokenHash = new Map();
    this.brandLocks = brandLocks ?? new AdvisoryBrandLockManager({
      now,
      setTimer,
      clearTimer,
    });
    this.tabClaimWaiters = new KeyedWaiterQueue({ now, setTimer, clearTimer });
    this._nextJobOwnerId = 0;
    this._nextLeaseEpoch = 0;
    this._sessions = this.sessions;
    this._jobOwnerIds = this.jobOwnerIds;
    this._tabsById = this.tabsById;
    this._tabByElement = this.tabByElement;
    this._poolTabs = this.poolTabs;
    this._handoffs = this.handoffs;
    this._sharedTabs = this.sharedTabs;
    this._releasingTabs = this.releasingTabs;
    this._recoveredSessions = this.recoveredSessions;
    this._brandLocks = this.brandLocks;
  }

  allocateJobOwnerId() {
    this._nextJobOwnerId += 1;
    if (!Number.isSafeInteger(this._nextJobOwnerId) || this._nextJobOwnerId < 1) {
      throw agentError("job_owner_exhausted", "No safe job owner identifiers remain");
    }
    return this._nextJobOwnerId;
  }

  _allocateJobOwnerId() {
    return this.allocateJobOwnerId();
  }

  allocateLeaseEpoch() {
    this._nextLeaseEpoch += 1;
    if (!Number.isSafeInteger(this._nextLeaseEpoch) || this._nextLeaseEpoch < 1) {
      throw agentError("lease_epoch_exhausted", "No safe lease epochs remain");
    }
    return this._nextLeaseEpoch;
  }

  _allocateLeaseEpoch() {
    return this.allocateLeaseEpoch();
  }

  isTerminalSession(session) {
    return !session || TERMINAL_STATUSES.has(session.status);
  }

  isSessionLive(session) {
    return Boolean(
      session &&
      !TERMINAL_STATUSES.has(session.status) &&
      numberOrZero(session.expiresAt) > this._now(),
    );
  }

  registerSession(session) {
    if (!session || typeof session !== "object") {
      throw agentError("invalid_params", "Session must be an object");
    }
    if (!session.id) {
      throw agentError("invalid_params", "Session requires an id");
    }
    if (!numberOrZero(session.jobOwnerId)) {
      session.jobOwnerId = this.allocateJobOwnerId();
    }
    if (!numberOrZero(session.leaseEpoch)) {
      session.leaseEpoch = this.allocateLeaseEpoch();
    }
    if (!(session.tabs instanceof Map)) {
      session.tabs = new Map();
    }
    this.sessions.set(String(session.id), session);
    this.jobOwnerIds.set(numberOrZero(session.jobOwnerId), session);
    return session;
  }

  unregisterSession(sessionOrId) {
    const session = typeof sessionOrId === "object" ? sessionOrId : this.sessions.get(String(sessionOrId ?? ""));
    if (!session) {
      return null;
    }
    for (const record of session.tabs?.values() ?? []) {
      this.untrackChannelsForRecord(record);
    }
    this.sessions.delete(String(session.id));
    if (this.jobOwnerIds.get(numberOrZero(session.jobOwnerId)) === session) {
      this.jobOwnerIds.delete(numberOrZero(session.jobOwnerId));
    }
    return session;
  }

  registerTab(session, record) {
    if (!session || !record?.id) {
      throw agentError("invalid_params", "Tab registration requires a session and tab record id");
    }
    record.ownerSessionId = session.id;
    record.sessionId = session.id;
    record.jobOwnerId = session.jobOwnerId;
    record.leaseEpoch = session.leaseEpoch;
    session.tabs.set(record.id, record);
    this.tabsById.set(record.id, record);
    if (record.tab) {
      this.tabByElement.set(record.tab, record);
    }
    return record;
  }

  unregisterTab(session, record, { keepInRegistry = false, keepElement = false } = {}) {
    if (!record?.id) {
      return false;
    }
    this.untrackChannelsForRecord(record);
    const removed = session?.tabs?.delete(record.id) ?? true;
    if (!keepInRegistry) {
      this.tabsById.delete(record.id);
      this.poolTabs.delete(record.id);
      if (record.tab && !keepElement) {
        this.tabByElement.delete(record.tab);
      }
    }
    return removed;
  }

  getSession(sessionId) {
    return this.sessions.get(String(sessionId ?? "")) ?? null;
  }

  requireSession(sessionId) {
    const session = this.getSession(sessionId);
    if (session?.status === "expired" || session?.stopReason === "expired" ||
        (session && !this.isTerminalSession(session) && numberOrZero(session.expiresAt) <= this._now())) {
      this.recordExpiredSession(session);
      throw agentError("session_expired", "Agent session has expired", { rpcCode: -32001 });
    }
    if (this.isTerminalSession(session)) {
      if (!session && this.isExpiredSessionId(sessionId)) {
        throw agentError("session_expired", "Agent session has expired", { rpcCode: -32001 });
      }
      throw agentError("session_not_found", "Unknown agent session");
    }
    return session;
  }

  getSessionByJobOwnerId(jobOwnerId) {
    return this.jobOwnerIds.get(numberOrZero(jobOwnerId)) ?? null;
  }

  getTabById(tabId) {
    return this.tabsById.get(String(tabId ?? "")) ?? null;
  }

  getTabRecord(session, tabId) {
    const id = String(tabId ?? "");
    const record = session?.tabs?.get(id) ?? null;
    if (!record) {
      const globalRecord = this.getTabById(id);
      if (globalRecord && globalRecord.ownerSessionId && globalRecord.ownerSessionId !== session?.id) {
        const owner = this.getSession(globalRecord.ownerSessionId);
        throw agentError("tab_not_owned", `Tab ${id} is leased to another session`, {
          tab_id: id,
          holder: owner ? summarizeHolder(owner) : null,
        });
      }
      throw agentError("tab_not_found", `Unknown agent tab: ${id}`);
    }
    if (record.tab?.closing || record.browser?.isConnected === false) {
      throw agentError("tab_not_found", `Unknown agent tab: ${id}`);
    }
    const bc = record.browser?.browsingContext;
    if (bc) {
      const attrs = bc.originAttributes;
      if (attrs?.privateBrowsingId) {
        throw agentError("tab_not_found", `Unknown agent tab: ${id}`);
      }
      if (
        attrs &&
        attrs.userContextId != null &&
        session?.userContextId != null &&
        numberOrZero(attrs.userContextId) !== numberOrZero(session.userContextId)
      ) {
        throw agentError("tab_not_found", `Unknown agent tab: ${id}`);
      }
      const revokedToHuman =
        record.state === "handoff" ||
        record.state === "suspended" ||
        record.phase === "yielded" ||
        record.phase === "revoking" ||
        record.ownership === "human" ||
        Boolean(session?.paused);
      if (
        bc.agentJobOwnerId != null &&
        session?.jobOwnerId != null &&
        numberOrZero(bc.agentJobOwnerId) !== numberOrZero(session.jobOwnerId) &&
        !(revokedToHuman && numberOrZero(bc.agentJobOwnerId) === 0)
      ) {
        throw agentError("tab_not_found", `Unknown agent tab: ${id}`);
      }
    }
    return record;
  }

  listSessions({ includeTerminal = false } = {}) {
    return Array.from(this.sessions.values())
      .filter(session => includeTerminal || !TERMINAL_STATUSES.has(session.status));
  }

  sessionsForBrand(brandUuid) {
    const key = String(brandUuid ?? "");
    return this.listSessions().filter(session => session.brandUuid === key);
  }

  _forgetExpiredSession(id) {
    const entry = this._expiredById.get(id);
    if (entry) {
      this._expiredByTokenHash.delete(entry.tokenHash);
      this._expiredById.delete(id);
    }
  }

  _pruneExpiredSessions() {
    const now = this._now();
    this._pruneExpiredIndexes(now);
    for (const [id, entry] of this.recoveredSessions) {
      if (Number(entry?.expiresAt) <= now) {
        this.recoveredSessions.delete(id);
        this.recordExpiredSession(entry);
      }
    }
  }

  _pruneExpiredIndexes(now) {
    for (const [id, entry] of this._expiredById) {
      if (entry.forgetAt <= now) {
        this._forgetExpiredSession(id);
      }
    }
  }

  recordExpiredSession(session) {
    const id = String(session?.id ?? "");
    if (!id || (this.isTerminalSession(session) && session.status !== "expired" && session.stopReason !== "expired")) {
      return;
    }
    const tokenHash = session.token ? sha256HexString(session.token) : session.tokenHash;
    if (session.token) {
      // Teardown may still be draining actions after the token has expired.
      session.token = null;
    }
    if (typeof tokenHash !== "string" || !/^[a-f0-9]{64}$/u.test(tokenHash)) {
      return;
    }
    const now = this._now();
    const forgetAt = Math.min(now, session.expiresAt ?? now) + EXPIRED_SESSION_RETENTION_MS;
    if (!Number.isFinite(forgetAt) || forgetAt <= now) {
      return;
    }
    this._pruneExpiredIndexes(now);
    this._forgetExpiredSession(id);
    this._forgetExpiredSession(this._expiredByTokenHash.get(tokenHash));
    this._expiredById.set(id, { tokenHash, forgetAt });
    this._expiredByTokenHash.set(tokenHash, id);
    if (this._expiredById.size > MAX_EXPIRED_SESSIONS) {
      this._forgetExpiredSession(this._expiredById.keys().next().value);
    }
  }

  isExpiredSessionToken(token) {
    this._pruneExpiredSessions();
    return typeof token === "string" && !!token && this._expiredByTokenHash.has(sha256HexString(token));
  }

  isExpiredSessionId(sessionId) {
    this._pruneExpiredSessions();
    return this._expiredById.has(String(sessionId ?? ""));
  }

  expiredTokenMatchesSession(sessionId, token) {
    this._pruneExpiredSessions();
    return typeof token === "string" && !!token &&
      this._expiredByTokenHash.get(sha256HexString(token)) === String(sessionId ?? "");
  }

  sessionForToken(token) {
    const value = String(token ?? "");
    if (!value) {
      return null;
    }
    let matched = null;
    for (const session of this.sessions.values()) {
      if (typeof session.token !== "string" || !session.token) {
        continue;
      }
      const equal = constantTimeEqual(session.token, value);
      if (equal && !this.isTerminalSession(session) && numberOrZero(session.expiresAt) <= this._now()) {
        this.recordExpiredSession(session);
      } else if (equal && this.isLeaseCurrent(session.jobOwnerId) && !matched) {
        matched = session;
      }
    }
    return matched;
  }

  _browsingContextMatches(record, top) {
    const bc = record?.browser?.browsingContext;
    if (!bc || !top) {
      return false;
    }
    if (bc === top) {
      return true;
    }
    const left = numberOrZero(bc.id);
    const right = numberOrZero(top.id);
    return Boolean(left && right && left === right);
  }

  trackChannel(key, record, { isDoc, policyType }) {
    this.inFlightChannels.set(key, {
      record, isDoc, policyType,
      navigation: isDoc ? record.activeNavigation : null,
    });
  }

  findTabForChannelKey(key) {
    return this.inFlightChannels.get(key) ?? null;
  }

  untrackChannel(key) {
    this.inFlightChannels.delete(key);
  }

  untrackChannelsForRecord(record) {
    for (const [key, tracked] of this.inFlightChannels) {
      if (tracked.record === record) {
        this.untrackChannel(key);
      }
    }
  }

  findTabByBrowsingContext(browsingContext) {
    const top = browsingContext?.top ?? browsingContext;
    if (!top) {
      return null;
    }
    const owner = this.getSessionByJobOwnerId(top.agentJobOwnerId);
    if (owner) {
      for (const record of owner.tabs.values()) {
        if (this._browsingContextMatches(record, top)) {
          return { session: owner, record, top };
        }
      }
    }
    for (const session of this.sessions.values()) {
      if (session === owner) {
        continue;
      }
      for (const record of session.tabs.values()) {
        if (this._browsingContextMatches(record, top)) {
          return { session, record, top };
        }
      }
    }
    for (const record of this.poolTabs.values()) {
      if (this._browsingContextMatches(record, top)) {
        return { session: null, record, top };
      }
    }
    return null;
  }

  isLeaseCurrent(jobOwnerId, leaseEpoch = null, tabId = null) {
    const session = this.getSessionByJobOwnerId(jobOwnerId);
    if (!this.isSessionLive(session)) {
      return false;
    }
    if (tabId != null) {
      const id = String(tabId);
      const record = session.tabs.get(id) ?? null;
      if (!record || record.ownerSessionId !== session.id) {
        return false;
      }
      const recordEpoch = numberOrZero(record.leaseEpoch ?? session.leaseEpoch);
      if (!recordEpoch || recordEpoch < numberOrZero(session.leaseEpoch)) {
        return false;
      }
      if (leaseEpoch != null && recordEpoch !== numberOrZero(leaseEpoch)) {
        return false;
      }
      return true;
    }
    if (leaseEpoch != null && numberOrZero(leaseEpoch) !== numberOrZero(session.leaseEpoch)) {
      return false;
    }
    return true;
  }

  // Unified LeaseManager epoch transitions:
  // - With record == null (session-wide event: pause/takeover/session handoff), bumps session.leaseEpoch
  //   AND brings every owned tab's record.leaseEpoch forward to the new epoch.
  // - With record != null (single-tab event: tab.claim or per-tab handoff return), bumps ONLY that
  //   tab's record.leaseEpoch so concurrent in-flight actions on sibling tabs are never invalidated.
  bumpLeaseEpoch(session, record = null) {
    if (!session) {
      throw agentError("session_not_found", "Cannot bump a lease without a session");
    }
    const epoch = this.allocateLeaseEpoch();
    if (record) {
      record.leaseEpoch = epoch;
      return epoch;
    }
    session.leaseEpoch = epoch;
    if (session.tabs instanceof Map) {
      for (const item of session.tabs.values()) {
        item.leaseEpoch = epoch;
      }
    }
    return epoch;
  }

  getTabAgentState(tab) {
    if (this.sessions.size > 0) {
      const record = this.tabByElement.get(tab);
      const session = record?.ownerSessionId
        ? this.getSession(record.ownerSessionId)
        : this.getSessionByJobOwnerId(tabJobOwnerId(tab));
      if (session && this.isLeaseCurrent(session.jobOwnerId) &&
          Array.from(session.tabs.values()).some(item => item.tab === tab)) {
        if (record?.state === "handoff") {
          return "handoff";
        }
        return session.status;
      }
    }
    const sharedContext = this.sharedTabs.get(tab);
    return sharedContext && this.isShareableTab(tab) && sharedContext === tabUserContextId(tab) ? "shared" : null;
  }

  getTabAgentHolder(tab) {
    if (!this.sessions.size) {
      return null;
    }
    const record = this.tabByElement.get(tab);
    const session = record?.ownerSessionId
      ? this.getSession(record.ownerSessionId)
      : this.getSessionByJobOwnerId(tabJobOwnerId(tab));
    return session && this.isLeaseCurrent(session.jobOwnerId) ? summarizeHolder(session) : null;
  }

  isShareableTab(tab) {
    const attrs = tab?.linkedBrowser?.browsingContext?.originAttributes;
    return Boolean(
      tab?.linkedBrowser &&
      !tab.closing &&
      tab.isConnected !== false &&
      numberOrZero(attrs?.userContextId ?? tabUserContextId(tab)) > 0 &&
      numberOrZero(attrs?.privateBrowsingId) === 0,
    );
  }

  isContextLeased(userContextId) {
    const uci = numberOrZero(userContextId);
    if (!uci) {
      return false;
    }
    for (const session of this.sessions.values()) {
      if (numberOrZero(session.userContextId) === uci && this.isLeaseCurrent(session.jobOwnerId)) {
        return true;
      }
    }
    return false;
  }

  serializeTab(record, { redactHumanOwned = false } = {}) {
    const owner = record?.ownerSessionId ? this.getSession(record.ownerSessionId) : null;
    const hideLiveInfo = Boolean(
      redactHumanOwned &&
      (record?.state === "handoff" || record?.state === "suspended" || record?.ownership === "human"),
    );
    return {
      tab_id: record?.id ?? "",
      browsing_context_id: numberOrZero(record?.browser?.browsingContext?.id),
      url: hideLiveInfo ? "" : effectiveTabUrl(record),
      title: hideLiveInfo ? "" : (record?.browser?.contentTitle ?? record?.tab?.label ?? ""),
      shared_by_user: record?.sharedByUser === true,
      opener_tab_id: record?.openerTabId ?? null,
      state: record?.state ?? "active",
      ownership: record?.ownership ?? (record?.state === "handoff" || record?.state === "suspended" ? "human" : "agent"),
      phase: record?.phase ?? record?.state ?? "active",
      owner_session_id: record?.ownerSessionId ?? null,
      holder: owner ? summarizeHolder(owner) : null,
      ...(record?.handoffId ? { handoff_id: record.handoffId } : {}),
      viewport: { ...(record?.viewport ?? { width: 1280, height: 800 }) },
      active: Boolean(record && !record.tab?.closing && record.browser?.isConnected !== false),
    };
  }

  serializeSession(session) {
    if (!session) {
      return null;
    }
    return {
      session_id: session.id,
      status: session.status,
      brand_uuid: session.brandUuid,
      brand_name: session.brandName,
      user_context_id: session.userContextId,
      job_owner_id: session.jobOwnerId,
      lease_epoch: session.leaseEpoch,
      paused: Boolean(session.paused),
      connected: Boolean(session.connectionId),
      holder: summarizeHolder(session),
      handoff: session.handoff ? copyPlain(session.handoff) : null,
      tabs: Array.from(session.tabs?.values?.() ?? [], record => this.serializeTab(record)),
      pending_dialogs: Array.from(session.pendingDialogs?.values?.() ?? [], summarizeDialog),
      blocked_prompts: Array.isArray(session.blockedPrompts) ? copyPlain(session.blockedPrompts) : [],
      created_at: session.createdAt,
      last_activity_at: session.lastActivityAt ?? session.createdAt,
      expires_at: session.expiresAt,
      hard_expires_at: session.hardExpiresAt ?? ((session.createdAt ?? this._now()) + MAX_SESSION_TTL_MS),
    };
  }

  serializeHandoff(handoff) {
    if (!handoff) {
      return null;
    }
    const session = this.getSession(handoff.sessionId);
    const record = session?.tabs?.get?.(handoff.tabId) ?? null;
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
      resolved_at: handoff.resolvedAt ?? null,
      lease_epoch: record?.leaseEpoch ?? session?.leaseEpoch ?? handoff.leaseEpoch ?? 0,
    };
  }

  getLiveOverview() {
    const sessions = this.listSessions().map(session => ({
      session_id: session.id,
      brand_uuid: session.brandUuid,
      brand_name: session.brandName,
      status: session.status,
      paused: Boolean(session.paused),
      holder: summarizeHolder(session),
      connected: Boolean(session.connectionId),
      created_at: session.createdAt,
      last_activity_at: session.lastActivityAt ?? session.createdAt,
      expires_at: session.expiresAt,
      lease_epoch: session.leaseEpoch,
      handoff: session.handoff ? copyPlain(session.handoff) : null,
      tabs: Array.from(session.tabs?.values?.() ?? [], record => this.serializeTab(record)),
    }));
    const handoffs = Array.from(this.handoffs.values())
      .filter(handoff => handoff.status === "pending")
      .map(handoff => this.serializeHandoff(handoff));
    return Object.freeze({ sessions, handoffs });
  }

  querySession(sessionId) {
    return copyPlain(this.serializeSession(this.getSession(sessionId)));
  }

  querySessions() {
    return this.listSessions({ includeTerminal: true }).map(session => this.querySession(session.id));
  }

  queryTab(tabId) {
    return copyPlain(this.serializeTab(this.getTabById(tabId)));
  }

  queryPoolTabs(brandUuid = null) {
    return Array.from(this.poolTabs.values())
      .filter(record => brandUuid == null || record.brandUuid === String(brandUuid))
      .map(record => copyPlain(this.serializeTab(record)));
  }

  getRecoveredSession(sessionId) {
    const recovered = this.recoveredSessions.get(String(sessionId ?? ""));
    return recovered ? copyPlain(recovered) : null;
  }

  setRecoveredSession(sessionId, snapshot) {
    this.recoveredSessions.set(String(sessionId ?? ""), copyPlain(snapshot));
  }

  deleteRecoveredSession(sessionId) {
    return this.recoveredSessions.delete(String(sessionId ?? ""));
  }

  wakeTabClaimWaiters(tabId, value = true) {
    return this.tabClaimWaiters.wakeAll(String(tabId ?? ""), value);
  }

  cancelTabClaimWaiters(tabId, reason = "tab_unavailable") {
    return this.tabClaimWaiters.cancel(String(tabId ?? ""), reason);
  }

  clear() {
    this.inFlightChannels.clear();
    this.sessions.clear();
    this.jobOwnerIds.clear();
    this.tabsById.clear();
    this.poolTabs.clear();
    this.handoffs.clear();
    this.recoveredSessions.clear();
    this._expiredById.clear();
    this._expiredByTokenHash.clear();
    this.tabClaimWaiters.cancelAll("registry_cleared");
  }
}
