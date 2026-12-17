import { setTimeout, clearTimeout } from "resource://gre/modules/Timer.sys.mjs";
import {
  agentError,
  numberOrZero,
  randomHexToken,
  rememberBlockedPromptUrl,
} from "resource:///modules/brandbrowser/agent/BrandAgentCommon.sys.mjs";
import { BrandAgentRegistry } from "resource:///modules/brandbrowser/agent/BrandAgentRegistry.sys.mjs";
import { BrandAgentPolicyEnforcer } from "resource:///modules/brandbrowser/agent/BrandAgentPolicyEnforcer.sys.mjs";
import { BrandAgentTabController, tabLocationURL } from "resource:///modules/brandbrowser/agent/BrandAgentTabController.sys.mjs";
import { BrandAgentDialogsAndAuth } from "resource:///modules/brandbrowser/agent/BrandAgentDialogsAndAuth.sys.mjs";
import { BrandCatalog } from "resource:///modules/brandbrowser/BrandCatalog.sys.mjs";
import {
  detectChallengeFromSignals,
} from "resource:///modules/brandbrowser/core/BrandAgentChallenges.mjs";
import {
  classifyPage,
  classifyActionEffects,
  sanitizeNetworkPath,
} from "resource:///modules/brandbrowser/core/BrandAgentPageClassifier.mjs";
import {
  TabNavigationTracker,
  formatBlockAttribution,
  matchUrlPattern,
} from "resource:///modules/brandbrowser/core/BrandAgentObservers.mjs";
import {
  DOCUMENT_WAIT_STATES,
  isOriginAllowed,
} from "resource:///modules/brandbrowser/core/BrandAgentProtocol.mjs";

const WAIT_POLL_MS = 50;
const WAIT_DOM_SAFETY_MS = 250;
const EFFECT_POLL_MS = 40;
const EFFECT_PROBE_TIMEOUT_MS = 250;
const REDIRECT_HANDOFF_MS = 250;
// A successful stop of the redirecting document can precede the GET by over 300 ms.
const NAVIGATION_REDIRECT_HANDOFF_MS = 350;
// Default settle budget for input actions is 1500 ms; when a top-level document
// navigation is actively in flight and no explicit settle_ms was requested, extend
// the commit wait so slow form POST/303/GET round-trips complete cleanly.
const NAV_COMMIT_EXTEND_MS = 8000;
const CHALLENGE_SCAN_TIMEOUT_MS = 250;
const SECRET_NONCE_TTL_MS = 5000;
const MAX_SECRET_NONCES = 64;
const OBS_CACHE_MAX_REVS = 2;
const OBS_CACHE_MAX_BYTES = 65536;

const textEncoder = new TextEncoder();

function byteLength(value) {
  return textEncoder.encode(JSON.stringify(value)).byteLength;
}

function fnv1aHex(str) {
  let h = 0x811c9dc5;
  const s = String(str ?? "");
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

function keyItems(items, section) {
  const map = new Map();
  if (!Array.isArray(items)) return map;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item || typeof item !== "object") continue;
    const key = item.ref ? `${section}:${item.ref}` : `${section}:${item.kind ?? ""}:${item.text ?? item.name ?? i}`;
    map.set(key, item);
  }
  return map;
}

function computeObservationDelta(prevObs, nextObs) {
  const added = [];
  const updated = [];
  const removed = [];
  for (const section of ["actions", "forms", "blockers", "messages"]) {
    const prevMap = keyItems(prevObs?.[section], section);
    const nextMap = keyItems(nextObs?.[section], section);
    for (const [k, v] of nextMap.entries()) {
      if (!prevMap.has(k)) {
        added.push({ section, ...v });
      } else if (JSON.stringify(prevMap.get(k)) !== JSON.stringify(v)) {
        updated.push({ section, ...v });
      }
    }
    for (const k of prevMap.keys()) {
      if (!nextMap.has(k)) {
        removed.push(k);
      }
    }
  }
  const changedFields = {};
  for (const field of ["title", "ready_state", "kind", "needs_human", "human_reason", "challenge", "pending_dialogs"]) {
    if (JSON.stringify(prevObs?.[field]) !== JSON.stringify(nextObs?.[field])) {
      if (nextObs?.[field] !== undefined) {
        changedFields[field] = nextObs[field];
      }
    }
  }
  return { added, updated, removed, changedFields };
}

function compactObservationObject(obs) {
  const out = { ...obs };
  for (const key of ["blockers", "forms", "messages", "pending_dialogs", "images"]) {
    if (Array.isArray(out[key]) && out[key].length === 0) {
      delete out[key];
    }
  }
  if (Array.isArray(out.kinds) && out.kinds.length <= 1) {
    delete out.kinds;
  }
  if (out.frames && out.frames.ok === 1 && (!out.frames.blocked || out.frames.blocked.length === 0)) {
    delete out.frames;
  }
  return out;
}

function compactBatchStepResult(res) {
  if (!res || typeof res !== "object") return res;
  if (res.outcome !== "done" && res.outcome !== "matched" && res.outcome !== "filled") {
    return res;
  }
  const compact = { outcome: res.outcome };
  for (const key of ["ref", "selected", "filled", "cred", "created", "files", "matched_index", "dialog", "new_tabs"]) {
    if (res[key] !== undefined) {
      compact[key] = res[key];
    }
  }
  return compact;
}

function documentSignals(record) {
  return {
    http_status: record.lastHttpStatus,
    response_headers: record.lastDocumentHeaders,
    net_error: record.lastNetError,
    webauthnBlocked: record.lastChallenge?.indicator === "webauthn_prompt",
  };
}

function pageIdentity(record) {
  return {
    url: tabLocationURL(record),
    navCommitSeq: record.navCommitSeq ?? 0,
    title: record.browser?.contentTitle ?? record.tab?.label ?? "",
    innerWindowId: record.browser?.browsingContext?.currentWindowGlobal?.innerWindowId ?? 0,
  };
}

function pageChanged(before, after) {
  return before.url !== after.url || before.innerWindowId !== after.innerWindowId ||
    before.navCommitSeq !== after.navCommitSeq;
}

function attachDelta(result, before, after) {
  if (before.url !== after.url || before.title !== after.title) {
    result.delta = {
      url_before: before.url, url_after: after.url,
      title_before: before.title, title_after: after.title,
    };
  }
}

function budgetObservation(observation, maxBytes) {
  if (byteLength(observation) <= maxBytes) return observation;
  observation.truncated = true;
  // Find the longest prefix that fits without repeatedly encoding large lists.
  for (const key of ["images", "actions", "messages", "forms", "blockers", "pending_dialogs", "kinds"]) {
    const items = observation[key];
    if (!items?.length) continue;
    observation[key] = [];
    if (byteLength(observation) > maxBytes) continue;
    let low = 0;
    let high = items.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      observation[key] = items.slice(0, mid);
      if (byteLength(observation) <= maxBytes) low = mid;
      else high = mid - 1;
    }
    observation[key] = items.slice(0, low);
    return observation;
  }
  // Very small budgets can be smaller than the metadata alone.
  for (const key of ["frames", "title", "url", "images", "pending_dialogs", "blockers",
    "forms", "messages", "actions", "kinds", "ready_state", "challenge"]) {
    delete observation[key];
    if (byteLength(observation) <= maxBytes) break;
  }
  return observation;
}

export class BrandAgentNavigationAndWait {
  constructor({
    registry = null,
    policyEnforcer = null,
    tabController = null,
    dialogsAndAuth = null,
    catalog = null,
    actorResolver = null,
    tabResolver = null,
    assertSessionMutable = null,
    onTabMutated = null,
    uploadFiles = null,
    credentialService = null,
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
    this.dialogsAndAuth = dialogsAndAuth ?? new BrandAgentDialogsAndAuth({
      registry: this.registry,
      policyEnforcer: this.policyEnforcer,
      now,
      setTimer,
      clearTimer,
    });
    this.catalog = catalog ?? BrandCatalog;
    this._actorResolver = typeof actorResolver === "function"
      ? actorResolver
      : record => this.tabController._actorForTab(record);
    this._tabResolver = typeof tabResolver === "function"
      ? tabResolver
      : (session, tabId) => this.registry.getTabRecord(session, tabId);
    this._assertSessionMutable = typeof assertSessionMutable === "function"
      ? assertSessionMutable
      : () => {};
    this._onTabMutated = typeof onTabMutated === "function" ? onTabMutated : () => {};
    this._uploadFiles = uploadFiles ?? (() => ({ outcome: "unsupported", detail: "File uploads are unavailable" }));
    this._credentialService = credentialService ?? null;
    this._now = now;
    this._setTimer = setTimer;
    this._clearTimer = clearTimer;
    this._secretNonces = new Map();
    this._activeTimers = new Set();
    this._obsRevSeq = 0;
  }

  setCredentialService(service) {
    this._credentialService = service ?? null;
  }

  _trackTimer(fn, ms) {
    const id = this._setTimer(() => {
      this._activeTimers.delete(id);
      fn();
    }, ms);
    this._activeTimers.add(id);
    return id;
  }

  _untrackTimer(id) {
    if (id != null) {
      this._activeTimers.delete(id);
      this._clearTimer(id);
    }
  }

  // Effect probes are best effort. A busy or disappearing content process
  // must not hold the mutation queue past the observation deadline.
  async _boundedProbe(query, timeoutMs) {
    let timer;
    try {
      const pending = query();
      if (!pending?.then) return pending;
      if (timeoutMs <= 0) {
        pending.catch(() => {});
        return null;
      }
      return await Promise.race([
        pending,
        new Promise(resolve => {
          timer = this._trackTimer(() => resolve(null), timeoutMs);
        }),
      ]);
    } catch {
      return null;
    } finally {
      this._untrackTimer(timer);
    }
  }

  _tab(session, tabId) {
    return this._tabResolver(session, tabId);
  }

  _actorForTab(record) {
    return this._actorResolver(record);
  }

  actorContext(session, record) {
    if (!session || !record) {
      throw agentError("invalid_params", "Tab-scoped actor calls require both session and tab record");
    }
    return {
      jobOwnerId: session.jobOwnerId,
      leaseEpoch: record.leaseEpoch ?? session.leaseEpoch,
    };
  }

  _summarizeTab(record) {
    const base = this.registry.serializeTab(record);
    if (record?.lastChallenge) {
      return { ...base, challenge: record.lastChallenge };
    }
    return base;
  }

  async detectPageChallenge(session, record, {
    title = "",
    text = "",
    webauthnBlocked = false,
    forceScan = false,
    scanTimeoutMs = CHALLENGE_SCAN_TIMEOUT_MS,
  } = {}) {
    if (!session || !record) {
      return null;
    }
    let detected = null;
    if (forceScan && scanTimeoutMs > 0) {
      const page = pageIdentity(record);
      const context = this.actorContext(session, record);
      const res = await this._boundedProbe(() => this._actorForTab(record)?.detectChallenge?.({
        ...context, snapshotGen: record.snapshotGen,
      }), scanTimeoutMs);
      // Never cache a late reply against a new document or restored lease.
      if (pageChanged(page, pageIdentity(record)) ||
          context.leaseEpoch !== (record.leaseEpoch ?? session.leaseEpoch)) return null;
      if (res?.challenge && !res.challenge.passive && res.challenge.type !== "recaptcha_passive") {
        detected = res.challenge;
      }
    }
    if (!detected) {
      const effectiveTitle = String(title || record.browser?.contentTitle || record.tab?.label || "");
      const effectiveText = String(text || "");
      const hasWebAuthn = Boolean(webauthnBlocked || record.lastChallenge?.indicator === "webauthn_prompt");
      if (effectiveTitle || effectiveText || hasWebAuthn || record.lastDocumentHeaders) {
        detected = detectChallengeFromSignals({
          title: effectiveTitle,
          textSample: effectiveText,
          webauthnBlocked: hasWebAuthn,
          headers: record.lastDocumentHeaders ?? null,
        });
      }
    }
    if (record.state === "handoff" ||
        this.registry.isLeaseCurrent?.(session.jobOwnerId, record.leaseEpoch ?? session.leaseEpoch, record.id) === false) {
      return null;
    }
    if (detected) {
      record.lastChallenge = detected;
    } else if (forceScan && record.lastChallenge?.indicator !== "webauthn_prompt") {
      record.lastChallenge = null;
    }
    return record.lastChallenge ?? null;
  }

  async annotateChallenge(session, record, result, {
    title = "",
    text = "",
    forceScan = false,
  } = {}) {
    if (!result || typeof result !== "object" || !record) {
      return result;
    }
    if (result.challenge) {
      record.lastChallenge = result.challenge;
      return result;
    }
    const skipScan = Boolean(result.blocked || result.net_error || result.outcome === "dialog_opened");
    const challenge = await this.detectPageChallenge(session, record, {
      title: title || result.title || "",
      text: text || "",
      forceScan: forceScan && !skipScan,
    });
    if (challenge && !result.challenge) {
      result.challenge = challenge;
    }
    return result;
  }

  async navigateTab(session, {
    tab_id,
    url,
    action = "goto",
    wait_until = "load",
    timeout_ms = 30000,
    beforeunload = null,
    bypass_cache = false,
    after = "none",
    after_max_bytes = 2048,
  } = {}) {
    const record = this._tab(session, tab_id);
    const browser = record.browser;
    const operation = action ?? "goto";
    this.tabController._verifyRouteReady(this.catalog?.getCachedBrand?.(session.brandUuid));

    let requestedUrl = String(url ?? browser?.currentURI?.spec ?? record.url ?? "");
    if (operation === "goto") {
      requestedUrl = String(url ?? "");
    } else if (operation === "back" || operation === "forward") {
      const history = browser?.browsingContext?.sessionHistory;
      const index = history ? history.index + (operation === "back" ? -1 : 1) : -1;
      if (!history || index < 0 || index >= history.count) {
        return { ...this._summarizeTab(record), action: operation, outcome: "history_boundary" };
      }
      const entry = history.getEntryAtIndex(index);
      requestedUrl = String(entry?.URI?.spec ?? "");
    } else if (operation === "reload") {
      requestedUrl = String(browser?.currentURI?.spec ?? record.url ?? "");
    } else {
      throw agentError("invalid_params", `Unsupported navigation action: ${operation}`, { rpcCode: -32602 });
    }

    // Direct disallowed navigation returns outcome:"blocked" with requestedUrl (never stale previous URL, #5).
    if (requestedUrl !== "about:blank" && !this.policyEnforcer.isNavigationAllowedForTab(session, record, requestedUrl)) {
      const attribution = formatBlockAttribution({ url: requestedUrl, stage: "document" });
      record.network?.recordBlocked?.({
        url: requestedUrl,
        reason: attribution.reason,
        stage: attribution.stage,
        method: "GET",
        type: "document",
      });
      return {
        ...this._summarizeTab(record),
        action: operation,
        outcome: "blocked",
        url: requestedUrl,
        requested_url: requestedUrl,
        blocked: attribution,
        blocked_reason: attribution.reason,
        blocked_stage: attribution.stage,
        reason: attribution.reason,
        stage: attribution.stage,
        hint: attribution.hint,
        http_status: null,
        redirects: [],
      };
    }

    const effectiveWaitUntil = operation === "goto" && requestedUrl === "about:blank" ? "none" : wait_until;
    const tracker = new TabNavigationTracker({
      requestedUrl,
      action: operation,
      waitUntil: effectiveWaitUntil,
    });
    if (record._lastDocChannelKey != null) {
      tracker.ignoreChannelKey(record._lastDocChannelKey);
      record._lastDocChannelKey = null;
    }
    if (record.pendingAuthChallenge?.channelKey != null) {
      tracker.ignoreChannelKey(record.pendingAuthChallenge.channelKey);
    }
    if (record.pendingAuthPrompt || record.pendingAuthChallenge) {
      this.dialogsAndAuth.cancelHttpAuth(session, record);
    }
    record.activeNavigation = tracker;
    if (record.beforeUnloadOverrideTimer != null) {
      this._untrackTimer(record.beforeUnloadOverrideTimer);
      record.beforeUnloadOverrideTimer = null;
    }
    const prevOverride = record.beforeUnloadOverride;
    record.beforeUnloadOverride = beforeunload ?? null;
    const autoBefore = record.autoDialogSeq ?? 0;

    const context = this.actorContext(session, record);
    try {
      const waitPromise = this.tabController.awaitNavigation(session, record, tracker, { timeoutMs: timeout_ms });
      if (operation === "goto") {
        const principal = Services?.scriptSecurityManager?.createNullPrincipal?.({
          userContextId: session.userContextId,
        });
        const uri = Services?.io?.newURI?.(requestedUrl) ?? { spec: requestedUrl };
        const options = { triggeringPrincipal: principal };
        if (bypass_cache) {
          options.loadFlags = (typeof Ci !== "undefined" && Ci.nsIWebNavigation?.LOAD_FLAGS_BYPASS_CACHE) || 0x100;
        }
        browser.loadURI(uri, options);
        if (requestedUrl === "about:blank") {
          record.url = "about:blank";
          record.lastDocumentHeaders = null;
          record.lastHttpStatus = null;
          record.lastNetError = null;
          record.lastChallenge = null;
        }
      } else if (operation === "back") {
        browser.goBack();
      } else if (operation === "forward") {
        browser.goForward();
      } else if (operation === "reload") {
        browser.reload();
      }
      const navResult = await waitPromise;
      if (!session.tabs.has(record.id) || !this.registry.isLeaseCurrent(session.jobOwnerId, context.leaseEpoch, record.id)) {
        return { outcome: "lease_revoked" };
      }
      rememberBlockedPromptUrl(record, navResult);
      if (record.lastAutoHandledDialog && (record.autoDialogSeq ?? 0) > autoBefore) {
        navResult.dialog_auto_handled = {
          type: record.lastAutoHandledDialog.type,
          message: record.lastAutoHandledDialog.message,
          action: record.lastAutoHandledDialog.action,
        };
      }
      if (navResult.outcome === "blocked" && navResult.blocked) {
        navResult.blocked_reason = navResult.blocked.reason ?? "origin_not_allowed";
        navResult.blocked_stage = navResult.blocked.stage ?? "redirect";
        if (navResult.blocked.url) {
          navResult.url = navResult.blocked.url;
        }
      }
      if (operation === "goto" && requestedUrl === "about:blank" && navResult.outcome === "loaded") {
        navResult.url = "about:blank";
      }
      const result = {
        ...this._summarizeTab(record),
        ...navResult,
      };
      await this._onTabMutated(session, record);
      const annotated = await this.annotateChallenge(session, record, result, { forceScan: true });
      return await this.attachAfterPayload(session, record, annotated, { after, after_max_bytes });
    } finally {
      if (effectiveWaitUntil === "none" && beforeunload != null) {
        const expectedOverride = record.beforeUnloadOverride;
        record.beforeUnloadOverrideTimer = this._trackTimer(() => {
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
  }

  async readPage(session, method, params) {
    const record = this._tab(session, params.tab_id);
    const context = this.actorContext(session, record);
    if (method === "page.fetch") {
      if (!isOriginAllowed(params.url, this.policyEnforcer.originsForTab(session, record))) {
        const blocked = formatBlockAttribution({ url: params.url, stage: "fetch" });
        return { outcome: "blocked", ...blocked, blocked };
      }
      this.tabController._verifyRouteReady(this.catalog?.getCachedBrand?.(session.brandUuid));
    }
    const actor = this._actorForTab(record);
    if (!actor) {
      throw agentError("actor_unavailable", "The agent actor is not ready for this tab");
    }
    if (method === "page.extract") {
      const extracted = await actor.extractPage(params, { ...context, snapshotGen: record.snapshotGen });
      return this.annotateChallenge(session, record, extracted, {
        title: extracted?.title ?? "",
        text: extracted?.text ?? extracted?.markdown ?? "",
      });
    }
    record.cancelFetch = () => actor.cancelFetch(context).catch(console.error);
    let result;
    try {
      result = await actor.fetchPage({ ...params, url: new URL(params.url).href }, {
        ...context,
        allowedOrigins: this.policyEnforcer.originsForTab(session, record),
        expiresAt: session.expiresAt,
        userContextId: session.userContextId,
      });
    } finally {
      delete record.cancelFetch;
    }
    if (!session.tabs.has(record.id) || !this.registry.isLeaseCurrent(session.jobOwnerId, context.leaseEpoch, record.id)) {
      return { outcome: "lease_revoked" };
    }
    if (!isOriginAllowed(params.url, this.policyEnforcer.originsForTab(session, record))) {
      const blocked = formatBlockAttribution({ url: params.url, stage: "fetch" });
      return { outcome: "blocked", ...blocked, blocked };
    }
    if (result?.outcome === "blocked") {
      return result;
    }
    if ((result?.outcome === "done" || result?.url != null) &&
        (!/^https?:\/\//iu.test(String(result.url ?? "")) ||
          !isOriginAllowed(result.url, this.policyEnforcer.originsForTab(session, record)))) {
      const blocked = formatBlockAttribution({ url: result.url ?? params.url, stage: "redirect" });
      return { outcome: "blocked", ...blocked, blocked };
    }
    return result;
  }

  async capturePageSnapshot(session, params) {
    const record = this._tab(session, params.tab_id);
    const context = this.actorContext(session, record);
    const actor = this._actorForTab(record);
    if (!actor) {
      throw agentError("actor_unavailable", "The agent actor is not ready for this tab");
    }
    // Leave room for the page classification added after capture.
    const maxBytes = params.max_bytes ?? 24576;
    const reserve = byteLength({ page_kind: "captcha_passive", needs_human: false });
    const minimal = byteLength({ snapshot_gen: Number.MAX_SAFE_INTEGER, truncated: true });
    const snapshot = await actor.captureSnapshot({
      ...params,
      max_bytes: maxBytes <= 80 ? maxBytes : Math.max(minimal, maxBytes - reserve),
      ...context,
      pending_dialogs: this.dialogsAndAuth.pendingDialogsForTab(session, record.id),
    });
    if (!session.tabs.has(record.id) || !this.registry.isLeaseCurrent(session.jobOwnerId, context.leaseEpoch, record.id)) {
      return { outcome: "lease_revoked" };
    }
    if (snapshot?.snapshot_gen != null) {
      record.snapshotGen = snapshot.snapshot_gen;
    }
    if (!snapshot || (snapshot.outcome && snapshot.outcome !== "done")) return snapshot;
    await this.annotateChallenge(session, record, snapshot, {
      title: snapshot.title ?? "",
      text: snapshot.compact_tree ?? "",
      forceScan: !snapshot.challenge,
    });
    if (!snapshot.unchanged) {
      const blockers = snapshot.blockers ?? [];
      const page = classifyPage({
        ...snapshot, ...documentSignals(record), textSample: snapshot.compact_tree,
        modal: blockers.find(item => item.kind === "dialog"),
        consent: blockers.find(item => item.kind === "consent" || item.kind === "cookie_banner"),
      });
      snapshot.page_kind = page.kind;
      snapshot.needs_human = page.needs_human;
    }
    // A challenge discovered by the follow-up scan was not in the actor budget.
    if (byteLength(snapshot) > maxBytes) {
      snapshot.truncated = true;
      const priority = ["challenge", "page_kind", "needs_human", "snapshot_gen", "truncated"];
      const payload = new Set([
        "hidden_controls", "blockers", "blocked_frames", "tree", "compact_tree",
        "pending_dialogs", "title", "viewport", "url",
        ...Object.keys(snapshot).filter(key => !priority.includes(key)),
      ]);
      for (const key of [...payload, ...priority]) {
        if (!(key in snapshot)) continue;
        delete snapshot[key];
        if (byteLength(snapshot) <= maxBytes) break;
      }
    }
    return snapshot;
  }

  async observePage(session, params = {}) {
    const record = this._tab(session, params.tab_id);
    if (params._allowDuringReturn !== true) this._assertSessionMutable(session, record);
    if (record.state === "handoff") {
      throw agentError("handoff_pending", "Tab is currently handed off to a human", {
        tab_id: record.id, handoff_id: record.handoffId ?? null,
      });
    }
    const actor = this._actorForTab(record);
    if (!actor) throw agentError("actor_unavailable", "The agent actor is not ready for this tab");
    const context = { ...this.actorContext(session, record), snapshotGen: record.snapshotGen ?? 0 };
    const raw = await actor.observePage(params, context);
    if (record.state === "handoff" || !session.tabs.has(record.id) ||
        this.registry.isLeaseCurrent?.(context.jobOwnerId, context.leaseEpoch, record.id) === false ||
        (record.leaseEpoch ?? session.leaseEpoch) !== context.leaseEpoch) {
      return { outcome: "lease_revoked" };
    }
    if (raw?.outcome && raw.outcome !== "done") return raw;
    const pendingDialogs = this.dialogsAndAuth.pendingDialogsForTab(session, record.id);
    const classified = classifyPage({
      ...raw, ...documentSignals(record), pending_dialogs: pendingDialogs,
    });
    const { kind, kinds, needs_human, human_reason, challenge } = classified;
    record.lastChallenge = challenge;
    const errors = new Set(raw.errors ?? []);
    const messages = Array.from(new Set([...errors, ...(raw.messages ?? [])]))
      .filter(text => typeof text === "string" && text)
      .slice(0, 10)
      .map(text => ({ kind: errors.has(text) ? "error" : "notice", text }));
    const rawObs = {
      url: raw.url ?? "", title: raw.title ?? "", ready_state: raw.ready_state ?? "",
      snapshot_gen: context.snapshotGen, kind, kinds, needs_human,
      ...(needs_human && human_reason ? { human_reason } : {}),
      ...(challenge ? { challenge } : {}),
      blockers: raw.blockers ?? [], forms: raw.forms ?? [],
      frames: raw.frames ?? { ok: 1, blocked: raw.blocked_frames ?? [] },
      actions: raw.actions ?? [], messages,
      ...(params.include_images !== false ? { images: raw.images ?? [] } : {}),
      pending_dialogs: pendingDialogs,
    };

    const currentInner = pageIdentity(record).innerWindowId;
    const currentEpoch = numberOrZero(record.leaseEpoch ?? session.leaseEpoch);
    const hashInput = JSON.stringify({
      url: rawObs.url, title: rawObs.title, kind: rawObs.kind,
      needs_human: rawObs.needs_human, human_reason: rawObs.human_reason ?? "",
      actions: rawObs.actions, forms: rawObs.forms, blockers: rawObs.blockers,
      messages: rawObs.messages, pending_dialogs: rawObs.pending_dialogs,
    });
    const hash = fnv1aHex(hashInput);
    const rev = `r${++this._obsRevSeq}-${hash}`;
    const maxBytes = Math.max(256, params.max_bytes ?? 8192);
    const formatted = params.format === "compact" ? compactObservationObject(rawObs) : rawObs;
    const fullObs = budgetObservation({ rev, ...formatted }, maxBytes);

    if (!(record.observationCache instanceof Map)) {
      record.observationCache = new Map();
    }
    const prevEntry = params.since_rev ? record.observationCache.get(String(params.since_rev)) ?? null : null;
    if (byteLength(rawObs) <= OBS_CACHE_MAX_BYTES) {
      record.observationCache.set(rev, {
        rev,
        hash,
        url: rawObs.url,
        innerWindowId: currentInner,
        leaseEpoch: currentEpoch,
        obs: rawObs,
      });
      while (record.observationCache.size > OBS_CACHE_MAX_REVS) {
        const oldest = record.observationCache.keys().next().value;
        record.observationCache.delete(oldest);
      }
    }

    if (params.since_rev) {
      const sameDoc = Boolean(
        prevEntry &&
        prevEntry.url === rawObs.url &&
        prevEntry.innerWindowId === currentInner &&
        prevEntry.leaseEpoch === currentEpoch,
      );
      if (!sameDoc) {
        return budgetObservation({ ...fullObs, full: true, reset: true }, maxBytes);
      }
      if (prevEntry.hash === hash) {
        return {
          rev,
          base_rev: String(params.since_rev),
          unchanged: true,
          snapshot_gen: context.snapshotGen,
        };
      }
      const { added, updated, removed, changedFields } = computeObservationDelta(prevEntry.obs, rawObs);
      const deltaPayload = {
        rev,
        base_rev: String(params.since_rev),
        unchanged: false,
        snapshot_gen: context.snapshotGen,
        ...changedFields,
        ...(added.length ? { added } : {}),
        ...(updated.length ? { updated } : {}),
        ...(removed.length ? { removed } : {}),
      };
      if (byteLength(deltaPayload) <= Math.min(maxBytes, byteLength(fullObs))) {
        return deltaPayload;
      }
      return budgetObservation({ ...fullObs, full: true }, maxBytes);
    }

    return fullObs;
  }

  async attachAfterPayload(session, record, result, { after = "none", after_max_bytes = 2048 } = {}) {
    if (!after || after === "none" || !result || typeof result !== "object") {
      return result;
    }
    if (["lease_revoked", "batch_continue", "dialog_opened", "prompt_blocked"].includes(result.outcome)) {
      return result;
    }
    if (!session || !record || !session.tabs?.has?.(record.id)) {
      return result;
    }
    if (record.state === "handoff" || record.state === "suspended" || record.ownership === "human") {
      return result;
    }
    const budget = Math.max(256, Math.min(16384, Number(after_max_bytes) || 2048));
    try {
      if (after === "observe") {
        result.after = await this.observePage(session, {
          tab_id: record.id,
          max_bytes: budget,
          format: "compact",
          include_images: false,
        });
      } else if (after === "changes") {
        let lastRev = null;
        if (record.observationCache instanceof Map && record.observationCache.size > 0) {
          for (const key of record.observationCache.keys()) {
            lastRev = key;
          }
        }
        if (lastRev) {
          result.after = await this.observePage(session, {
            tab_id: record.id,
            since_rev: lastRev,
            max_bytes: budget,
            format: "compact",
            include_images: false,
          });
        } else if (result.effects && typeof result.effects === "object") {
          result.after = {
            verdict: result.effects.verdict,
            url: result.effects.url,
            title: result.effects.title,
            kind: result.effects.kind,
            needs_human: result.effects.needs_human,
            ...(result.effects.errors?.length ? { errors: result.effects.errors } : {}),
            ...(result.effects.notices?.length ? { notices: result.effects.notices } : {}),
            ...(result.effects.invalid?.length ? { invalid: result.effects.invalid } : {}),
            ...(result.effects.opened?.length ? { opened: result.effects.opened } : {}),
          };
        } else {
          result.after = await this.observePage(session, {
            tab_id: record.id,
            max_bytes: budget,
            format: "compact",
            include_images: false,
          });
        }
      }
    } catch {}
    return result;
  }

  async findElements(session, params) {
    const record = this._tab(session, params.tab_id);
    this._assertSessionMutable(session, record);
    if (record.state === "handoff") {
      throw agentError("handoff_pending", "Tab is currently handed off to a human", {
        tab_id: record.id,
        handoff_id: record.handoffId ?? null,
      });
    }
    const actor = this._actorForTab(record);
    if (!actor) {
      throw agentError("actor_unavailable", "The agent actor is not ready for this tab");
    }
    const found = await actor.findElements(params, {
      ...this.actorContext(session, record),
      snapshotGen: record.snapshotGen,
    });
    return this.annotateChallenge(session, record, found);
  }

  async evaluatePage(session, params) {
    const brand = this.catalog?.getCachedBrand?.(session.brandUuid);
    if (brand?.allowEval !== true) {
      throw agentError(
        "eval_disabled",
        `Profile ${session.brandName} has page.evaluate disabled (set agent.allow_eval=true via management API to enable)`,
      );
    }
    const record = this._tab(session, params.tab_id);
    const actor = this._actorForTab(record);
    if (!actor) {
      throw agentError("actor_unavailable", "The agent actor is not ready for this tab");
    }
    const policyAllowsSensitive = Boolean(this.policyEnforcer?.allowSensitiveReads?.(session));
    const requestedSensitive = params.allow_sensitive_reads !== undefined
      ? Boolean(params.allow_sensitive_reads)
      : params.allowSensitiveReads !== undefined
        ? Boolean(params.allowSensitiveReads)
        : policyAllowsSensitive;
    const allowSensitiveReads = policyAllowsSensitive && requestedSensitive;

    const evalParams = {
      ...params,
      allowSensitiveReads,
      allow_sensitive_reads: allowSensitiveReads,
    };
    const res = await actor.evaluateScript(evalParams, {
      ...this.actorContext(session, record),
      snapshotGen: record.snapshotGen,
    });
    if (res?.outcome === "timeout") {
      throw agentError("eval_timeout", res.detail ?? "JavaScript evaluation timed out");
    }
    return this.annotateChallenge(session, record, res);
  }

  async _withActionEffects(session, record, {
    settle = "auto", settle_ms = undefined, defaultSettleMs = 0, ref = null, deadlineMs = Infinity,
  } = {}, actionFn) {
    const budgetMs = Math.min(5000, settle_ms ?? defaultSettleMs);
    if (settle === "none" || budgetMs <= 0 || deadlineMs <= this._now()) return actionFn();

    const actor = this._actorForTab(record);
    const context = { ...this.actorContext(session, record), snapshotGen: record.snapshotGen ?? 0 };
    const baseline = {
      ...pageIdentity(record),
      navStartSeq: record.navStartSeq ?? 0,
      netGen: record.network?.gen ?? 0,
      netCompletionSeq: record.network?.completionSeq ?? 0,
      eventSeq: session.events?.seq ?? 0,
      downloadsGen: session.downloadsGen ?? 0,
    };
    const baselineChallenge = record.lastChallenge ?? null;
    const leased = () => record.state !== "handoff" &&
      (record.leaseEpoch ?? session.leaseEpoch) === context.leaseEpoch &&
      this.registry.isLeaseCurrent?.(context.jobOwnerId, context.leaseEpoch, record.id) !== false;
    const dialogs = () => this.dialogsAndAuth.pendingDialogsForTab?.(session, record.id) ?? [];
    const inFlight = () => record.network?.countInFlight?.({
      excludeBackground: true, startedAfterGen: baseline.netGen, now: this._now(),
    }) ?? 0;
    const documentInFlight = () => (record.network?.countInFlight?.({
      excludeBackground: true, startedAfterGen: baseline.netGen, types: ["document"], now: this._now(),
    }) ?? 0) > 0;
    let latestDocumentGen = baseline.netGen;
    let redirectUntil = 0;
    let redirectSourceStart = null;
    const awaitingCommit = () => record.navInProgress ||
      (record.navStartSeq > baseline.navStartSeq && record.navStartSeq > (record.navEndSeq ?? 0)) ||
      this._now() < redirectUntil;
    let navigated = false;
    let baseEnd = deadlineMs;
    let navEnd = deadlineMs;
    const currentEnd = () => (navigated || awaitingCommit() || documentInFlight() ? navEnd : baseEnd);
    let activitySeq = 0;
    let wakeResolve = null;
    let idleSince;
    let networkActivity = false;
    let unsubNet;
    const wake = event => {
      if (event?.kind === "navigation_stop" && redirectUntil) {
        // The source's successful stop is part of the handoff. A failure or
        // a subsequent stop terminates it, even without another HTTP channel.
        if (event.failed || record.navStartSeq !== redirectSourceStart) redirectUntil = 0;
        redirectSourceStart = null;
      }
      activitySeq++;
      wakeResolve?.();
    };
    try {
      unsubNet = record.network?.onActivityChange?.(({ kind, gen, type, background } = {}) => {
        if (background || gen <= baseline.netGen) return;
        if (kind === "prune") return wake();
        // A request may both start and finish while an actor query is pending.
        networkActivity = true;
        idleSince = this._now();
        if (type === "document" && gen >= latestDocumentGen) {
          latestDocumentGen = gen;
          redirectUntil = 0;
          if (kind === "redirect") {
            redirectSourceStart = record.navInProgress ? record.navStartSeq : null;
            redirectUntil = idleSince + (record.navInProgress ? NAVIGATION_REDIRECT_HANDOFF_MS : REDIRECT_HANDOFF_MS);
          }
        }
        wake();
      });
      const armed = await this._boundedProbe(() => actor?.armEffects?.({ ref }, context),
        Math.min(EFFECT_PROBE_TIMEOUT_MS, budgetMs, deadlineMs - this._now()));
      if (armed?.outcome === "lease_revoked" || !leased()) return { outcome: "lease_revoked" };
      record.domActivityWaiters?.add?.(wake);
      record.dialogWaiters?.add?.(wake);
      record.activeObservers?.add?.(wake);
      const result = await actionFn();
      if (!result || (result.outcome !== "done" && !result._allowEffectsOnPartial)) return result;

      const start = this._now();
      baseEnd = Math.min(start + budgetMs, deadlineMs);
      navEnd = settle_ms == null && defaultSettleMs > 0
        ? Math.min(start + Math.max(budgetMs, NAV_COMMIT_EXTEND_MS), deadlineMs)
        : baseEnd;
      idleSince = start;
      let dom = {};
      const pushDriven = armed?.push === true;
      let sampledSeq = -1;
      let scanPage;
      let challengeScan;
      const scan = () => {
        // A commit can replace the page after the last poll launched its scan.
        const page = pageIdentity(record);
        if (challengeScan && !pageChanged(scanPage, page)) return challengeScan;
        scanPage = page;
        challengeScan = this.detectPageChallenge(session, record, {
          forceScan: true,
          scanTimeoutMs: dialogs().length ? 0 : Math.min(CHALLENGE_SCAN_TIMEOUT_MS, Math.max(0, currentEnd() - this._now())),
        });
        return challengeScan;
      };
      while (this._now() < currentEnd()) {
        if (!leased()) return { outcome: "lease_revoked" };
        if (dialogs().length) break;
        const seqBeforeProbe = activitySeq;
        const current = pageIdentity(record);
        navigated ||= pageChanged(baseline, current);
        if (!pushDriven || navigated || sampledSeq !== seqBeforeProbe) {
          sampledSeq = seqBeforeProbe;
          const signals = await this._boundedProbe(() => navigated
            ? this._actorForTab(record)?.pageState?.({}, context)
            : actor?.collectEffects?.({ ref }, context),
            Math.min(EFFECT_PROBE_TIMEOUT_MS, Math.max(0, currentEnd() - this._now())));
          if (!leased() || signals?.outcome === "lease_revoked") return { outcome: "lease_revoked" };
          if (activitySeq !== seqBeforeProbe || pageChanged(current, pageIdentity(record))) continue;
          if (navigated) {
            if (["interactive", "complete"].includes(signals?.ready_state)) break;
          } else if (signals?.outcome === "navigated") {
            navigated = true;
            continue;
          } else if (signals) {
            dom = signals;
          }
        }
        if (dialogs().length) break;
        const now = this._now();
        const pending = inFlight();
        if (activitySeq !== seqBeforeProbe) continue;
        if (pending) idleSince = null;
        else idleSince ??= now;

        // A redirect can have no live channels between the POST and the GET.
        const waiting = navigated || pending || awaitingCommit();
        const quietAt = !dom.dom_changed && !networkActivity
          ? start + 100
          : Math.max((dom.lastMutationAt || start) + 100, (idleSince ?? now) + 150);
        if (!waiting && now >= quietAt) {
          await scan();
          if (activitySeq === seqBeforeProbe && !pageChanged(current, pageIdentity(record))) break;
          challengeScan = null;
          continue;
        }
        const loopEnd = currentEnd();
        if (now >= loopEnd) break;
        const remaining = loopEnd - now;
        // Leave room for a final challenge query even on a push-only timeout.
        if (remaining <= EFFECT_POLL_MS) scan();
        const sleepMs = Math.min(
          remaining > EFFECT_POLL_MS ? remaining - EFFECT_POLL_MS : remaining,
          redirectUntil > now ? redirectUntil - now : Infinity,
          pushDriven ? (waiting ? WAIT_DOM_SAFETY_MS : quietAt - now) : EFFECT_POLL_MS,
        );
        if (activitySeq !== seqBeforeProbe) continue;
        await new Promise(resolve => {
          const timer = this._trackTimer(() => {
            wakeResolve = null;
            resolve();
          }, sleepMs);
          wakeResolve = () => {
            this._untrackTimer(timer);
            wakeResolve = null;
            resolve();
          };
        });
      }

      if (!leased()) return { outcome: "lease_revoked" };
      let challenge = await scan();
      if (!leased()) return { outcome: "lease_revoked" };
      const effectsPage = pageIdentity(record);
      navigated ||= pageChanged(baseline, effectsPage);
      if (navigated) {
        dom = {};
        if (!dialogs().length && this._now() < currentEnd()) {
          const navSignals = await this._boundedProbe(
            () => this._actorForTab(record)?.collectNavigationEffects?.({}, context),
            Math.min(EFFECT_PROBE_TIMEOUT_MS, Math.max(0, currentEnd() - this._now())),
          );
          if (!leased() || navSignals?.outcome === "lease_revoked") return { outcome: "lease_revoked" };
          if (navSignals && (!navSignals.outcome || navSignals.outcome === "done")) dom = navSignals;
        }
      }

      // From here through classification, sample the document and network in
      // one turn. Neither the challenge nor DOM data can cross a navigation.
      const after = pageIdentity(record);
      const didNavigate = navigated || pageChanged(baseline, after);
      if (pageChanged(effectsPage, after)) dom = {};
      if (pageChanged(scanPage, after)) {
        if (record.lastChallenge === challenge) record.lastChallenge = null;
        challenge = null;
      }
      if (didNavigate) {
        if (dom.title && (!after.title || after.title === baseline.title)) after.title = dom.title;
        if (dom.url && (!after.url || after.url === "about:blank")) after.url = dom.url;
      }
      const pendingDialogs = dialogs();
      attachDelta(result, baseline, after);
      const net = (record.network?.completedSince?.(baseline.netCompletionSeq, {
        excludeBackground: true, limit: 5,
      }) ?? []).map(({ id, method, path, url, status, type, error }) => ({
        id, method, path: sanitizeNetworkPath(path ?? url), status, type, ...(error ? { error } : {}),
      }));
      const isBenignAuxRequest = item => {
        const reqPath = String(item?.path ?? "");
        const reqType = String(item?.type ?? "").toLowerCase();
        return reqType === "icon" || /(?:^|\/)(?:favicon\.ico|apple-touch-icon[^/]*\.png)$/iu.test(reqPath);
      };
      const pendingRequests = inFlight();
      const newTabs = session.events?.tabDeltaSince?.(baseline.eventSeq)?.newTabs ?? [];
      const downloads = Array.from(session.downloads?.values?.() ?? [])
        .filter(item => item.gen > baseline.downloadsGen && (!item.tab_id || item.tab_id === record.id))
        .map(({ id, filename, state }) => ({ id, filename, state }));
      const errors = dom.errors?.length ? dom.errors : net
        .filter(item => (item.status >= 400 || item.error) && !isBenignAuxRequest(item))
        .map(item => item.error ? `${item.error} ${item.path}` : `HTTP ${item.status} ${item.path}`);
      const urlChanged = baseline.url !== after.url;
      const serverValidationError = didNavigate && Boolean(dom.invalid?.length || dom.errors?.length);
      const navStillPending = !didNavigate && (awaitingCommit() || documentInFlight());
      const unchangedPreActionChallenge = navStillPending && Boolean(
        challenge && baselineChallenge &&
        challenge.type === baselineChallenge.type &&
        challenge.indicator === baselineChallenge.indicator,
      );
      const classified = classifyActionEffects({
        ...dom, errors,
        challenge: unchangedPreActionChallenge ? null : challenge,
        pendingDialogs, newTabs, downloads, pendingRequests,
        navigated: didNavigate,
        pending: navStillPending,
        url_changed: urlChanged,
        server_validation_error: serverValidationError,
      });
      const page = classifyPage({ ...after, ...documentSignals(record), ...dom, challenge });
      const effects = {
        verdict: classified.verdict, next: classified.next,
        url_changed: urlChanged, url: after.url, title: after.title,
        gen: record.snapshotGen ?? 0, kind: page.kind, needs_human: page.needs_human,
        elapsed_ms: this._now() - start,
      };
      for (const [key, items] of Object.entries({
        invalid: dom.invalid, errors: classified.errors, notices: classified.notices,
        net, opened: dom.opened, new_tabs: newTabs, downloads, pending_dialogs: pendingDialogs,
      })) {
        if (items?.length) effects[key] = items;
      }
      if (classified.challenge) result.challenge = effects.challenge = classified.challenge;
      if (dom.dom_churn) effects.dom_churn = dom.dom_churn;
      if (pendingRequests) effects.pending_requests = pendingRequests;
      result.effects = effects;
      return result;
    } finally {
      record.domActivityWaiters?.delete?.(wake);
      record.dialogWaiters?.delete?.(wake);
      record.activeObservers?.delete?.(wake);
      unsubNet?.();
      await this._boundedProbe(() => actor?.disarmEffects?.({ ref }, context),
        dialogs().length ? 0 : Math.min(EFFECT_PROBE_TIMEOUT_MS, Math.max(0, currentEnd() - this._now())));
    }
  }

  async performInput(session, action, params, chooserGrant = null) {
    const record = this._tab(session, params.tab_id);
    const actor = this._actorForTab(record);
    if (!actor) {
      throw agentError("actor_unavailable", "The agent actor is not ready for this tab");
    }
    const before = pageIdentity(record);
    const result = await this._withActionEffects(session, record, {
      settle: chooserGrant ? "none" : params.settle,
      settle_ms: params.settle_ms,
      defaultSettleMs: ["click", "press_key", "select_option"].includes(action) ? 1500 : 0,
      ref: params.ref ?? params.from_ref,
    }, () => this.dialogsAndAuth.raceWithTabSignals(
      session,
      record,
      () => actor.performInput(action, params, {
        chooserGrant,
        inputProfile: session.inputProfile ?? "instant",
        ...this.actorContext(session, record),
        snapshotGen: record.snapshotGen,
      }),
      { allowSuspended: true },
    ));
    if (result?.outcome === "lease_revoked") return result;
    if (result?.effects) {
      return this.attachAfterPayload(session, record, result, params);
    }
    if (result?.outcome === "done") attachDelta(result, before, pageIdentity(record));
    const out = result ?? { outcome: "input_failed", detail: "no actor response" };
    const annotated = await this.annotateChallenge(session, record, out, { forceScan: Boolean(out.delta) });
    return this.attachAfterPayload(session, record, annotated, params);
  }

  async uploadFiles(session, params) {
    const record = this._tab(session, params.tab_id);
    const res = await this._withActionEffects(session, record, {
      settle: params.settle, settle_ms: params.settle_ms, defaultSettleMs: 1500, ref: params.ref,
    }, () => this._uploadFiles(session, params));
    return this.attachAfterPayload(session, record, res, params);
  }

  async _executeBatchFrom(session, record, state) {
    const { params, deadline, results } = state;
    let { stepIndex, failure, completed, dialog, prompt, interrupted } = state;
    for (; stepIndex < params.steps.length; stepIndex++) {
      const { action, ...fields } = params.steps[stepIndex];
      const remaining = deadline - this._now();
      if (remaining <= 0) {
        failure ??= "timeout";
        break;
      }
      if (failure && (fields.if_ok ?? fields.params?.if_ok) === true) {
        results.push({ outcome: "skipped", reason: "prior_step_failed" });
        continue;
      }
      this._assertSessionMutable(session, this._tab(session, params.tab_id), { allowBatchPending: true });
      const args = Object.fromEntries(Object.entries(fields.params ?? fields)
        .filter(([key, value]) => key !== "if_ok" && value != null));
      args.tab_id = params.tab_id;
      args.settle = "none";

      if (action === "fill_secret") {
        const targets = [];
        if (typeof args.ref === "string" && args.ref.trim()) targets.push(args.ref.trim());
        if (Array.isArray(args.refs)) {
          for (const r of args.refs) {
            if (typeof r === "string" && r.trim()) targets.push(r.trim());
          }
        }
        if (!targets.length || !args.slot) {
          const errRes = { outcome: "invalid_params", detail: "fill_secret batch step requires slot and ref(s)" };
          results.push(errRes);
          failure ??= errRes.outcome;
          if (!params.continue_on_error) break;
          continue;
        }
        const inspected = await this.inspectSecretTarget(session, { tab_id: params.tab_id, ref: targets[0] });
        const batchId = `batch-${randomHexToken(8)}`;
        const contState = {
          batchId,
          sessionId: session.id,
          tabId: record.id,
          leaseEpoch: numberOrZero(record.leaseEpoch ?? session.leaseEpoch),
          stepIndex,
          refIndex: 0,
          targets,
          slot: String(args.slot),
          field: String(args.field ?? "password"),
          submit: Boolean(args.submit),
          params,
          deadline,
          results,
          failure,
          completed,
          dialog,
          prompt,
          interrupted,
          expiresAt: Math.min(deadline, this._now() + SECRET_NONCE_TTL_MS),
          cancel: () => {
            if (record.batchContinuation === contState) {
              record.batchContinuation = null;
            }
          },
        };
        record.batchContinuation = contState;
        return {
          outcome: "batch_continue",
          continuation: {
            batch_id: batchId,
            step_index: stepIndex,
            slot: contState.slot,
            origin: inspected.origin,
            input_type: inspected.input_type,
            is_sensitive: inspected.is_sensitive,
            target_nonce: inspected.target_nonce,
          },
        };
      }

      let result;
      if (action === "wait_for") {
        args.timeout_ms = Math.min(remaining, Number(args.timeout_ms) || 10000);
        result = await this.waitFor(session, args);
      } else if (action === "upload_file") {
        result = await this._uploadFiles(session, args);
      } else if (action === "fill_credential") {
        if (!this._credentialService?.fillCredential) {
          throw agentError("profile_passwords_disabled", "Profile credential service is unavailable");
        }
        result = await this._credentialService.fillCredential(session, args);
      } else if (action === "generate_password") {
        if (!this._credentialService?.generatePassword) {
          throw agentError("profile_passwords_disabled", "Profile credential service is unavailable");
        }
        result = await this._credentialService.generatePassword(session, args);
      } else {
        result = await this.performInput(session, action, args);
      }
      results.push(result);
      if (result.outcome === "done" || result.outcome === "matched" || result.outcome === "filled") {
        completed++;
        continue;
      }
      failure ??= result.outcome;
      if (["dialog_opened", "prompt_blocked", "lease_revoked", "human_required"].includes(result.outcome)) {
        interrupted = true;
        dialog = result.dialog;
        prompt = result.prompt;
        break;
      }
      if (!params.continue_on_error) break;
    }

    const outOutcome = failure ?? "done";
    const finalResults = outOutcome === "done" && !params.verbose
      ? results.map(compactBatchStepResult)
      : results;
    return {
      outcome: outOutcome,
      completed,
      completed_steps: completed,
      total_steps: params.steps.length,
      results: finalResults,
      ...(dialog ? { dialog } : {}),
      ...(prompt ? { prompt } : {}),
      ...(interrupted ? { _interrupted: true } : {}),
      ...(failure && completed && !interrupted ? { _allowEffectsOnPartial: true } : {}),
    };
  }

  async _finalizeBatchResponse(session, record, params, deadline, response) {
    if (response?.outcome === "batch_continue") {
      return response;
    }
    const interrupted = Boolean(response._interrupted);
    delete response._interrupted;
    delete response._allowEffectsOnPartial;

    if (params.until && typeof params.until === "object" && !interrupted && response.outcome !== "lease_revoked") {
      const rem = Math.min(Number(params.until.timeout_ms) || 5000, Math.max(0, deadline - this._now()));
      if (rem > 0) {
        const untilCriteria = [];
        if (params.until.url) untilCriteria.push({ url: params.until.url });
        if (params.until.ref) untilCriteria.push({ ref: params.until.ref, state: "visible" });
        if (params.until.download) untilCriteria.push({ download: true });
        if (untilCriteria.length) {
          response.until = await this.waitFor(session, {
            tab_id: params.tab_id,
            any_of: untilCriteria,
            timeout_ms: rem,
          });
        }
      }
    }

    if (params.snapshot_after && !interrupted && response.outcome !== "lease_revoked") {
      if (this._now() >= deadline) {
        if (response.outcome === "done") response.outcome = "timeout";
      } else {
        this._assertSessionMutable(session, this._tab(session, params.tab_id));
        response.snapshot = await this.capturePageSnapshot(session, {
          tab_id: params.tab_id,
          interactive_only: params.interactive_only,
        });
      }
    }
    if (response.outcome === "lease_revoked") return response;
    if (!response.effects) {
      const lastRecord = session.tabs?.get?.(String(params.tab_id)) ?? null;
      await this.annotateChallenge(session, lastRecord, response);
    }
    return this.attachAfterPayload(session, record, response, params);
  }

  async inputBatch(session, params) {
    const record = this._tab(session, params.tab_id);
    const deadline = params.deadline_ms ?? (this._now() + (params.timeout_ms ?? 60000));
    const lastTarget = params.steps.findLast(step => step.ref || step.params?.ref);
    const response = await this._withActionEffects(session, record, {
      settle: params.settle, settle_ms: params.settle_ms, defaultSettleMs: 1500,
      ref: lastTarget?.ref ?? lastTarget?.params?.ref, deadlineMs: deadline,
    }, () => this._executeBatchFrom(session, record, {
      params,
      deadline,
      stepIndex: 0,
      results: [],
      failure: undefined,
      completed: 0,
      dialog: undefined,
      prompt: undefined,
      interrupted: false,
    }));
    return this._finalizeBatchResponse(session, record, params, deadline, response);
  }

  async inputBatchContinue(session, params) {
    const record = this._tab(session, params.tab_id);
    const cont = record.batchContinuation;
    if (params.cancel) {
      if (cont && (!params.batch_id || cont.batchId === params.batch_id)) {
        record.batchContinuation = null;
      }
      return { outcome: "cancelled" };
    }
    if (!cont || cont.batchId !== String(params.batch_id ?? "")) {
      throw agentError("secret_target_invalid", "Missing or expired batch continuation");
    }
    if (cont.sessionId !== session.id || cont.tabId !== record.id ||
        cont.leaseEpoch !== numberOrZero(record.leaseEpoch ?? session.leaseEpoch) ||
        cont.stepIndex !== Number(params.step_index) ||
        cont.slot !== String(params.slot ?? "") ||
        cont.expiresAt <= this._now()) {
      record.batchContinuation = null;
      throw agentError("secret_target_invalid", "Batch continuation binding mismatch or expired");
    }
    const targetRef = cont.targets[cont.refIndex];
    const isLastRef = cont.refIndex === cont.targets.length - 1;
    // Clear continuation while executing; re-set if another ref in targets remains.
    record.batchContinuation = null;
    const fillRes = await this.fillSecret(session, {
      tab_id: params.tab_id,
      ref: targetRef,
      field: cont.field,
      submit: cont.submit && isLastRef,
      target_nonce: params.target_nonce,
      expected_origin: params.expected_origin,
      secret_value: params.secret_value,
    });
    if (!isLastRef) {
      const nextRefIndex = cont.refIndex + 1;
      const inspected = await this.inspectSecretTarget(session, {
        tab_id: params.tab_id,
        ref: cont.targets[nextRefIndex],
      });
      cont.refIndex = nextRefIndex;
      cont.expiresAt = Math.min(cont.deadline, this._now() + SECRET_NONCE_TTL_MS);
      record.batchContinuation = cont;
      return {
        outcome: "batch_continue",
        continuation: {
          batch_id: cont.batchId,
          step_index: cont.stepIndex,
          slot: cont.slot,
          origin: inspected.origin,
          input_type: inspected.input_type,
          is_sensitive: inspected.is_sensitive,
          target_nonce: inspected.target_nonce,
        },
      };
    }

    cont.results.push({
      outcome: fillRes.outcome,
      ...(cont.targets.length > 1 ? { filled: cont.targets.length } : {}),
    });
    cont.completed += 1;
    const lastTarget = cont.params.steps.findLast(step => step.ref || step.params?.ref);
    const response = await this._withActionEffects(session, record, {
      settle: cont.params.settle, settle_ms: cont.params.settle_ms, defaultSettleMs: 1500,
      ref: lastTarget?.ref ?? lastTarget?.params?.ref, deadlineMs: cont.deadline,
    }, () => this._executeBatchFrom(session, record, {
      ...cont,
      stepIndex: cont.stepIndex + 1,
    }));
    return this._finalizeBatchResponse(session, record, cont.params, cont.deadline, response);
  }

  _pruneExpiredSecretNonces(now = this._now()) {
    for (const [nonce, entry] of this._secretNonces.entries()) {
      if (entry.expiresAt <= now) {
        this._secretNonces.delete(nonce);
      }
    }
    while (this._secretNonces.size > MAX_SECRET_NONCES) {
      const oldestKey = this._secretNonces.keys().next().value;
      if (!oldestKey) {
        break;
      }
      this._secretNonces.delete(oldestKey);
    }
  }

  clearSecretNoncesForSession(sessionId) {
    for (const [nonce, entry] of this._secretNonces.entries()) {
      if (entry.sessionId === sessionId) {
        this._secretNonces.delete(nonce);
      }
    }
  }

  async inspectSecretTarget(session, params) {
    const record = this._tab(session, params.tab_id);
    const context = this.actorContext(session, record);
    const actor = this._actorForTab(record);
    if (!actor) {
      throw agentError("actor_unavailable", "The agent actor is not ready for this tab");
    }
    const res = await actor.inspectSecretTarget(
      { ref: params.ref },
      { ...context, snapshotGen: record.snapshotGen },
    );
    if (!session.tabs.has(record.id) || !this.registry.isLeaseCurrent(session.jobOwnerId, context.leaseEpoch, record.id)) {
      throw agentError("lease_revoked", "Tab lease changed during secret target inspection");
    }
    if (!res || res.outcome !== "ready") {
      const code = res?.outcome === "stale_ref" ? "stale_ref" : "secret_target_invalid";
      throw agentError(code, res?.detail ?? `Target ref ${params.ref} is not valid for secret injection`);
    }
    this._pruneExpiredSecretNonces();
    const nonce = randomHexToken(16);
    this._secretNonces.set(nonce, {
      sessionId: session.id,
      tabId: record.id,
      ref: String(params.ref),
      origin: String(res.origin),
      innerWindowId: numberOrZero(res.inner_window_id),
      isSensitive: Boolean(res.is_sensitive),
      inputType: String(res.input_type ?? ""),
      leaseEpoch: context.leaseEpoch,
      expiresAt: this._now() + SECRET_NONCE_TTL_MS,
    });
    return {
      origin: res.origin,
      url: res.url,
      input_type: res.input_type,
      is_sensitive: Boolean(res.is_sensitive),
      target_nonce: nonce,
    };
  }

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
    if (!grant || grant.expiresAt <= this._now()) {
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
      { ...this.actorContext(session, record), snapshotGen: record.snapshotGen },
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
  }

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
  } = {}) {
    const startTime = this._now();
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
    const expectsIdle = criteria.some(c => c && c.network_idle_ms != null);
    const hasDomCriteria = criteria.some(c => c && (
      c.selector != null || c.text != null || c.ref != null || c.value != null ||
      c.state != null || c.load != null
    ));
    const hasValueCriteria = criteria.some(c => c && c.value != null);

    if (!expectsDialog) {
      const existingDialogs = this.dialogsAndAuth.pendingDialogsForTab(session, initialRecord.id);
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

    initialRecord.activeObservers?.add?.(cancelObserver);
    initialRecord.dialogWaiters?.add?.(onDialog);
    initialRecord.promptBlockedWaiters?.add?.(onPromptBlocked);
    initialRecord.domActivityWaiters?.add?.(wakeNow);
    const unsubNet = initialRecord.network ? initialRecord.network.onActivityChange(wakeNow) : () => {};
    const unsubEvents = session.events ? session.events.addListener(wakeNow) : () => {};

    const watchId = hasDomCriteria ? `w-${randomHexToken(6)}` : null;
    let waitWatchArmed = false;
    let armedActor = null;
    if (hasDomCriteria) {
      try {
        const initActor = this._actorForTab(initialRecord);
        if (typeof initActor?.armWaitWatch === "function") {
          const armed = await initActor.armWaitWatch({ watchId }, this.actorContext(session, initialRecord));
          if (armed?.armed === true) {
            waitWatchArmed = true;
            armedActor = initActor;
          }
        }
      } catch {}
    }

    let lastState = null;
    let nextIdleAt;
    const evaluateCriterion = async (criterion, record, actor, pageStateCache) => {
      const currentUrl = record.browser?.currentURI?.spec ?? pageStateCache?.url ?? "";
      const currentTitle = record.browser?.contentTitle ?? pageStateCache?.title ?? "";

      if (criterion.dialog === true) {
        const pending = this.dialogsAndAuth.pendingDialogsForTab(session, record.id);
        if (pending.length) {
          return { matched: true, dialog: pending[0], url: currentUrl, title: currentTitle };
        }
        return { matched: false };
      }

      if (criterion.new_tab === true) {
        const delta = session.events?.tabDeltaSince?.(seqStart);
        const candidates = delta?.newTabs ?? [];
        const matchedTab =
          candidates.find(t => t?.opener_tab_id === record.id) ??
          candidates.find(t => !t?.opener_tab_id);
        if (matchedTab) {
          return { matched: true, new_tab: matchedTab, url: currentUrl, title: currentTitle };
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
        const now = this._now();
        record.network?.pruneStaleInFlight?.(now);
        if (record.network?.inFlightCount === 0) {
          // A delayed timer can still observe an idle window completed by the deadline.
          const remaining = requiredMs - record.network.idleDurationMs(Math.min(now, deadline));
          if (remaining <= 0) {
            return { matched: true, url: currentUrl, title: currentTitle };
          }
          nextIdleAt = Math.min(nextIdleAt, now + remaining);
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
          ...this.actorContext(session, record),
          snapshotGen: record.snapshotGen,
        });
        if (res?.outcome === "lease_revoked") {
          throw agentError("lease_revoked", res.detail ?? "Document is outside this lease");
        }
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

      let stateSnap = pageStateCache;
      if (!stateSnap || (criterion.ref && stateSnap._ref !== criterion.ref)) {
        stateSnap = actor?.pageState
          ? await actor.pageState({ ref: criterion.ref ?? null }, {
              ...this.actorContext(session, record),
              snapshotGen: record.snapshotGen,
            })
          : null;
        if (stateSnap) {
          stateSnap._ref = criterion.ref ?? null;
        }
      }
      if (stateSnap?.outcome === "lease_revoked") {
        throw agentError("lease_revoked", stateSnap.detail ?? "Document is outside this lease");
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
          ...this.actorContext(session, record),
          snapshotGen: record.snapshotGen,
        });
        if (res?.outcome === "lease_revoked") {
          throw agentError("lease_revoked", res.detail ?? "Document is outside this lease");
        }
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
      while (true) {
        const pastDeadline = this._now() > deadline;
        if (pastDeadline && !expectsIdle) {
          break;
        }
        nextIdleAt = Infinity;
        if (abortedReason) {
          throw agentError("lease_revoked", `Wait cancelled: ${abortedReason}`);
        }
        if (interruptedDialog) {
          return {
            outcome: "dialog_opened",
            dialog: interruptedDialog,
            url: initialRecord.browser?.currentURI?.spec ?? lastState?.url ?? "",
            title: initialRecord.browser?.contentTitle ?? lastState?.title ?? "",
            elapsed_ms: this._now() - startTime,
          };
        }
        if (interruptedPrompt) {
          return {
            outcome: "prompt_blocked",
            prompt: interruptedPrompt,
            url: initialRecord.browser?.currentURI?.spec ?? lastState?.url ?? "",
            title: initialRecord.browser?.contentTitle ?? lastState?.title ?? "",
            elapsed_ms: this._now() - startTime,
          };
        }
        const record = this._tab(session, tab_id);
        this._assertSessionMutable(session, record);
        const actor = this._actorForTab(record);
        let sharedPageState = null;

        for (let idx = 0; idx < criteria.length; idx++) {
          const criterion = criteria[idx];
          if (!criterion || typeof criterion !== "object" || (pastDeadline && criterion.network_idle_ms == null)) {
            continue;
          }
          const needsDefaultState = !criterion.ref && !criterion.selector &&
            criterion.dialog !== true && criterion.new_tab !== true &&
            criterion.download !== true && criterion.network_idle_ms == null;
          if (needsDefaultState && !sharedPageState && actor?.pageState) {
            sharedPageState = await actor.pageState({ ref: null }, {
              ...this.actorContext(session, record),
              snapshotGen: record.snapshotGen,
            });
            if (sharedPageState?.outcome === "lease_revoked") {
              throw agentError("lease_revoked", sharedPageState.detail ?? "Document is outside this lease");
            }
            if (sharedPageState) {
              lastState = sharedPageState;
            }
          }
          if (abortedReason) {
            throw agentError("lease_revoked", `Wait cancelled: ${abortedReason}`);
          }
          const check = await evaluateCriterion(criterion, record, actor, sharedPageState);
          if (check.matched) {
            const elapsed_ms = this._now() - startTime;
            const out = {
              outcome: isModernWait ? "matched" : "done",
              matched_index: idx,
              ...(check.ref != null ? { ref: check.ref } : {}),
              ...(check.dialog ? { dialog: check.dialog } : {}),
              ...(check.new_tab ? { tab: check.new_tab, new_tab: check.new_tab } : {}),
              ...(check.download ? { download: check.download } : {}),
              url: check.url ?? record.browser?.currentURI?.spec ?? lastState?.url ?? "",
              title: check.title ?? record.browser?.contentTitle ?? lastState?.title ?? "",
              ready_state: check.ready_state ?? lastState?.ready_state ?? "",
              elapsed_ms,
            };
            return await this.annotateChallenge(session, record, out, {
              title: out.title,
              text: lastState?.text ?? "",
              forceScan: true,
            });
          }
        }

        const now = this._now();
        if (now >= deadline) {
          if (expectsIdle && !pastDeadline && nextIdleAt <= deadline) {
            continue;
          }
          break;
        }
        const pollCap = !hasDomCriteria
          ? (deadline - now)
          : (waitWatchArmed ? (hasValueCriteria ? WAIT_DOM_SAFETY_MS : (deadline - now)) : WAIT_POLL_MS);
        const sleepMs = Math.max(1, Math.min(pollCap, deadline - now, nextIdleAt - now));
        await new Promise(resolve => {
          const timer = this._trackTimer(() => {
            wakeSleep = null;
            resolve();
          }, sleepMs);
          wakeSleep = () => {
            this._untrackTimer(timer);
            wakeSleep = null;
            resolve();
          };
        });
      }
      const timedOut = {
        outcome: "timeout",
        url: initialRecord.browser?.currentURI?.spec ?? lastState?.url ?? "",
        title: initialRecord.browser?.contentTitle ?? lastState?.title ?? "",
        ready_state: lastState?.ready_state ?? "",
        elapsed_ms: this._now() - startTime,
      };
      return await this.annotateChallenge(session, initialRecord, timedOut, {
        title: timedOut.title,
        text: lastState?.text ?? "",
        forceScan: true,
      });
    } finally {
      if (waitWatchArmed && armedActor?.disarmWaitWatch) {
        armedActor.disarmWaitWatch({ watchId }).catch(() => {});
      }
      initialRecord.activeObservers?.delete?.(cancelObserver);
      initialRecord.dialogWaiters?.delete?.(onDialog);
      initialRecord.promptBlockedWaiters?.delete?.(onPromptBlocked);
      initialRecord.domActivityWaiters?.delete?.(wakeNow);
      unsubNet();
      unsubEvents();
    }
  }

  shutdown() {
    this._secretNonces.clear();
    for (const timer of Array.from(this._activeTimers)) {
      this._untrackTimer(timer);
    }
    for (const record of this.registry.tabsById.values()) {
      if (record.beforeUnloadOverrideTimer != null) {
        this._clearTimer(record.beforeUnloadOverrideTimer);
        record.beforeUnloadOverrideTimer = null;
      }
    }
  }
}
