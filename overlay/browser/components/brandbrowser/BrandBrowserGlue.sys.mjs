import { ENDPOINT_KEYS, ENDPOINT_PREF_KEYS, normalizeEndpoint } from "./core/BrandEndpointPolicy.mjs";
import { IMMUTABLE_LOCKS } from "./core/BrandInvariantLocks.mjs";
import { PRESET_IDS, PRESET_MANAGED_KEYS, materializePresetPrefs } from "./core/BrandPrivacyPresets.mjs";
import { AsyncShutdown } from "resource://gre/modules/AsyncShutdown.sys.mjs";
import {
  BrandBackendAdapter,
  BrandCatalog,
} from "resource:///modules/brandbrowser/BrandCatalog.sys.mjs";
import { BrandDarkModeService } from "resource:///modules/brandbrowser/BrandDarkModeService.sys.mjs";
import { BrandFileGuard } from "resource:///modules/brandbrowser/BrandFileGuard.sys.mjs";
import { BrandTunnelManager } from "resource:///modules/brandbrowser/BrandTunnelManager.sys.mjs";

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  AddonManager: "resource://gre/modules/AddonManager.sys.mjs",
  BuiltInThemes: "resource:///modules/BuiltInThemes.sys.mjs",
  BrandActivityStore:
    "resource:///modules/brandbrowser/BrandActivityStore.sys.mjs",
  BrandBookmarks:
    "resource:///modules/brandbrowser/BrandBookmarks.sys.mjs",
  BrandDeletionService:
    "resource:///modules/brandbrowser/BrandDeletionService.sys.mjs",
  BrandRouter:
    "resource:///modules/brandbrowser/BrandRouter.sys.mjs",
  BrandTabUnloader:
    "resource:///modules/brandbrowser/BrandTabUnloader.sys.mjs",
  BrandUrlbarProvider:
    "resource:///modules/brandbrowser/BrandUrlbarProvider.sys.mjs",
  BrandWindowController:
    "resource:///modules/brandbrowser/BrandWindowController.sys.mjs",
  hydrateChromeBeforeShow:
    "resource:///modules/brandbrowser/BrandWindowController.sys.mjs",
  BrandAgentManager:
    "resource:///modules/brandbrowser/BrandAgentManager.sys.mjs",
  BrandAgentServer:
    "resource:///modules/brandbrowser/BrandAgentServer.sys.mjs",
});
const beforeShowTopic = "browser-window-before-show";
const windowTopic = "browser-delayed-startup-finished";
const LEGACY_PREF_PREFIX = "brandbrowser.";
const STRATACAT_PREF_PREFIX = "stratacat.";
const MIGRATED_PREF_KEYS = [
  "tabsOnBottom",
  "imageSearch.config",
  "privacy.overrides",
  "privacy.overrideParts",
  "catalog.recoveryContexts",
  "agent.enabled",
  "unloader.interval_ms",
  "version",
];
const OBSOLETE_LEGACY_PREF_KEYS = [
  "sidebar.disabled",
  "guard_containers",
  "defaultThemeApplied",
];
const MIGRATED_PREF_BRANCHES = [
  "privacy.overrideParts.",
  "privacy.overrides.part.",
  "privacy.disabledGate.",
];
const PRESET_PREF = "stratacat.privacy.preset";
const ONBOARDED_PREF = "stratacat.privacy.onboardingCompleted";
const ENDPOINT_PREFIX = "stratacat.endpoints.";
const ABOUT_AGENTS_CONTRACT = "@mozilla.org/network/protocol/about;1?what=stratacat-agents";
const ABOUT_AGENTS_CID = "{b7e2f824-9c4c-4c3b-a910-5c8b4e3c7211}";
const ABOUT_AGENTS_URI = "chrome://browser/content/brandbrowser/about-agents.html";

function setPref(branch, key, value) {
  if (typeof value === "boolean") {
    branch.setBoolPref(key, value);
  } else if (typeof value === "number") {
    branch.setIntPref(key, value);
  } else {
    branch.setStringPref(key, value);
  }
}

function environmentFlag(name) {
  const value = Services.env.get(name);
  return Boolean(value && value !== "0");
}

function runningHeadless() {
  try {
    if (Cc?.["@mozilla.org/gfx/info;1"]?.getService(Ci.nsIGfxInfo)?.isHeadless) {
      return true;
    }
  } catch (ex) {}
  return environmentFlag("MOZ_HEADLESS");
}

function disableBrowserBackupWhenUnattended(branch) {
  if (!runningHeadless() &&
      !environmentFlag("STRATACAT_ENABLE_AGENT") &&
      !environmentFlag("BRANDBROWSER_ENABLE_AGENT")) {
    return;
  }
  for (const pref of [
    "browser.backup.enabled",
    "browser.backup.archive.enabled",
    "browser.backup.restore.enabled",
    "browser.backup.scheduled.enabled",
  ]) {
    if (!Services.prefs.prefIsLocked(pref) && !Services.prefs.prefHasUserValue(pref)) {
      branch.setBoolPref(pref, false);
    }
  }
}

export const BrandBrowserGlue = {
  _ready: null,
  _shuttingDown: false,
  _windows: new WeakMap(),
  init() {
    if (!this._ready) {
      this._ready = this._init();
    }
    return this._ready;
  },
  async _init() {
    this._registerAboutAgentsModule();
    const legacyMigratedPref = "stratacat.legacyPrefsMigrated";
    if (!Services.prefs.getBoolPref(legacyMigratedPref, false)) {
      this._migrateLegacyPrefs();
      if (!Services.prefs.prefIsLocked(legacyMigratedPref)) {
        Services.prefs.setBoolPref(legacyMigratedPref, true);
      }
    }
    const branch = Services.prefs.getDefaultBranch("");
    if (!Services.prefs.prefIsLocked("stratacat.agent.enabled")) {
      branch.setBoolPref("stratacat.agent.enabled", false);
    }
    disableBrowserBackupWhenUnattended(branch);
    for (const [name, value] of Object.entries(IMMUTABLE_LOCKS)) {
      if (name === "xpinstall.signatures.required" && Cu.isInAutomation) {
        continue;
      }
      if (Services.prefs.prefIsLocked(name)) {
        Services.prefs.unlockPref(name);
      }
      setPref(branch, name, value);
      Services.prefs.lockPref(name);
    }
    this._sanitizeSavedEndpoints();
    this._materializeActivePreset();
    BrandTunnelManager.registerFilter();
    try {
      ChromeUtils.registerWindowActor("BrandNetError", {
        parent: { esModuleURI: "resource:///actors/BrandNetErrorParent.sys.mjs" },
        child: {
          esModuleURI: "resource:///actors/BrandNetErrorChild.sys.mjs",
          events: { DOMContentLoaded: {} },
        },
        matches: ["about:neterror*"],
        allFrames: false,
      });
      this._netErrorRegistered = true;
    } catch (error) {
      console.error("BrandBrowserGlue: BrandNetError registration failed", error);
    }
    BrandCatalog.primeRetiredContexts();
    BrandFileGuard.init();
    Services.obs.addObserver(this, beforeShowTopic);
    Services.obs.addObserver(this, windowTopic);
    AsyncShutdown.profileChangeTeardown.addBlocker(
      "Stratacat services",
      () => this.shutdown(),
    );
    const attempt = async (label, operation) => {
      if (this._shuttingDown) {
        return;
      }
      try {
        await operation();
      } catch (ex) {
        console.error(`BrandBrowserGlue: ${label} initialization failed`, ex);
      }
    };
    lazy.BrandBookmarks.armBrowserPlacesWait();
    await Promise.all([
      attempt("BrandCatalog", () => BrandCatalog.init()),
      attempt("BrandDarkModeService", () => BrandDarkModeService.init()),
    ]);
    await Promise.all([
      attempt("BrandBookmarks", () => lazy.BrandBookmarks.init()),
      attempt("BrandRouter", () => lazy.BrandRouter.init()),
      attempt("BrandDeletionService", () => lazy.BrandDeletionService.init()),
      attempt("BrandActivityStore", () => lazy.BrandActivityStore.init()),
      attempt("BrandTunnelManager", () => BrandTunnelManager.init()),
      attempt("BrandTabUnloader", () => lazy.BrandTabUnloader.init()),
      attempt("BrandAgentManager", () => lazy.BrandAgentManager.init()).then(() =>
        attempt("BrandAgentServer", () => lazy.BrandAgentServer.init()),
      ),
    ]);
    if (!this._shuttingDown && lazy.AddonManager.isReady) {
      await this._ensureDefaultThemeOnce();
    }
  },
  _ensureUrlbarProvider() {
    if (this._provider || this._shuttingDown) {
      return;
    }
    try {
      this._provider = lazy.BrandUrlbarProvider;
      this._provider.register();
    } catch (ex) {
      this._provider = null;
      console.error("BrandBrowserGlue: BrandUrlbarProvider initialization failed", ex);
    }
  },
  _registerAboutAgentsModule() {
    if (this._aboutAgentsFactory) {
      return;
    }
    const aboutModule = {
      QueryInterface: ChromeUtils.generateQI(["nsIAboutModule"]),
      newChannel(uri, loadInfo) {
        const target = Services.io.newURI(ABOUT_AGENTS_URI);
        const channel = Services.io.newChannelFromURIWithLoadInfo(target, loadInfo);
        channel.originalURI = uri;
        return channel;
      },
      getURIFlags() {
        return Ci.nsIAboutModule.ALLOW_SCRIPT;
      },
    };
    const factory = {
      QueryInterface: ChromeUtils.generateQI(["nsIFactory"]),
      createInstance(iid) {
        return aboutModule.QueryInterface(iid);
      },
    };
    const registrar = Components.manager.QueryInterface(Ci.nsIComponentRegistrar);
    const cid = Components.ID(ABOUT_AGENTS_CID);
    if (!registrar.isCIDRegistered(cid)) {
      registrar.registerFactory(cid, "Stratacat Agents Control Page", ABOUT_AGENTS_CONTRACT, factory);
      this._aboutAgentsFactory = { cid, factory };
    }
  },

  _unregisterAboutAgentsModule() {
    if (!this._aboutAgentsFactory) {
      return;
    }
    try {
      const registrar = Components.manager.QueryInterface(Ci.nsIComponentRegistrar);
      registrar.unregisterFactory(this._aboutAgentsFactory.cid, this._aboutAgentsFactory.factory);
    } catch {}
    this._aboutAgentsFactory = null;
  },

  getProfileHardeningState() {
    const prefs = Services.prefs;
    const onboardingCompleted = prefs.getBoolPref(ONBOARDED_PREF, false);
    const saved = prefs.getStringPref(PRESET_PREF, "airgap");
    const managedPreset = prefs.prefIsLocked(PRESET_PREF) && !prefs.prefIsLocked(ONBOARDED_PREF);
    const presetId = (onboardingCompleted || managedPreset) && PRESET_IDS.includes(saved) ? saved : "airgap";
    const endpoints = Object.fromEntries(ENDPOINT_KEYS.map(key =>
      [key, prefs.getStringPref(ENDPOINT_PREFIX + key, "")]
    ));
    return { presetId, onboardingCompleted, endpoints };
  },

  _sanitizeSavedEndpoints() {
    const prefs = Services.prefs;
    for (const key of ENDPOINT_KEYS) {
      const pref = ENDPOINT_PREFIX + key;
      if (!prefs.prefHasUserValue(pref) || prefs.prefIsLocked(pref)) {
        continue;
      }
      try {
        const saved = prefs.getStringPref(pref);
        const normalized = normalizeEndpoint(key, saved);
        if (normalized !== saved) {
          prefs.setStringPref(pref, normalized);
        }
      } catch {
        prefs.clearUserPref(pref);
      }
    }
  },

  _materializeActivePreset(clearUserKeys = []) {
    const state = this.getProfileHardeningState();
    const prefs = Services.prefs;
    const branch = prefs.getDefaultBranch("");
    const target = materializePresetPrefs(state.presetId, state.endpoints);
    const disabled = [];
    const remaining = [];
    // Close gates before a URL observer can see the downgrade.
    for (const key of PRESET_MANAGED_KEYS) {
      if (target[key] === false || (key === "network.trr.mode" && target[key] === 5)) {
        disabled.push(key);
      } else {
        remaining.push(key);
      }
    }
    for (const key of [...disabled, ...remaining]) {
      if (prefs.prefIsLocked(key)) {
        continue;
      }
      setPref(branch, key, target[key]);
      if (clearUserKeys.includes(key) && prefs.prefHasUserValue(key)) {
        prefs.clearUserPref(key);
      }
    }
    return state;
  },

  applyPrivacyPreset(presetId) {
    if (!PRESET_IDS.includes(presetId)) {
      throw new TypeError("Unknown privacy preset");
    }
    const prefs = Services.prefs;
    if ((prefs.prefIsLocked(PRESET_PREF) && prefs.getStringPref(PRESET_PREF) !== presetId) ||
        (prefs.prefIsLocked(ONBOARDED_PREF) && !prefs.getBoolPref(ONBOARDED_PREF))) {
      throw new Error("Privacy preset is managed");
    }
    if (!prefs.prefIsLocked(PRESET_PREF)) {
      prefs.setStringPref(PRESET_PREF, presetId);
    }
    if (!prefs.prefIsLocked(ONBOARDED_PREF)) {
      prefs.setBoolPref(ONBOARDED_PREF, true);
    }
    const state = this._materializeActivePreset(PRESET_MANAGED_KEYS);
    Services.obs.notifyObservers(null, "stratacat-profile-hardening-changed");
    return state;
  },

  saveEndpointOverrides(map) {
    const prefs = Services.prefs;
    const updates = Object.entries(map).map(([key, value]) => {
      if (prefs.prefIsLocked(ENDPOINT_PREFIX + key)) {
        throw new Error("Endpoint is managed");
      }
      return [key, normalizeEndpoint(key, value)];
    });
    for (const [key, value] of updates) {
      const pref = ENDPOINT_PREFIX + key;
      if (value) {
        prefs.setStringPref(pref, value);
      } else {
        prefs.clearUserPref(pref);
      }
    }
    const state = this._materializeActivePreset(updates.flatMap(([key]) => ENDPOINT_PREF_KEYS[key]));
    Services.obs.notifyObservers(null, "stratacat-profile-hardening-changed");
    return state;
  },

  _showOnboarding(controller) {
    if (this._onboardingShown || Cu.isInAutomation || runningHeadless() ||
        environmentFlag("STRATACAT_NO_ONBOARDING") ||
        environmentFlag("STRATACAT_ENABLE_AGENT") ||
        environmentFlag("BRANDBROWSER_ENABLE_AGENT") ||
        Services.prefs.getBoolPref("stratacat.agent.enabled", false) ||
        Services.prefs.prefIsLocked(ONBOARDED_PREF) || Services.prefs.prefIsLocked(PRESET_PREF) ||
        Services.prefs.getBoolPref(ONBOARDED_PREF, false)) {
      return;
    }
    this._onboardingShown = controller.dialogs.openPrivacyOnboarding(PRESET_IDS, id => {
      if (!Services.prefs.getBoolPref(ONBOARDED_PREF, false)) {
        this.applyPrivacyPreset(id);
      }
    });
  },

  _copyLegacyPref(legacyName, modernName) {
    const prefs = Services.prefs;
    if (!prefs.prefHasUserValue(legacyName)) {
      return;
    }
    if (prefs.prefIsLocked(modernName) || prefs.prefIsLocked(legacyName)) {
      return;
    }
    try {
      if (!prefs.prefHasUserValue(modernName)) {
        switch (prefs.getPrefType(legacyName)) {
          case prefs.PREF_BOOL:
            prefs.setBoolPref(modernName, prefs.getBoolPref(legacyName));
            break;
          case prefs.PREF_INT:
            prefs.setIntPref(modernName, prefs.getIntPref(legacyName));
            break;
          case prefs.PREF_STRING:
            prefs.setStringPref(modernName, prefs.getStringPref(legacyName));
            break;
        }
      }
      prefs.clearUserPref(legacyName);
    } catch (ex) {
      console.error(`BrandBrowserGlue: failed to migrate ${legacyName}`, ex);
    }
  },
  _migrateLegacyPrefBranch(branch) {
    const legacyBranch = LEGACY_PREF_PREFIX + branch;
    let children = [];
    try {
      children = Services.prefs.getChildList(legacyBranch);
    } catch (ex) {
      console.error(`BrandBrowserGlue: failed to enumerate ${legacyBranch}`, ex);
    }
    for (const legacyName of children) {
      if (legacyName.startsWith(legacyBranch)) {
        this._copyLegacyPref(
          legacyName,
          STRATACAT_PREF_PREFIX + branch + legacyName.slice(legacyBranch.length),
        );
      }
    }
  },
  _migrateLegacyPrefs() {
    for (const key of MIGRATED_PREF_KEYS) {
      this._copyLegacyPref(
        LEGACY_PREF_PREFIX + key,
        STRATACAT_PREF_PREFIX + key,
      );
    }
    for (const branch of MIGRATED_PREF_BRANCHES) {
      this._migrateLegacyPrefBranch(branch);
    }
    for (const key of OBSOLETE_LEGACY_PREF_KEYS) {
      const legacyName = LEGACY_PREF_PREFIX + key;
      if (Services.prefs.prefHasUserValue(legacyName) && !Services.prefs.prefIsLocked(legacyName)) {
        Services.prefs.clearUserPref(legacyName);
      }
    }
  },
  _ensureDefaultThemeOnce() {
    if (!this._defaultThemeReady) {
      this._defaultThemeReady = this._ensureDefaultTheme().catch((ex) => {
        console.error("BrandBrowserGlue: theme cleanup failed", ex);
      });
    }
    return this._defaultThemeReady;
  },
  _ensureDefaultTheme() {
    return this._cleanupRemovedCyberBrandTheme();
  },
  async _cleanupRemovedCyberBrandTheme() {
    const removedThemeId = "cyber-brand@cyberbrand.net";
    const defaultThemeId = "default-theme@mozilla.org";
    const stratacatThemeId = "stratacat@cyberfracture.com";
    const initializedPref = "stratacat.themeInitialized";
    const legacyCleanedPref = "stratacat.legacyThemeCleaned";
    const prefs = Services.prefs;
    const activeThemeId = prefs.getStringPref(
      "extensions.activeThemeID",
      defaultThemeId,
    );
    const initialized = prefs.getBoolPref(initializedPref, false);
    if (
      initialized &&
      activeThemeId !== removedThemeId &&
      prefs.getBoolPref(legacyCleanedPref, false)
    ) {
      return;
    }
    await lazy.AddonManager.readyPromise;
    const currentActiveThemeId = prefs.getStringPref(
      "extensions.activeThemeID",
      defaultThemeId,
    );
    if (
      currentActiveThemeId === removedThemeId ||
      (!initialized &&
        (currentActiveThemeId === defaultThemeId ||
          currentActiveThemeId === stratacatThemeId))
    ) {
      let theme = await lazy.AddonManager.getAddonByID(stratacatThemeId);
      if (!theme) {
        await lazy.BuiltInThemes.ensureBuiltInThemes();
        theme = (await lazy.AddonManager.getAddonByID(stratacatThemeId)) ??
          (await lazy.AddonManager.getAddonByID(defaultThemeId));
      }
      if (theme && !prefs.prefIsLocked("extensions.activeThemeID")) {
        if (!theme.isActive) {
          await theme.enable();
        }
        const resolvedId = theme.id ??
          (currentActiveThemeId === removedThemeId ? defaultThemeId : stratacatThemeId);
        if (prefs.getStringPref("extensions.activeThemeID", "") !== resolvedId) {
          prefs.setStringPref("extensions.activeThemeID", resolvedId);
        }
        if (!prefs.prefIsLocked(initializedPref)) {
          prefs.setBoolPref(initializedPref, true);
        }
      }
    } else if (!initialized && !prefs.prefIsLocked(initializedPref)) {
      prefs.setBoolPref(initializedPref, true);
    }
    const removedTheme = await lazy.AddonManager.getAddonByID(removedThemeId);
    let legacyRemovedOrAbsent = !removedTheme;
    if (
      removedTheme && !(currentActiveThemeId === removedThemeId && prefs.prefIsLocked("extensions.activeThemeID")) &&
      (removedTheme.permissions & lazy.AddonManager.PERM_CAN_UNINSTALL)
    ) {
      try {
        await removedTheme.uninstall();
        legacyRemovedOrAbsent = true;
      } catch (ex) {
        console.error("BrandBrowserGlue: failed to uninstall legacy theme", ex);
      }
    }
    if (
      legacyRemovedOrAbsent &&
      prefs.getBoolPref(initializedPref, false) &&
      prefs.getStringPref("extensions.activeThemeID", defaultThemeId) !== removedThemeId &&
      !prefs.prefIsLocked(legacyCleanedPref)
    ) {
      prefs.setBoolPref(legacyCleanedPref, true);
    }
  },
  observe(win, topic) {
    if (topic === beforeShowTopic) {
      this.onWindowBeforeShow(win);
    } else if (topic === windowTopic) {
      this.onWindowDelayedStartup(win).catch(console.error);
    }
  },
  onWindowBeforeShow(win) {
    BrandDarkModeService.attachWindow(win);
    lazy.hydrateChromeBeforeShow(win);
  },
  onWindowDelayedStartup(win) {
    if (!this._windows.has(win)) {
      this._windows.set(
        win,
        this.init().then(async () => {
          if (this._shuttingDown || win.closed) {
            return null;
          }
          if (win.document) {
            this._ensureUrlbarProvider();
            await this._ensureDefaultThemeOnce();
          }
          if (this._shuttingDown || win.closed) {
            return null;
          }
          lazy.BrandRouter.attachWindow(win);
          BrandDarkModeService.attachWindow(win);
          lazy.BrandActivityStore.attachWindow(win);
          lazy.BrandTabUnloader.attachWindow(win);
          const controller = await lazy.BrandWindowController.attach(win, BrandBackendAdapter);
          if (controller && !win.closed) {
            let lastNotifiedBrandUuid = Symbol("unset");
            const refreshBookmarks = () => {
              if (controller.destroyed || win.closed) {
                return;
              }
              const nextBrandUuid = lazy.BrandBookmarks.getActiveBrandUuidForWindow(win);
              if (nextBrandUuid === lastNotifiedBrandUuid) {
                return;
              }
              lastNotifiedBrandUuid = nextBrandUuid;
              BrandBackendAdapter.onBrandSwitched(win, nextBrandUuid).catch(console.error);
            };
            // TabSelect fires inside switchBrand, before the controller commits the UUID.
            controller.listen(win.gBrowser.tabContainer, "TabSelect", () =>
              win.queueMicrotask(refreshBookmarks)
            );
            refreshBookmarks();
            this._showOnboarding(controller);
          }
          return controller;
        }),
      );
    }
    return this._windows.get(win);
  },
  getWindowController(win) {
    return this._windows.get(win) ?? null;
  },
  shutdown() {
    this._shuttingDown = true;
    return (this._shutdownPromise ??= this._shutdown());
  },
  async _shutdown() {
    BrandDarkModeService.uninit();
    if (this._netErrorRegistered) {
      try {
        ChromeUtils.unregisterWindowActor("BrandNetError");
      } catch (error) {
        console.error("BrandBrowserGlue: BrandNetError unregistration failed", error);
      }
      this._netErrorRegistered = false;
    }
    Services.obs.removeObserver(this, beforeShowTopic);
    Services.obs.removeObserver(this, windowTopic);
    // Initialization can still be waiting for the browser's Places startup.
    lazy.BrandBookmarks.cancelBrowserPlacesWait();
    await this._ready?.catch(console.error);
    try {
      await lazy.BrandAgentServer?.shutdown?.();
    } catch (ex) {
      console.error("BrandBrowserGlue: BrandAgentServer shutdown failed", ex);
    }
    try {
      await lazy.BrandAgentManager?.shutdown?.();
    } catch (ex) {
      console.error("BrandBrowserGlue: BrandAgentManager shutdown failed", ex);
    }
    this._unregisterAboutAgentsModule();
    BrandFileGuard.shutdown();
    lazy.BrandRouter.shutdown();
    lazy.BrandTabUnloader.shutdown();
    this._provider?.unregister();
    await lazy.BrandDeletionService.shutdown();
    await BrandTunnelManager.shutdown();
    await lazy.BrandActivityStore.shutdown();
    await lazy.BrandBookmarks.shutdown();
    await BrandCatalog.shutdown();
  },
};
