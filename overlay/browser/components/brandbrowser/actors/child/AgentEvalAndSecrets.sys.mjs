// Scoped page evaluation and credential-secret target operations.

import {
  scrubSensitiveStringsFromValue,
  truncateEvalResult,
} from "resource:///modules/brandbrowser/core/BrandAgentAdminLogic.mjs";
import {
  clamp,
  inputValue,
  markBrokerFilled,
  numberOrZero,
  sensitiveKindFor,
  setNativeControlValue,
} from "resource:///modules/brandbrowser/actors/child/AgentDomSemantics.sys.mjs";
import { AgentRefStore } from "resource:///modules/brandbrowser/actors/child/AgentRefStore.sys.mjs";

export class AgentEvalAndSecrets {
  constructor(actor, refStore = null, snapshotAndExtract = null) {
    this.actor = actor;
    this.refStore = refStore ?? actor.refStore ?? new AgentRefStore(actor);
    this.snapshotAndExtract = snapshotAndExtract;
  }

  get win() { return this.actor.win; }
  get browsingContext() { return this.actor.browsingContext; }
  get innerWindowId() { return this.actor.innerWindowId; }
  get principalOrigin() { return this.actor.principalOrigin; }
  get _leaseEpoch() { return this.refStore.leaseEpoch; }

  ensureRefState(leaseEpoch = 0) { return this.refStore.ensureRefState(leaseEpoch); }
  resolveRef(...args) {
    return typeof this.actor.resolveRef === "function"
      ? this.actor.resolveRef(...args)
      : this.refStore.resolveRef(...args);
  }
  _walkElements(root, visit) {
    if (this.snapshotAndExtract) {
      return this.snapshotAndExtract._walkElements(root, visit);
    }
    return this.actor._walkElements?.(root, visit) ?? false;
  }
  async pressKey(...args) {
    return this.actor.pressKey(...args);
  }

  async evaluateScript({
    expression = "",
    args = null,
    world = "isolated",
    timeout_ms = 5000,
    max_result_bytes = 20000,
    expectedSnapshotGen = 0,
    leaseEpoch = 0,
    allowSensitiveReads = false,
    allow_sensitive_reads = allowSensitiveReads,
  } = {}) {
    this.ensureRefState(leaseEpoch);
    const win = this.win;
    const doc = win?.document;
    if (!win || !doc) {
      return { outcome: "navigated", detail: "document unavailable" };
    }
    const expr = String(expression ?? "").trim();
    if (!expr) {
      return { outcome: "invalid_params", detail: "expression is required" };
    }
    let resolvedEl = null;
    if (args && typeof args === "object" && args.ref) {
      const resolved = this.resolveRef(args.ref, { expectedSnapshotGen, leaseEpoch });
      if (!resolved.element) {
        return { outcome: "stale_ref" };
      }
      resolvedEl = resolved.element;
    }

    const sensitiveReadsAllowed = Boolean(allowSensitiveReads || allow_sensitive_reads);
    const collectSensitiveSecrets = () => {
      const secrets = [];
      // Deliberately no catch here: failure to inventory sensitive values is a
      // fail-closed eval error rather than a silent redaction bypass (#30).
      this._walkElements(doc.documentElement ?? doc.body, el => {
        if (sensitiveKindFor(el)) {
          const val = inputValue(el);
          if (val && val.length >= 3) {
            secrets.push(val);
          }
        }
        return false;
      });
      return secrets;
    };
    const collectOrFail = () => {
      try {
        return collectSensitiveSecrets();
      } catch (ex) {
        const failure = new Error("sensitive-value collection failed");
        failure.isSensitiveCollectionFailure = true;
        failure.cause = ex;
        throw failure;
      }
    };

    // Snapshot sensitive field values BEFORE evaluation so an expression cannot
    // read el.value, clear el.value = "", and evade post-eval scrubbing.
    let preSecrets = [];
    try {
      preSecrets = sensitiveReadsAllowed ? [] : collectOrFail();
    } catch (ex) {
      return { outcome: "eval_error", detail: ex.message };
    }

    const timeoutMs = clamp(Math.floor(Number(timeout_ms) || 5000), 50, 30000);
    const usePageWorld = world === "page";
    let timer = null;
    let sandbox = null;
    const setTimer = this.actor?._timers?.setTimeout ?? globalThis.setTimeout;
    const clearTimer = this.actor?._timers?.clearTimeout ?? globalThis.clearTimeout;
    try {
      const execPromise = (async () => {
        // Serialize inside the unprivileged sandbox/content realm so untrusted
        // page getters and Proxy traps never execute inside chrome code.
        const safeSerializeSnippet = `
          const __scVal = await (async function(args, el) {
            return (
${expr}
            );
          })(__stratacatArgs, __stratacatEl);
          const __scSeen = new WeakSet();
          const __scJson = JSON.stringify(__scVal, (k, v) => {
            if (typeof v === "bigint") return v.toString();
            if (typeof v === "object" && v !== null) {
              if (__scSeen.has(v)) return "[Circular]";
              __scSeen.add(v);
            }
            return v;
          });
          return __scJson === undefined ? "null" : __scJson;
        `;
        if (typeof Cu !== "undefined" && typeof Cu?.Sandbox === "function" && typeof Cu?.evalInSandbox === "function") {
          const principal = doc.nodePrincipal ?? win;
          sandbox = Cu.Sandbox(principal, {
            sandboxPrototype: usePageWorld ? (win.wrappedJSObject ?? win) : win,
            wantXrays: !usePageWorld,
            wantComponents: false,
            wantExportHelpers: false,
          });
          sandbox.__stratacatArgs = Cu.cloneInto(args ?? {}, sandbox);
          sandbox.__stratacatEl = resolvedEl ? (usePageWorld ? (resolvedEl.wrappedJSObject ?? resolvedEl) : resolvedEl) : null;
          const wrappedCode = `(async () => { ${safeSerializeSnippet} })()`;
          const jsonText = await Cu.evalInSandbox(wrappedCode, sandbox, "latest", "stratacat-agent-eval", 1);
          return typeof jsonText === "string" ? JSON.parse(jsonText) : null;
        }
        // Fallback for pure Node/VM unit tests without XPCOM Cu.Sandbox.
        const targetWin = usePageWorld ? (win.wrappedJSObject ?? win) : win;
        const fn = new Function(
          "window",
          "document",
          "__stratacatArgs",
          "__stratacatEl",
          `return (async () => { ${safeSerializeSnippet} })();`,
        );
        const jsonText = await fn(targetWin, targetWin.document, args ?? {}, resolvedEl);
        return typeof jsonText === "string" ? JSON.parse(jsonText) : null;
      })();

      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimer(() => {
          const err = new Error(`Evaluation timed out after ${timeoutMs}ms`);
          err.isEvalTimeout = true;
          reject(err);
        }, timeoutMs);
      });

      // Prevent unhandled rejections if timeoutPromise wins and Cu.nukeSandbox settles execPromise later.
      execPromise.catch(() => {});
      const rawValue = await Promise.race([execPromise, timeoutPromise]);
      let postSecrets = [];
      try {
        postSecrets = sensitiveReadsAllowed ? [] : collectOrFail();
      } catch (ex) {
        return { outcome: "eval_error", detail: ex.message };
      }
      const secrets = Array.from(new Set([...preSecrets, ...postSecrets]));
      // Default-deny reads use fail-closed output scrubbing. Callers that have
      // explicitly set allowSensitiveReads receive the unmasked result.
      const scrubbed = sensitiveReadsAllowed ? rawValue : scrubSensitiveStringsFromValue(rawValue, secrets);
      const bounded = truncateEvalResult(scrubbed, max_result_bytes);
      return {
        outcome: "done",
        value: bounded.value,
        truncated: Boolean(bounded.truncated),
      };
    } catch (ex) {
      if (ex?.isEvalTimeout) {
        return { outcome: "timeout", detail: ex.message };
      }
      let safeDetail = String(ex?.message ?? ex);
      try {
        if (!sensitiveReadsAllowed) {
          const secrets = Array.from(new Set([...preSecrets, ...collectOrFail()]));
          safeDetail = String(scrubSensitiveStringsFromValue(safeDetail, secrets));
        }
      } catch {
        return { outcome: "eval_error", detail: "sensitive-value collection failed" };
      }
      return { outcome: "eval_failed", detail: safeDetail.slice(0, 500) };
    } finally {
      if (timer != null) {
        clearTimer?.(timer);
      }
      if (sandbox && typeof Cu !== "undefined" && typeof Cu?.nukeSandbox === "function") {
        try {
          Cu.nukeSandbox(sandbox);
        } catch {}
      }
    }
  }

  _strictDocumentOrigin(win, doc) {
    const principal = doc?.nodePrincipal;
    if (principal) {
      if (principal.isNullPrincipal) {
        return "";
      }
      const pOrigin = String(principal.originNoSuffix ?? "");
      if (!pOrigin || pOrigin === "null" || !/^https?:\/\//iu.test(pOrigin)) {
        return "";
      }
      return pOrigin;
    }
    try {
      const origin = new URL(String(win?.location?.href ?? "")).origin;
      return /^https?:\/\//iu.test(origin) ? origin : "";
    } catch {
      return "";
    }
  }

  inspectSecretTarget({ ref = "", expectedSnapshotGen = 0, leaseEpoch = 0 } = {}) {
    this.ensureRefState(leaseEpoch);
    const win = this.win;
    const doc = win?.document;
    if (!win || !doc) {
      return { outcome: "navigated", detail: "document unavailable" };
    }
    const resolved = this.resolveRef(ref, { expectedSnapshotGen, leaseEpoch });
    const el = resolved.element;
    if (!el || el.isConnected === false) {
      return { outcome: "stale_ref" };
    }
    const tag = String(el.localName ?? "").toLowerCase();
    const rawType = tag === "input" ? String(el.getAttribute?.("type") ?? el.type ?? "text").toLowerCase() : tag;
    const blockedInputTypes = new Set(["file", "hidden", "submit", "button", "reset", "image", "checkbox", "radio"]);
    const isContentEditable = Boolean(el.isContentEditable || el.getAttribute?.("contenteditable") === "true" || el.getAttribute?.("contenteditable") === "");
    const fillable = (tag === "input" && !blockedInputTypes.has(rawType)) || tag === "textarea" || isContentEditable;
    if (!fillable || el.disabled || el.readOnly) {
      return {
        outcome: "secret_target_invalid",
        detail: `Target ref ${ref} (${rawType || tag}) is not a writable text/credential field`,
      };
    }
    const origin = this._strictDocumentOrigin(win, doc);
    if (!origin) {
      return {
        outcome: "secret_target_invalid",
        detail: "Secret injection requires a non-opaque http:// or https:// document principal",
      };
    }
    const innerWindowId = numberOrZero(this.innerWindowId);
    if (!innerWindowId) {
      return {
        outcome: "secret_target_invalid",
        detail: "Target window does not have a valid innerWindowId",
      };
    }
    let formActionOrigin = origin;
    try {
      const rawAction = el.form?.getAttribute?.("action") ?? el.form?.action ?? "";
      if (typeof rawAction === "string" && rawAction.trim()) {
        const parsedAction = new URL(rawAction.trim(), String(win.location?.href ?? origin));
        if (/^https?:$/iu.test(parsedAction.protocol)) {
          formActionOrigin = parsedAction.origin;
        }
      }
    } catch {}
    const isSensitive = Boolean(sensitiveKindFor(el));
    const hasBeenTypePassword = Boolean(el.hasBeenTypePassword || rawType === "password");
    const nonSensitiveValue = !isSensitive && !hasBeenTypePassword && rawType !== "password"
      ? String(inputValue(el) ?? "").slice(0, 256)
      : "";
    return {
      outcome: "ready",
      origin,
      form_action_origin: formActionOrigin,
      url: String(win.location?.href ?? ""),
      input_type: isContentEditable ? "contenteditable" : rawType,
      is_sensitive: isSensitive,
      has_been_type_password: hasBeenTypePassword,
      ...(nonSensitiveValue ? { non_sensitive_value: nonSensitiveValue } : {}),
      inner_window_id: innerWindowId,
    };
  }

  async fillSecretValue({
    ref = "",
    field = "password",
    secret_value = "",
    expected_origin = "",
    expected_inner_window_id = 0,
    submit = false,
    expectedSnapshotGen = 0,
    leaseEpoch = 0,
  } = {}) {
    this.ensureRefState(leaseEpoch);
    const win = this.win;
    const doc = win?.document;
    if (!win || !doc) {
      return { outcome: "navigated", detail: "document unavailable" };
    }
    const currentInnerWindowId = numberOrZero(this.innerWindowId);
    const expectedWinId = numberOrZero(expected_inner_window_id);
    if (!expectedWinId || !currentInnerWindowId || expectedWinId !== currentInnerWindowId) {
      return { outcome: "secret_target_invalid", detail: "Target window changed or lacks valid innerWindowId" };
    }
    const currentOrigin = this._strictDocumentOrigin(win, doc);
    if (!expected_origin || !currentOrigin || currentOrigin !== expected_origin) {
      return {
        outcome: "secret_origin_mismatch",
        detail: "Document origin changed or became opaque before secret could be filled",
      };
    }
    const inspected = this.inspectSecretTarget({ ref, expectedSnapshotGen, leaseEpoch });
    if (inspected.outcome !== "ready") {
      return inspected;
    }
    if (String(field || "password") === "password" && !inspected.is_sensitive && inspected.input_type !== "password") {
      return {
        outcome: "secret_target_invalid",
        detail: "Password secrets can only be injected into password or sensitive credential inputs",
      };
    }
    const resolved = this.resolveRef(ref, { expectedSnapshotGen, leaseEpoch });
    const el = resolved.element;
    const valueStr = String(secret_value ?? "");
    try {
      const tag = String(el.localName ?? "").toLowerCase();
      el.focus?.();
      markBrokerFilled(el);
      setNativeControlValue(el, valueStr, win);
      const InputEv = win.InputEvent ?? win.Event;
      el.dispatchEvent?.(new InputEv("input", { bubbles: true, cancelable: false, composed: true }));
      el.dispatchEvent?.(new win.Event("change", { bubbles: true, cancelable: false, composed: true }));
      if (submit) {
        try {
          if (typeof this.pressKey === "function") {
            await this.pressKey({ ref, key: "Enter", expectedSnapshotGen, leaseEpoch });
          } else {
            el.form?.requestSubmit?.();
          }
        } catch {}
      }
      // NEVER include secret_value or any substring of it in the return payload (#12).
      return {
        outcome: "filled",
        length: valueStr.length,
        field_type: inspected.input_type,
      };
    } catch {
      return {
        outcome: "input_failed",
        detail: "Failed to fill secret value into target field",
      };
    }
  }

  dispose() {}
}
