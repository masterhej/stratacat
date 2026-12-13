// Console/error capture tied to the lifetime of a BrandAgent child actor.

import { numberOrZero } from "resource:///modules/brandbrowser/actors/child/AgentDomSemantics.sys.mjs";

/**
 * Console capture remains installed across input release/handoff boundaries.
 * It is removed only by dispose(), which the actor invokes from didDestroy().
 */
export class AgentConsoleObserver {
  constructor(actor) {
    this.actor = actor;
    this.active = false;
    this.consoleObserver = null;
    this.consoleStorage = null;
    this._usingStorageListener = false;
    this.seenEvents = new WeakSet();
    this.onWindowError = null;
    this.onUnhandledRejection = null;
    this.boundWindow = null;
    this.boundInnerWindowId = 0;
  }

  _hasActiveSession() {
    return numberOrZero(this.actor.browsingContext?.top?.agentJobOwnerId) > 0;
  }

  _emit(payload) {
    try {
      this.actor.sendAsyncMessage("BrandAgent:ConsoleEvent", payload);
    } catch {}
  }

  ensure() {
    const owner = numberOrZero(this.actor.browsingContext?.top?.agentJobOwnerId);
    if (!owner) {
      return false;
    }
    const win = this.actor.win;
    const innerId = this.actor.innerWindowId;
    if (!win || !innerId) {
      return false;
    }
    if (this.active && this.boundWindow === win && this.boundInnerWindowId === innerId) {
      return true;
    }
    this.dispose();
    this.active = true;
    this.boundWindow = win;
    this.boundInnerWindowId = innerId;

    const sanitizeValue = (value, depth, seen) => {
      try {
        value = value?.wrappedJSObject ?? value;
      } catch {
        return "[object]";
      }
      if (value === null || value === undefined) {
        return value;
      }
      const kind = typeof value;
      if (kind === "string" || kind === "number" || kind === "boolean") {
        return value;
      }
      if (kind !== "object") {
        return String(value);
      }
      if (typeof Cu !== "undefined" && typeof Cu?.isProxy === "function") {
        try {
          if (Cu.isProxy(value)) {
            return "[Proxy]";
          }
        } catch {
          return "[object]";
        }
      }
      if (depth >= 2) {
        return "[object]";
      }
      if (seen.has(value)) {
        return "[Circular]";
      }
      seen.add(value);
      try {
        if (Array.isArray(value)) {
          const out = [];
          const limit = Math.min(value.length, 32);
          for (let i = 0; i < limit; i++) {
            const desc = Object.getOwnPropertyDescriptor(value, i);
            out.push(desc && "value" in desc ? sanitizeValue(desc.value, depth + 1, seen) : null);
          }
          return out;
        }
        const out = {};
        let count = 0;
        for (const key of Object.getOwnPropertyNames(value)) {
          if (count >= 32) {
            break;
          }
          const desc = Object.getOwnPropertyDescriptor(value, key);
          if (!desc || !desc.enumerable || !("value" in desc)) {
            continue;
          }
          out[key] = sanitizeValue(desc.value, depth + 1, seen);
          count++;
        }
        return out;
      } catch {
        return "[object]";
      } finally {
        seen.delete(value);
      }
    };

    const formatArg = arg => {
      try {
        arg = arg?.wrappedJSObject ?? arg;
      } catch {
        return "[object]";
      }
      if (typeof arg === "string") {
        return arg;
      }
      if (arg === null || arg === undefined || typeof arg !== "object") {
        return String(arg);
      }
      try {
        const safe = sanitizeValue(arg, 0, new Set());
        return typeof safe === "string" ? safe : JSON.stringify(safe);
      } catch {
        return "[object]";
      }
    };

    this.consoleObserver = raw => {
      try {
        // During handoff there may temporarily be no active job. Drop events
        // but keep the observer registered; didDestroy() owns teardown (#46).
        if (!this.active || !this._hasActiveSession() || this.seenEvents.has(raw)) {
          return;
        }
        const msg = raw?.wrappedJSObject ?? raw;
        if (!msg || numberOrZero(msg.innerID) !== this.actor.innerWindowId || this.seenEvents.has(msg)) {
          return;
        }
        this.seenEvents.add(raw);
        this.seenEvents.add(msg);
        const args = Array.isArray(msg.arguments)
          ? msg.arguments
          : msg.arguments
            ? Array.from(msg.arguments)
            : [];
        this._emit({
          level: String(msg.level ?? "log"),
          text: args.map(formatArg).join(" "),
          source: String(msg.filename ?? ""),
          line: numberOrZero(msg.lineNumber),
          column: numberOrZero(msg.columnNumber),
          timestamp: Number(msg.timeStamp) || Date.now(),
        });
      } catch {}
    };
    try {
      this.consoleStorage = Cc["@mozilla.org/consoleAPI-storage;1"].getService(Ci.nsIConsoleAPIStorage);
    } catch {}
    const storage = this.consoleStorage;
    this._usingStorageListener = false;
    if (storage && typeof storage.addLogEventListener === "function") {
      // Subscribe first so entries added during backfill cannot be missed.
      try {
        const securityManager = typeof Services !== "undefined" ? Services?.scriptSecurityManager : null;
        const systemPrincipal = securityManager?.getSystemPrincipal?.() ??
          Cc["@mozilla.org/systemprincipal;1"].createInstance(Ci.nsIPrincipal);
        storage.addLogEventListener(this.consoleObserver, systemPrincipal);
        this._usingStorageListener = true;
      } catch {}
      if (this._usingStorageListener && typeof storage.getEvents === "function") {
        for (const id of [String(innerId), innerId]) {
          try {
            const events = storage.getEvents(id);
            if (events?.length) {
              for (const event of events) {
                this.consoleObserver(event);
              }
              break;
            }
          } catch {}
        }
      }
    }
    if (!this._usingStorageListener) {
      this.consoleStorage = null;
      try {
        Services.obs.addObserver(this.consoleObserver, "console-api-log-event");
      } catch {}
    }

    this.onWindowError = event => {
      try {
        if (!this._hasActiveSession()) {
          return;
        }
        this._emit({
          level: "error",
          text: String(event?.message ?? event?.error?.message ?? "Uncaught error"),
          source: String(event?.filename ?? ""),
          line: numberOrZero(event?.lineno),
          column: numberOrZero(event?.colno),
          timestamp: Date.now(),
          stack: String(event?.error?.stack ?? ""),
        });
      } catch {}
    };
    this.onUnhandledRejection = event => {
      try {
        if (!this._hasActiveSession()) {
          return;
        }
        const reason = event?.reason;
        const text = typeof reason?.message === "string"
          ? reason.message
          : formatArg(reason ?? "Unhandled promise rejection");
        this._emit({
          level: "error",
          text: `UnhandledRejection: ${text}`,
          source: String(win?.document?.location?.href ?? ""),
          line: 0,
          column: 0,
          timestamp: Date.now(),
          stack: String(reason?.stack ?? ""),
        });
      } catch {}
    };
    try {
      win.addEventListener("error", this.onWindowError, true);
      win.addEventListener("unhandledrejection", this.onUnhandledRejection, true);
    } catch {}
    return true;
  }

  dispose() {
    if (!this.active) {
      return;
    }
    this.active = false;
    if (this.consoleObserver) {
      try {
        if (this._usingStorageListener && this.consoleStorage) {
          this.consoleStorage.removeLogEventListener(this.consoleObserver);
        } else {
          Services.obs.removeObserver(this.consoleObserver, "console-api-log-event");
        }
      } catch {}
      this._usingStorageListener = false;
      this.consoleStorage = null;
      this.consoleObserver = null;
    }
    try {
      const win = this.boundWindow ?? this.actor.win;
      if (win && this.onWindowError) {
        win.removeEventListener("error", this.onWindowError, true);
      }
      if (win && this.onUnhandledRejection) {
        win.removeEventListener("unhandledrejection", this.onUnhandledRejection, true);
      }
    } catch {}
    this.onWindowError = null;
    this.onUnhandledRejection = null;
    this.boundWindow = null;
    this.boundInnerWindowId = 0;
  }
}
