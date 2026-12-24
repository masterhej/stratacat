(function () {
  "use strict";

  const FALLBACK_PRESETS = Object.freeze({
    midnight: Object.freeze({ bgHex: "#14171f", fgHex: "#e8edf5" }),
    obsidian: Object.freeze({ bgHex: "#181a1b", fgHex: "#e8e6e3" }),
    amoled: Object.freeze({ bgHex: "#000000", fgHex: "#e6e6e6" }),
    slate: Object.freeze({ bgHex: "#1e232b", fgHex: "#e2e8f0" }),
    warm: Object.freeze({ bgHex: "#1c1917", fgHex: "#e7e1d8" }),
  });

  function errorText(error) {
    if (error && typeof error.message === "string" && error.message) {
      return error.message;
    }
    return "The dark mode request failed.";
  }

  function initPopup(options = {}) {
    const doc = options.doc || globalThis.document;
    const browserApi = options.browserApi || globalThis.browser;
    const ui = options.ui || globalThis.StratacatDarkUI;
    if (!doc || typeof doc.getElementById !== "function") {
      throw new TypeError("initPopup requires a document");
    }
    if (!browserApi || !browserApi.runtime || typeof browserApi.runtime.sendMessage !== "function") {
      throw new TypeError("initPopup requires a browser runtime API");
    }
    if (!ui || typeof ui.createDarkModeEditor !== "function") {
      throw new TypeError("initPopup requires StratacatDarkUI");
    }

    const nodes = {
      scopeSite: doc.getElementById("scope-site"),
      scopeGlobal: doc.getElementById("scope-global"),
      hostname: doc.getElementById("popup-hostname"),
      status: doc.getElementById("popup-status"),
      enabled: doc.getElementById("site-enabled"),
      editor: doc.getElementById("popup-editor"),
      message: doc.getElementById("popup-message"),
      reset: doc.getElementById("reset-site"),
      openOptions: doc.getElementById("open-options"),
    };

    const state = {
      ready: false,
      tabId: undefined,
      eligible: false,
      siteKey: "",
      url: "",
      config: null,
      globalDefault: null,
      hasSiteRule: false,
      source: "global",
      autoSkipped: false,
      overflowFallback: false,
      scope: "site",
      drafts: { site: null, global: null },
      presets: options.presets ||
        (globalThis.StratacatDarkCore && globalThis.StratacatDarkCore.DARK_SURFACE_PRESETS) ||
        FALLBACK_PRESETS,
    };

    let renderEditor = () => {};
    let pendingScope = null;

    function request(message) {
      return browserApi.runtime.sendMessage(message).then(response => {
        if (response && response.ok === false) {
          throw new Error(response.error || "The dark mode request failed.");
        }
        return response;
      });
    }

    function setMessage(text, tone) {
      nodes.message.textContent = text || "";
      if (tone) {
        nodes.message.setAttribute("data-tone", tone);
      } else {
        nodes.message.removeAttribute("data-tone");
      }
    }

    function showError(error) {
      setMessage(errorText(error), "error");
    }

    function removeChildren(parent) {
      while (parent.firstChild) {
        parent.removeChild(parent.firstChild);
      }
    }

    function currentConfig(scope = state.scope) {
      return state.drafts[scope] || (scope === "site" ? state.config : state.globalDefault) || {};
    }

    function syncInfoMessage() {
      if (nodes.message.getAttribute("data-tone") === "error") {
        return;
      }
      if (state.ready && state.scope === "site" && state.eligible && !state.siteKey) {
        setMessage("Local files use the global default. Switch to Global default to edit.");
      } else {
        setMessage("");
      }
    }

    function canEditSite() {
      return Boolean(state.ready && state.eligible && state.siteKey);
    }

    function editorDisabled() {
      if (!state.ready) {
        return true;
      }
      return state.scope === "site" && !canEditSite();
    }

    function installEditor(presets) {
      removeChildren(nodes.editor);
      renderEditor = ui.createDarkModeEditor(nodes.editor, presets, editConfig);
      renderEditor(currentConfig(), { disabled: editorDisabled() });
    }

    function applyTabState(payload) {
      const source = payload && payload.state && typeof payload.state === "object" ? payload.state : payload;
      if (!source || typeof source !== "object") {
        return;
      }
      if (source.tabId !== undefined) {
        state.tabId = source.tabId;
      }
      if (source.eligible !== undefined) {
        state.eligible = Boolean(source.eligible);
      }
      if (source.siteKey !== undefined) {
        state.siteKey = source.siteKey || "";
      }
      if (source.url !== undefined) {
        state.url = source.url || "";
      }
      if (source.config) {
        state.config = source.config;
      }
      if (source.globalDefault) {
        state.globalDefault = source.globalDefault;
      }
      if (source.hasSiteRule !== undefined) {
        state.hasSiteRule = Boolean(source.hasSiteRule);
      }
      if (source.source !== undefined) {
        state.source = source.source || "global";
      }
      if (source.autoSkipped !== undefined) {
        state.autoSkipped = Boolean(source.autoSkipped);
      }
      if (source.overflowFallback !== undefined) {
        state.overflowFallback = Boolean(source.overflowFallback);
      }
      if (source.presets && source.presets !== state.presets) {
        state.presets = source.presets;
        installEditor(state.presets);
      }
    }

    function render() {
      const effectiveSiteConfig = state.drafts.site || state.config;
      const siteEditable = canEditSite();
      nodes.scopeSite.setAttribute("aria-pressed", String(state.scope === "site"));
      nodes.scopeGlobal.setAttribute("aria-pressed", String(state.scope === "global"));
      nodes.hostname.textContent = state.siteKey || (state.eligible ? "Local file" : "This page");

      const status = ui.formatSiteStatus({
        eligible: state.eligible,
        siteKey: state.ready ? state.siteKey : undefined,
        config: effectiveSiteConfig,
        autoSkipped: state.autoSkipped,
        overflowFallback: state.overflowFallback,
        source: state.drafts.site ? "site" : state.source,
      });
      nodes.status.textContent = status.text;
      nodes.status.setAttribute("data-tone", status.tone);

      nodes.enabled.checked = Boolean(state.eligible && effectiveSiteConfig && effectiveSiteConfig.mode !== "off");
      nodes.enabled.disabled = !siteEditable;
      nodes.reset.disabled = !siteEditable || (!state.hasSiteRule && !state.drafts.site);
      renderEditor(currentConfig(), { disabled: editorDisabled() });
    }

    function tabMessage(type, extra = {}) {
      const message = { type, ...extra };
      if (state.tabId !== undefined) {
        message.tabId = state.tabId;
      }
      return message;
    }

    function saveSiteConfig(config) {
      if (!state.siteKey) {
        if (state.drafts.site === config) {
          state.drafts.site = null;
        }
        return Promise.resolve();
      }
      return request(tabMessage("SET_SITE_CONFIG", { siteKey: state.siteKey, config })).then(response => {
        applyTabState(response);
        if (state.drafts.site === config) {
          state.drafts.site = null;
        }
        setMessage("");
        syncInfoMessage();
        render();
      }).catch(error => {
        if (state.drafts.site === config) {
          state.drafts.site = null;
        }
        showError(error);
        render();
      });
    }

    function saveGlobalDefault(config) {
      return request({ type: "SET_GLOBAL_DEFAULT", config }).then(response => {
        const responseState = response && response.state && typeof response.state === "object"
          ? response.state
          : null;
        if (response && response.globalDefault) {
          state.globalDefault = response.globalDefault;
        } else if (responseState && responseState.globalDefault) {
          state.globalDefault = responseState.globalDefault;
        }
        if (responseState && (
          responseState.config !== undefined ||
          responseState.tabId !== undefined ||
          responseState.siteKey !== undefined ||
          responseState.hasSiteRule !== undefined ||
          responseState.eligible !== undefined
        )) {
          applyTabState(responseState);
        } else if (!state.hasSiteRule && state.eligible && state.globalDefault) {
          state.config = state.globalDefault;
        }
        if (state.drafts.global === config) {
          state.drafts.global = null;
        }
        setMessage("");
        syncInfoMessage();
        render();
      }).catch(error => {
        if (state.drafts.global === config) {
          state.drafts.global = null;
        }
        showError(error);
        render();
      });
    }

    const saver = ui.createDebouncedSaver({
      delayMs: 200,
      setTimer: options.setTimer,
      clearTimer: options.clearTimer,
      onPreview(edit) {
        if (edit.scope !== "site" || !state.siteKey) {
          return;
        }
        request(tabMessage("PREVIEW_SITE", { siteKey: state.siteKey, config: edit.config })).catch(showError);
      },
      onSave(edit) {
        pendingScope = null;
        return edit.scope === "site" ? saveSiteConfig(edit.config) : saveGlobalDefault(edit.config);
      },
    });

    function flushPending() {
      const result = saver.flush();
      if (!saver.pending) {
        pendingScope = null;
      }
      return result;
    }

    function editConfig(patch, live) {
      if (editorDisabled()) {
        render();
        return;
      }
      const scope = state.scope;
      const config = { ...currentConfig(scope), ...patch };
      state.drafts[scope] = config;
      render();
      if (pendingScope && pendingScope !== scope) {
        flushPending();
      }
      pendingScope = scope;
      saver({ scope, config }, live);
      if (!saver.pending) {
        pendingScope = null;
      }
    }

    function setScope(scope) {
      if (scope !== "site" && scope !== "global") {
        return;
      }
      if (state.scope !== scope) {
        flushPending();
        state.scope = scope;
      }
      syncInfoMessage();
      render();
    }

    nodes.scopeSite.addEventListener("click", () => setScope("site"));
    nodes.scopeGlobal.addEventListener("click", () => setScope("global"));

    nodes.enabled.addEventListener("change", () => {
      if (!canEditSite()) {
        render();
        return;
      }
      Promise.resolve(flushPending()).then(() => {
        const draftAtToggle = state.drafts.site;
        return request(tabMessage("TOGGLE_SITE")).then(response => {
          applyTabState(response);
          if (state.drafts.site === draftAtToggle) {
            state.drafts.site = null;
          }
          render();
        });
      }).catch(error => {
        showError(error);
        render();
      });
    });

    nodes.reset.addEventListener("click", () => {
      if (!canEditSite() || (!state.hasSiteRule && !state.drafts.site)) {
        render();
        return;
      }
      let flushPromise = Promise.resolve();
      if (saver.pending && pendingScope === "site") {
        saver.cancel();
        pendingScope = null;
      } else if (saver.pending) {
        flushPromise = Promise.resolve(flushPending());
      }
      state.drafts.site = null;
      if (!state.hasSiteRule) {
        render();
        return;
      }
      flushPromise.then(() => request(tabMessage("RESET_SITE_CONFIG", { siteKey: state.siteKey }))).then(response => {
        applyTabState(response);
        render();
      }).catch(error => {
        showError(error);
        render();
      });
    });

    nodes.openOptions.addEventListener("click", () => {
      const open = browserApi.runtime.openOptionsPage;
      if (typeof open === "function") {
        Promise.resolve(open.call(browserApi.runtime)).catch(showError);
      }
    });

    const hostWindow = options.hostWindow || doc.defaultView || globalThis;
    if (hostWindow && typeof hostWindow.addEventListener === "function") {
      hostWindow.addEventListener("pagehide", flushPending);
      hostWindow.addEventListener("unload", flushPending);
    }

    function refresh() {
      return request({ type: "GET_TAB_STATE" }).then(response => {
        applyTabState(response);
        state.ready = true;
        setMessage("");
        syncInfoMessage();
        render();
        return state;
      }).catch(error => {
        state.ready = false;
        render();
        showError(error);
        return state;
      });
    }

    installEditor(state.presets);
    setMessage("Loading...");
    render();
    const ready = refresh();

    return {
      refresh,
      flush: flushPending,
      getState: () => ({ ...state, drafts: { ...state.drafts } }),
      ready,
      destroy() {
        if (hostWindow && typeof hostWindow.removeEventListener === "function") {
          hostWindow.removeEventListener("pagehide", flushPending);
          hostWindow.removeEventListener("unload", flushPending);
        }
        saver.cancel();
        pendingScope = null;
      },
    };
  }

  globalThis.initPopup = initPopup;
  globalThis.StratacatDarkPopup = Object.freeze({ initPopup });

  if (globalThis.document && typeof globalThis.document.getElementById === "function" &&
      globalThis.document.getElementById("popup-editor")) {
    initPopup();
  }
}());
