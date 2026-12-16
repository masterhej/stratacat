import { setTimeout, clearTimeout } from "resource://gre/modules/Timer.sys.mjs";
import {
  agentError,
  numberOrZero,
  tabWindow,
} from "resource:///modules/brandbrowser/agent/BrandAgentCommon.sys.mjs";
import {
  AGENT_HANDOFF_ATTR,
} from "resource:///modules/brandbrowser/core/BrandAgentLifecycle.mjs";

const lazy = {};
if (typeof ChromeUtils !== "undefined" && typeof ChromeUtils.defineESModuleGetters === "function") {
  ChromeUtils.defineESModuleGetters(lazy, {
    BrandWindowController: "resource:///modules/brandbrowser/BrandWindowController.sys.mjs",
  });
}

const DEFAULT_DRAIN_TIMEOUT_MS = 4500;
const DEFAULT_AUTH_PHASE_TTL_MS = 15000;
const AUTH_BLOCKED_READ_KINDS = new Set([
  "pixels",
  "script",
  "console",
  "network",
  "network_body",
]);

function makeAbortController() {
  if (typeof AbortController === "function") {
    return new AbortController();
  }
  const listeners = new Set();
  const signal = {
    aborted: false,
    reason: undefined,
    addEventListener(_type, fn) { if (typeof fn === "function") listeners.add(fn); },
    removeEventListener(_type, fn) { listeners.delete(fn); },
  };
  return {
    signal,
    abort(reason = "aborted") {
      if (signal.aborted) return;
      signal.aborted = true;
      signal.reason = reason;
      for (const fn of Array.from(listeners)) {
        try { fn(); } catch {}
      }
      listeners.clear();
    },
  };
}

/**
 * Authoritative tab lease and capability revocation controller (v1.4).
 * Owns every ownership transition, synchronous lease revocation, diagnostic
 * read gating, capture-epoch fencing, and protected auth-phase enforcement.
 */
export class BrandAgentLeaseController {
  constructor({
    registry = null,
    policyEnforcer = null,
    tabController = null,
    networkObserver = null,
    fileBroker = null,
    resolveDialog = null,
    clearSecretNonces = null,
    cancelSessionWork = null,
    persistSessionRegistry = null,
    notifyStatus = null,
    now = () => Date.now(),
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = id => clearTimeout(id),
  } = {}) {
    this.registry = registry;
    this.policyEnforcer = policyEnforcer;
    this.tabController = tabController;
    this.networkObserver = networkObserver;
    this.fileBroker = fileBroker;
    this._resolveDialog = typeof resolveDialog === "function" ? resolveDialog : null;
    this._clearSecretNonces = typeof clearSecretNonces === "function" ? clearSecretNonces : () => {};
    this._cancelSessionWork = typeof cancelSessionWork === "function" ? cancelSessionWork : () => {};
    this._persistSessionRegistry = typeof persistSessionRegistry === "function"
      ? persistSessionRegistry
      : () => Promise.resolve();
    this._notifyStatus = typeof notifyStatus === "function" ? notifyStatus : () => {};
    this._now = now;
    this._setTimer = setTimer;
    this._clearTimer = clearTimer;
    this._drainTimers = new Set();
    this._authTimers = new Map();
  }

  initTabLeaseFields(record, { provenance = null } = {}) {
    if (!record) return record;
    record.ownership = record.ownership ?? "agent";
    record.phase = record.phase ?? (record.state === "handoff" ? "handoff" : "active");
    record.provenance = provenance ?? record.provenance ?? (record.sharedByUser ? "human_shared" : "agent_ephemeral");
    record.captureEpoch = numberOrZero(record.captureEpoch) || 1;
    record.authPhase = record.authPhase ?? null;
    record.abortController = record.abortController ?? makeAbortController();
    record.observationCache = record.observationCache ?? null;
    record.pausedFromAgent = Boolean(record.pausedFromAgent);
    return record;
  }

  isTabAgentOwned(record) {
    if (!record) return false;
    const state = record.state ?? "active";
    const phase = record.phase ?? state;
    return (
      (record.ownership ?? "agent") === "agent" &&
      state === "active" &&
      phase !== "handoff" &&
      phase !== "suspended" &&
      phase !== "revoking" &&
      phase !== "yielded"
    );
  }

  isCaptureAllowedForTab(session, record) {
    if (!session || !record) return false;
    if (this.registry?.isTerminalSession?.(session)) return false;
    if (session.paused || session.status === "paused") return false;
    if (!this.isTabAgentOwned(record)) return false;
    if (record.authPhase) return false;
    return true;
  }

  assertReadable(session, record, kind = "dom") {
    if (!session || this.registry?.isTerminalSession?.(session)) {
      throw agentError("session_not_found", "Agent session is no longer active");
    }
    if (session.paused || session.status === "paused") {
      throw agentError("session_paused", "Agent session is paused");
    }
    if (!record) {
      throw agentError("tab_not_found", "Unknown agent tab");
    }
    const phase = record.phase ?? record.state ?? "active";
    if (record.state === "handoff" || phase === "handoff") {
      throw agentError("read_blocked_handoff", "Agent reads are blocked while tab is handed off to a human", {
        tab_id: record.id,
        handoff_id: record.handoffId ?? null,
      });
    }
    if (phase === "yielded") {
      throw agentError("tab_yielded", "Tab yielded to human interaction; wait for return or resume", {
        tab_id: record.id,
      });
    }
    if (record.state === "suspended" || phase === "suspended" || phase === "revoking" || record.ownership === "human") {
      throw agentError("human_owned", "Tab is currently controlled by the human operator", {
        tab_id: record.id,
      });
    }
    if (record.authPhase && AUTH_BLOCKED_READ_KINDS.has(kind)) {
      throw agentError("auth_phase_active", "Diagnostic reads are blocked during protected credential entry", {
        tab_id: record.id,
        kind,
      });
    }
  }

  assertMutable(session, record) {
    this.assertReadable(session, record, "dom");
    if (record.phase === "revoking") {
      throw agentError("lease_revoked", "Tab lease is being revoked", { tab_id: record.id });
    }
  }

  captureGuard(session, record) {
    return Object.freeze({
      sessionId: session?.id ?? "",
      jobOwnerId: numberOrZero(session?.jobOwnerId),
      tabId: record?.id ?? "",
      leaseEpoch: numberOrZero(record?.leaseEpoch ?? session?.leaseEpoch),
      captureEpoch: numberOrZero(record?.captureEpoch),
      policyRevision: numberOrZero(session?.policyRevision),
      topBrowsingContextId: numberOrZero(record?.browser?.browsingContext?.id),
      innerWindowId: numberOrZero(record?.browser?.browsingContext?.currentWindowGlobal?.innerWindowId),
    });
  }

  isGuardValid(session, record, guard, { checkDocument = false } = {}) {
    if (!session || !record || !guard) return false;
    if (this.registry?.isTerminalSession?.(session)) return false;
    if (session.paused || session.status === "paused") return false;
    if (!this.isTabAgentOwned(record)) return false;
    if (numberOrZero(record.leaseEpoch ?? session.leaseEpoch) !== guard.leaseEpoch) return false;
    if (numberOrZero(session.policyRevision) !== guard.policyRevision) return false;
    if (!this.registry?.isLeaseCurrent?.(guard.jobOwnerId, guard.leaseEpoch, record.id)) return false;
    if (checkDocument) {
      const currentInner = numberOrZero(record.browser?.browsingContext?.currentWindowGlobal?.innerWindowId);
      if (guard.innerWindowId && currentInner && currentInner !== guard.innerWindowId) return false;
    }
    return true;
  }

  enterAuthPhase(record, { origin = "", ttlMs = DEFAULT_AUTH_PHASE_TTL_MS } = {}) {
    if (!record) return null;
    this.endAuthPhase(record, { bumpCaptureEpoch: false });
    const now = this._now();
    const boundedTtl = Math.max(1000, Math.min(30000, Number(ttlMs) || DEFAULT_AUTH_PHASE_TTL_MS));
    record.captureEpoch = numberOrZero(record.captureEpoch) + 1;
    record.authPhase = {
      origin: String(origin || ""),
      startedAt: now,
      expiresAt: now + boundedTtl,
    };
    record.phase = "auth";
    this.networkObserver?.suspendTabCapture?.(record);
    const timer = this._setTimer(() => {
      this._authTimers.delete(record.id);
      if (record.authPhase && record.authPhase.startedAt === now) {
        this.endAuthPhase(record);
      }
    }, boundedTtl);
    this._authTimers.set(record.id, timer);
    return record.authPhase;
  }

  endAuthPhase(record, { bumpCaptureEpoch = true } = {}) {
    if (!record) return;
    const existingTimer = this._authTimers.get(record.id);
    if (existingTimer != null) {
      this._clearTimer(existingTimer);
      this._authTimers.delete(record.id);
    }
    const wasAuth = Boolean(record.authPhase);
    record.authPhase = null;
    if (record.phase === "auth") {
      record.phase = record.state === "active" ? "active" : (record.state || "suspended");
    }
    if (wasAuth && bumpCaptureEpoch) {
      record.captureEpoch = numberOrZero(record.captureEpoch) + 1;
    }
  }

  async _drainBounded(promise, timeoutMs = DEFAULT_DRAIN_TIMEOUT_MS) {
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

  /**
   * Single atomic revocation primitive.
   * Executes ALL authority invalidation synchronously in one JS turn (0 awaits),
   * then returns a promise for bounded async cleanup (child abort, input release,
   * override restoration, persistence).
   */
  revoke(session, {
    tabs = "all",
    cause = "revoked",
    destination = { ownership: "human", phase: "suspended", state: "suspended" },
    skipQueueDrain = false,
    releaseInput = true,
    clearOverrides = true,
    recordPauseOrigin = false,
  } = {}) {
    if (!session) return { epochs: [], cleanup: Promise.resolve() };
    const targets = tabs === "all"
      ? Array.from(session.tabs?.values?.() ?? [])
      : (Array.isArray(tabs) ? tabs : [tabs]).filter(Boolean);

    const revoked = [];
    // === SYNCHRONOUS PREFIX (NO AWAITS) ===
    for (const record of targets) {
      this.initTabLeaseFields(record);
      const wasAgentOwned = this.isTabAgentOwned(record);
      if (recordPauseOrigin) {
        record.pausedFromAgent = Boolean(record.pausedFromAgent || wasAgentOwned);
      }
      const oldEpoch = numberOrZero(record.leaseEpoch ?? session.leaseEpoch);
      const newEpoch = this.registry?.bumpLeaseEpoch?.(session, record) ?? (oldEpoch + 1);

      record.phase = "revoking";
      record.captureEpoch = numberOrZero(record.captureEpoch) + 1;
      this.endAuthPhase(record, { bumpCaptureEpoch: false });
      record.observationCache = null;

      try { record.abortController?.abort?.(cause); } catch {}
      record.abortController = makeAbortController();

      // Cancel any pending resumable batch continuation cleanly.
      if (record.batchContinuation) {
        try { record.batchContinuation.cancel?.(cause); } catch {}
        record.batchContinuation = null;
      }

      // Immediately clear native Gecko ownership so content actors see revocation synchronously.
      try {
        if (record.browser?.browsingContext) {
          record.browser.browsingContext.agentJobOwnerId = 0;
        }
        if (record.browser) {
          record.browser._brandAgentJobOwnerId = 0;
        }
      } catch {}

      try { record.cancelFetch?.(); } catch {}
      try { this.tabController?.cancelTabObservers?.(record, cause); } catch {}
      try { this.fileBroker?.cancelChooserGrants?.(session.jobOwnerId, oldEpoch); } catch {}
      try { this._clearSecretNonces(session.id, record.id); } catch {}
      try { this.networkObserver?.suspendTabCapture?.(record); } catch {}

      // Deny pending dialogs for this tab synchronously.
      for (const dialog of Array.from(session.pendingDialogs?.values?.() ?? [])) {
        if (dialog.tabId === record.id) {
          if (this._resolveDialog) {
            try { this._resolveDialog(dialog, { accept: false, promptText: "" }); } catch {}
          } else {
            this.tabController?.cancelDialogsForTab?.(session, record);
          }
        }
      }

      const destState = destination.state ?? destination.phase ?? "suspended";
      const destPhase = destination.phase ?? destState;
      const destOwner = destination.ownership ?? (destState === "pool" ? "pool" : "human");
      record.ownership = destOwner;
      record.state = destState;
      record.phase = destPhase;

      if (destState === "handoff" || destState === "suspended") {
        record.tab?.setAttribute?.(AGENT_HANDOFF_ATTR, "1");
      } else {
        record.tab?.removeAttribute?.(AGENT_HANDOFF_ATTR);
      }

      // Fire-and-forget abort notification to child actor (non-blocking).
      try {
        const actor = this.tabController?._actorForTab?.(record);
        actor?.sendAsyncMessage?.("BrandAgent:Abort", {
          jobOwnerId: session.jobOwnerId,
          leaseEpoch: newEpoch,
          cause,
          onlyAgentHeld: true,
        });
      } catch {}

      revoked.push({ record, oldEpoch, newEpoch });
    }

    if (tabs === "all") {
      try { this.fileBroker?.cancelChooserGrants?.(session.jobOwnerId); } catch {}
      try { this._clearSecretNonces(session.id); } catch {}
    }
    try { this.policyEnforcer?.publishContentPolicies?.(); } catch {}

    // === ASYNCHRONOUS CLEANUP TAIL ===
    const cleanup = (async () => {
      for (const { record, newEpoch } of revoked) {
        if (!skipQueueDrain && record.actionQueue?.drain) {
          await this._drainBounded(Promise.allSettled([record.actionQueue.drain()]));
        }
        // Re-check epoch before mutating browser state so a subsequent restoreLease is never clobbered.
        if (numberOrZero(record.leaseEpoch) !== newEpoch) {
          continue;
        }
        if (releaseInput && this.tabController?.releaseTabInput) {
          await this.tabController.releaseTabInput(session, record, { onlyAgentHeld: true }).catch(() => {});
        }
        if (numberOrZero(record.leaseEpoch) !== newEpoch) {
          continue;
        }
        if (clearOverrides && record.browser) {
          this.tabController?.clearTabOverrides?.(record.browser);
          if (!record.sharedByUser && record.provenance !== "human_shared") {
            this.tabController?.restoreViewport?.(record.browser);
          }
        }
      }
      try { await this._persistSessionRegistry(); } catch {}
      try { this._notifyStatus(); } catch {}
    })();

    return {
      epochs: revoked.map(r => r.newEpoch),
      cleanup,
    };
  }

  /**
   * Explicitly restores agent ownership on a tab after human Return or operator Resume.
   * Always mints a fresh leaseEpoch and captureEpoch so pre-return human activity
   * cannot be read retroactively.
   */
  restoreLease(session, record, { reason = "returned", notifyBrand = true } = {}) {
    if (!session || !record || this.registry?.isTerminalSession?.(session)) {
      return null;
    }
    this.initTabLeaseFields(record);
    record.ownership = "agent";
    record.state = "active";
    record.phase = "active";
    record.pausedFromAgent = false;
    record.authPhase = null;
    record.observationCache = null;
    record.tab?.removeAttribute?.(AGENT_HANDOFF_ATTR);

    const nextEpoch = this.registry?.bumpLeaseEpoch?.(session, record) ??
      (numberOrZero(record.leaseEpoch ?? session.leaseEpoch) + 1);
    record.leaseEpoch = nextEpoch;
    record.captureEpoch = numberOrZero(record.captureEpoch) + 1;
    record.snapshotGen = (record.snapshotGen ?? 0) + 1;
    record.lastChallenge = null;

    const ephemeral = !record.sharedByUser && record.provenance !== "human_shared";
    try {
      if (record.browser?.browsingContext && record.browser.isConnected !== false) {
        record.browser.browsingContext.agentJobOwnerId = session.jobOwnerId;
        record.browser._brandAgentJobOwnerId = session.jobOwnerId;
        if (ephemeral) {
          record.browser._brandAgentKeepAlive = true;
          this.tabController?.applyTabOverrides?.(session, record.browser);
          if (record.viewport) {
            this.tabController?.applyViewport?.(record.browser, record.viewport);
          }
        }
      }
    } catch {}

    try {
      const win = tabWindow(record.tab) ?? record.window;
      const controller = lazy.BrandWindowController?.forWindow?.(win);
      if (controller && record.tab?.isConnected) {
        controller.filterTab?.(record.tab);
        if (record.tab === win?.gBrowser?.selectedTab && !controller.isVisibleInBrand?.(record.tab)) {
          controller.ensureSelectedTab?.();
        }
      }
    } catch {}

    // Switching away from the returned tab can synchronously deactivate it.
    try {
      if (ephemeral && record.browser?.isConnected !== false &&
          record.browser?.browsingContext?.agentJobOwnerId === session.jobOwnerId) {
        this.tabController?.activateBackgroundBrowser?.(record.browser);
      }
    } catch {}
    try { this.policyEnforcer?.publishContentPolicies?.(); } catch {}
    // A handoff can return on the same document, without a location callback.
    try {
      if (record.browser?.isConnected !== false && record.browser?.browsingContext?.agentJobOwnerId === session.jobOwnerId) {
        this.tabController?._activateLeasedActor?.(record, session);
      }
    } catch {}
    if (notifyBrand) {
      try { this._notifyStatus(); } catch {}
    }
    return nextEpoch;
  }

  shutdown() {
    for (const timer of this._drainTimers) {
      this._clearTimer(timer);
    }
    this._drainTimers.clear();
    for (const timer of this._authTimers.values()) {
      this._clearTimer(timer);
    }
    this._authTimers.clear();
  }
}
