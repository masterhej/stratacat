(function () {
  "use strict";

  const FALLBACK_PRESETS = Object.freeze({
    midnight: Object.freeze({ bgHex: "#14171f", fgHex: "#e8edf5" }),
    obsidian: Object.freeze({ bgHex: "#181a1b", fgHex: "#e8e6e3" }),
    amoled: Object.freeze({ bgHex: "#000000", fgHex: "#e6e6e6" }),
    slate: Object.freeze({ bgHex: "#1e232b", fgHex: "#e2e8f0" }),
    warm: Object.freeze({ bgHex: "#1c1917", fgHex: "#e7e1d8" }),
  });

  const MODE_LABELS = Object.freeze({
    dynamic: "Dynamic",
    filter: "Filter",
    off: "Off",
  });

  const QUICK_MODES = Object.freeze(["off", "dynamic", "filter"]);

  function errorText(error) {
    if (error && typeof error.message === "string" && error.message) {
      return error.message;
    }
    return "The dark mode request failed.";
  }

  function initOptions(options = {}) {
    const doc = options.doc || globalThis.document;
    const browserApi = options.browserApi || globalThis.browser;
    const ui = options.ui || globalThis.StratacatDarkUI;
    if (!doc || typeof doc.getElementById !== "function") {
      throw new TypeError("initOptions requires a document");
    }
    if (!browserApi || !browserApi.runtime || typeof browserApi.runtime.sendMessage !== "function") {
      throw new TypeError("initOptions requires a browser runtime API");
    }
    if (!ui || typeof ui.createDarkModeEditor !== "function") {
      throw new TypeError("initOptions requires StratacatDarkUI");
    }

    const nodes = {
      editor: doc.getElementById("global-editor"),
      globalStatus: doc.getElementById("global-status"),
      search: doc.getElementById("rule-search"),
      rulesBody: doc.getElementById("site-rules-body"),
      rulesEmpty: doc.getElementById("rules-empty"),
      rulesStatus: doc.getElementById("rules-status"),
      exportButton: doc.getElementById("export-json"),
      importFile: doc.getElementById("import-file"),
      importText: doc.getElementById("import-text"),
      importButton: doc.getElementById("import-json"),
      backupStatus: doc.getElementById("backup-status"),
    };

    const state = {
      ready: false,
      version: 1,
      globalDefault: null,
      siteRules: {},
      presets: options.presets ||
        (globalThis.StratacatDarkCore && globalThis.StratacatDarkCore.DARK_SURFACE_PRESETS) ||
        FALLBACK_PRESETS,
    };
    let draftGlobal = null;
    let renderEditor = () => {};

    function request(message) {
      return browserApi.runtime.sendMessage(message).then(response => {
        if (response && response.ok === false) {
          throw new Error(response.error || "The dark mode request failed.");
        }
        return response;
      });
    }

    function setStatus(node, text, tone) {
      node.textContent = text || "";
      if (tone) {
        node.setAttribute("data-tone", tone);
      } else {
        node.removeAttribute("data-tone");
      }
    }

    function showError(node, error) {
      setStatus(node, errorText(error), "error");
    }

    function removeChildren(parent) {
      while (parent.firstChild) {
        parent.removeChild(parent.firstChild);
      }
    }

    function currentGlobalConfig() {
      return draftGlobal || state.globalDefault || {};
    }

    function installEditor(presets) {
      removeChildren(nodes.editor);
      renderEditor = ui.createDarkModeEditor(nodes.editor, presets, editGlobalConfig);
      renderEditor(currentGlobalConfig(), { disabled: !state.ready });
    }

    function extractState(response) {
      if (!response || typeof response !== "object") {
        return null;
      }
      if (response.state && typeof response.state === "object") {
        return response.state;
      }
      return response;
    }

    function applyState(nextState) {
      if (!nextState || typeof nextState !== "object") {
        return;
      }
      if (nextState.globalDefault && typeof nextState.globalDefault === "object") {
        state.globalDefault = nextState.globalDefault;
      }
      if (nextState.siteRules && typeof nextState.siteRules === "object") {
        state.siteRules = nextState.siteRules;
      }
      if (nextState.version !== undefined) {
        state.version = nextState.version;
      }
    }

    function surfaceLabel(surface) {
      if (surface === "custom") {
        return "Custom";
      }
      return (ui.SURFACE_LABELS && ui.SURFACE_LABELS[surface]) || surface || "Unknown";
    }

    function appendTextCell(row, text, className) {
      const cell = doc.createElement("td");
      if (className) {
        cell.className = className;
      }
      cell.textContent = text;
      row.append(cell);
      return cell;
    }

    function renderRules() {
      removeChildren(nodes.rulesBody);
      const query = nodes.search.value || "";
      const entries = ui.filterSiteRules(state.siteRules, query);
      nodes.rulesEmpty.hidden = entries.length > 0;
      nodes.rulesEmpty.textContent = query.trim()
        ? "No site overrides match this search."
        : "No site overrides have been created yet.";

      for (const [siteKey, config] of entries) {
        const rule = config || {};
        const row = doc.createElement("tr");
        row.setAttribute("data-site-key", siteKey);
        appendTextCell(row, siteKey, "site-key");
        appendTextCell(row, MODE_LABELS[rule.mode] || rule.mode || "Unknown");
        appendTextCell(row, surfaceLabel(rule.surface));

        const switchCell = doc.createElement("td");
        const switchBox = doc.createElement("div");
        switchBox.className = "rule-mode-switch";
        switchBox.setAttribute("role", "group");
        switchBox.setAttribute("aria-label", "Quick switch for " + siteKey);
        for (const mode of QUICK_MODES) {
          const button = doc.createElement("button");
          button.type = "button";
          button.className = "rule-mode-button";
          button.textContent = MODE_LABELS[mode];
          button.setAttribute("data-mode", mode);
          button.setAttribute("aria-pressed", String(rule.mode === mode));
          button.addEventListener("click", () => setRuleMode(siteKey, mode));
          switchBox.append(button);
        }
        switchCell.append(switchBox);
        row.append(switchCell);

        const actionsCell = doc.createElement("td");
        const remove = doc.createElement("button");
        remove.type = "button";
        remove.className = "remove-rule";
        remove.textContent = "Remove";
        remove.addEventListener("click", () => removeRule(siteKey));
        actionsCell.append(remove);
        row.append(actionsCell);
        nodes.rulesBody.append(row);
      }
    }

    function renderAll() {
      renderEditor(currentGlobalConfig(), { disabled: !state.ready });
      renderRules();
    }

    function saveGlobalDefault(config) {
      return request({ type: "SET_GLOBAL_DEFAULT", config }).then(response => {
        const nextGlobal = (response && response.globalDefault) ||
          (response && response.state && response.state.globalDefault);
        if (nextGlobal && typeof nextGlobal === "object") {
          state.globalDefault = nextGlobal;
        }
        if (draftGlobal === config) {
          draftGlobal = null;
        }
        setStatus(nodes.globalStatus, "Global default saved.", "success");
        renderAll();
      }).catch(error => {
        if (draftGlobal === config) {
          draftGlobal = null;
        }
        showError(nodes.globalStatus, error);
        renderAll();
      });
    }

    const saver = ui.createDebouncedSaver({
      delayMs: 200,
      setTimer: options.setTimer,
      clearTimer: options.clearTimer,
      onSave: saveGlobalDefault,
    });

    function editGlobalConfig(patch, live) {
      if (!state.ready) {
        renderAll();
        return;
      }
      draftGlobal = { ...currentGlobalConfig(), ...patch };
      renderAll();
      saver(draftGlobal, live);
    }

    function setRuleMode(siteKey, mode) {
      const current = state.siteRules[siteKey];
      if (!current || current.mode === mode) {
        renderRules();
        return;
      }
      const config = { ...current, mode };
      setStatus(nodes.rulesStatus, "Saving site rule...");
      request({ type: "SET_SITE_RULE", siteKey, config }).then(response => {
        if (response && response.siteRules) {
          state.siteRules = response.siteRules;
        }
        setStatus(nodes.rulesStatus, "Site rule saved.", "success");
        renderRules();
      }).catch(error => {
        showError(nodes.rulesStatus, error);
        renderRules();
      });
    }

    function removeRule(siteKey) {
      setStatus(nodes.rulesStatus, "Removing site rule...");
      request({ type: "DELETE_SITE_RULE", siteKey }).then(response => {
        if (response && response.siteRules) {
          state.siteRules = response.siteRules;
        }
        setStatus(nodes.rulesStatus, "Site rule removed.", "success");
        renderRules();
      }).catch(error => {
        showError(nodes.rulesStatus, error);
        renderRules();
      });
    }

    function downloadJson(json) {
      const view = doc.defaultView || globalThis;
      const BlobType = view.Blob || globalThis.Blob;
      const urlApi = view.URL || globalThis.URL;
      if (!BlobType || !urlApi || typeof urlApi.createObjectURL !== "function") {
        nodes.importText.value = json;
        setStatus(nodes.backupStatus, "Direct download is unavailable, so the backup was placed in the text area.", "error");
        return false;
      }
      const blob = new BlobType([json], { type: "application/json" });
      const url = urlApi.createObjectURL(blob);
      const link = doc.createElement("a");
      link.href = url;
      link.download = "stratacat-darkmode-settings.json";
      (doc.body || doc.documentElement).append(link);
      link.click();
      if (typeof link.remove === "function") {
        link.remove();
      } else if (link.parentNode) {
        link.parentNode.removeChild(link);
      }
      const revoke = () => urlApi.revokeObjectURL(url);
      if (typeof view.setTimeout === "function") {
        view.setTimeout(revoke, 0);
      } else {
        revoke();
      }
      return true;
    }

    function exportBackup() {
      const json = ui.exportSettingsJson({
        version: 1,
        globalDefault: state.globalDefault,
        siteRules: state.siteRules,
      });
      if (downloadJson(json)) {
        setStatus(nodes.backupStatus, "Backup exported.", "success");
      }
    }

    function readFileText(file) {
      if (file && typeof file.text === "function") {
        return file.text();
      }
      const view = doc.defaultView || globalThis;
      if (!view.FileReader) {
        return Promise.reject(new Error("This browser cannot read the selected file."));
      }
      return new Promise((resolve, reject) => {
        const reader = new view.FileReader();
        reader.addEventListener("load", () => resolve(String(reader.result || "")));
        reader.addEventListener("error", () => reject(reader.error || new Error("Could not read the selected file.")));
        reader.readAsText(file);
      });
    }

    function importBackup() {
      const raw = nodes.importText.value.trim();
      if (!raw) {
        setStatus(nodes.backupStatus, "Paste or choose a JSON backup before importing.", "error");
        return;
      }
      let payload;
      try {
        payload = JSON.parse(raw);
      } catch {
        setStatus(nodes.backupStatus, "Import failed: the backup is not valid JSON.", "error");
        return;
      }
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        setStatus(nodes.backupStatus, "Import failed: the backup must contain a JSON object.", "error");
        return;
      }
      setStatus(nodes.backupStatus, "Importing backup...");
      const hadPending = saver.pending;
      saver.cancel();
      if (hadPending) {
        draftGlobal = null;
        renderAll();
      }
      request({ type: "IMPORT_STATE", payload }).then(response => {
        applyState(extractState(response));
        draftGlobal = null;
        renderAll();
        setStatus(nodes.backupStatus, "Settings imported successfully.", "success");
      }).catch(error => {
        showError(nodes.backupStatus, error);
      });
    }

    nodes.search.addEventListener("input", renderRules);
    nodes.exportButton.addEventListener("click", exportBackup);
    nodes.importButton.addEventListener("click", importBackup);
    nodes.importFile.addEventListener("change", () => {
      const file = nodes.importFile.files && nodes.importFile.files[0];
      if (!file) {
        return;
      }
      readFileText(file).then(text => {
        nodes.importText.value = text;
        setStatus(nodes.backupStatus, "File loaded. Choose Import JSON to apply it.", "success");
      }).catch(error => {
        showError(nodes.backupStatus, error);
      }).finally(() => {
        nodes.importFile.value = "";
      });
    });

    function flushPending() {
      saver.flush();
    }

    const hostWindow = options.hostWindow || doc.defaultView || globalThis;
    if (hostWindow && typeof hostWindow.addEventListener === "function") {
      hostWindow.addEventListener("pagehide", flushPending);
      hostWindow.addEventListener("unload", flushPending);
    }

    function refresh() {
      return request({ type: "GET_ALL_STATE" }).then(response => {
        applyState(extractState(response));
        if (response && response.presets && response.presets !== state.presets) {
          state.presets = response.presets;
          installEditor(state.presets);
        }
        state.ready = true;
        setStatus(nodes.globalStatus, "");
        renderAll();
        return state;
      }).catch(error => {
        state.ready = false;
        renderAll();
        showError(nodes.globalStatus, error);
        return state;
      });
    }

    installEditor(state.presets);
    setStatus(nodes.globalStatus, "Loading...");
    renderRules();
    const ready = refresh();

    return {
      refresh,
      flush: flushPending,
      getState: () => ({
        version: state.version,
        globalDefault: state.globalDefault,
        siteRules: state.siteRules,
        ready: state.ready,
      }),
      ready,
      destroy() {
        if (hostWindow && typeof hostWindow.removeEventListener === "function") {
          hostWindow.removeEventListener("pagehide", flushPending);
          hostWindow.removeEventListener("unload", flushPending);
        }
        saver.cancel();
      },
    };
  }

  globalThis.initOptions = initOptions;
  globalThis.StratacatDarkOptions = Object.freeze({ initOptions });

  if (globalThis.document && typeof globalThis.document.getElementById === "function" &&
      globalThis.document.getElementById("global-editor")) {
    initOptions();
  }
}());
