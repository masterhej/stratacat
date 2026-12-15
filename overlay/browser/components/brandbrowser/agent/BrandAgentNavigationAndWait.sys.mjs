import { setTimeout, clearTimeout } from "resource://gre/modules/Timer.sys.mjs";
import {
  agentError,
  numberOrZero,
  randomHexToken,
  rememberBlockedPromptUrl,
} from "resource:///modules/brandbrowser/agent/BrandAgentCommon.sys.mjs";
import { BrandAgentRegistry } from "resource:///modules/brandbrowser/agent/BrandAgentRegistry.sys.mjs";
import { BrandAgentPolicyEnforcer } from "resource:///modules/brandbrowser/agent/BrandAgentPolicyEnforcer.sys.mjs";
import { BrandAgentTabController } from "resource:///modules/brandbrowser/agent/BrandAgentTabController.sys.mjs";
import { BrandAgentDialogsAndAuth } from "resource:///modules/brandbrowser/agent/BrandAgentDialogsAndAuth.sys.mjs";
import { BrandCatalog } from "resource:///modules/brandbrowser/BrandCatalog.sys.mjs";
import {
  detectChallengeFromSignals,
} from "resource:///modules/brandbrowser/core/BrandAgentChallenges.mjs";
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
const CHALLENGE_SCAN_TIMEOUT_MS = 250;
const SECRET_NONCE_TTL_MS = 5000;
const MAX_SECRET_NONCES = 64;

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
    this._now = now;
    this._setTimer = setTimer;
    this._clearTimer = clearTimer;
    this._secretNonces = new Map();
    this._activeTimers = new Set();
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
  } = {}) {
    if (!session || !record) {
      return null;
    }
    let detected = null;
    const actor = this._actorForTab(record);
    if (forceScan && actor && typeof actor.detectChallenge === "function") {
      let scanTimer = null;
      try {
        const res = await Promise.race([
          actor.detectChallenge(this.actorContext(session, record)),
          new Promise(resolve => {
            scanTimer = this._trackTimer(() => resolve(null), CHALLENGE_SCAN_TIMEOUT_MS);
          }),
        ]);
        if (res?.challenge) {
          detected = res.challenge;
        }
      } catch {} finally {
        this._untrackTimer(scanTimer);
      }
    }
    if (!detected) {
      const effectiveTitle = String(title || record.browser?.contentTitle || record.tab?.label || "");
      const effectiveText = String(text || "");
      const hasWebAuthn = Boolean(webauthnBlocked || record.lastChallenge?.indicator === "webauthn_prompt");
      if (effectiveTitle || effectiveText || hasWebAuthn) {
        detected = detectChallengeFromSignals({
          title: effectiveTitle,
          textSample: effectiveText,
          webauthnBlocked: hasWebAuthn,
        });
      }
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
      return await this.annotateChallenge(session, record, result, { forceScan: true });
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
    const snapshot = await actor.captureSnapshot({
      ...params,
      ...context,
      pending_dialogs: this.dialogsAndAuth.pendingDialogsForTab(session, record.id),
    });
    if (!session.tabs.has(record.id) || !this.registry.isLeaseCurrent(session.jobOwnerId, context.leaseEpoch, record.id)) {
      return { outcome: "lease_revoked" };
    }
    if (snapshot?.snapshot_gen != null) {
      record.snapshotGen = snapshot.snapshot_gen;
    }
    return this.annotateChallenge(session, record, snapshot, {
      title: snapshot?.title ?? "",
      text: snapshot?.compact_tree ?? "",
      forceScan: !snapshot?.challenge,
    });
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
    const result = await this.dialogsAndAuth.raceWithTabSignals(
      session,
      record,
      () => actor.performInput(action, params, {
        chooserGrant,
        ...this.actorContext(session, record),
        snapshotGen: record.snapshotGen,
      }),
      { allowSuspended: true },
    );
    if (result?.outcome === "done") {
      const after = {
        url: record.browser?.currentURI?.spec ?? "",
        title: record.browser?.contentTitle ?? "",
      };
      if (before.url !== after.url || before.title !== after.title) {
        result.delta = {
          url_before: before.url,
          url_after: after.url,
          title_before: before.title,
          title_after: after.title,
        };
      }
    }
    const out = result ?? { outcome: "input_failed", detail: "no actor response" };
    return this.annotateChallenge(session, record, out, { forceScan: Boolean(out?.delta) });
  }

  async inputBatch(session, params) {
    const results = [];
    const deadline = params.deadline_ms ?? (this._now() + (params.timeout_ms ?? 60000));
    let failure;
    let openedDialog = null;
    let blockedPrompt = null;
    for (const { action, ...fields } of params.steps) {
      const remaining = deadline - this._now();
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
      total_steps: params.steps.length,
      results,
      ...(openedDialog ? { dialog: openedDialog } : {}),
      ...(blockedPrompt ? { prompt: blockedPrompt } : {}),
    };
    if (params.snapshot_after && !openedDialog && !blockedPrompt) {
      if (this._now() >= deadline) {
        response.outcome = failure ?? "timeout";
        return response;
      }
      const snapRecord = this._tab(session, params.tab_id);
      this._assertSessionMutable(session, snapRecord);
      response.snapshot = await this.capturePageSnapshot(session, {
        tab_id: params.tab_id,
        interactive_only: params.interactive_only,
      });
    }
    const lastRecord = session.tabs?.get?.(String(params.tab_id)) ?? null;
    return this.annotateChallenge(session, lastRecord, response);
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
    const unsubNet = initialRecord.network ? initialRecord.network.onActivityChange(wakeNow) : () => {};
    const unsubEvents = session.events ? session.events.addListener(wakeNow) : () => {};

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
        const sleepMs = Math.max(1, Math.min(WAIT_POLL_MS, deadline - now, nextIdleAt - now));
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
      initialRecord.activeObservers?.delete?.(cancelObserver);
      initialRecord.dialogWaiters?.delete?.(onDialog);
      initialRecord.promptBlockedWaiters?.delete?.(onPromptBlocked);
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
