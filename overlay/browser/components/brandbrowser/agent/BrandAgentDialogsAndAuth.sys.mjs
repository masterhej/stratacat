import { setTimeout, clearTimeout } from "resource://gre/modules/Timer.sys.mjs";
import {
  agentError,
  clearHttpAuthState,
  numberOrZero,
  randomHexToken,
  summarizeDialog,
} from "resource:///modules/brandbrowser/agent/BrandAgentCommon.sys.mjs";
import { BrandAgentRegistry } from "resource:///modules/brandbrowser/agent/BrandAgentRegistry.sys.mjs";
import { BrandAgentPolicyEnforcer } from "resource:///modules/brandbrowser/agent/BrandAgentPolicyEnforcer.sys.mjs";
import {
  extractUrlOrigin,
  httpAuthTarget,
  normalizeDialogType,
  resolveDialogPolicyDecision,
} from "resource:///modules/brandbrowser/core/BrandAgentObservers.mjs";

const MAX_BLOCKED_PROMPTS = 50;
const AUTH_PROMPT_TIMEOUT_MS = 60000;
const DIALOG_UNWIND_TIMEOUT_MS = 500;
const OBSERVER_TOPICS = Object.freeze([
  "brandbrowser-agent-prompt",
  "brandbrowser-agent-webauthn",
  "brandbrowser-agent-auth",
  "brandbrowser-agent-blocked-action",
]);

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

function authPrincipal(challenge, userContextId) {
  if (challenge.partitionedPrincipal) {
    return challenge.partitionedPrincipal;
  }
  const attrs = { ...challenge.originAttributes, userContextId };
  if (!attrs.partitionKey && Services.prefs?.getBoolPref?.("privacy.partition.network_state", true)) {
    let site = challenge.host;
    try {
      site = Services.eTLD.getBaseDomainFromHost(challenge.host);
    } catch {
      // IP addresses and single-label hosts are their own top-level sites.
    }
    if (site.includes(":") && !site.startsWith("[")) {
      site = `[${site}]`;
    }
    attrs.partitionKey = `(${challenge.scheme},${site})`;
  }
  return Services.scriptSecurityManager.createContentPrincipal(Services.io.newURI(challenge.url), attrs);
}

export class BrandAgentDialogsAndAuth {
  constructor({
    registry = null,
    policyEnforcer = null,
    notifyStatus = null,
    navigateTab = null,
    secretBroker = null,
    now = () => Date.now(),
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = id => clearTimeout(id),
  } = {}) {
    this.registry = registry ?? new BrandAgentRegistry({ now, setTimer, clearTimer });
    this.policyEnforcer = policyEnforcer ?? new BrandAgentPolicyEnforcer({ registry: this.registry });
    this._notifyStatus = typeof notifyStatus === "function" ? notifyStatus : () => {};
    this._navigateTab = typeof navigateTab === "function" ? navigateTab : null;
    this._secretBroker = typeof secretBroker === "function" ? secretBroker : null;
    this._now = now;
    this._setTimer = setTimer;
    this._clearTimer = clearTimer;
    this._registeredWith = null;
    if (typeof ChromeUtils !== "undefined" && typeof ChromeUtils.generateQI === "function") {
      this.QueryInterface = ChromeUtils.generateQI(["nsIObserver"]);
    } else {
      this.QueryInterface = () => this;
    }
  }

  registerObservers(obsService = null) {
    const obs = obsService ?? (typeof Services !== "undefined" ? Services?.obs : null);
    if (!obs || this._registeredWith === obs) {
      return;
    }
    for (const topic of OBSERVER_TOPICS) {
      obs.addObserver?.(this, topic);
    }
    this._registeredWith = obs;
  }

  unregisterObservers() {
    const obs = this._registeredWith;
    if (!obs) {
      return;
    }
    for (const topic of OBSERVER_TOPICS) {
      try {
        obs.removeObserver?.(this, topic);
      } catch {}
    }
    this._registeredWith = null;
  }

  observe(subject, topic, data) {
    if (topic === "brandbrowser-agent-prompt") {
      const prompt = subject?.wrappedJSObject ?? subject;
      if (!prompt || ("top" in prompt && "agentJobOwnerId" in prompt && !prompt.browsingContext && !prompt.browser)) {
        return;
      }
      const dialog = this.queueIncomingDialog(prompt);
      if (dialog) {
        prompt.dialog_id = dialog.dialog_id;
        prompt.response = dialog.response;
        if (typeof prompt.resolve === "function") {
          dialog.response.then(result => prompt.resolve(result)).catch(() => {});
        }
      }
      return;
    }
    if (topic === "brandbrowser-agent-webauthn" || topic === "brandbrowser-agent-auth") {
      this.handleBlockedPromptObserver(topic, subject, data);
      return;
    }
    if (topic === "brandbrowser-agent-blocked-action") {
      this.noteBlockedAction({ kind: "blocked-action", subject, data });
    }
  }

  noteBlockedAction(details = {}) {
    try {
      Services?.console?.logStringMessage?.(
        `BrandAgent blocked action: ${details.kind ?? "unknown"} ${details.reason ?? ""}`,
      );
    } catch {}
  }

  pendingDialogsForTab(session, tabId) {
    return Array.from(session?.pendingDialogs?.values?.() ?? [])
      .filter(dialog => dialog.tabId == tabId)
      .map(summarizeDialog);
  }

  queueIncomingDialog(input = {}) {
    if (!input) {
      return null;
    }
    const browsingContext = input.browsingContext ?? input.browser?.browsingContext ?? input.context ?? null;
    const found = browsingContext
      ? this.registry.findTabByBrowsingContext(browsingContext)
      : null;
    const explicitOwner = numberOrZero(input.agentJobOwnerId);
    const session = found?.session ?? this.registry.getSessionByJobOwnerId(explicitOwner);
    const record = found?.record ?? (session
      ? Array.from(session.tabs?.values?.() ?? []).find(item =>
          item.browser == input.browser ||
          numberOrZero(item.browser?.browsingContext?.id) == numberOrZero((input.browsingContext?.top ?? input.browsingContext)?.id))
      : null);
    if (!session || !record || !this.registry.isLeaseCurrent(session.jobOwnerId)) {
      return null;
    }
    if (!(session.pendingDialogs instanceof Map)) {
      session.pendingDialogs = new Map();
    }
    const type = normalizeDialogType(input.type ?? input.promptType);
    const message = String(input.message ?? input.text ?? "");
    const defaultValue = String(input.defaultValue ?? input.default_value ?? "");
    const url = String(input.url ?? record.browser?.currentURI?.spec ?? "");
    const id = input.dialog_id ?? input.dialogId ?? `dialog-${randomHexToken(6)}`;
    const decision = resolveDialogPolicyDecision(session.dialogPolicy, type, record.beforeUnloadOverride);
    if (decision.auto) {
      const autoAction = decision.accept ? "accept" : "dismiss";
      record.autoDialogSeq = (record.autoDialogSeq ?? 0) + 1;
      record.lastAutoHandledDialog = {
        dialog_id: id,
        tab_id: record.id,
        type,
        message,
        action: autoAction,
        url,
        at: this._now(),
      };
      session.events?.emit?.("dialog_auto_handled", record.lastAutoHandledDialog);
      const response = Promise.resolve({
        accept: decision.accept,
        promptText: "",
        prompt_text: "",
      });
      return { dialog_id: id, response, wait: response, auto_handled: true };
    }
    let resolveResponse;
    const response = new Promise(resolve => {
      resolveResponse = resolve;
    });
    const dialog = {
      id,
      type,
      message,
      defaultValue,
      url,
      sessionId: session.id,
      tabId: record.id,
      createdAt: this._now(),
      respond: resolveResponse,
      resolved: false,
    };
    session.pendingDialogs.set(id, dialog);
    const summary = summarizeDialog(dialog);
    session.events?.emit?.("dialog_opened", summary);
    if (record.dialogWaiters) {
      for (const waiter of Array.from(record.dialogWaiters)) {
        record.dialogWaiters.delete(waiter);
        try {
          waiter(summary);
        } catch {}
      }
    }
    this._notifyStatus();
    return { dialog_id: id, response, wait: response };
  }

  handleIncomingPrompt(input = {}, promptArgs = undefined) {
    if (promptArgs && typeof promptArgs === "object") {
      const isBeforeUnload = Boolean(promptArgs.inPermitUnload);
      const queued = this.queueIncomingDialog({
        browsingContext: input,
        type: isBeforeUnload ? "beforeunload" : normalizeDialogType(promptArgs.promptType),
        message: promptArgs.text ?? promptArgs.message ?? "",
        defaultValue: promptArgs.value ?? promptArgs.defaultValue ?? "",
      });
      if (!queued) {
        return null;
      }
      return queued.response.then(resolved => {
        const accepted = Boolean(resolved?.accept);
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
    return this.queueIncomingDialog(input);
  }

  handleBeforeUnload(input = {}) {
    if (input && !input.browsingContext && !input.browser && "top" in input && "agentJobOwnerId" in input) {
      const queued = this.queueIncomingDialog({ browsingContext: input, type: "beforeunload" });
      if (!queued) {
        return true;
      }
      return queued.response.then(resolved => Boolean(resolved?.accept));
    }
    return this.queueIncomingDialog({ ...input, type: "beforeunload" });
  }

  resolveDialog(dialog, response) {
    if (!dialog || dialog.resolved) {
      return false;
    }
    dialog.resolved = true;
    const session = this.registry.getSession(dialog.sessionId);
    session?.pendingDialogs?.delete(dialog.id);
    dialog.respond?.({
      accept: Boolean(response.accept),
      promptText: response.promptText ?? response.prompt_text ?? "",
      prompt_text: response.promptText ?? response.prompt_text ?? "",
    });
    this._notifyStatus();
    return true;
  }

  async handleDialog({ session_id, tab_id, dialog_id = null, accept, prompt_text = "" }) {
    const session = this.registry.requireSession(session_id);
    let dialog = null;
    if (dialog_id) {
      dialog = session.pendingDialogs?.get(String(dialog_id)) ?? null;
    } else {
      dialog = Array.from(session.pendingDialogs?.values?.() ?? []).find(candidate => candidate.tabId == tab_id) ?? null;
    }
    if (!dialog || dialog.tabId !== tab_id) {
      throw agentError("dialog_not_found", "No matching pending agent dialog");
    }
    this.resolveDialog(dialog, { accept, promptText: prompt_text });
    session.events?.emit?.("dialog_handled", {
      dialog_id: dialog.id,
      tab_id: dialog.tabId,
      type: dialog.type,
      accept: Boolean(accept),
    });
    const record = session.tabs?.get?.(dialog.tabId);
    const suspended = record?.suspendedAction;
    if (suspended) {
      let unwindTimer = null;
      await Promise.race([
        suspended.catch(() => {}),
        new Promise(resolve => {
          unwindTimer = this._setTimer(resolve, DIALOG_UNWIND_TIMEOUT_MS);
        }),
      ]);
      if (unwindTimer != null) {
        this._clearTimer(unwindTimer);
      }
      if (record.suspendedAction === suspended) {
        record.suspendedAction = null;
      }
    }
    return { ok: true, dialog_id: dialog.id };
  }

  async raceWithTabSignals(session, record, actionOrFactory, { allowSuspended = true } = {}) {
    if (!session || !record) {
      throw agentError("invalid_params", "raceWithTabSignals requires a session and tab record");
    }
    for (const dialog of Array.from(session.pendingDialogs?.values?.() ?? [])) {
      if (dialog.tabId === record.id && !dialog.resolved) {
        if (actionOrFactory && typeof actionOrFactory !== "function") {
          Promise.resolve(actionOrFactory).catch(() => {});
        }
        return { outcome: "dialog_opened", dialog: summarizeDialog(dialog) };
      }
    }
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
      record.dialogWaiters?.add?.(onDialog);
      record.promptBlockedWaiters?.add?.(onPromptBlocked);
      record.activeObservers?.add?.(onCancel);
      cleanup = () => {
        record.dialogWaiters?.delete?.(onDialog);
        record.promptBlockedWaiters?.delete?.(onPromptBlocked);
        record.activeObservers?.delete?.(onCancel);
      };
    });
    signalPromise.catch(() => {});

    let actionPromise;
    try {
      actionPromise = typeof actionOrFactory === "function"
        ? Promise.resolve().then(() => {
            if (earlySignal) {
              return undefined;
            }
            return actionOrFactory();
          })
        : Promise.resolve(actionOrFactory);
    } catch (error) {
      cleanup();
      throw error;
    }

    try {
      const winner = earlySignal ?? await Promise.race([
        actionPromise.then(value => ({ _signal: "action", value })),
        signalPromise,
      ]);
      cleanup();
      if (winner._signal === "dialog_opened" || winner._signal === "prompt_blocked") {
        const tracked = actionPromise.catch(() => {});
        if (allowSuspended) {
          record.suspendedAction = tracked;
          tracked.finally(() => {
            if (record.suspendedAction === tracked) {
              record.suspendedAction = null;
            }
          });
        }
        return winner._signal === "dialog_opened"
          ? { outcome: "dialog_opened", dialog: winner.dialog }
          : { outcome: "prompt_blocked", prompt: winner.prompt };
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
    } catch (error) {
      cleanup();
      actionPromise?.catch?.(() => {});
      throw error;
    }
  }

  recordBlockedPrompt(session, record, { type, origin = "", detail = "" }) {
    if (!Array.isArray(session.blockedPrompts)) {
      session.blockedPrompts = [];
    }
    const prompt = {
      type: String(type || "permission"),
      tab_id: record.id,
      origin: String(origin || extractUrlOrigin(record.browser?.currentURI?.spec ?? record.url ?? "")),
      detail: String(detail || ""),
      created_at: this._now(),
    };
    session.blockedPrompts.push(prompt);
    while (session.blockedPrompts.length > MAX_BLOCKED_PROMPTS) {
      session.blockedPrompts.shift();
    }
    session.events?.emit?.("prompt_blocked", prompt);
    if (record?.promptBlockedWaiters) {
      for (const waiter of Array.from(record.promptBlockedWaiters)) {
        record.promptBlockedWaiters.delete(waiter);
        try {
          waiter(prompt);
        } catch {}
      }
    }
    this._notifyStatus();
    return prompt;
  }

  handleBlockedPromptObserver(topic, subject, data) {
    const bc = extractBrowsingContextFromSubject(subject);
    const found = this.registry.findTabByBrowsingContext(bc);
    if (!found?.session || !found.record || !this.registry.isLeaseCurrent(found.session.jobOwnerId)) {
      if (!found?.session) {
        this.noteBlockedAction({ kind: topic.replace(/^brandbrowser-agent-/u, ""), subject, data });
      }
      return;
    }
    const { session, record } = found;
    const currentUrl = record.browser?.currentURI?.spec ?? record.url ?? "";
    const origin = extractUrlOrigin(currentUrl);
    if (topic === "brandbrowser-agent-webauthn") {
      record.lastChallenge = Object.freeze({
        type: "passkey",
        confidence: 0.98,
        indicator: "webauthn_prompt",
      });
      this.recordBlockedPrompt(session, record, {
        type: "webauthn",
        origin,
        detail: String(data || "passkey"),
      });
      return;
    }
    if (topic === "brandbrowser-agent-auth") {
      if (data === "promptUserAndPass" || data === "promptPassword") {
        return;
      }
      const proxy = readPropertyBagBool(subject, "proxy", false);
      // An early prompt can precede the 401 channel. Never synthesize a
      // challenge for the previous document while its replacement is loading.
      const navigation = record.activeNavigation;
      const pendingUrl = !navigation?.committed && navigation?.targetUrl;
      const stale = pendingUrl && pendingUrl !== currentUrl;
      if (!proxy && !record.pendingAuthChallenge && !stale && /^https?:\/\//iu.test(currentUrl)) {
        try {
          const originAttributes = bc?.originAttributes;
          record.pendingAuthChallenge = {
            ...httpAuthTarget(currentUrl),
            originAttributes,
            isPrivate: Boolean(originAttributes?.privateBrowsingId),
            authType: "basic",
            realm: "",
            proxy: false,
            createdAt: this._now(),
          };
        } catch {}
      }
      this.recordBlockedPrompt(session, record, {
        type: "http_auth",
        origin: record.pendingAuthChallenge?.origin || (stale ? extractUrlOrigin(pendingUrl) : origin),
        detail: String(data || (proxy ? "proxy_auth" : "http_auth")),
      });
    }
  }

  handlePermissionPrompt({ browsingContext, permissionKey = "", principal = null } = {}) {
    const found = this.registry.findTabByBrowsingContext(browsingContext);
    if (!found?.session || !found.record || !this.registry.isLeaseCurrent(found.session.jobOwnerId)) {
      return "deny";
    }
    const { session, record } = found;
    const key = String(permissionKey ?? "").toLowerCase();
    const normalizedKey = key === "desktop-notification" ? "notifications" : key === "geo" ? "geolocation" : key;
    const decision = typeof this.policyEnforcer?.permissionDecision === "function"
      ? this.policyEnforcer.permissionDecision(session, key)
      : "deny";
    if (decision === "allow") {
      return "allow";
    }
    const origin = principal?.originNoSuffix ?? extractUrlOrigin(principal?.URI?.spec ?? record.browser?.currentURI?.spec ?? "");
    this.recordBlockedPrompt(session, record, {
      type: "permission",
      origin,
      detail: normalizedKey || "permission",
    });
    return "deny";
  }

  pruneBlockedAuthPrompts(session, { now = this._now(), timeoutMs = AUTH_PROMPT_TIMEOUT_MS } = {}) {
    if (!session || !Array.isArray(session.blockedPrompts)) {
      return 0;
    }
    const activeAuthTabs = new Set();
    for (const record of session.tabs?.values?.() ?? []) {
      const pending = record.pendingAuthPrompt;
      if (pending && now - pending.createdAt < timeoutMs) {
        activeAuthTabs.add(record.id);
      } else if (pending && now - pending.createdAt >= timeoutMs) {
        record.pendingAuthPrompt = null;
        pending.resolve?.({ ok: false, username: "", password: "" });
      }
    }
    const before = session.blockedPrompts.length;
    session.blockedPrompts = session.blockedPrompts.filter(prompt =>
      prompt.type !== "http_auth" ||
      activeAuthTabs.has(prompt.tab_id) ||
      now - Number(prompt.created_at ?? 0) < timeoutMs,
    );
    return before - session.blockedPrompts.length;
  }

  handleIncomingAuth(browsingContext, promptArgs = {}) {
    const found = this.registry.findTabByBrowsingContext(browsingContext);
    if (!found?.session || !found.record || !this.registry.isLeaseCurrent(found.session.jobOwnerId)) {
      return null;
    }
    const { session, record } = found;
    this.pruneBlockedAuthPrompts(session);
    if (record.pendingAuthPrompt) {
      const previous = record.pendingAuthPrompt;
      record.pendingAuthPrompt = null;
      previous.resolve?.({ ok: false, username: "", password: "" });
    }
    const uri = promptArgs?.uri?.spec ?? promptArgs?.uri;
    const promptUrl = (typeof uri === "string" && uri) || promptArgs?.channel?.URI?.spec || "";
    const navigation = record.activeNavigation;
    const url = promptUrl || record.pendingAuthChallenge?.url ||
      (!navigation?.committed && navigation?.targetUrl) || "";
    let origin = "";
    const candidates = [
      promptArgs?.promptPrincipal?.isNullPrincipal ? "" : promptArgs?.promptPrincipal?.originNoSuffix,
      promptArgs?.authOrigin,
      promptArgs?.origin,
      extractUrlOrigin(promptUrl),
    ];
    for (const candidate of candidates) {
      const text = String(candidate ?? "").trim();
      if (text && text !== "null" && /^https?:\/\//iu.test(text)) {
        origin = extractUrlOrigin(text);
        break;
      }
    }
    const timeoutMs = Math.max(1, Math.min(AUTH_PROMPT_TIMEOUT_MS, numberOrZero(session.expiresAt) - this._now()));
    return new Promise(resolve => {
      let settled = false;
      const done = ({ ok = false, username = "", password = "" } = {}) => {
        if (settled) {
          return;
        }
        settled = true;
        this._clearTimer(timer);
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
      const timer = this._setTimer(() => {
        if (record.pendingAuthPrompt?.resolve === done) {
          record.pendingAuthPrompt = null;
        }
        session.blockedPrompts = (session.blockedPrompts ?? []).filter(
          prompt => !(prompt.tab_id === record.id && prompt.type === "http_auth"),
        );
        done({ ok: false });
      }, timeoutMs);
      record.pendingAuthPrompt = { resolve: done, createdAt: this._now(), origin, url };
      this.recordBlockedPrompt(session, record, {
        type: "http_auth",
        origin,
        detail: String(promptArgs?.text || promptArgs?.promptType || "http_auth"),
      });
    });
  }

  async _resolveAuthPassword(params) {
    if (typeof params.password === "string") {
      return params.password;
    }
    if (typeof params.secret_value === "string") {
      return params.secret_value;
    }
    if (this._secretBroker && params.secret_ref) {
      const resolved = await this._secretBroker(params.secret_ref, {
        session_id: params.session_id,
        tab_id: params.tab_id,
        expected_origin: params.expected_origin,
        kind: "http_auth",
      });
      if (typeof resolved === "string") {
        return resolved;
      }
      if (typeof resolved?.secret_value === "string") {
        return resolved.secret_value;
      }
    }
    return "";
  }

  cancelHttpAuth(session, record) {
    const current = record.browser?.currentURI?.spec;
    if (!current || current === "about:blank") {
      record.url = "about:blank";
    }
    clearHttpAuthState(session, record);
    this._notifyStatus();
  }

  async fillHttpAuth({ session_id, tab_id, username = "", password = undefined, cancel = false, expected_origin = "", ...rest } = {}) {
    const session = this.registry.requireSession(session_id);
    const record = this.registry.getTabRecord(session, tab_id);
    const hasSecretRef = Boolean(rest?.secret_ref);
    const expectedOriginNorm = expected_origin ? extractUrlOrigin(expected_origin) : "";

    if (!record.pendingAuthPrompt && !record.pendingAuthChallenge) {
      throw agentError("auth_prompt_not_found", "No pending or blocked HTTP auth prompt on this tab");
    }
    if (cancel) {
      if (!this.registry.isLeaseCurrent(session.jobOwnerId, null, record.id)) {
        throw agentError("lease_revoked", "Tab lease changed before HTTP auth cancellation");
      }
      this.cancelHttpAuth(session, record);
      return { ok: true, outcome: "cancelled" };
    }

    if (record.pendingAuthPrompt) {
      const pending = record.pendingAuthPrompt;
      if (hasSecretRef && !expectedOriginNorm) {
        throw agentError("secret_origin_mismatch", "expected_origin is required when resolving HTTP auth credentials via secret_ref");
      }
      if (expected_origin && (!pending.origin || !expectedOriginNorm || pending.origin !== expectedOriginNorm)) {
        throw agentError(
          "secret_origin_mismatch",
          `HTTP auth prompt origin (${pending.origin || "unverified"}) does not match expected origin (${expected_origin})`,
        );
      }
      if (pending.origin && typeof this.policyEnforcer?.isNavigationAllowedForTab === "function" &&
          Array.isArray(session.allowedOrigins) && session.allowedOrigins.length &&
          !this.policyEnforcer.isNavigationAllowedForTab(session, record, pending.origin)) {
        throw agentError("origin_not_allowed", `HTTP auth origin is outside session allowlist: ${pending.origin}`);
      }
      const passwordValue = await this._resolveAuthPassword({
        ...rest,
        session_id,
        tab_id,
        username,
        password,
        expected_origin: expectedOriginNorm || pending.origin,
      });
      if (!this.registry.isLeaseCurrent(session.jobOwnerId, null, record.id) || record.pendingAuthPrompt !== pending) {
        throw agentError("lease_revoked", "HTTP auth prompt or tab lease changed before credentials could be delivered");
      }
      record.pendingAuthPrompt = null;
      record.pendingAuthChallenge = null;
      pending.resolve({ ok: true, username: String(username ?? ""), password: passwordValue });
      session.blockedPrompts = (session.blockedPrompts ?? []).filter(
        prompt => !(prompt.tab_id === record.id && prompt.type === "http_auth"),
      );
      this._notifyStatus();
      return { ok: true, outcome: "done" };
    }

    const challenge = record.pendingAuthChallenge;
    const challengeOrigin = extractUrlOrigin(challenge.url ?? "");
    if (challenge.proxy) {
      throw agentError("auth_unsupported", "Proxy authentication cannot be seeded via tab HTTP auth");
    }
    if (hasSecretRef && !expectedOriginNorm) {
      throw agentError("secret_origin_mismatch", "expected_origin is required when resolving HTTP auth credentials via secret_ref");
    }
    if (expected_origin && (!challengeOrigin || !expectedOriginNorm || challengeOrigin !== expectedOriginNorm)) {
      throw agentError(
        "secret_origin_mismatch",
        `HTTP auth challenge origin (${challengeOrigin || "unverified"}) does not match expected origin (${expected_origin})`,
      );
    }
    if (challengeOrigin && typeof this.policyEnforcer?.isNavigationAllowedForTab === "function" &&
        Array.isArray(session.allowedOrigins) && session.allowedOrigins.length &&
        !this.policyEnforcer.isNavigationAllowedForTab(session, record, challengeOrigin)) {
      throw agentError("origin_not_allowed", `HTTP auth origin is outside session allowlist: ${challengeOrigin}`);
    }
    const authManager = Cc?.["@mozilla.org/network/http-auth-manager;1"]?.getService?.(Ci.nsIHttpAuthManager);
    if (!authManager?.setAuthIdentity) {
      throw agentError("auth_unavailable", "HTTP auth manager is unavailable in this runtime");
    }
    const passwordValue = await this._resolveAuthPassword({
      ...rest,
      session_id,
      tab_id,
      username,
      password,
      expected_origin: expectedOriginNorm || challengeOrigin,
    });
    if (!this.registry.isLeaseCurrent(session.jobOwnerId, null, record.id) || record.pendingAuthChallenge !== challenge) {
      throw agentError("lease_revoked", "HTTP auth challenge or tab lease changed before credentials could be delivered");
    }
    if (challenge.channelKey != null && record._lastDocChannelKey == null) {
      record._lastDocChannelKey = challenge.channelKey;
    }
    record.pendingAuthChallenge = null;
    session.blockedPrompts = (session.blockedPrompts ?? []).filter(
      prompt => !(prompt.tab_id === record.id && prompt.type === "http_auth"),
    );
    this._notifyStatus();
    const principal = authPrincipal(challenge, session.userContextId);
    const defaultPort = challenge.scheme === "https" ? 443 : 80;
    authManager.setAuthIdentity(
      challenge.scheme,
      challenge.host,
      challenge.port === defaultPort ? -1 : challenge.port,
      challenge.authType || "basic",
      challenge.realm || "",
      challenge.path || "/",
      "",
      String(username ?? ""),
      passwordValue,
      Boolean(challenge.isPrivate),
      principal,
    );
    if (!this._navigateTab) {
      return { ok: true, outcome: "done", url: challenge.url, http_status: null };
    }
    const nav = await this._navigateTab(session, {
      tab_id: record.id,
      url: challenge.url,
      action: "goto",
      bypass_cache: true,
      wait_until: "load",
      timeout_ms: 15000,
    });
    const ok = nav?.outcome === "loaded" && nav.http_status !== 401 && nav.http_status !== 407;
    const isAuthFailure = nav?.http_status === 401 || nav?.http_status === 407;
    return {
      ok,
      outcome: ok ? "done" : (isAuthFailure ? "auth_failed" : nav?.outcome),
      url: nav?.url ?? challenge.url,
      http_status: nav?.http_status ?? null,
    };
  }
}
