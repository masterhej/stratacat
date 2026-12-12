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

    const formatArg = arg => {
      if (typeof arg === "string") {
        return arg;
      }
      if (arg === null || arg === undefined || typeof arg !== "object") {
        return String(arg);
      }
      try {
        return JSON.stringify(arg);
      } catch {
        try {
          return String(arg);
        } catch {
          return "[object]";
        }
      }
    };

    this.consoleObserver = subject => {
      try {
        // During handoff there may temporarily be no active job. Drop events
        // but keep the observer registered; didDestroy() owns teardown (#46).
        if (!this._hasActiveSession()) {
          return;
        }
        const msg = subject?.wrappedJSObject ?? subject;
        if (!msg || numberOrZero(msg.innerID) !== this.actor.innerWindowId) {
          return;
        }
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
      Services.obs.addObserver(this.consoleObserver, "console-api-log-event");
    } catch {}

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
        Services.obs.removeObserver(this.consoleObserver, "console-api-log-event");
      } catch {}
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
