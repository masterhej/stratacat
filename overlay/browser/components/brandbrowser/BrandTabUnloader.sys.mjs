import {
  setInterval,
  clearInterval,
} from "resource://gre/modules/Timer.sys.mjs";
import { BrandCatalog } from "resource:///modules/brandbrowser/BrandCatalog.sys.mjs";
import * as BrandUnloaderLogicModule from "resource:///modules/brandbrowser/core/BrandUnloaderLogic.mjs";

const BrandUnloaderLogic =
  BrandUnloaderLogicModule.BrandUnloaderLogic ??
  BrandUnloaderLogicModule.default ??
  BrandUnloaderLogicModule;

const MEMORY_PRESSURE_TOPIC = "memory-pressure";
const DEFAULT_INTERVAL_MS = 60000;
const COMPACT_INTERVAL_MS = 30000;
const ENABLED_PREF = "stratacat.unloader.enabled";
const INTERVAL_PREF = "stratacat.unloader.interval_ms";
const IDLE_MINUTES_PREF = "stratacat.unloader.idle_minutes";
const MEMORY_PROFILE_PREF = "stratacat.memory.profile";
const MEMORY_PROFILE_ENV = "STRATACAT_MEMORY_PROFILE";
const COMPACT_PROFILE_VALUE = "compact";
const STANDARD_PROFILE_VALUE = "standard";
const DEFAULT_COMPACT_IDLE_MINUTES = 5;
const LARGE_UPLOAD_BYTES = 65536;
const OBSERVED_PREFS = [
  ENABLED_PREF,
  MEMORY_PROFILE_PREF,
  INTERVAL_PREF,
  IDLE_MINUTES_PREF,
];

const lazy = {};
if (typeof ChromeUtils !== "undefined" && typeof ChromeUtils.defineESModuleGetters === "function") {
  ChromeUtils.defineESModuleGetters(lazy, {
    BrandAgentManager: "resource:///modules/brandbrowser/BrandAgentManager.sys.mjs",
    BrandAgentCookiePersistence: "resource:///modules/brandbrowser/agent/BrandAgentCookiePersistence.sys.mjs",
  });
}

function readEnvVar(name) {
  try {
    if (typeof Services !== "undefined" && typeof Services?.env?.get === "function") {
      return String(Services.env.get(name) ?? "");
    }
  } catch {}
  try {
    if (typeof process !== "undefined" && process?.env) {
      return String(process.env[name] ?? "");
    }
  } catch {}
  return "";
}

function readStringPref(name, fallback = "") {
  try {
    if (typeof Services !== "undefined" && typeof Services?.prefs?.getStringPref === "function") {
      return String(Services.prefs.getStringPref(name, fallback) ?? fallback);
    }
  } catch {}
  return fallback;
}

function readIntPref(name, fallback) {
  try {
    if (typeof Services !== "undefined" && typeof Services?.prefs?.getIntPref === "function") {
      return Services.prefs.getIntPref(name, fallback);
    }
  } catch {}
  return fallback;
}

function readBoolPref(name, fallback = false) {
  try {
    if (typeof Services !== "undefined" && typeof Services?.prefs?.getBoolPref === "function") {
      return Boolean(Services.prefs.getBoolPref(name, fallback));
    }
  } catch {}
  return fallback;
}

export function isCompactMemoryProfile() {
  let hasUserPref = false;
  try {
    if (typeof Services !== "undefined" && typeof Services?.prefs?.prefHasUserValue === "function") {
      hasUserPref = Boolean(Services.prefs.prefHasUserValue(MEMORY_PROFILE_PREF));
    }
  } catch {}
  const prefVal = readStringPref(MEMORY_PROFILE_PREF, "").trim().toLowerCase();
  if (prefVal === COMPACT_PROFILE_VALUE) {
    return true;
  }
  if (hasUserPref && prefVal === STANDARD_PROFILE_VALUE) {
    return false;
  }
  const envVal = readEnvVar(MEMORY_PROFILE_ENV).trim().toLowerCase();
  return envVal === COMPACT_PROFILE_VALUE;
}

export function isUnloaderEnabled() {
  if (isCompactMemoryProfile()) {
    return true;
  }
  return readBoolPref(ENABLED_PREF, false);
}

export function getSweepIntervalMs() {
  const compact = isCompactMemoryProfile();
  const defaultInterval = compact ? COMPACT_INTERVAL_MS : DEFAULT_INTERVAL_MS;
  let configured = defaultInterval;
  if (typeof Services !== "undefined" && typeof Services?.prefs?.getIntPref === "function") {
    if (typeof Services.prefs.prefHasUserValue === "function") {
      if (Services.prefs.prefHasUserValue(INTERVAL_PREF) || !compact) {
        configured = readIntPref(INTERVAL_PREF, defaultInterval);
      }
    } else {
      configured = readIntPref(INTERVAL_PREF, defaultInterval);
    }
  }
  return Math.max(10000, Number.isFinite(configured) ? configured : defaultInterval);
}

export function getIdleUnloadThresholdMs() {
  const compact = isCompactMemoryProfile();
  let minutes = compact ? DEFAULT_COMPACT_IDLE_MINUTES : 0;
  if (typeof Services !== "undefined" && typeof Services?.prefs?.getIntPref === "function") {
    if (typeof Services.prefs.prefHasUserValue === "function") {
      if (Services.prefs.prefHasUserValue(IDLE_MINUTES_PREF)) {
        minutes = readIntPref(IDLE_MINUTES_PREF, minutes);
      } else if (!compact) {
        minutes = readIntPref(IDLE_MINUTES_PREF, 0);
      }
    } else {
      minutes = readIntPref(IDLE_MINUTES_PREF, minutes);
    }
  }
  if (!Number.isFinite(minutes) || minutes <= 0) {
    return 0;
  }
  return minutes * 60 * 1000;
}

export { COMPACT_INTERVAL_MS, DEFAULT_COMPACT_IDLE_MINUTES };

function numberOrZero(value) {
  let numeric = Number(value ?? 0);
  return Number.isFinite(numeric) ? numeric : 0;
}

function contextIdForChannel(channel) {
  try {
    return numberOrZero(channel?.loadInfo?.originAttributes?.userContextId);
  } catch (ex) {
    return 0;
  }
}

function isUploadChannel(channel) {
  if (channel._brandbrowserActiveUpload || channel["brandbrowser-upload"]) {
    return true;
  }
  let http = null;
  try {
    if (typeof Ci !== "undefined" && (typeof Ci.nsIHttpChannel === "object" || typeof Ci.nsIHttpChannel === "function") &&
        channel instanceof Ci.nsIHttpChannel) {
      http = channel;
    } else if (typeof channel.QueryInterface === "function" && Ci?.nsIHttpChannel) {
      http = channel.QueryInterface(Ci.nsIHttpChannel);
    }
  } catch (ex) {}
  if (http && (http.requestMethod === "GET" || http.requestMethod === "HEAD")) {
    try {
      const properties = channel.QueryInterface(Ci.nsIPropertyBag2);
      if (properties.hasKey("brandbrowser-upload") &&
          properties.getPropertyAsBool("brandbrowser-upload")) {
        return true;
      }
    } catch (ex) {}
    return false;
  }
  try {
    const properties = channel.QueryInterface(Ci.nsIPropertyBag2);
    if (properties.hasKey("brandbrowser-upload") &&
        properties.getPropertyAsBool("brandbrowser-upload")) {
      return true;
    }
  } catch (ex) {}

  let stream;
  try {
    stream = channel.QueryInterface(Ci.nsIUploadChannel).uploadStream;
    if (stream && Ci?.nsIFileInputStream && stream instanceof Ci.nsIFileInputStream) {
      return true;
    }
  } catch (ex) {}
  try {
    if (/^multipart\/form-data(?:\s*;|\s*$)/i.test(http?.getRequestHeader("Content-Type"))) {
      return true;
    }
  } catch (ex) {}
  try {
    if (numberOrZero(http?.getRequestHeader("Content-Length")) >= LARGE_UPLOAD_BYTES) {
      return true;
    }
  } catch (ex) {}
  try {
    return stream?.available() >= LARGE_UPLOAD_BYTES;
  } catch (ex) {
    return false;
  }
}

function tabContextId(tab, browsingContext = tab.linkedBrowser?.browsingContext) {
  return numberOrZero(
    browsingContext?.originAttributes?.userContextId ??
      tab.userContextId ??
      tab.getAttribute?.("usercontextid"),
  );
}

function isLiveTab(tab) {
  return !tab.closing && !tab.hasAttribute("pending") && !tab.hasAttribute("discarded");
}

function hasTaggedUpload(tab, browser = tab.linkedBrowser) {
  return tab.hasAttribute("brandbrowser-upload") || !!browser?._brandbrowserActiveUpload;
}

export const BrandTabUnloader = {
  _initialized: false,
  _timer: null,
  _evaluating: null,
  _networkActivity: new Map(),
  _channelActivity: new WeakMap(),
  _brandStatus: null,
  _unregisterStatusProvider: null,
  _attachedWindows: new WeakSet(),
  _cookieFlusher: null,
  _prefObserver: null,

  isCompactMemoryProfile() {
    return isCompactMemoryProfile();
  },

  isUnloaderEnabled() {
    return isUnloaderEnabled();
  },

  getSweepIntervalMs() {
    return getSweepIntervalMs();
  },

  getIdleUnloadThresholdMs() {
    return getIdleUnloadThresholdMs();
  },

  _syncSweepTimer() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
    if (!this._initialized || !this.isUnloaderEnabled()) {
      return;
    }
    let interval = this.getSweepIntervalMs();
    this._timer = setInterval(
      () => {
        this.evaluate({ reason: "periodic" }).catch((ex) =>
          console.error("BrandTabUnloader: periodic evaluation failed", ex),
        );
      },
      interval,
    );
  },

  setCookieFlusher(fn) {
    this._cookieFlusher = typeof fn === "function" ? fn : null;
  },

  async _flushPersistedCookiesForBrand(brand) {
    if (!brand?.persistSessionCookies) {
      return;
    }
    try {
      if (typeof this._cookieFlusher === "function") {
        await this._cookieFlusher(brand.uuid, brand);
        return;
      }
      const persistence = lazy.BrandAgentCookiePersistence;
      if (typeof persistence?.flush === "function") {
        await persistence.flush(brand.uuid, brand);
        return;
      }
      if (typeof persistence?.flushBrandSessionCookies === "function") {
        await persistence.flushBrandSessionCookies(brand.uuid);
        return;
      }
      if (typeof lazy.BrandAgentManager?._flushBrandSessionCookies === "function") {
        await lazy.BrandAgentManager._flushBrandSessionCookies(brand.uuid);
      }
    } catch (ex) {
      console.error?.("BrandTabUnloader: session cookie flush failed", ex);
    }
  },

  init() {
    if (this._initialized) {
      return;
    }
    this._initialized = true;
    Services.obs.addObserver(this, MEMORY_PRESSURE_TOPIC);
    Services.obs.addObserver(this, "http-on-opening-request");
    Services.obs.addObserver(this, "http-on-stop-request");
    Services.obs.addObserver(this, "domwindowopened");
    for (let window of Services.wm.getEnumerator("navigator:browser")) {
      this.attachWindow(window);
    }
    if (typeof Services?.prefs?.addObserver === "function") {
      const prefObserver = {
        observe: () => {
          this._syncSweepTimer();
        },
      };
      if (typeof ChromeUtils !== "undefined" && typeof ChromeUtils.generateQI === "function") {
        prefObserver.QueryInterface = ChromeUtils.generateQI(["nsIObserver"]);
      }
      this._prefObserver = prefObserver;
      for (const pref of OBSERVED_PREFS) {
        try {
          Services.prefs.addObserver(pref, prefObserver);
        } catch {}
      }
    }
    this._syncSweepTimer();
    this._unregisterStatusProvider = BrandCatalog.registerStatusProvider(
      (uuid) => this.getBrandStatusSignals(uuid),
    );
  },

  shutdown() {
    if (!this._initialized) {
      return;
    }
    this._initialized = false;
    Services.obs.removeObserver(this, MEMORY_PRESSURE_TOPIC);
    Services.obs.removeObserver(this, "http-on-opening-request");
    Services.obs.removeObserver(this, "http-on-stop-request");
    Services.obs.removeObserver(this, "domwindowopened");
    if (this._prefObserver && typeof Services?.prefs?.removeObserver === "function") {
      for (const pref of OBSERVED_PREFS) {
        try {
          Services.prefs.removeObserver(pref, this._prefObserver);
        } catch {}
      }
    }
    this._prefObserver = null;
    for (let window of Services.wm.getEnumerator("navigator:browser")) {
      this.detachWindow(window);
    }
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
    this._unregisterStatusProvider?.();
    this._unregisterStatusProvider = null;
    this._networkActivity.clear();
    this._channelActivity = new WeakMap();
    this._brandStatus = null;
  },

  QueryInterface: ChromeUtils.generateQI(["nsIObserver"]),

  attachWindow(window) {
    if (!window || this._attachedWindows.has(window)) {
      return;
    }
    this._attachedWindows.add(window);
    window.addEventListener("TabClose", this, true);
    window.addEventListener("TabAttrModified", this, true);
  },

  detachWindow(window) {
    if (!window || !this._attachedWindows.has(window)) {
      return;
    }
    this._attachedWindows.delete(window);
    window.removeEventListener("TabClose", this, true);
    window.removeEventListener("TabAttrModified", this, true);
  },

  _attachWindowWhenReady(subject) {
    let window = subject;
    try {
      window = subject?.QueryInterface?.(Ci.nsIDOMWindow) ?? subject;
    } catch (ex) {}
    if (!window?.document) {
      return;
    }
    if (window.gBrowser) {
      this.attachWindow(window);
      return;
    }
    window.addEventListener(
      "load",
      () => {
        if (window.gBrowser) {
          this.attachWindow(window);
        }
      },
      { once: true },
    );
  },

  handleEvent(event) {
    const tab = event.target;
    if (event.type === "TabClose") {
      const id = tab?.linkedBrowser?.browsingContext?.id;
      if (id != null) {
        this._networkActivity.delete(id);
      }
      this._brandStatus = null;
      BrandCatalog.notifyListeners("status");
      return;
    }
    if (event.type !== "TabAttrModified") {
      return;
    }
    const changed = event.detail?.changed ?? [];
    const mediaChanged = changed.some(attribute =>
      ["soundplaying", "sharing", "sharingstate", "pictureinpicture"].includes(attribute),
    );
    const taggedUploadChanged = changed.includes("brandbrowser-upload") &&
      !this._networkCountsForBrowser(tab.linkedBrowser).upload &&
      !tab.linkedBrowser?._brandbrowserActiveUpload;
    if (mediaChanged || taggedUploadChanged) {
      this._brandStatus = null;
      BrandCatalog.notifyListeners("status");
    }
  },

  observe(subject, topic) {
    if (topic == MEMORY_PRESSURE_TOPIC) {
      if (!this.isUnloaderEnabled()) {
        return;
      }
      this.evaluate({ reason: "memory-pressure" }).catch((ex) =>
        console.error(
          "BrandTabUnloader: memory-pressure evaluation failed",
          ex,
        ),
      );
      return;
    }
    if (topic == "domwindowopened") {
      this._attachWindowWhenReady(subject);
      return;
    }

    let channel;
    try {
      channel = subject.QueryInterface(Ci.nsIChannel);
    } catch (ex) {
      return;
    }
    if (!contextIdForChannel(channel)) {
      return;
    }
    if (topic == "http-on-opening-request") {
      this._noteChannelStart(channel);
    } else if (topic == "http-on-stop-request") {
      this._noteChannelStop(channel);
    }
  },

  _activityKeyForChannel(channel) {
    let browsingContext = null;
    try {
      browsingContext =
        channel.loadInfo?.browsingContext ??
        channel.loadInfo?.frameBrowsingContext;
    } catch (ex) {}
    return browsingContext?.top?.id ?? null;
  },

  _noteChannelStart(channel) {
    let key = this._activityKeyForChannel(channel);
    if (!key || this._channelActivity.has(channel)) {
      return;
    }
    const kind = isUploadChannel(channel) ? "upload" : "fetch";
    let counts = this._networkActivity.get(key);
    if (!counts) {
      counts = { upload: 0, fetch: 0 };
      this._networkActivity.set(key, counts);
    }
    counts[kind]++;
    this._channelActivity.set(channel, { key, kind, counts });
    if (kind === "upload" && counts.upload === 1) {
      this._brandStatus = null;
      BrandCatalog.notifyListeners("status");
    }
  },

  _noteChannelStop(channel) {
    let activity = this._channelActivity.get(channel);
    if (!activity) {
      return;
    }
    this._channelActivity.delete(channel);
    const { key, kind, counts } = activity;
    if (this._networkActivity.get(key) !== counts) {
      return;
    }
    counts[kind]--;
    if (!counts.upload && !counts.fetch) {
      this._networkActivity.delete(key);
    }
    if (kind === "upload" && counts.upload === 0) {
      this._brandStatus = null;
      BrandCatalog.notifyListeners("status");
    }
  },

  _networkCountsForBrowser(browser) {
    let id = browser?.browsingContext?.id;
    if (id == null) {
      return { upload: 0, fetch: 0 };
    }
    return this._networkActivity.get(id) ?? { upload: 0, fetch: 0 };
  },

  _tabHasPendingPrompt(tab, window) {
    try {
      let browser = tab.linkedBrowser;
      let dialogBox = window.gBrowser?.getTabDialogBox?.(browser);
      return !!(
        dialogBox?._tabDialogManager?._dialogs?.length ||
        dialogBox?._contentDialogManager?._dialogs?.length ||
        tab.hasAttribute("attention") ||
        (window.PopupNotifications?.panel?.state === "open" &&
          window.gBrowser.selectedTab === tab)
      );
    } catch (ex) {
      return false;
    }
  },

  _browserIsLoading(browser) {
    try {
      return !!browser?.webProgress?.isLoadingDocument;
    } catch (ex) {
      return false;
    }
  },

  collectTabSignals() {
    let signals = [];
    for (let window of Services.wm.getEnumerator("navigator:browser")) {
      let gBrowser = window.gBrowser;
      if (!gBrowser) {
        continue;
      }
      for (let tab of Array.from(gBrowser.tabs)) {
        if (!isLiveTab(tab)) {
          continue;
        }
        let browser = tab.linkedBrowser;
        let browsingContext = browser?.browsingContext;
        let userContextId = tabContextId(tab, browsingContext);
        let brand = userContextId
          ? BrandCatalog.getCachedBrandByContextId(userContextId)
          : null;
        let networkCounts = this._networkCountsForBrowser(browser);
        let selected =
          gBrowser.selectedTab === tab ||
          tab.selected ||
          gBrowser.selectedTabs?.includes(tab) ||
          gBrowser.selectedTab?.splitview?.tabs.includes(tab);
        let visible =
          selected &&
          (window.document?.visibilityState ?? "visible") == "visible" &&
          !window.closed;
        let uploadActive =
          networkCounts.upload > 0 ||
          hasTaggedUpload(tab, browser);
        let fetchActive =
          networkCounts.fetch > 0 ||
          networkCounts.upload > 0 ||
          tab.hasAttribute("brandbrowser-fetch") ||
          this._browserIsLoading(browser);
        let capture =
          tab.hasAttribute("sharing") ||
          !!browser?._sharingState?.webRTC?.sharing;
        let audio = tab.hasAttribute("soundplaying");
        let pictureInPicture = tab.hasAttribute("pictureinpicture");
        let pendingPrompt = this._tabHasPendingPrompt(tab, window);
        let keepAwake =
          tab.hasAttribute("keepawake") ||
          tab.hasAttribute("keep-awake") ||
          tab.hasAttribute("data-keep-awake") ||
          !!browser?.keepAwake ||
          !!browsingContext?.keepAwake;
        let compact = this.isCompactMemoryProfile();
        let agentLeased =
          !!browser?._brandAgentJobOwnerId ||
          !!numberOrZero(browsingContext?.agentJobOwnerId) ||
          !!browser?._brandAgentMidCommand;
        let agentActive = compact
          ? agentLeased
          : (agentLeased || !!browser?._brandAgentKeepAlive);
        let signal = {
          id:
            browsingContext?.id != null
              ? `bc:${browsingContext.id}`
              : (tab.linkedPanel ??
                browser?.browserId ??
                String(signals.length)),
          tab,
          browser,
          window,
          userContextId,
          brandUuid: brand?.uuid ?? null,
          brandArchived: !!brand?.archived,
          selected,
          visible,
          visibleInAnyWindow: visible,
          activeUpload: uploadActive,
          upload: uploadActive,
          activeFetch: fetchActive,
          fetch: fetchActive,
          webRTCCapture: capture,
          mediaCapture: capture,
          capture,
          audio,
          pictureInPicture,
          pip: pictureInPicture,
          pendingPrompt,
          keepAwake,
          agentActive,
          lastAccessed: numberOrZero(tab.lastAccessed ?? tab._lastAccessed),
        };
        signals.push(signal);
      }
    }
    return signals;
  },

  getBrandStatusSignals(brandUuid) {
    if (!this._brandStatus) {
      const status = new Map();
      const brandsByContext = new Map(BrandCatalog.getCachedBrands().map(
        brand => [brand.userContextId, brand.uuid],
      ));
      for (const window of Services.wm.getEnumerator("navigator:browser")) {
        for (const tab of window.gBrowser?.tabs ?? []) {
          if (!isLiveTab(tab)) {
            continue;
          }
          const uuid = brandsByContext.get(tabContextId(tab));
          if (!uuid) {
            continue;
          }
          const { linkedBrowser: browser } = tab;
          const flags = status.get(uuid) ?? { audio: false, capture: false, upload: false };
          flags.audio ||= tab.hasAttribute("soundplaying");
          flags.capture ||= tab.hasAttribute("sharing") || tab.hasAttribute("sharingstate") ||
            !!browser?._sharingState?.webRTC?.sharing;
          flags.upload ||= this._networkCountsForBrowser(browser).upload > 0 || hasTaggedUpload(tab);
          status.set(uuid, flags);
        }
      }
      // Rail renders query each brand synchronously. Share that scan for the
      // batch and discard it before other tasks can observe a stale snapshot.
      this._brandStatus = status;
      Promise.resolve().then(() => {
        if (this._brandStatus === status) {
          this._brandStatus = null;
        }
      });
    }
    return this._brandStatus.get(brandUuid) ?? { audio: false, capture: false, upload: false };
  },

  _isProtectedSignal(signal) {
    const compact = this.isCompactMemoryProfile();
    return (
      !signal.brandUuid ||
      signal.selected ||
      signal.visibleInAnyWindow ||
      signal.activeUpload ||
      signal.activeFetch ||
      signal.webRTCCapture ||
      signal.mediaCapture ||
      signal.audio ||
      signal.pictureInPicture ||
      signal.pendingPrompt ||
      signal.keepAwake ||
      signal.agentActive ||
      (!compact && !!signal.browser?._brandAgentKeepAlive)
    );
  },

  async evaluate({ reason = "periodic", now = Date.now() } = {}) {
    if (this._evaluating) {
      return this._evaluating;
    }
    this._evaluating = this._evaluateInternal(reason, now);
    try {
      return await this._evaluating;
    } finally {
      this._evaluating = null;
    }
  },

  async _evaluateInternal(reason, now = Date.now()) {
    if (!this.isUnloaderEnabled()) {
      return [];
    }
    const compact = this.isCompactMemoryProfile();
    const idleThresholdMs = this.getIdleUnloadThresholdMs();
    let signals = this.collectTabSignals();
    const eligibleSignals = signals.filter((s) => {
      if (!s.brandUuid) {
        return false;
      }
      if (idleThresholdMs > 0 && reason !== "memory-pressure") {
        if (s.lastAccessed > 0 && now - s.lastAccessed < idleThresholdMs) {
          return false;
        }
      }
      return true;
    });
    const tabs = eligibleSignals.map((s) => ({
      id: s.id,
      brandId: s.brandUuid,
      selected: s.selected,
      lastActiveAt: s.lastAccessed,
      activeUpload: s.activeUpload,
      activeFetch: s.activeFetch,
      mediaCapture: s.capture,
      playingAudio: s.audio,
      pictureInPicture: s.pictureInPicture,
      pendingAuthPrompt: s.pendingPrompt,
      keepAwake: s.keepAwake || s.agentActive,
      agentActive: s.agentActive,
    }));
    const brands = [...new Set(tabs.map((t) => t.brandId))].map((id) => ({
      id,
    }));
    const maxEvictions = compact
      ? tabs.length
      : reason === "memory-pressure"
        ? Math.max(1, Math.ceil(brands.length / 4))
        : 1;
    const selected = BrandUnloaderLogic.selectTabsToUnload(
      { tabs, brands },
      {
        now,
        maxEvictions,
      },
    );
    const flushedBrands = new Set();
    let unloaded = [];
    for (let choice of selected) {
      let signal =
        choice?.tab && choice?.window
          ? choice
          : signals.find(
              (candidate) =>
                candidate.id == choice || candidate.id == choice?.id,
            );
      if (!signal || this._isProtectedSignal(signal)) {
        continue;
      }
      let { window, tab, browser } = signal;
      if (!tab?.isConnected || !browser?.isConnected || window.closed) {
        continue;
      }
      try {
        if (signal.brandUuid && !flushedBrands.has(signal.brandUuid)) {
          const brand =
            BrandCatalog.getCachedBrand?.(signal.brandUuid) ??
            BrandCatalog.getCachedBrandByContextId?.(signal.userContextId);
          if (brand?.persistSessionCookies) {
            flushedBrands.add(signal.brandUuid);
            await this._flushPersistedCookiesForBrand(brand);
          }
        }
        if (window.gBrowser?.prepareDiscardBrowser) {
          await window.gBrowser.prepareDiscardBrowser(tab);
        }
        const latest = this.collectTabSignals().find((s) => s.tab === tab);
        if (
          latest &&
          !this._isProtectedSignal(latest) &&
          window.gBrowser.discardBrowser(tab)
        ) {
          unloaded.push(signal);
        }
      } catch (ex) {
        console.error("BrandTabUnloader: discardBrowser failed", ex);
      }
    }
    if (unloaded.length) {
      this._brandStatus = null;
      BrandCatalog.notifyListeners("status");
    }
    return unloaded;
  },
};
