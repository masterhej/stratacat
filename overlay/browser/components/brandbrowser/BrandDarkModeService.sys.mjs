import {
  BrandCatalog,
  DARK_RULES_CHANGED,
} from "resource:///modules/brandbrowser/BrandCatalog.sys.mjs";
import {
  canonicalizeSiteKey,
  DEFAULT_DARK_CONFIG,
  isDarkModeActive,
  normalizeDarkConfig,
  resolveEffectiveDarkConfig,
  serializeStealthDarkConfig,
  STEALTH_UNDER_RFP_PREF,
} from "resource:///modules/brandbrowser/core/BrandDarkModeSchema.mjs";

const PROFILE_PREF = "stratacat.darkMode.defaultConfig";
const APPEARANCE_PREF = "layout.css.prefers-color-scheme.content-override";
const OBSERVED_PREFS = [
  PROFILE_PREF, STEALTH_UNDER_RFP_PREF, APPEARANCE_PREF,
  "privacy.resistFingerprinting", "privacy.resistFingerprinting.pbmode",
];
const SHARED_DATA_KEY = "Stratacat:DarkMode";
const OBSERVER_TOPICS = [
  DARK_RULES_CHANGED,
  "brandbrowser-privacy-changed",
  "last-pb-context-exited",
  "browsing-context-discarded",
  "http-on-opening-request",
  "http-on-examine-response",
  "http-on-examine-cached-response",
];
const encoder = new TextEncoder();

function hex(bytes) {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

function ruleHash(salt, userContextId, siteKey) {
  const input = encoder.encode(`${salt}\0${userContextId}\0${siteKey}`);
  const hash = Cc["@mozilla.org/security/hash;1"].createInstance(Ci.nsICryptoHash);
  hash.init(Ci.nsICryptoHash.SHA256);
  hash.update(input, input.length);
  return hex(Array.from(hash.finish(false).slice(0, 16), byte => byte.charCodeAt(0)));
}

function sameRequest(first, second) {
  return first === second ||
    (first instanceof Ci.nsIIdentChannel &&
     second instanceof Ci.nsIIdentChannel &&
     first.channelId !== 0 &&
     first.channelId === second.channelId);
}

function isFileURI(uri) {
  return uri?.schemeIs("file") ?? false;
}

export const BrandDarkModeService = {
  _session: null,
  _revision: 0,
  _previewRevision: 0,
  _privateEpoch: 0,
  _catalogDefaults: new Map(),
  _catalogSites: new Map(),
  _hashedSites: {},
  _privateSites: new Map(),
  _lastActive: [new Map(), new Map()],
  _previews: new Map(),
  _activeTabs: new Map(),
  _navigations: new Map(),
  _ownedOverrides: new Set(),
  _windows: new Set(),
  _listeners: new Set(),
  _prefCache: null,

  _refreshPrefCache() {
    let profileDefault = DEFAULT_DARK_CONFIG;
    try {
      profileDefault = normalizeDarkConfig(
        JSON.parse(Services.prefs.getStringPref(PROFILE_PREF, "null")),
      );
    } catch {}
    this._prefCache = {
      profileDefault,
      appearanceOverride: Services.prefs.getIntPref?.(APPEARANCE_PREF, -1) ?? -1,
      stealthUnderRfp: Services.prefs.getBoolPref?.(STEALTH_UNDER_RFP_PREF, true) ?? true,
      rfpGlobal: Services.prefs.getBoolPref?.("privacy.resistFingerprinting", false) ?? false,
      rfpPbMode: Services.prefs.getBoolPref?.("privacy.resistFingerprinting.pbmode", false) ?? false,
    };
    return this._prefCache;
  },

  init() {
    if (!this._session) {
      this._session = {
        salt: hex(crypto.getRandomValues(new Uint8Array(16))),
        rulesLoaded: false,
      };
      for (const pref of OBSERVED_PREFS) {
        Services.prefs.addObserver(pref, this);
      }
      this._refreshPrefCache();
      for (const topic of OBSERVER_TOPICS) {
        Services.obs.addObserver(this, topic);
      }
      for (const window of Services.wm.getEnumerator("navigator:browser")) {
        this.attachWindow(window);
      }
      this._ready = this.refreshFromCatalog();
      this._applyToOpenTabs();
    }
    return this._ready;
  },

  uninit() {
    if (!this._session) {
      return;
    }
    for (const pref of OBSERVED_PREFS) {
      Services.prefs.removeObserver(pref, this);
    }
    for (const topic of OBSERVER_TOPICS) {
      Services.obs.removeObserver(this, topic);
    }
    for (const window of this._windows) {
      this.detachWindow(window);
    }
    for (const id of this._activeTabs.keys()) {
      this._setStealthDarkConfig(BrowsingContext.get(id), "");
    }
    for (const id of this._ownedOverrides) {
      const bc = BrowsingContext.get(id);
      if (bc) {
        this._setColorScheme(bc, false);
      }
    }
    this._ownedOverrides.clear();
    this._catalogDefaults.clear();
    this._catalogSites.clear();
    this._hashedSites = {};
    this._clearPrivateRules();
    this._lastActive[0].clear();
    this._previews.clear();
    this._activeTabs.clear();
    this._navigations.clear();
    this._listeners.clear();
    this._prefCache = null;
    this._session = this._ready = this._refreshPromise = null;
    this._refreshNeeded = false;
    Services.ppmm.sharedData.delete(SHARED_DATA_KEY);
    Services.ppmm.sharedData.flush();
  },

  refreshFromCatalog() {
    if (!this._session) {
      return Promise.resolve();
    }
    return (this._refreshPromise ??= this._refresh(this._session));
  },

  async _refresh(session) {
    try {
      do {
        this._refreshNeeded = false;
        const { brandDefaults, siteRules } = await BrandCatalog.getAllDarkRulesForSync();
        // A catalog notification can invalidate an in-flight snapshot.
        if (this._session === session && !this._refreshNeeded) {
          session.rulesLoaded = true;
          this._catalogDefaults = brandDefaults;
          this._catalogSites = siteRules;
          this._hashSiteRules();
          this._applyToOpenTabs();
        }
      } while (this._session === session && this._refreshNeeded);
    } finally {
      if (this._session === session) {
        this._refreshPromise = null;
      }
    }
  },

  getProfileDefault() {
    if (this._session && this._prefCache) {
      return this._prefCache.profileDefault;
    }
    try {
      return normalizeDarkConfig(JSON.parse(Services.prefs.getStringPref(PROFILE_PREF, "null")));
    } catch {
      return DEFAULT_DARK_CONFIG;
    }
  },

  setProfileDefault(config) {
    config = normalizeDarkConfig(config);
    Services.prefs.setStringPref(PROFILE_PREF, JSON.stringify(config));
    if (this._session) {
      this._refreshPrefCache();
    }
    return config;
  },

  getBrandDefault(uuid) {
    const brand = BrandCatalog.getCachedBrand(uuid) ?? BrandCatalog.getCachedBrandByContextId(uuid);
    if (!brand || BrandCatalog.isContextIdRetiredCached(brand.userContextId)) {
      return null;
    }
    const config = this._catalogDefaults.get(brand.userContextId);
    return config ? { ...config } : null;
  },

  async setBrandDefault(uuid, configOrNull) {
    const config = await BrandCatalog.setBrandDarkDefault(uuid, configOrNull);
    await this.refreshFromCatalog();
    return config;
  },

  listBrandSites(uuid) {
    return BrandCatalog.listBrandDarkSites(uuid);
  },

  getEffectiveConfig(userContextId, siteKey, { isPrivate = false } = {}) {
    return this._getEffectiveConfigCanonical(Number(userContextId), canonicalizeSiteKey(siteKey), isPrivate);
  },

  _getEffectiveConfigCanonical(userContextId, siteKey, isPrivate) {
    if (BrandCatalog.isContextIdRetiredCached(userContextId)) {
      return resolveEffectiveDarkConfig({ profileDefault: DEFAULT_DARK_CONFIG });
    }
    const prefs = this._session && this._prefCache ? this._prefCache : null;
    const privacy = BrandCatalog.getCachedBrandByContextId(userContextId)?.privacy;
    const rfpActive = privacy
      ? privacy.resistFingerprinting && !privacy.allowDynamicTheme
      : (prefs ? prefs.rfpGlobal : (Services.prefs.getBoolPref?.("privacy.resistFingerprinting", false) ?? false)) ||
        (isPrivate && (prefs ? prefs.rfpPbMode : (Services.prefs.getBoolPref?.("privacy.resistFingerprinting.pbmode", false) ?? false)));
    const resolved = resolveEffectiveDarkConfig({
      profileDefault: prefs ? prefs.profileDefault : this.getProfileDefault(),
      brandDefault: this._catalogDefaults.get(userContextId),
      siteRule: siteKey ? (isPrivate ? this._privateSites : this._catalogSites)
        .get(userContextId)?.get(siteKey) : undefined,
    });
    const appearanceOverride = prefs ? prefs.appearanceOverride : (Services.prefs.getIntPref?.(APPEARANCE_PREF, -1) ?? -1);
    const stealthUnderRfp = prefs ? prefs.stealthUnderRfp : (Services.prefs.getBoolPref?.(STEALTH_UNDER_RFP_PREF, true) ?? true);
    const stealthAutoActive = Boolean(rfpActive && resolved.config.mode === "off" &&
      !resolved.hasSiteRule && appearanceOverride === 0 && stealthUnderRfp);
    if (stealthAutoActive) {
      resolved.config = { ...resolved.config, mode: "dynamic", autoSkipDark: true };
      resolved.source = "rfp-stealth";
    }
    return { ...resolved, rfpActive, stealthAutoActive };
  },

  getEffectiveConfigForBrowser(browser) {
    const bc = browser?.browsingContext;
    const uri = bc?.currentWindowGlobal?.documentURI ?? browser?.currentURI;
    const state = this._resolveForURI(bc, uri);
    return {
      ...state,
      rfpMasksColorScheme: Boolean(state.rfpActive && bc?.prefersColorSchemeOverride === "none"),
    };
  },

  getStateForBrowsingContext(context) {
    const bc = context?.top;
    return {
      revision: this._revision,
      config: this._previews.get(bc?.id)?.config ??
        this._resolveForURI(bc, bc?.currentWindowGlobal?.documentURI).config,
    };
  },

  async toggleSiteForBrowser(browser) {
    const privateEpoch = this._privateEpoch;
    const target = this.getEffectiveConfigForBrowser(browser);
    if (!target.eligible) {
      return target;
    }
    const ready = this.init();
    const session = this._session;
    await ready;
    const previous = this._toggleQueue ?? Promise.resolve();
    const toggle = previous.then(async () => {
      if (session !== this._session ||
          (target.isPrivate && privateEpoch !== this._privateEpoch)) {
        return;
      }
      const { userContextId, siteKey, isPrivate } = target;
      const { config } = this.getEffectiveConfig(userContextId, siteKey, { isPrivate });
      const lastActive = this._lastActive[Number(isPrivate)];
      if (isDarkModeActive(config)) {
        if (!lastActive.has(userContextId)) {
          lastActive.set(userContextId, new Map());
        }
        lastActive.get(userContextId).set(siteKey, config);
        const inherited = this.getEffectiveConfig(userContextId, null, { isPrivate });
        if (isDarkModeActive(inherited.config)) {
          await this.setSiteConfig({ ...target, config: { ...config, mode: "off" } });
        } else {
          await this._resetSiteConfig(target);
        }
      } else {
        const restore = lastActive.get(userContextId)?.get(siteKey);
        await this.setSiteConfig({
          ...target,
          config: { ...(restore ?? config), mode: restore?.mode ?? "dynamic", autoSkipDark: false },
        });
      }
    });
    this._toggleQueue = toggle.catch(() => {});
    await toggle;
    return this.getEffectiveConfigForBrowser(browser);
  },

  async setSiteConfig({ userContextId, brandUuid, siteKey, config, isPrivate = false, previewRevision }) {
    const privateEpoch = this._privateEpoch;
    const revision = previewRevision ?? this._previewRevision;
    await this.init();
    const target = this._siteTarget(userContextId, brandUuid, siteKey, isPrivate);
    const normalized = normalizeDarkConfig(
      config,
      this.getEffectiveConfig(target.userContextId, target.siteKey, { isPrivate }).config,
    );
    if (isPrivate) {
      if (privateEpoch !== this._privateEpoch) {
        return;
      }
      if (!this._privateSites.has(target.userContextId)) {
        this._privateSites.set(target.userContextId, new Map());
      }
      this._privateSites.get(target.userContextId).set(target.siteKey, normalized);
    } else {
      try {
        await BrandCatalog.setBrandDarkSite(target.brandUuid, target.siteKey, normalized);
      } catch (error) {
        if (previewRevision != null &&
            this._clearSitePreviews(target, value => value === previewRevision)) {
          this._applyToOpenTabs();
        }
        throw error;
      }
    }
    this._clearSitePreviews(target, value => value <= revision);
    if (isPrivate) {
      this._applyToOpenTabs();
    } else {
      await this.refreshFromCatalog();
    }
    return normalized;
  },

  previewSiteConfig(options) {
    return this.previewSiteConfigWithRevision(options)?.config;
  },

  previewSiteConfigWithRevision({ browser, siteKey, config }) {
    const target = this.getEffectiveConfigForBrowser(browser);
    if (!this._session || !target.eligible || canonicalizeSiteKey(siteKey) !== target.siteKey) {
      return;
    }
    const normalized = normalizeDarkConfig(config, target.config);
    const revision = ++this._previewRevision;
    for (const other of this._browsers()) {
      const bc = other.browsingContext;
      if (!bc || this._navigations.has(bc.id)) {
        continue;
      }
      const state = this.getEffectiveConfigForBrowser(other);
      if (this._matchesSite(state, target)) {
        this._previews.set(bc.id, { ...target, config: normalized, revision });
        this._updateTab(bc, state, normalized);
      }
    }
    this._publish();
    return { config: normalized, revision };
  },

  resetSiteConfig(target) {
    return this._resetSiteConfig(target, true);
  },

  async _resetSiteConfig({ userContextId, brandUuid, siteKey, isPrivate = false }, forgetMode = false) {
    const privateEpoch = this._privateEpoch;
    const revision = this._previewRevision;
    await this.init();
    const target = this._siteTarget(userContextId, brandUuid, siteKey, isPrivate);
    if (isPrivate) {
      if (privateEpoch !== this._privateEpoch) {
        return;
      }
      this._privateSites.get(target.userContextId)?.delete(target.siteKey);
    } else {
      await BrandCatalog.deleteBrandDarkSite(target.brandUuid, target.siteKey);
    }
    if (forgetMode) {
      this._lastActive[Number(isPrivate)].get(target.userContextId)?.delete(target.siteKey);
    }
    this._clearSitePreviews(target, value => value <= revision);
    if (isPrivate) {
      this._applyToOpenTabs();
    } else {
      await this.refreshFromCatalog();
    }
  },

  async clearBrandSites(uuid) {
    await BrandCatalog.clearBrandDarkSites(uuid);
    await this.refreshFromCatalog();
  },

  onChange(fn) {
    this._listeners.add(fn);
    return () => this._listeners.delete(fn);
  },

  attachWindow(window) {
    if (!this._session || !window.gBrowser || this._windows.has(window)) {
      return;
    }
    this._windows.add(window);
    window.gBrowser.addTabsProgressListener(this._progressListener);
    window.addEventListener("unload", this, { once: true });
  },

  detachWindow(window) {
    if (this._windows.delete(window)) {
      window.gBrowser?.removeTabsProgressListener(this._progressListener);
      window.removeEventListener("unload", this);
    }
  },

  handleEvent(event) {
    this.detachWindow(event.currentTarget);
  },

  observe(subject, topic, data) {
    switch (topic) {
      case "brandbrowser-privacy-changed":
        this._applyToOpenTabs();
        break;
      case "nsPref:changed":
        this._refreshPrefCache();
        this._applyToOpenTabs();
        break;
      case DARK_RULES_CHANGED:
        this._refreshNeeded = true;
        if (data) {
          this._evictContext(Number(data));
        }
        this.refreshFromCatalog().catch(console.error);
        break;
      case "last-pb-context-exited":
        this._clearPrivateRules();
        this._applyToOpenTabs();
        break;
      case "browsing-context-discarded": {
        const id = subject.id;
        this._ownedOverrides.delete(id);
        this._previews.delete(id);
        this._navigations.delete(id);
        if (this._activeTabs.delete(id)) {
          this._publish();
        }
        break;
      }
      default:
        this._observeDocumentChannel(subject.QueryInterface(Ci.nsIHttpChannel), topic);
    }
  },

  _resolveForURI(bc, uri) {
    const attrs = bc?.originAttributes;
    const userContextId = attrs?.userContextId ?? 0;
    const isPrivate = Boolean(attrs?.privateBrowsingId);
    const brand = BrandCatalog.getCachedBrandByContextId(userContextId);
    const siteKey = canonicalizeSiteKey(uri?.spec);
    const retired = BrandCatalog.isContextIdRetiredCached(userContextId);
    // An inherited native preference must not escape before the first catalog
    // snapshot supplies this Brand's privacy settings and site exclusions.
    const applies = this._session?.rulesLoaded && !retired && (siteKey || isFileURI(uri));
    return {
      siteKey,
      userContextId,
      isPrivate,
      brandUuid: brand?.uuid ?? null,
      eligible: Boolean(!retired && siteKey && (brand || isPrivate)),
      ...(applies
        ? this._getEffectiveConfigCanonical(userContextId, siteKey, isPrivate)
        : resolveEffectiveDarkConfig({ profileDefault: DEFAULT_DARK_CONFIG })),
    };
  },

  _siteTarget(userContextId, brandUuid, siteKey, isPrivate) {
    const brand = brandUuid ? BrandCatalog.getCachedBrand(brandUuid) :
      BrandCatalog.getCachedBrandByContextId(userContextId);
    userContextId = Number(userContextId ?? brand?.userContextId ?? 0);
    siteKey = canonicalizeSiteKey(siteKey);
    if (!siteKey || BrandCatalog.isContextIdRetiredCached(userContextId) ||
        (brandUuid && !brand) || (brand && brand.userContextId !== userContextId) ||
        (!isPrivate && !brand)) {
      throw new TypeError("Invalid dark-mode site or Brand context");
    }
    return { userContextId, brandUuid: brand?.uuid ?? null, siteKey, isPrivate };
  },

  _matchesSite(state, target) {
    return state.siteKey === target.siteKey &&
      state.userContextId === target.userContextId && state.isPrivate === target.isPrivate;
  },

  _clearSitePreviews(target, matchesRevision) {
    let cleared = false;
    for (const [id, preview] of this._previews) {
      if (this._matchesSite(preview, target) && matchesRevision(preview.revision)) {
        this._previews.delete(id);
        cleared = true;
      }
    }
    return cleared;
  },

  _clearPrivateRules() {
    this._privateEpoch++;
    this._privateSites.clear();
    this._lastActive[1].clear();
    for (const [id, preview] of this._previews) {
      if (preview.isPrivate) {
        this._previews.delete(id);
      }
    }
    for (const [id, tab] of this._activeTabs) {
      if (tab.isPrivate) {
        this._activeTabs.delete(id);
      }
    }
  },

  _evictContext(userContextId) {
    if (BrandCatalog.isContextIdRetiredCached(userContextId)) {
      this._catalogDefaults.delete(userContextId);
    }
    this._catalogSites.delete(userContextId);
    this._privateSites.delete(userContextId);
    for (const modes of this._lastActive) {
      modes.delete(userContextId);
    }
    for (const [id, preview] of this._previews) {
      if (preview.userContextId === userContextId) {
        this._previews.delete(id);
      }
    }
    for (const [id, tab] of this._activeTabs) {
      if (tab.userContextId === userContextId) {
        this._activeTabs.delete(id);
        const bc = BrowsingContext.get(id);
        this._setStealthDarkConfig(bc, "");
        if (bc) {
          this._setColorScheme(bc, false);
        }
      }
    }
    this._session.salt = hex(crypto.getRandomValues(new Uint8Array(16)));
    this._hashSiteRules();
    this._applyToOpenTabs();
  },

  _hashSiteRules() {
    this._hashedSites = {};
    for (const [id, sites] of this._catalogSites) {
      for (const [siteKey, config] of sites) {
        this._hashedSites[ruleHash(this._session.salt, id, siteKey)] = config;
      }
    }
  },

  _publish() {
    const profileDefault = this.getProfileDefault();
    const activeTabs = Object.fromEntries(Array.from(this._activeTabs, ([id, { revision, config }]) =>
      [id, { revision, config }]
    ));
    const brandDefaults = Object.fromEntries(this._catalogDefaults);
    const siteRules = this._hashedSites;
    const hasAnyActiveRule = isDarkModeActive(profileDefault) ||
      Object.values(brandDefaults).some(isDarkModeActive) ||
      Object.values(siteRules).some(isDarkModeActive) ||
      Object.values(activeTabs).some(({ config }) => isDarkModeActive(config));
    const prefs = this._session && this._prefCache ? this._prefCache : null;
    const appearanceOverride = prefs ? prefs.appearanceOverride : (Services.prefs.getIntPref?.(APPEARANCE_PREF, -1) ?? -1);
    const stealthUnderRfp = prefs ? prefs.stealthUnderRfp : (Services.prefs.getBoolPref?.(STEALTH_UNDER_RFP_PREF, true) ?? true);
    const stealthAutoPossible = Boolean(appearanceOverride === 0 && stealthUnderRfp);
    const hasPrivateRules = this._privateSites.size > 0;
    Services.ppmm.sharedData.set(SHARED_DATA_KEY, {
      revision: ++this._revision,
      salt: this._session.salt,
      hasAnyActiveRule,
      stealthAutoPossible,
      hasPrivateRules,
      profileDefault,
      brandDefaults,
      siteRules,
      activeTabs,
    });
    Services.ppmm.sharedData.flush();
  },

  *_browsers() {
    for (const window of Services.wm.getEnumerator("navigator:browser")) {
      if (!window.closed && window.gBrowser) {
        yield* window.gBrowser.browsers;
      }
    }
  },

  _applyToOpenTabs() {
    for (const browser of this._browsers()) {
      const bc = browser.browsingContext;
      if (!bc || bc.isDiscarded || bc.isInBFCache) {
        continue;
      }
      const pending = this._navigations.get(bc.id);
      const uri = pending ? pending.responseURI :
        bc.currentWindowGlobal?.documentURI ?? browser.currentURI;
      const state = this._resolveForURI(bc, uri);
      const preview = this._previews.get(bc.id);
      const config = preview?.config ?? state.config;
      this._updateTab(bc, state, config);
    }
    this._publish();
    for (const fn of this._listeners) {
      try {
        fn();
      } catch (error) {
        console.error("BrandDarkModeService: change listener failed", error);
      }
    }
  },

  _updateTab(bc, state, config = state.config) {
    const active = isDarkModeActive(config);
    this._setColorScheme(bc, config.mode === "native" ||
      (!state.rfpActive && config.mode === "dynamic" && config.autoSkipDark));
    const previous = this._activeTabs.get(bc.id);
    const unchanged = previous && Object.keys(config).every(key => previous.config[key] === config[key]);
    const revision = unchanged ? previous.revision : this._revision + 1;
    this._setStealthDarkConfig(bc, serializeStealthDarkConfig(config, revision));
    if (active || state.hasSiteRule || this._previews.has(bc.id) ||
        (state.isPrivate && state.siteKey && !BrandCatalog.isContextIdRetiredCached(state.userContextId))) {
      if (unchanged) {
        return false;
      }
      this._activeTabs.set(bc.id, {
        revision,
        userContextId: state.userContextId,
        isPrivate: state.isPrivate,
        config,
      });
      return true;
    }
    return this._activeTabs.delete(bc.id);
  },

  _setStealthDarkConfig(bc, wire) {
    if (!bc || bc.isDiscarded) {
      return;
    }
    if (bc.stealthDarkConfig !== wire) {
      bc.stealthDarkConfig = wire;
    }
  },

  _setColorScheme(bc, active) {
    if (bc.inRDMPane || bc.isDiscarded) {
      return;
    }
    const owned = this._ownedOverrides.has(bc.id);
    const current = bc.prefersColorSchemeOverride;
    if (owned && current !== "dark") {
      this._ownedOverrides.delete(bc.id);
    } else if (owned && !active) {
      bc.prefersColorSchemeOverride = "none";
      this._ownedOverrides.delete(bc.id);
    } else if (!owned && active && current === "none") {
      bc.prefersColorSchemeOverride = "dark";
      this._ownedOverrides.add(bc.id);
    }
  },

  _startNavigation(bc, request) {
    this._navigations.set(bc.id, { request, responseURI: null });
    this._previews.delete(bc.id);
    this._setStealthDarkConfig(bc, "");
    this._setColorScheme(bc, false);
    if (this._activeTabs.delete(bc.id)) {
      this._publish();
    }
  },

  _observeDocumentChannel(channel, topic) {
    const loadInfo = channel.loadInfo;
    if (!loadInfo || loadInfo.externalContentPolicyType !== Ci.nsIContentPolicy.TYPE_DOCUMENT) {
      return;
    }
    const bc = loadInfo.targetBrowsingContext;
    if (!bc?.embedderElement || bc !== bc.top || bc.isDiscarded) {
      return;
    }
    if (topic === "http-on-opening-request") {
      this._startNavigation(bc, channel);
      return;
    }
    const pending = this._navigations.get(bc.id);
    // The opening notification identifies the current channel, including redirect targets.
    if ((pending && !sameRequest(pending.request, channel)) ||
        !Components.isSuccessCode(channel.status)) {
      return;
    }
    let responseStatus;
    try {
      responseStatus = channel.responseStatus;
    } catch (error) {
      if (error.result !== Cr.NS_ERROR_NOT_AVAILABLE) {
        throw error;
      }
      return;
    }
    if ([204, 205, 301, 302, 303, 307, 308].includes(responseStatus)) {
      return;
    }
    this._navigations.set(bc.id, { request: channel, responseURI: channel.URI });
    const state = this._resolveForURI(bc, channel.URI);
    if (this._updateTab(bc, state)) {
      this._publish();
    }
  },

  _progressListener: {
    QueryInterface: ChromeUtils.generateQI([
      "nsIWebProgressListener",
      "nsISupportsWeakReference",
    ]),

    onStateChange(browser, webProgress, request, flags) {
      const bc = webProgress.browsingContext;
      const { STATE_START, STATE_STOP, STATE_IS_NETWORK } = Ci.nsIWebProgressListener;
      if (!webProgress.isTopLevel || !bc || bc !== browser.browsingContext ||
          bc.isDiscarded || !request || !(flags & STATE_IS_NETWORK)) {
        return;
      }
      const service = BrandDarkModeService;
      const pending = service._navigations.get(bc.id);
      if (flags & STATE_START) {
        // Parent HTTP observers may have already prepared this load for first paint.
        if (!pending || !sameRequest(pending.request, request)) {
          service._startNavigation(bc, request);
        }
      } else if ((flags & STATE_STOP) && pending && sameRequest(pending.request, request)) {
        service._navigations.delete(bc.id);
        const state = service._resolveForURI(bc, bc.currentWindowGlobal?.documentURI);
        if (service._updateTab(bc, state)) {
          service._publish();
        }
      }
    },

    onLocationChange(browser, webProgress, request, location, flags) {
      const bc = webProgress.browsingContext;
      if (!webProgress.isTopLevel || !bc || bc !== browser.browsingContext || bc.isDiscarded) {
        return;
      }
      const service = BrandDarkModeService;
      const { LOCATION_CHANGE_SAME_DOCUMENT, LOCATION_CHANGE_ERROR_PAGE } = Ci.nsIWebProgressListener;
      if (flags & LOCATION_CHANGE_SAME_DOCUMENT) {
        return;
      }
      service._navigations.delete(bc.id);
      service._previews.delete(bc.id);
      const state = service._resolveForURI(bc, flags & LOCATION_CHANGE_ERROR_PAGE ? null : location);
      if (service._updateTab(bc, state)) {
        service._publish();
      }
    },
  },
};
