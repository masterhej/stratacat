/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

"use strict";

const AGENT_WATCH_INTERVAL_MS = 1200;

var BrandDrawer = class {
  constructor(controller, parent) {
    this.controller = controller;
    this.version = 0;
    this.view = "bookmarks";
    this.isOpen = false;
    this.clearingHistory = new Set();
    this.watchBrandUuid = null;
    this.agentSelectedTabId = null;
    this.agentSnapshot = null;
    this.agentSnapshotBrandUuid = null;
    this.agentPreviewURL = null;
    this.agentFrameError = false;
    this.agentImageElement = null;
    this.agentRenderedSignature = null;
    this.agentWatchTimer = null;
    this.agentWatchGeneration = 0;
    this.dataBrandUuid = null;
    this.libraryRequestBrand = null;
    this.librarySignature = null;
    this.root = controller.element("aside", "brandbrowser-drawer");
    this.root.id = "brandbrowser-drawer";
    this.root.inert = true;
    this.root.setAttribute("aria-labelledby", "brandbrowser-drawer-title");

    const header = controller.element("header", "brandbrowser-drawer-header");
    this.title = controller.element("h2");
    this.title.id = "brandbrowser-drawer-title";
    this.closeButton = controller.button("close-drawer", () => this.close(), "brandbrowser-drawer-close");
    this.closeButton.textContent = "×";
    header.append(this.title, this.closeButton);

    const navigation = controller.label(controller.element("nav", "brandbrowser-drawer-nav"), "drawer-views");
    this.buttons = new Map();
    for (const view of ["bookmarks", "history", "downloads", "agent"]) {
      const button = controller.button("drawer-" + view, () => this.selectView(view));
      this.buttons.set(view, button);
      navigation.append(button);
    }

    this.historyActions = controller.element("div", "brandbrowser-drawer-actions");
    this.search = controller.label(controller.element("input"), "history-search");
    this.search.type = "search";
    this.search.addEventListener("input", () => this.render());
    this.clearButton = controller.button("history-clear", () => controller.run(async () => {
      const uuid = controller.active_brand_uuid;
      if (!uuid || !this.data?.history?.length || this.clearingHistory.has(uuid)) {
        return;
      }
      this.clearingHistory.add(uuid);
      this.clearButton.disabled = true;
      try {
        await controller.backend.clearBrandHistory(uuid);
      } finally {
        this.clearingHistory.delete(uuid);
        if (uuid === controller.active_brand_uuid) {
          await this.refresh();
        }
      }
    }));
    this.historyActions.append(this.search, this.clearButton);

    this.reveal = controller.button("open-download-folder", () => controller.run(() => {
      const directory = this.downloadDirectory;
      if (directory && this.data) {
        controller.revealDirectory(directory);
      }
    }));
    this.results = controller.element("div", "brandbrowser-drawer-results");
    this.root.append(header, navigation, this.historyActions, this.reveal, this.results);
    parent.append(this.root);
    controller.listen(this.root, "keydown", event => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        this.close();
      }
    });
  }

  open() {
    if (this.isOpen || this.controller.singleProfileMode) {
      return false;
    }
    this.isOpen = true;
    this.root.inert = false;
    this.root.classList.add("is-open");
    this.controller.rail.setDrawerOpen(true);
    return true;
  }

  toggle() {
    if (this.isOpen) {
      this.close();
    } else if (this.controller.activeBrand && this.open()) {
      this.onBrandChanged();
      this.closeButton.focus();
    }
  }

  close(restoreFocus = true) {
    if (!this.isOpen) {
      return;
    }
    this.stopAgentWatch();
    this.isOpen = false;
    this.version++;
    this.data = null;
    this.dataBrandUuid = null;
    this.libraryRequestBrand = null;
    this.librarySignature = null;
    this.agentSnapshot = null;
    this.agentSnapshotBrandUuid = null;
    this.agentPreviewURL = null;
    this.agentFrameError = false;
    this.agentImageElement = null;
    this.agentRenderedSignature = null;
    this.results.replaceChildren();
    this.root.inert = true;
    this.root.classList.remove("is-open");
    this.controller.rail.setDrawerOpen(false);
    if (restoreFocus) {
      this.controller.rail.libraryButton.focus();
    }
  }

  onBrandChanged() {
    this.search.value = "";
    this.data = null;
    this.dataBrandUuid = null;
    if (!this.controller.activeBrand) {
      this.close(false);
      return;
    }
    if (this.view === "agent") {
      this.startAgentWatch();
      this.render();
      return;
    }
    this.refresh();
  }

  onAgentStatusChanged() {
    if (this.agentWatchVisible()) {
      this.startAgentWatch();
    } else if (this.isOpen) {
      this.updateAgentButton();
    }
  }

  updateAgentButton() {
    const uuid = this.controller.active_brand_uuid;
    const state = uuid ? this.agentState(uuid) : "idle";
    this.buttons.get("agent").hidden = this.view !== "agent" && state === "idle";
  }

  async refresh() {
    if (!this.isOpen) {
      return;
    }
    const { controller } = this;
    const brand = controller.activeBrand;
    if (!brand) {
      this.close(false);
      return;
    }
    if (this.view === "agent") {
      this.render();
      return;
    }
    const version = ++this.version;
    this.failed = false;
    this.libraryRequestBrand = brand.uuid;
    this.render();
    try {
      const data = await controller.backend.getBrandLibrary(brand.uuid);
      if (version === this.version && brand.uuid === controller.active_brand_uuid) {
        this.data = data;
        this.dataBrandUuid = brand.uuid;
        this.render();
      }
    } catch {
      if (version === this.version && brand.uuid === controller.active_brand_uuid) {
        this.data = null;
        this.dataBrandUuid = null;
        this.failed = true;
        this.render();
      }
    } finally {
      if (version === this.version) {
        this.libraryRequestBrand = null;
      }
    }
  }

  selectView(view) {
    if (view === "agent") {
      const activeUuid = this.controller.active_brand_uuid;
      if (activeUuid && this.agentState(activeUuid) !== "idle") {
        this.watchBrandUuid = activeUuid;
      }
      if (!this.watchBrandUuid) {
        this.watchBrandUuid = activeUuid;
      }
      if (this.agentSnapshotBrandUuid !== this.watchBrandUuid) {
        this.agentSnapshot = null;
        this.agentSnapshotBrandUuid = null;
        this.agentPreviewURL = null;
        this.agentFrameError = false;
        this.agentSelectedTabId = null;
      }
    }
    this.view = view;
    if (view === "agent") {
      this.startAgentWatch();
      this.render();
    } else {
      this.stopAgentWatch();
      const activeUuid = this.controller.active_brand_uuid;
      if (this.dataBrandUuid !== activeUuid && this.libraryRequestBrand !== activeUuid) {
        this.refresh();
      } else {
        this.render();
      }
    }
  }

  get downloadDirectory() {
    return this.data?.downloadDir || this.controller.activeBrand?.downloadDir;
  }

  agentState(uuid) {
    const state = this.controller.backend.getBrandStatus?.(uuid)?.agent;
    return ["active", "paused", "handoff"].includes(state) ? state : "idle";
  }

  openAgentWatch(brandUuid) {
    if (this.controller.singleProfileMode) {
      return;
    }
    const brand = this.controller.brandsByUuid.get(brandUuid);
    if (!brand) {
      return;
    }
    if (this.watchBrandUuid !== brandUuid) {
      this.watchBrandUuid = brandUuid;
      this.agentSelectedTabId = null;
      this.agentSnapshot = null;
      this.agentSnapshotBrandUuid = null;
      this.agentPreviewURL = null;
      this.agentFrameError = false;
    }
    this.view = "agent";
    if (this.open()) {
      this.closeButton.focus();
    }
    this.startAgentWatch();
    this.render();
  }

  agentWatchVisible() {
    return this.isOpen && this.view === "agent" && Boolean(this.watchBrandUuid) &&
      this.root.classList.contains("is-open");
  }

  clearAgentWatchTimer() {
    if (this.agentWatchTimer == null) {
      return;
    }
    const window = this.controller.window;
    const clearTimer = window.clearTimeout?.bind(window) ?? globalThis.clearTimeout?.bind(globalThis);
    clearTimer?.(this.agentWatchTimer);
    this.agentWatchTimer = null;
  }

  stopAgentWatch() {
    this.agentWatchGeneration++;
    this.clearAgentWatchTimer();
  }

  startAgentWatch() {
    if (!this.agentWatchVisible()) {
      return;
    }
    this.refreshAgentWatch().catch(() => {});
  }

  async readAgentBackend(backend, method, args) {
    if (typeof method !== "function") {
      return { missing: true, value: null };
    }
    try {
      return { value: await method.apply(backend, args) };
    } catch {
      return { error: true, value: null };
    }
  }

  async refreshAgentWatch() {
    if (!this.agentWatchVisible()) {
      return;
    }
    this.clearAgentWatchTimer();
    const generation = ++this.agentWatchGeneration;
    const uuid = this.watchBrandUuid;
    const backend = this.controller.backend;
    const snapshotMethod = backend.getAgentBrandSnapshot;
    const frameMethod = backend.captureAgentWatchFrame;
    const isCurrent = () => generation === this.agentWatchGeneration &&
      uuid === this.watchBrandUuid && this.agentWatchVisible();
    const brand = this.controller.brandsByUuid.get(uuid);
    if (!brand) {
      return;
    }

    const snapshot = await this.readAgentBackend(backend, snapshotMethod, [uuid]);
    if (!isCurrent()) {
      return;
    }
    this.applyAgentWatchSnapshot(brand, snapshot.value);
    const targetTabId = this.agentSelectedTabId;
    if (targetTabId != null && typeof frameMethod === "function") {
      const isCurrentTarget = () => isCurrent() && this.agentSelectedTabId === targetTabId;
      const frame = await this.readAgentBackend(backend, frameMethod, [uuid, targetTabId]);
      if (!isCurrentTarget()) {
        return;
      }

      // The tab can close during capture before a status notification reaches the drawer.
      const latest = await this.readAgentBackend(backend, snapshotMethod, [uuid]);
      if (!isCurrentTarget()) {
        return;
      }
      this.applyAgentWatchSnapshot(brand, latest.value);
      const frameTabId = frame.value?.tab_id ?? frame.value?.tabId;
      if (isCurrentTarget() && (frameTabId == null || String(frameTabId) === String(targetTabId))) {
        this.agentPreviewURL = this.agentFrameURL(frame.value) ?? this.agentPreviewURL;
        this.agentFrameError = Boolean(frame.error);
        this.updateAgentWatchDisplay();
      }
    }
    if (!snapshot.missing) {
      this.scheduleAgentWatch();
    }
  }

  applyAgentWatchSnapshot(brand, snapshot) {
    this.agentSnapshotBrandUuid = brand.uuid;
    this.agentSnapshot = snapshot;
    const { tabs } = this.agentSnapshotState(brand);
    const selected = tabs.find(tab => tab.key === this.agentSelectedTabId?.toString());
    const tabId = (selected ?? tabs[0])?.value ?? null;
    if (tabId !== this.agentSelectedTabId) {
      this.selectAgentWatchTab(tabId);
    }
    this.updateAgentWatchDisplay();
  }

  selectAgentWatchTab(tabId) {
    this.agentSelectedTabId = tabId;
    this.agentPreviewURL = null;
    this.agentFrameError = false;
  }

  scheduleAgentWatch() {
    if (!this.agentWatchVisible()) {
      return;
    }
    const window = this.controller.window;
    const setTimer = window.setTimeout?.bind(window) ?? globalThis.setTimeout?.bind(globalThis);
    if (!setTimer) {
      return;
    }
    const generation = this.agentWatchGeneration;
    const uuid = this.watchBrandUuid;
    this.agentWatchTimer = setTimer(() => {
      this.agentWatchTimer = null;
      if (generation === this.agentWatchGeneration && uuid === this.watchBrandUuid &&
          this.agentWatchVisible()) {
        this.refreshAgentWatch().catch(() => {});
      }
    }, AGENT_WATCH_INTERVAL_MS);
  }

  agentSnapshotState(brand) {
    const status = this.controller.backend.getBrandStatus?.(brand.uuid) ?? {};
    const snapshot = this.agentSnapshotBrandUuid === brand.uuid ? this.agentSnapshot : null;
    let state = snapshot?.agent;
    if (!state) {
      if (snapshot?.handoff) {
        state = "handoff";
      } else if (snapshot?.paused) {
        state = "paused";
      } else if (["active", "running", "paused", "handoff", "idle"].includes(snapshot?.status)) {
        state = snapshot.status;
      }
    }
    state ??= status.agent;
    if (state === "running") {
      state = "active";
    }
    if (!["active", "paused", "handoff"].includes(state)) {
      state = "idle";
    }
    const reason = snapshot?.agentReason ?? snapshot?.handoff_reason ?? snapshot?.handoff?.reason ??
      snapshot?.reason ?? status.agentReason ?? "";
    const liveTabs = state !== "idle" && Array.isArray(snapshot?.tabs) ? snapshot.tabs : [];
    const tabs = liveTabs.flatMap((tab, index) => {
      const id = tab?.tab_id ?? tab?.tabId ?? tab?.id;
      return id == null ? [] : [{
        value: id,
        key: String(id),
        title: tab?.title || tab?.url || `Tab ${index + 1}`,
        url: tab?.url ?? "",
        state: tab?.state ?? "",
        phase: tab?.phase ?? "",
      }];
    });
    return { state, reason, tabs };
  }

  agentFrameURL(frame) {
    const validURL = url => typeof url === "string" &&
      /^(?:data:image\/(?:png|webp|jpeg);base64,|blob:)/i.test(url);
    if (typeof frame === "string") {
      return validURL(frame) ? frame : null;
    }
    if (!frame || typeof frame !== "object") {
      return null;
    }
    const direct = frame.url ?? frame.dataURL ?? frame.dataUrl;
    if (validURL(direct)) {
      return direct;
    }
    const mime = frame.mime_type ?? frame.mimeType;
    const data = frame.data_base64 ?? frame.dataBase64;
    if (/^image\/(?:png|webp|jpeg)$/i.test(mime ?? "") && typeof data === "string" &&
        /^[\da-z+/]+={0,2}$/i.test(data)) {
      return `data:${mime};base64,${data}`;
    }
    return null;
  }

  agentWatchSignature(brand, frameURL) {
    const backend = this.controller.backend;
    const { state, reason, tabs } = this.agentSnapshotState(brand);
    return JSON.stringify({
      state,
      reason,
      selected: this.agentSelectedTabId == null ? null : String(this.agentSelectedTabId),
      tabs: tabs.map(tab => [tab.key, tab.title, tab.url, tab.state, tab.phase]),
      frame: frameURL ? "frame" : this.agentFrameError ? "error" : "empty",
      capture: typeof backend.captureAgentWatchFrame === "function" &&
        typeof backend.getAgentBrandSnapshot === "function",
      returnTab: typeof backend.returnTab === "function" ||
        typeof backend.returnBrandAgentHandoff === "function",
      takeOver: typeof backend.takeOverBrandAgent === "function",
      pause: typeof backend.pauseBrandAgent === "function",
      resume: typeof backend.resumeBrandAgent === "function",
      stop: typeof backend.stopBrandAgent === "function",
    });
  }

  updateAgentWatchDisplay() {
    if (!this.agentWatchVisible()) {
      return;
    }
    const brand = this.controller.brandsByUuid.get(this.watchBrandUuid);
    if (!brand) {
      return;
    }
    const frameURL = this.agentPreviewURL;
    const signature = this.agentWatchSignature(brand, frameURL);
    if (signature !== this.agentRenderedSignature || !this.results.childElementCount) {
      this.render();
      return;
    }
    if (frameURL && this.agentImageElement?.isConnected) {
      if (this.agentImageElement.src !== frameURL) {
        this.agentImageElement.src = frameURL;
      }
    } else if (frameURL) {
      this.render();
    }
  }

  render() {
    const { controller } = this;
    if (!this.isOpen) {
      return;
    }
    const watchingAgent = this.view === "agent";
    const activeBrand = controller.activeBrand;
    const brand = watchingAgent ? controller.brandsByUuid.get(this.watchBrandUuid) : activeBrand;
    if (!brand) {
      return;
    }
    controller.label(this.title, watchingAgent ? "agent-watch-title" : "drawer-title", { brand: brand.name });
    this.historyActions.hidden = this.view !== "history";
    this.clearButton.disabled = !activeBrand || !this.data?.history?.length ||
      this.clearingHistory.has(activeBrand.uuid);
    this.reveal.hidden = this.view !== "downloads";
    this.reveal.disabled = !this.data || !this.downloadDirectory;
    this.updateAgentButton();
    for (const [view, button] of this.buttons) {
      button.setAttribute("aria-pressed", String(view === this.view));
    }
    if (watchingAgent) {
      this.librarySignature = null;
      this.results.replaceChildren();
      this.renderAgentWatch(brand);
    } else {
      this.renderLibrary(brand);
    }
  }

  renderLibrary(brand) {
    const view = this.view;
    const query = view === "history" ? this.search.value.trim().toLocaleLowerCase() : "";
    const sections = [];
    const data = this.dataBrandUuid === brand.uuid ? this.data : null;
    const status = data ? null : this.failed ? "library-error" : "library-loading";
    if (data) {
      switch (view) {
        case "bookmarks":
          sections.push([data.pinnedApps ?? [], "pinned-apps", "pinned-empty"],
            [data.bookmarks ?? [], "bookmarks-title", "bookmarks-empty"]);
          break;
        case "history": {
          const history = (data.history ?? []).filter(item =>
            [item.title, item.url].some(value => value?.toLocaleLowerCase().includes(query))
          );
          sections.push([history, null, query ? "history-no-results" : "history-empty"]);
          break;
        }
        case "downloads":
          sections.push([data.downloads ?? [], null, "downloads-empty"]);
          break;
      }
    }
    const signature = JSON.stringify([brand.uuid, view, query, status, sections]);
    if (this.librarySignature === signature) {
      return;
    }
    this.librarySignature = signature;

    const focused = this.controller.document.activeElement;
    const focusedKey = this.results.contains(focused) ? focused.dataset.libraryKey : null;
    this.results.replaceChildren();
    if (status) {
      this.results.append(this.empty(status));
      return;
    }
    const rows = new Map();
    for (const [entries, heading, emptyId] of sections) {
      this.addSection(entries, heading, emptyId, rows);
    }
    rows.get(focusedKey)?.focus({ preventScroll: true });
  }

  renderAgentWatch(brand) {
    const { controller } = this;
    const backend = controller.backend;
    const { state, reason, tabs } = this.agentSnapshotState(brand);
    const container = controller.element("section", "brandbrowser-agent-watch");

    const header = controller.element("div", "brandbrowser-agent-watch-header");
    const identity = controller.element("div", "brandbrowser-agent-watch-identity");
    const labels = controller.element("div", "brandbrowser-agent-watch-labels");
    const name = controller.element("strong");
    name.textContent = brand.name;
    labels.append(name);
    identity.append(controller.avatar(brand), labels);
    const pill = controller.element("span", `brandbrowser-agent-pill is-${state}`);
    const pillId = {
      active: "agent-status-running",
      paused: "agent-status-paused",
      handoff: "agent-status-handoff",
      idle: "agent-status-idle",
    }[state];
    controller.label(pill, pillId, { reason, reasonState: reason ? "some" : "none" });
    header.append(identity, pill);
    container.append(header);

    if (tabs.length > 1) {
      const field = controller.element("label", "brandbrowser-field brandbrowser-agent-watch-tabs");
      field.append(controller.label(controller.element("span"), "agent-watch-tab"));
      const select = controller.element("select");
      for (const tab of tabs) {
        const option = controller.element("option");
        option.value = tab.key;
        option.textContent = tab.title;
        select.append(option);
      }
      select.value = this.agentSelectedTabId == null ? tabs[0].key : String(this.agentSelectedTabId);
      select.addEventListener("change", () => {
        this.selectAgentWatchTab(tabs.find(tab => tab.key === select.value)?.value ?? select.value);
        this.render();
        this.startAgentWatch();
      });
      field.append(select);
      container.append(field);
    }

    const targetTabId = tabs.length ? this.agentSelectedTabId : null;
    const preview = controller.element("div", "brandbrowser-agent-watch-frame");
    const frameURL = this.agentPreviewURL;
    if (frameURL) {
      const image = controller.element("img", "brandbrowser-agent-watch-image");
      controller.label(image, "agent-watch-image", { brand: brand.name });
      image.src = frameURL;
      image.draggable = false;
      this.agentImageElement = image;
      preview.append(image);
    } else {
      this.agentImageElement = null;
      const missingCapture = typeof backend.captureAgentWatchFrame !== "function" ||
        typeof backend.getAgentBrandSnapshot !== "function";
      let message = "agent-watch-loading";
      if (state === "idle") {
        message = "agent-watch-idle";
      } else if (targetTabId == null) {
        message = "agent-watch-no-tabs";
      } else if (missingCapture) {
        message = "agent-watch-unavailable";
      } else if (this.agentFrameError) {
        message = "agent-watch-error";
      }
      preview.append(this.empty(message));
    }
    container.append(preview);

    const actions = controller.element("div", "brandbrowser-agent-watch-actions");
    const takeOver = controller.button("agent-watch-take-over", () => controller.run(async () => {
      if (targetTabId != null && typeof backend.takeOverBrandAgent === "function") {
        await backend.takeOverBrandAgent(brand.uuid, targetTabId, controller.window);
        this.close(false);
      }
    }), "brandbrowser-agent-action brandbrowser-primary");
    takeOver.disabled = targetTabId == null || typeof backend.takeOverBrandAgent !== "function";

    const returnMethod = typeof backend.returnTab === "function"
      ? backend.returnTab
      : backend.returnBrandAgentHandoff;
    const selectedTab = tabs.find(t => t.value === targetTabId);
    const tabCanReturn = state === "handoff" ||
      selectedTab?.state === "handoff" ||
      selectedTab?.state === "suspended" ||
      selectedTab?.phase === "yielded";
    const returnToBot = tabCanReturn && typeof returnMethod === "function"
      ? controller.button("agent-watch-return-bot", () => controller.run(async () => {
        await returnMethod.call(backend, brand.uuid, targetTabId, "returned");
        await this.refreshAgentWatch();
      }), "brandbrowser-agent-action brandbrowser-primary")
      : null;

    const pauseMethod = state === "paused" ? "resumeBrandAgent" : "pauseBrandAgent";
    const pauseResume = controller.button(state === "paused" ? "agent-watch-resume" : "agent-watch-pause",
      () => controller.run(async () => {
        if (typeof backend[pauseMethod] === "function") {
          await backend[pauseMethod](brand.uuid);
          await this.refreshAgentWatch();
        }
      }), "brandbrowser-agent-action");
    pauseResume.disabled = typeof backend[pauseMethod] !== "function";

    const stop = controller.button("agent-watch-stop", () => controller.run(async () => {
      if (typeof backend.stopBrandAgent === "function") {
        await backend.stopBrandAgent(brand.uuid);
        this.close(false);
      }
    }), "brandbrowser-agent-action brandbrowser-danger");
    stop.disabled = typeof backend.stopBrandAgent !== "function";
    if (returnToBot) {
      actions.append(returnToBot, takeOver, pauseResume, stop);
    } else {
      actions.append(takeOver, pauseResume, stop);
    }
    container.append(actions);
    this.results.append(container);
    this.agentRenderedSignature = this.agentWatchSignature(brand, frameURL);
  }

  empty(id) {
    const message = this.controller.label(this.controller.element("p", "brandbrowser-empty"), id);
    message.setAttribute("role", "status");
    return message;
  }

  addSection(entries, heading, emptyId, rows) {
    const { controller } = this;
    if (heading) {
      this.results.append(controller.label(controller.element("h3"), heading));
    }
    if (!entries.length) {
      this.results.append(this.empty(emptyId));
      return;
    }
    const uuid = controller.active_brand_uuid;
    const list = controller.element("ul", "brandbrowser-library-list");
    for (const entry of entries) {
      const item = controller.element("li");
      const url = this.view !== "downloads" &&
        (this.view !== "history" || entry.restorable !== false) && controller.webURL(entry.url);
      const row = controller.element(url ? "button" : "div", "brandbrowser-library-row");
      if (url) {
        const key = JSON.stringify([uuid, this.view, heading, entry.id ?? url,
          this.view === "history" ? entry.timestamp : null]);
        row.dataset.libraryKey = key;
        rows.set(key, row);
        row.type = "button";
        row.title = url;
        row.addEventListener("click", () => controller.run(() => {
          if (uuid === controller.active_brand_uuid) {
            controller.newTab(uuid, url);
          }
        }));
      }
      const title = controller.element("span");
      title.textContent = entry.title || entry.name || url || entry.url || "";
      row.append(title);
      if (Number.isFinite(entry.timestamp)) {
        const time = controller.element("time");
        time.textContent = new Date(entry.timestamp).toLocaleString();
        row.append(time);
      }
      item.append(row);
      list.append(item);
    }
    this.results.append(list);
  }

  destroy() {
    this.stopAgentWatch();
    this.close(false);
    this.root.remove();
  }
};
