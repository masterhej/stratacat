/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { BrowserWindowTracker } from "resource:///modules/BrowserWindowTracker.sys.mjs";
import { SessionStore } from "resource:///modules/sessionstore/SessionStore.sys.mjs";
import { PrivateBrowsingUtils } from "resource://gre/modules/PrivateBrowsingUtils.sys.mjs";
import { BrandDarkModeService } from "resource:///modules/brandbrowser/BrandDarkModeService.sys.mjs";
import { DARK_SURFACE_PRESETS } from "resource:///modules/brandbrowser/core/BrandDarkModeSchema.mjs";
import {
  AGENT_EPHEMERAL_ATTR,
  AGENT_HANDOFF_ATTR,
} from "resource:///modules/brandbrowser/core/BrandAgentLifecycle.mjs";

const HTML = "http://www.w3.org/1999/xhtml";
const ACTIVE_BRAND_KEY = "brandbrowser-active-brand";
const ACTIVE_THEME_PREF = "extensions.activeThemeID";
const LAST_ACCENT_PREF = "stratacat.lastAccent";
const SINGLE_PROFILE_PREF = "stratacat.singleProfileMode";
const HIDDEN = "brand-hidden";
const EXTENSION_TAB = "brand-extension-tab";
const SESSION_RESTORE_TAB = "brand-session-restore";
const AGENT_STATE = "brand-agent-state";
const AGENT_EPHEMERAL = AGENT_EPHEMERAL_ATTR;
const AGENT_HANDOFF = AGENT_HANDOFF_ATTR;
const AGENT_HOLDER_ATTR = "brand-agent-holder";
const TAB_AGENT_STATES = new Set(["active", "paused", "handoff", "shared"]);
const DEFAULT_ACCENT = "#7c5cff";
const TINTABLE_THEME_IDS = new Set([
  "default-theme@mozilla.org",
  "firefox-compact-dark@mozilla.org",
  "firefox-compact-light@mozilla.org",
  "stratacat@cyberfracture.com",
]);
const CURTAIN_TIMEOUT_MS = 500;
const NEW_TAB_COMMANDS = new Set([
  "cmd_newNavigatorTab", "cmd_newNavigatorTabNoEvent", "tabs-newtab-button", "new-tab-button",
]);
const REOPEN_COMMANDS = new Set(["History:UndoCloseTab", "History:RestoreLastClosedTabOrWindowOrSession"]);
const controllers = new WeakMap();
const initialBrands = new WeakMap();

function validatedAccent(accent) {
  return /^#[\da-f]{6}$/i.test(accent) ? accent : DEFAULT_ACCENT;
}

function isSessionRestoreURL(spec) {
  if (typeof spec !== "string") {
    return false;
  }
  const base = spec.split(/[?#]/, 1)[0].toLowerCase();
  return base === "about:sessionrestore" || base === "about:welcomeback";
}

function applyAccent(root, accent) {
  const [red, green, blue] = accent.slice(1).match(/../g).map(hex => {
    const channel = parseInt(hex, 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  const luminance = 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  root.style.setProperty("--brandbrowser-accent", accent);
  // Switch the chip background and ink together while the chrome accent animates.
  root.style.setProperty("--brandbrowser-monogram-accent", accent);
  root.style.setProperty("--brandbrowser-accent-ink",
    1.05 / (luminance + 0.05) >= 4.5 ? "#ffffff" : "#000000");
}

function updateChromeTint(root) {
  let themeId = "";
  try {
    themeId = Services.prefs?.getStringPref?.(
      ACTIVE_THEME_PREF,
      "default-theme@mozilla.org",
    ) ?? "";
  } catch {}
  root.toggleAttribute("brandbrowser-tint-chrome", TINTABLE_THEME_IDS.has(themeId));
}

export function hydrateChromeBeforeShow(window) {
  if (PrivateBrowsingUtils.isWindowPrivate(window)) {
    return;
  }
  const root = window.document.documentElement;
  let accent = DEFAULT_ACCENT;
  try {
    accent = Services.prefs?.getStringPref?.(LAST_ACCENT_PREF, DEFAULT_ACCENT) ??
      DEFAULT_ACCENT;
  } catch {
    accent = DEFAULT_ACCENT;
  }
  root.setAttribute("brandbrowser-active", "");
  applyAccent(root, validatedAccent(accent));
  updateChromeTint(root);
}

const BADGES = {
  audio: ["♪", "badge-audio"],
  capture: ["●", "badge-capture"],
  upload: ["↑", "badge-upload"],
  connected: ["✓", "vpn-connected"],
  blocked: ["!", "vpn-blocked"],
  fallback: ["↪", "rail-route-fallback"],
  direct_kept_data: ["⚠", "rail-route-unprotected-direct"],
  kill_switch_disabled: ["⚠", "rail-route-killswitch-off"],
  disconnected: ["–", "vpn-disconnected"],
  pending: ["…", "vpn-pending"],
  agentActive: ["✦", "badge-agent-active"],
  agentPaused: ["⏸", "badge-agent-paused"],
  agentHandoff: ["!", "badge-agent-handoff"],
};
const RAIL_BADGE_PRIORITY = [
  "fallback", "blocked", "direct_kept_data", "kill_switch_disabled", "agentHandoff",
  "capture", "upload", "disconnected", "pending", "agentActive", "agentPaused",
  "audio", "connected",
];

/**
 * Attach after browser delayed startup with the profile's Stratacat backend.
 *
 * listBrands() returns brands in rail order, including archived brands. Each
 * brand has uuid, name and a unique positive Firefox userContextId. Optional
 * fields are accent, avatar (PNG data URI or avatars/<hash>.png), icon, group,
 * pinned, archived, socialTemplates, uploadDir, downloadDir and route.
 *
 * saveBrand(draft, uuid) returns the saved brand after provisioning its
 * context and seeding newly selected social apps atomically. A route import
 * supplies an nsIFile in route.configFile. The backend imports it and returns
 * a persisted configId with the brand record. moveBrand(uuid, { beforeUuid, group, pinned }),
 * archiveBrand(uuid), and deleteBrand(uuid) mutate the profile. deleteBrand
 * owns tab closure across windows and deletion of brand data.
 *
 * getBrandLibrary(uuid) returns { pinnedApps, bookmarks, history, downloads,
 * downloadDir }. Entries have title and url or (for downloads) name, plus
 * an optional timestamp in milliseconds. clearBrandHistory(uuid) clears only
 * that brand's history. getBrandStatus(uuid) optionally returns a synchronous
 * { audio, capture, upload, vpn } snapshot (vpn: connected, blocked, fallback, disconnected).
 * subscribe(listener) returns an unsubscribe function. Notify after changes
 * with "brands", "status" or "library". avatarURL(path) optionally resolves a
 * hashed avatar to a trusted local URL. getTabAgentState(tab) optionally
 * reports active, paused, handoff or shared. toggleTabAgentShare(tab) handles
 * user grants and revocations. onBrandSwitched(window, uuid) follows selection.
 */
export class BrandWindowController {
  static forWindow(window) {
    return controllers.get(window) ?? null;
  }

  static async attach(window, backend, options) {
    if (PrivateBrowsingUtils.isWindowPrivate(window)) {
      return null;
    }
    let controller = controllers.get(window);
    if (!controller) {
      controller = new BrandWindowController(window, backend, options);
      controllers.set(window, controller);
      controller.ready = controller.init(initialBrands.get(window));
      initialBrands.delete(window);
    }
    try {
      await controller.ready;
      return controller.destroyed ? null : controller;
    } catch (error) {
      controller.destroy();
      throw error;
    }
  }

  constructor(window, backend, {
    contentBase = "chrome://browser/content/brandbrowser/",
    localeResource = "browser/brandbrowser.ftl",
  } = {}) {
    this.window = window;
    this.document = window.document;
    this.browser = window.gBrowser;
    this.backend = backend;
    this.contentBase = contentBase;
    this.localeResource = localeResource;
    this.active_brand_uuid = null;
    this.brands = [];
    this.brandsByUuid = new Map();
    this.contexts = new Map();
    this.selectedTabs = new Map();
    this.navigatedDefaultTabs = new WeakSet();
    this.abort = new window.AbortController();
    this.createdNodes = [];
    this.profileSidebarMenuItems = [];
    this.chromeReady = false;
    this.hasExplicitBrandSwitch = false;
    this.sessionRestoring = false;
    this.pendingSessionRestore = false;
    this.singleWindowRestoredObserver = (subject, topic) => {
      if (this.destroyed || topic !== "sessionstore-single-window-restored" ||
          subject !== this.window) {
        return;
      }
      if (this.sessionRestoring || this.pendingSessionRestore) {
        this.onSessionRestoreReady();
      }
    };
    this.activeThemeObserver = {
      observe: (_subject, topic, data) => {
        if (!this.destroyed) {
          if (topic === "nsPref:changed" && data === ACTIVE_THEME_PREF) {
            this.updateChromeTint();
          }
        }
      },
    };
    this.singleProfileObserver = {
      observe: (_subject, topic, data) => {
        if (!this.destroyed && topic === "nsPref:changed" && data === SINGLE_PROFILE_PREF) {
          this.onSingleProfileModeChanged();
        }
      },
    };
    this.handoffObserver = {
      observe: (_subject, topic, data) => {
        if (this.destroyed) {
          return;
        }
        try {
          const payload = JSON.parse(String(data ?? "{}"));
          if (topic === "brandbrowser-agent-handoff-requested") {
            this.onHandoffRequested(payload);
          } else if (topic === "brandbrowser-agent-handoff-resolved") {
            this.onHandoffResolved(payload);
          }
        } catch {}
      },
    };
  }

  initHandoffObservers() {
    if (this._handoffObserved || this.destroyed) {
      return;
    }
    try {
      Services.obs?.addObserver?.(this.handoffObserver, "brandbrowser-agent-handoff-requested");
      Services.obs?.addObserver?.(this.handoffObserver, "brandbrowser-agent-handoff-resolved");
      this._handoffObserved = true;
    } catch {}
  }

  onHandoffRequested(payload) {
    if (!payload?.tab_id || this.destroyed) {
      return;
    }
    const tab = this.backend.getAgentTabElement?.(payload.tab_id);
    const tabWin = tab?.ownerDocument?.defaultView;
    if (!tab || tabWin !== this.window || !tab.isConnected) {
      return;
    }
    if (payload.brand_uuid) {
      this.switchBrand(payload.brand_uuid);
    }
    this.filterTab(tab);
    try {
      this.browser.showTab?.(tab);
      this.browser.selectedTab = tab;
      this.window.focus?.();
    } catch {}
    this.updateTabAgentState(tab);
    this.showHandoffBanner(tab, payload);
    this.queueStatus();
  }

  onHandoffResolved(payload) {
    if (!payload?.handoff_id || this.destroyed) {
      return;
    }
    const value = `stratacat-handoff-${payload.handoff_id}`;
    try {
      const tab = payload.tab_id ? this.backend.getAgentTabElement?.(payload.tab_id) : null;
      const box = tab?.linkedBrowser ? this.browser.getNotificationBox?.(tab.linkedBrowser) : null;
      const existing = box?.getNotificationWithValue?.(value);
      if (existing) {
        box.removeNotification(existing);
      }
      const tabWin = tab?.ownerDocument?.defaultView;
      if (tab?.isConnected && tabWin === this.window) {
        this.filterTab(tab);
        this.updateTabAgentState(tab);
        if (tab === this.browser.selectedTab && !this.isVisibleInBrand(tab, this.active_brand_uuid)) {
          this.ensureSelectedTab();
        }
      }
    } catch {}
    this.queueStatus();
  }

  showHandoffBanner(tab, payload) {
    const box = tab?.linkedBrowser ? this.browser.getNotificationBox?.(tab.linkedBrowser) : null;
    if (!box || typeof box.appendNotification !== "function") {
      return;
    }
    const value = `stratacat-handoff-${payload.handoff_id}`;
    if (box.getNotificationWithValue?.(value)) {
      return;
    }
    const who = payload.client_name || "AI Agent";
    const detail = payload.message ? `: ${payload.message}` : "";
    const label = `${who} needs your help [${payload.reason || "other"}]${detail}`;
    const buttons = [
      {
        label: "Return to Bot",
        accessKey: "R",
        callback: () => {
          this.backend.returnBrandAgentHandoff?.(payload.handoff_id, payload.tab_id, "returned");
          return false;
        },
      },
      {
        label: "End Session",
        accessKey: "E",
        callback: () => {
          this.backend.stopSessionById?.(payload.session_id, "operator-stop");
          return false;
        },
      },
    ];
    try {
      box.appendNotification(
        value,
        {
          label,
          priority: box.PRIORITY_WARNING_HIGH ?? 8,
        },
        buttons,
      );
    } catch {}
  }

  async init(initialBrandUuid) {
    const { window, document, browser } = this;
    this.observeActiveThemePref();
    this.observeSingleProfilePref();
    this.initHandoffObservers();
    this.listen(window, "unload", () => this.destroy(), { once: true });
    this.listen(window, "SSWindowRestoring", () => {
      this.sessionRestoring = true;
      this.pendingSessionRestore = true;
    });
    this.listen(window, "SSWindowStateReady", () => this.onSessionRestoreReady());
    this.listen(window, "SSWindowRestored", () => {
      if (this.sessionRestoring || this.pendingSessionRestore) {
        this.onSessionRestoreReady();
      }
    });
    try {
      Services.obs?.addObserver?.(
        this.singleWindowRestoredObserver,
        "sessionstore-single-window-restored",
      );
      this._singleWindowRestoredObserved = true;
    } catch {}
    let brandsDirtyDuringInit = false;
    let statusDirtyDuringInit = false;
    let libraryDirtyDuringInit = false;
    this.unsubscribe = this.backend.subscribe?.(kind => {
      if (!this.rail) {
        if (kind === "status") {
          statusDirtyDuringInit = true;
        } else if (kind === "library") {
          libraryDirtyDuringInit = true;
        } else {
          brandsDirtyDuringInit = true;
        }
        return;
      }
      if (kind === "status") {
        this.queueStatus();
        this.drawer.onAgentStatusChanged();
      } else if (kind === "library") {
        this.drawer.refresh();
      } else {
        this.run(() => this.refreshBrands());
      }
    });
    await Promise.all([
      this.refreshBrands(),
      SessionStore.promiseAllWindowsRestored ?? SessionStore.promiseInitialized,
    ]);
    if (this.destroyed) {
      return;
    }

    document.l10n.addResourceIds([this.localeResource]);
    this.mountStylesheet();

    const browserBox = document.getElementById("browser");
    this.contentBox = document.getElementById("tabbrowser-tabbox");
    this.contentBox.classList.add("brandbrowser-content-box");
    const railRoot = this.mount(browserBox, "nav", "brandbrowser-rail", true);
    this.curtain = this.mount(this.contentBox, "div", "brandbrowser-curtain");
    this.curtain.hidden = true;
    this.curtain.setAttribute("aria-hidden", "true");

    const ui = {};
    for (const file of [
      "brand-rail.js", "brand-dialogs.js", "brand-drawer.js", "brand-darkmode-control.js",
    ]) {
      Services.scriptloader.loadSubScript(this.contentBase + file, ui);
    }
    this.rail = new ui.BrandRail(this, railRoot);
    this.dialogs = new class extends ui.BrandDialogs {
      openQuickSwitcher() {
        if (!this.controller.singleProfileMode) {
          super.openQuickSwitcher();
        }
      }
    }(this);
    this.drawer = new ui.BrandDrawer(this, this.contentBox);
    const pageActions = document.getElementById("page-action-buttons");
    const popupSet = document.getElementById("mainPopupSet");
    if (pageActions && popupSet) {
      this.darkMode = new ui.BrandDarkModeControl(
        this, BrandDarkModeService, DARK_SURFACE_PRESETS, pageActions, popupSet,
      );
    }
    this.mountAgentShareControls();
    this.mountProfileSidebarMenus();
    this.mountImageSearchMenu();

    this.titleObserver = new window.MutationObserver(() => this.updateTitle());
    const titleElement = Array.from(document.head?.children ?? []).find(
      child => (child.localName ?? child.tagName ?? "").toLowerCase() === "title",
    );
    if (titleElement) {
      this.titleObserver.observe(titleElement, { childList: true, subtree: true, characterData: true });
      this.titleObserver.observe(document.head, { childList: true });
    } else if (document.head) {
      this.titleObserver.observe(document.head, { childList: true, subtree: true, characterData: true });
    }
    this.observeUserContext();

    for (const name of ["TabOpen", "TabClose", "TabSelect", "TabShow",
      "TabHide", "TabAttrModified", "SSTabRestoring"]) {
      this.listen(browser.tabContainer, name, event => this.onTabEvent(event), {
        capture: true,
      });
    }
    this.listen(browser, "TabSwitchDone", () => this.checkCurtain());
    this.progressListener = {
      onLocationChange: (targetBrowser, webProgress, request, location) => {
        if (!webProgress?.isTopLevel || !location?.spec || this.destroyed) {
          return;
        }
        if (targetBrowser === this.browser.selectedBrowser) {
          this.darkMode?.refresh();
        }
        const tab = this.browser.getTabForBrowser?.(targetBrowser);
        if (!tab || tab.closing || Number(tab.getAttribute("usercontextid")) > 0) {
          return;
        }
        const isExtLocation =
          location.scheme === "moz-extension" ||
          location.spec.startsWith("moz-extension:");
        const isRestoreLocation = isSessionRestoreURL(location.spec);
        if (isExtLocation || isRestoreLocation) {
          this.navigatedDefaultTabs.delete(tab);
        } else if (location.spec !== "about:blank" || (request && !tab.hasAttribute("pending"))) {
          // Ignore the initial blank document of a still-pending restore or new extension tab.
          this.navigatedDefaultTabs.add(tab);
        }
        if (!this.filterTab(tab, location) && tab === this.browser.selectedTab && !this.sessionRestoring) {
          this.ensureSelectedTab();
        }
      },
    };
    browser.addTabsProgressListener?.(this.progressListener);
    this.listen(window, "keydown", event => this.onKey(event), {
      capture: true,
      mozSystemGroup: true,
    });
    this.listen(window, "command", event => this.onCommand(event), { capture: true });

    const saved = this.savedWindowBrand();
    const uuid = [initialBrandUuid, saved, this.brandOfTab(browser.selectedTab)]
      .find(candidate => this.isAvailable(candidate));
    const inherited = uuid == null && this.singleProfileMode ? this.inheritedWindowBrand() : null;
    const targetUuid = uuid ?? inherited ?? this.availableBrands[0]?.uuid ?? null;
    const selectedTab = browser.selectedTab;
    const preserveGlobalTab = !initialBrandUuid && this.isSessionRestoreTab(selectedTab);
    const startupPlaceholder = !this.sessionRestoring && !preserveGlobalTab &&
      browser.tabs.length === 1 &&
      Number(selectedTab?.getAttribute("usercontextid")) === 0 &&
      ["about:blank", "about:newtab", "about:home", "chrome://browser/content/blanktab.html"]
        .includes(selectedTab?.linkedBrowser?.currentURI?.spec) &&
      !this.isExtensionTab(selectedTab)
      ? selectedTab : null;
    this.chromeReady = true;
    const switched = this.switchBrand(targetUuid, {
      explicit: targetUuid !== null && targetUuid === initialBrandUuid,
      preserveGlobalTab,
    });
    if (switched && targetUuid !== null && startupPlaceholder &&
        browser.selectedTab !== startupPlaceholder && browser.tabs.length > 1) {
      browser.removeTab(startupPlaceholder, {
        animate: false,
        skipPermitUnload: true,
        skipSessionStore: true,
        closeWindowWithLastTab: false,
      });
    }
    this.renderChrome();
    const root = document.documentElement;
    // Apply the initial accent before enabling transitions for later switches.
    window.getComputedStyle(root).getPropertyValue("--brandbrowser-accent");
    root.setAttribute("brandbrowser-ready", "");

    if (brandsDirtyDuringInit) {
      await this.refreshBrands();
    } else {
      if (statusDirtyDuringInit) {
        this.queueStatus();
        this.drawer.onAgentStatusChanged();
      }
      if (libraryDirtyDuringInit) {
        this.drawer.refresh();
      }
    }
  }

  mountStylesheet() {
    const href = this.contentBase + "brandbrowser.css";
    if (!this.document.querySelector(`link[href="${href}"]`)) {
      const style = this.mount(this.document.head, "link", "brandbrowser-stylesheet");
      style.rel = "stylesheet";
      style.href = href;
    }
  }

  mount(parent, tag, id, prepend = false) {
    let node = this.document.getElementById(id);
    if (!node) {
      node = this.element(tag);
      node.id = id;
      parent[prepend ? "prepend" : "append"](node);
      this.createdNodes.push(node);
    }
    return node;
  }

  element(tag, className) {
    const element = this.document.createElementNS(HTML, tag);
    if (className) {
      element.className = className;
    }
    return element;
  }

  label(element, id, args) {
    this.document.l10n.setAttributes(element, "brandbrowser-" + id, args);
    return element;
  }

  button(id, handler, className) {
    const button = this.label(this.element("button", className), id);
    button.type = "button";
    button.addEventListener("click", handler);
    return button;
  }

  mountAgentShareControls() {
    const menu = this.document.getElementById("tabContextMenu");
    if (menu) {
      const item = this.document.createXULElement("menuitem");
      item.id = "brandbrowser-tab-agent-share";
      item.hidden = true;
      item.setAttribute("type", "checkbox");
      item.setAttribute("autocheck", "false");
      menu.append(item);
      this.createdNodes.push(item);
      this.listen(menu, "popupshowing", event => {
        if (event.target === menu) {
          this.agentShareContextTab = menu.triggerNode?.closest?.(".tabbrowser-tab") ??
            this.window.TabContextMenu?.contextTab ?? this.browser.selectedTab;
          if (this.agentShareContextTab) {
            this.updateTabAgentState(this.agentShareContextTab);
          }
          this.updateAgentShareControl(item, this.agentShareContextTab);
        }
      });
      // XUL can dispatch command after popuphidden. Keep the tab captured
      // when the menu opened so the command still acts on that tab.
      this.listen(item, "command", () => this.toggleTabAgentShare(this.agentShareContextTab));
      this.agentShareMenuItem = item;
    }
    this.updateAgentShareControls();
  }

  get singleProfileMode() {
    try {
      return Boolean(Services.prefs?.getBoolPref?.(SINGLE_PROFILE_PREF, false));
    } catch {
      return false;
    }
  }

  get singleProfileModeLocked() {
    return Boolean(Services.prefs?.prefIsLocked?.(SINGLE_PROFILE_PREF));
  }

  setSingleProfileMode(enabled) {
    try {
      Services.prefs?.setBoolPref?.(SINGLE_PROFILE_PREF, Boolean(enabled));
    } catch {
      // Keep chrome usable if the preference is locked by policy.
    }
  }

  observeSingleProfilePref() {
    try {
      Services.prefs?.addObserver?.(SINGLE_PROFILE_PREF, this.singleProfileObserver);
    } catch {}
  }

  onSingleProfileModeChanged() {
    if (this.singleProfileMode) {
      this.drawer?.close?.(false);
      this.rail?.menu?.hidePopup?.();
      const dialog = this.dialogs?.dialog;
      if (dialog?.open &&
          dialog.firstElementChild?.getAttribute("data-l10n-id") === "brandbrowser-switch-title") {
        dialog.close();
      }
    }
    this.updateProfileSidebarMenus();
    this.updateTitle();
  }

  mountProfileSidebarMenus() {
    if (typeof this.document.createXULElement !== "function") {
      return;
    }
    const targets = [
      ["toolbar-context-menu", "brandbrowser-toggle-rail-context", () =>
        this.document.getElementById("viewToolbarsMenuSeparator")],
      ["view-menu-popup", "brandbrowser-toggle-rail-view", menu =>
        Array.from(menu.children ?? []).find(child =>
          (child.localName ?? child.tagName ?? "").toLowerCase() === "menuseparator")],
    ];
    for (const [menuId, itemId, findInsertBefore] of targets) {
      const menu = this.document.getElementById(menuId);
      if (!menu) {
        continue;
      }
      const item = this.document.createXULElement("menuitem");
      item.id = itemId;
      item.setAttribute("type", "checkbox");
      item.setAttribute("autocheck", "false");
      this.label(item, "profile-sidebar-menu");
      const insertBefore = findInsertBefore(menu);
      if (insertBefore && insertBefore.parentNode === menu && typeof menu.insertBefore === "function") {
        menu.insertBefore(item, insertBefore);
      } else {
        menu.append(item);
      }
      this.createdNodes.push(item);
      this.profileSidebarMenuItems.push({ menu, item, insertBefore });
      this.listen(menu, "popupshowing", event => {
        if (event.target === menu) {
          this.updateProfileSidebarMenus();
        }
      });
      this.listen(item, "command", () => this.setSingleProfileMode(!this.singleProfileMode));
    }
    this.updateProfileSidebarMenus();
  }

  updateProfileSidebarMenus() {
    const checked = String(!this.singleProfileMode);
    const locked = this.singleProfileModeLocked;
    for (const { item, insertBefore } of this.profileSidebarMenuItems) {
      item.setAttribute("checked", checked);
      item.disabled = locked;
      if (insertBefore?.id === "viewToolbarsMenuSeparator") {
        item.hidden = Boolean(insertBefore.hidden);
      }
    }
  }

  mountImageSearchMenu() {
    const menu = this.document.getElementById("contentAreaContextMenu");
    if (!menu || typeof ChromeUtils === "undefined") {
      return;
    }
    this.listen(menu, "popupshowing", event => {
      if (event.target === menu) {
        this.populateImageSearchMenu(menu);
      }
    });
    this.listen(menu, "popuphiding", event => {
      if (event.target === menu && this.imageSearchMenuItem) {
        // Keep the item connected for commands dispatched after the popup hides.
        this.imageSearchMenuItem.hidden = true;
      }
    });
  }

  populateImageSearchMenu(menu) {
    this.imageSearchMenuItem?.remove();
    this.imageSearchMenuItem = null;
    const context = this.window.gContextMenu;
    if (!context?.onImage) {
      return;
    }
    const { BrandImageSearch } = ChromeUtils.importESModule(
      "resource:///modules/brandbrowser/BrandImageSearch.sys.mjs",
    );
    const services = BrandImageSearch.getEnabledServices();
    if (!services.length) {
      return;
    }
    const imageUrl = [context.imageInfo?.currentSrc, context.mediaURL]
      .find(url => BrandImageSearch.buildSearchUrl(services[0], url));
    if (!imageUrl) {
      return;
    }

    const tab = this.browser.selectedTab;
    const userContextId = Number(tab?.userContextId ?? tab?.getAttribute("usercontextid")) ||
      this.activeBrand?.userContextId || 0;
    const createItem = searchServices => {
      const item = this.document.createXULElement("menuitem");
      item.addEventListener("command", () => this.run(() => {
        for (const service of searchServices) {
          BrandImageSearch.searchImage(this.window, service, imageUrl, { userContextId });
        }
      }));
      return item;
    };

    let item;
    if (services.length === 1) {
      item = createItem(services);
      item.id = "brandbrowser-context-image-search";
      this.label(item, "context-image-search", { name: services[0].name });
    } else {
      item = this.document.createXULElement("menu");
      item.id = "brandbrowser-context-image-search-menu";
      this.label(item, "context-image-search-menu");
      const popup = this.document.createXULElement("menupopup");
      for (const service of services) {
        const serviceItem = createItem([service]);
        serviceItem.setAttribute("label", service.name);
        popup.append(serviceItem);
      }
      popup.append(
        this.document.createXULElement("menuseparator"),
        this.label(createItem(services), "context-image-search-all"),
      );
      item.append(popup);
    }

    const anchor = ["context-visual-search", "context-copyimage-contents", "context-viewimageinfo"]
      .map(id => this.document.getElementById(id))
      .find(node => node?.parentElement === menu);
    if (anchor) {
      anchor.after(item);
    } else {
      menu.append(item);
    }
    this.imageSearchMenuItem = item;
  }

  tabAgentState(tab) {
    const attribute = tab?.getAttribute?.(AGENT_STATE);
    if (TAB_AGENT_STATES.has(attribute)) {
      return attribute;
    }
    const reported = this.backend.getTabAgentState?.(tab);
    return TAB_AGENT_STATES.has(reported) ? reported : null;
  }

  isAgentBrandTab(tab) {
    if (!tab || tab.closing || !this.isAvailable(this.brandOfTab(tab))) {
      return false;
    }
    if (tab.linkedBrowser?.browsingContext?.originAttributes?.privateBrowsingId ||
        PrivateBrowsingUtils.isWindowPrivate(this.window)) {
      return false;
    }
    const brand = this.brandsByUuid.get(this.brandOfTab(tab));
    // Keep revoke available after agent access is turned off.
    return brand?.agentAllowed === true || Boolean(this.tabAgentState(tab));
  }

  updateTabAgentState(tab) {
    const state = this.isAgentBrandTab(tab) ? this.backend.getTabAgentState?.(tab) : null;
    if (TAB_AGENT_STATES.has(state)) {
      if (tab.getAttribute(AGENT_STATE) !== state) {
        tab.setAttribute(AGENT_STATE, state);
      }
      const holder = this.backend.getTabAgentHolder?.(tab);
      const label = holder?.client_name || holder?.client_id || holder?.session_id || "";
      if (label) {
        const tooltip = holder?.purpose ? `${label} (${holder.purpose})` : label;
        if (tab.getAttribute(AGENT_HOLDER_ATTR) !== tooltip) {
          tab.setAttribute(AGENT_HOLDER_ATTR, tooltip);
        }
      } else if (tab.hasAttribute(AGENT_HOLDER_ATTR)) {
        tab.removeAttribute(AGENT_HOLDER_ATTR);
      }
    } else {
      if (tab.hasAttribute(AGENT_STATE)) {
        tab.removeAttribute(AGENT_STATE);
      }
      if (tab.hasAttribute(AGENT_HOLDER_ATTR)) {
        tab.removeAttribute(AGENT_HOLDER_ATTR);
      }
    }
  }

  updateAgentShareControl(control, tab) {
    const available = typeof this.backend.toggleTabAgentShare === "function" &&
      this.isAgentBrandTab(tab);
    if (control.hidden !== !available) {
      control.hidden = !available;
    }
    if (!available) {
      return;
    }
    const state = tab.getAttribute(AGENT_STATE) ?? "idle";
    if (control.getAttribute(AGENT_STATE) === state) {
      return;
    }
    control.setAttribute(AGENT_STATE, state);
    this.label(control, "agent-share-menu", { state });
    control.setAttribute("checked", String(state !== "idle"));
  }

  updateAgentShareControls() {
    if (this.agentShareMenuItem?.parentElement?.state === "open") {
      this.updateAgentShareControl(this.agentShareMenuItem, this.agentShareContextTab);
    }
  }

  toggleTabAgentShare(tab) {
    this.run(async () => {
      if (this.isAgentBrandTab(tab) && tab.isConnected) {
        await this.backend.toggleTabAgentShare?.(tab);
        if (!this.destroyed) {
          this.updateTabAgentState(tab);
          this.updateAgentShareControls();
          this.queueStatus();
        }
      }
    });
  }

  listen(target, type, handler, options) {
    target.addEventListener(type, handler, { ...options, signal: this.abort.signal });
  }

  run(operation) {
    // Backend errors can contain paths or route credentials.
    Promise.resolve()
      .then(() => !this.destroyed && operation())
      .catch(() => {
        if (!this.destroyed) {
          this.dialogs.showError();
        }
      });
  }

  get availableBrands() {
    if (this._availableBrandsSource !== this.brands) {
      this._availableBrandsSource = this.brands;
      this._availableBrandsCache = this.brands.filter(brand => !brand.archived);
    }
    return this._availableBrandsCache;
  }

  get activeBrand() {
    return this.brandsByUuid.get(this.active_brand_uuid);
  }

  isAvailable(uuid) {
    return this.brandsByUuid.has(uuid) && !this.brandsByUuid.get(uuid).archived;
  }

  refreshBrands() {
    this.refreshTask = (this.refreshTask ?? Promise.resolve())
      .catch(() => {})
      .then(() => this.readBrands());
    return this.refreshTask;
  }

  async readBrands() {
    if (this.destroyed) {
      return;
    }
    const brands = await this.backend.listBrands();
    if (this.destroyed) {
      return;
    }
    this.brands = brands;
    this.brandsByUuid = new Map(brands.map(brand => [brand.uuid, brand]));
    const liveIds = new Set(brands.map(brand => Number(brand.userContextId)));
    for (const tab of this.browser.tabs) {
      const id = Number(tab.getAttribute("usercontextid"));
      if (id > 0) {
        liveIds.add(id);
      }
    }
    // Keep recognizing a recently deleted context while it still has open tabs.
    for (const id of this.contexts.keys()) {
      if (!liveIds.has(id)) {
        this.contexts.delete(id);
      }
    }
    for (const brand of brands) {
      const id = Number(brand.userContextId);
      if (id > 0) {
        this.contexts.set(id, brand.uuid);
      }
    }
    for (const uuid of this.selectedTabs.keys()) {
      if (uuid !== null && !this.brandsByUuid.has(uuid)) {
        this.selectedTabs.delete(uuid);
      }
    }
    if (this.rail) {
      if (!this.isAvailable(this.active_brand_uuid)) {
        this.switchBrand(this.availableBrands[0]?.uuid ?? null, { explicit: false });
      }
      this.applyTabFilter();
      this.ensureSelectedTab();
      this.renderChrome();
      this.rail.updateStatus();
      this.drawer.refresh();
    }
  }

  savedWindowBrand() {
    try {
      return SessionStore.getCustomWindowValue(this.window, ACTIVE_BRAND_KEY) || null;
    } catch {
      return null;
    }
  }

  inheritedWindowBrand() {
    const candidates = [this.window.opener, ...(BrowserWindowTracker.orderedWindows ?? [])];
    for (const window of candidates) {
      if (window?.gBrowser && window !== this.window && !window.closed &&
          !PrivateBrowsingUtils.isWindowPrivate(window)) {
        const uuid = controllers.get(window)?.active_brand_uuid;
        if (this.isAvailable(uuid)) {
          return uuid;
        }
      }
    }
    return null;
  }

  onSessionRestoreReady() {
    const force = this.pendingSessionRestore;
    this.sessionRestoring = false;
    this.pendingSessionRestore = false;
    this.restoreSessionBrand({ force });
  }

  restoreSessionBrand({ force = false } = {}) {
    // Late session state may still contain a previous brand if its write failed.
    if (!this.chromeReady || (!force && this.hasExplicitBrandSwitch)) {
      return false;
    }
    const selected = this.browser.selectedTab;
    if (this.isSessionRestoreTab(selected)) {
      this.applyTabFilter();
      this.hideCurtain();
      return true;
    }
    const uuid = [this.savedWindowBrand(), this.brandOfTab(selected)]
      .find(candidate => this.isAvailable(candidate));
    if (!uuid) {
      if (force) {
        this.applyTabFilter();
        this.ensureSelectedTab();
        this.renderChrome();
        this.hideCurtain();
        return true;
      }
      return false;
    }
    if (uuid === this.active_brand_uuid) {
      if (force) {
        if (this.belongsTo(selected, uuid)) {
          this.selectedTabs.set(uuid, selected);
        }
        this.applyTabFilter();
        this.ensureSelectedTab();
        this.renderChrome();
        this.hideCurtain();
        return true;
      }
      return false;
    }
    try {
      return this.switchBrand(uuid, { explicit: false });
    } catch (error) {
      this.hideCurtain();
      this.run(() => {
        throw error;
      });
      return false;
    }
  }

  brandOfTab(tab) {
    return this.contexts.get(Number(tab?.getAttribute("usercontextid"))) ?? null;
  }

  restoredTabURL(tab) {
    try {
      const lazyUrl = SessionStore.getLazyTabValue?.(tab, "url");
      if (lazyUrl) {
        return lazyUrl;
      }
    } catch {}
    const ssData = tab?.linkedBrowser?.__SS_data;
    if (ssData?.entries?.length) {
      const idx = Math.max(0, Math.min(ssData.entries.length - 1, (ssData.index || 1) - 1));
      if (ssData.entries[idx]?.url) {
        return ssData.entries[idx].url;
      }
    }
    try {
      const history = SessionStore.getSessionHistory?.(tab);
      if (history?.entries?.length) {
        const idx = Math.max(0, Math.min(history.entries.length - 1, history.index || 0));
        if (history.entries[idx]?.url) {
          return history.entries[idx].url;
        }
      }
    } catch {}
    return "";
  }

  isExtensionTab(tab, uri) {
    if (!tab || tab.closing || Number(tab.getAttribute("usercontextid")) > 0) {
      return false;
    }
    uri ??= tab.linkedBrowser?.currentURI;
    let extension = uri?.scheme === "moz-extension" || Boolean(uri?.spec?.startsWith("moz-extension:"));
    if (!extension && !this.navigatedDefaultTabs.has(tab) &&
        (!uri?.spec || uri.spec === "about:blank")) {
      if (tab.getAttribute(EXTENSION_TAB) === "true") {
        extension = true;
      } else {
        extension = this.restoredTabURL(tab).startsWith("moz-extension:");
      }
    }
    if (extension) {
      if (tab.getAttribute(EXTENSION_TAB) !== "true") {
        tab.setAttribute(EXTENSION_TAB, "true");
      }
    } else if (tab.hasAttribute(EXTENSION_TAB)) {
      tab.removeAttribute(EXTENSION_TAB);
    }
    return extension;
  }

  isSessionRestoreTab(tab, uri) {
    if (!tab || tab.closing || Number(tab.getAttribute("usercontextid")) > 0) {
      return false;
    }
    uri ??= tab.linkedBrowser?.currentURI;
    let restorePage = isSessionRestoreURL(uri?.spec);
    if (!restorePage && !this.navigatedDefaultTabs.has(tab) &&
        (!uri?.spec || uri.spec === "about:blank")) {
      if (tab.getAttribute(SESSION_RESTORE_TAB) === "true") {
        restorePage = true;
      } else {
        restorePage = isSessionRestoreURL(this.restoredTabURL(tab));
      }
    }
    if (restorePage) {
      if (tab.getAttribute(SESSION_RESTORE_TAB) !== "true") {
        tab.setAttribute(SESSION_RESTORE_TAB, "true");
      }
    } else if (tab.hasAttribute(SESSION_RESTORE_TAB)) {
      tab.removeAttribute(SESSION_RESTORE_TAB);
    }
    return restorePage;
  }

  belongsTo(tab, uuid) {
    return tab && !tab.closing && this.brandOfTab(tab) === uuid;
  }

  isVisibleInBrand(tab, uuid = this.active_brand_uuid, uri) {
    if (!tab || tab.closing) {
      return false;
    }
    if (tab.getAttribute?.(AGENT_EPHEMERAL) === "1" &&
        tab.getAttribute?.(AGENT_HANDOFF) !== "1") {
      return false;
    }
    const ctxId = Number(tab.getAttribute("usercontextid"));
    if (ctxId > 0) {
      return (this.contexts.get(ctxId) ?? null) === uuid;
    }
    const extension = this.isExtensionTab(tab, uri);
    const sessionRestore = this.isSessionRestoreTab(tab, uri);
    return uuid === null || extension || sessionRestore;
  }

  filterTab(tab, uri, { invalidate = true } = {}) {
    const visible = this.isVisibleInBrand(tab, this.active_brand_uuid, uri);
    let changed = false;
    if (visible) {
      if (tab.hasAttribute(HIDDEN)) {
        tab.removeAttribute(HIDDEN);
        changed = true;
      }
    } else if (tab.getAttribute(HIDDEN) !== "true") {
      tab.setAttribute(HIDDEN, "true");
      changed = true;
    }
    if (changed && invalidate) {
      this.browser.tabContainer?._invalidateCachedVisibleTabs?.();
    }
    return visible;
  }

  applyTabFilter() {
    let changed = false;
    for (const tab of this.browser.tabs) {
      const wasHidden = tab.getAttribute(HIDDEN) === "true";
      const visible = this.filterTab(tab, undefined, { invalidate: false });
      if (wasHidden === visible) {
        changed = true;
      }
    }
    if (changed) {
      this.browser.tabContainer?._invalidateCachedVisibleTabs?.();
    }
  }

  targetTab(uuid) {
    const remembered = this.selectedTabs.get(uuid);
    if (remembered?.isConnected && !remembered.hidden &&
        this.belongsTo(remembered, uuid) && this.isVisibleInBrand(remembered, uuid)) {
      return remembered;
    }
    let best = null;
    let bestAccessed = -1;
    for (const tab of this.browser.tabs) {
      if (tab.hidden || !this.belongsTo(tab, uuid) || !this.isVisibleInBrand(tab, uuid)) {
        continue;
      }
      const accessed = Number(tab.lastAccessed);
      const score = Number.isFinite(accessed) && accessed > 0 ? accessed : 0;
      if (!best || score > bestAccessed) {
        best = tab;
        bestAccessed = score;
      }
    }
    return best;
  }

  createTab(uuid, url) {
    const userContextId = this.brandsByUuid.get(uuid)?.userContextId;
    if (uuid !== null && !(Number(userContextId) > 0)) {
      throw new Error("Brand has no browser context");
    }
    const options = { userContextId: Number(userContextId) || 0, skipAnimation: true };
    if (!url) {
      return this.browser.addTrustedTab("about:newtab", options);
    }
    const safeURL = this.webURL(url);
    if (!safeURL) {
      throw new Error("Unsupported web URL");
    }
    return this.browser.addWebTab(safeURL, options);
  }

  switchBrand(uuid, { newTab = false, url, focusURLBar = false, explicit = true, preserveGlobalTab = false } = {}) {
    if (this.destroyed || (uuid !== null && !this.isAvailable(uuid))) {
      this.hideCurtain();
      return false;
    }
    const previous = this.active_brand_uuid;
    const selected = this.browser.selectedTab;
    if (this.belongsTo(selected, previous)) {
      this.selectedTabs.set(previous, selected);
    }
    const keepSelected = Boolean(
      preserveGlobalTab && !newTab && !url && selected && !selected.hidden &&
      this.isVisibleInBrand(selected, uuid)
    );
    if (previous !== uuid || (!keepSelected && !this.belongsTo(selected, uuid))) {
      this.curtain.hidden = false;
    }

    let tab;
    this.pendingSelection = null;
    this.selectingBrandTab = true;
    try {
      // Create the tab in the destination container before any navigation.
      tab = (!newTab && !url && (
        (keepSelected || this.belongsTo(selected, uuid)) &&
        !selected.hidden && this.isVisibleInBrand(selected, uuid)
          ? selected
          : this.targetTab(uuid)
      )) || this.createTab(uuid, url);
      if (!tab) {
        throw new Error("Could not create a brand tab");
      }
      this.browser.selectedTab = tab;
      if (this.browser.selectedTab !== tab) {
        // Firefox may defer selection while showing its tab-sharing warning.
        this.pendingSelection = { uuid, tab, focusURLBar, explicit };
        this.hideCurtain();
        return false;
      }
    } catch (error) {
      this.hideCurtain();
      throw error;
    } finally {
      this.selectingBrandTab = false;
    }
    try {
      this.commitSelection(uuid, tab, focusURLBar, explicit);
    } catch (error) {
      this.hideCurtain();
      throw error;
    }
    return true;
  }

  commitSelection(uuid, tab, focusURLBar, explicit) {
    const changed = this.active_brand_uuid !== uuid;
    this.active_brand_uuid = uuid;
    this.applyTabFilter();
    if (this.belongsTo(tab, uuid)) {
      this.selectedTabs.set(uuid, tab);
    }
    this.updateTabAgentState(tab);
    this.updateAgentShareControls();
    if (!this.curtain.hidden) {
      this.setCurtainTarget(tab);
    }
    if (changed) {
      this.hasExplicitBrandSwitch ||= explicit;
      try {
        this.browser.clearMultiSelectedTabs();
      } catch {
        // Multi-selection can be unavailable during window startup.
      }
      try {
        SessionStore.setCustomWindowValue(this.window, ACTIVE_BRAND_KEY, uuid ?? "");
      } catch {
        // SessionStore may not be tracking the window yet.
      }
      this.backend.onBrandSwitched?.(this.window, this.activeBrand?.uuid);
      this.drawer.onBrandChanged();
      this.renderChrome();
    }
    if (focusURLBar) {
      this.window.gURLBar?.select();
    }
  }

  newTab(uuid = this.active_brand_uuid, url) {
    return this.switchBrand(uuid, { newTab: true, url, focusURLBar: !url });
  }

  reopenTab({ allowSessionFallback = false } = {}) {
    const id = Number(this.activeBrand?.userContextId);
    let entries = [];
    try {
      entries = SessionStore.getClosedTabDataForWindow(this.window) ?? [];
    } catch {
      if (!allowSessionFallback) {
        return;
      }
    }
    const brandEntries = entries
      .filter(item => Number(item.state?.userContextId) === id && item?.closedId != null)
      .sort((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0));
    if (allowSessionFallback && SessionStore.canRestoreLastSession) {
      const closedThisSession = brandEntries.find(item => !item.removeAfterRestore);
      if (!closedThisSession) {
        try {
          SessionStore.restoreLastSession();
        } catch {}
        return;
      }
      const tab = SessionStore.undoCloseById(closedThisSession.closedId, false, this.window);
      if (this.belongsTo(tab, this.active_brand_uuid)) {
        this.browser.selectedTab = tab;
      }
      return;
    }
    const [entry] = brandEntries;
    if (entry?.closedId != null) {
      const tab = SessionStore.undoCloseById(entry.closedId, false, this.window);
      if (this.belongsTo(tab, this.active_brand_uuid)) {
        this.browser.selectedTab = tab;
      }
      return;
    }
    if (allowSessionFallback && (SessionStore.getClosedWindowCount?.() ?? 0) > 0) {
      try {
        SessionStore.undoCloseWindow?.(0);
      } catch {}
    }
  }

  ensureSelectedTab() {
    if (this.sessionRestoring) {
      return;
    }
    const tab = this.browser.selectedTab;
    if (!this.isVisibleInBrand(tab, this.active_brand_uuid) || tab.hidden) {
      this.switchBrand(this.active_brand_uuid);
    } else if (!this.curtain.hidden) {
      this.setCurtainTarget(tab);
    }
  }

  onTabEvent(event) {
    const tab = event.target;
    switch (event.type) {
      case "TabSelect":
        this.darkMode?.refresh();
        this.updateTabAgentState(tab);
        this.updateAgentShareControls();
        this.syncUserContextIndicator();
        this.scheduleUserContextSync();
        if (this.selectingBrandTab || this.sessionRestoring) {
          break;
        }
        if (tab === this.pendingSelection?.tab) {
          const { uuid, focusURLBar, explicit } = this.pendingSelection;
          this.pendingSelection = null;
          if ((uuid === null || this.isAvailable(uuid)) && this.belongsTo(tab, uuid)) {
            this.curtain.hidden = false;
            try {
              this.commitSelection(uuid, tab, focusURLBar, explicit);
            } catch (error) {
              this.hideCurtain();
              this.run(() => {
                throw error;
              });
            }
            break;
          }
        }
        if (this.isVisibleInBrand(tab, this.active_brand_uuid)) {
          if (this.belongsTo(tab, this.active_brand_uuid)) {
            this.selectedTabs.set(this.active_brand_uuid, tab);
          }
          if (!this.curtain.hidden) {
            this.setCurtainTarget(tab);
          }
        } else {
          this.curtain.hidden = false;
          // Let the original Gecko tab selection finish before correcting it.
          this.run(() => this.ensureSelectedTab());
        }
        break;
      case "TabOpen":
      case "SSTabRestoring":
        this.updateTabAgentState(tab);
        this.updateAgentShareControls();
        if (!this.filterTab(tab) && tab === this.browser.selectedTab && !this.sessionRestoring) {
          this.curtain.hidden = false;
          this.run(() => this.ensureSelectedTab());
        }
        break;
      case "TabClose":
        tab.removeAttribute(AGENT_STATE);
        if (tab === this.agentShareContextTab) {
          this.agentShareContextTab = null;
        }
        if (tab === this.pendingSelection?.tab) {
          this.pendingSelection = null;
        }
        for (const [uuid, remembered] of this.selectedTabs) {
          if (remembered === tab) {
            this.selectedTabs.delete(uuid);
          }
        }
        if (tab === this.curtainTarget && !this.sessionRestoring) {
          this.run(() => this.ensureSelectedTab());
        }
        break;
    }
    if (event.type === "TabAttrModified") {
      if (event.detail.changed.some(name => ["soundplaying", "sharing", "sharingstate"].includes(name))) {
        this.notifyTabStatusChanged();
      }
    } else if (event.type !== "TabSelect") {
      this.notifyTabStatusChanged();
    }
  }

  onCommand(event) {
    if (!this.activeBrand || event.defaultPrevented) {
      return;
    }
    const { target } = event;
    const id = target?.getAttribute?.("command") || target?.id;
    const newTab = NEW_TAB_COMMANDS.has(id) ||
      target?.closest?.("#tabs-newtab-button, #new-tab-button");
    if (newTab || REOPEN_COMMANDS.has(id)) {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!this.dialogs.isOpen) {
        this.run(() => newTab
          ? this.newTab()
          : this.reopenTab({
              allowSessionFallback: id === "History:RestoreLastClosedTabOrWindowOrSession",
            }));
      }
    }
  }

  onKey(event) {
    if (event.defaultPrevented || event.isComposing || this.dialogs.isOpen ||
        event.getModifierState("AltGraph")) {
      return;
    }
    const key = event.key.toLowerCase();
    const accel = event.ctrlKey || event.metaKey;
    let action;
    if (!accel && event.altKey && event.shiftKey && key === "d" &&
        this.darkMode && !this.darkMode.toggle.disabled) {
      action = () => this.darkMode.toggleSite();
    } else if (!this.singleProfileMode && accel && event.altKey && !event.shiftKey && key === "k") {
      action = () => this.dialogs.openQuickSwitcher();
    } else if (accel && !event.altKey && !event.shiftKey && key === "e") {
      // Firefox binds its alternate search shortcut to Ctrl+J on Linux.
      const searchCommand = this.document.getElementById("Tools:Search");
      if (typeof searchCommand?.doCommand === "function") {
        action = () => searchCommand.doCommand();
      }
    } else if (accel && !event.altKey && key === "t" && this.activeBrand) {
      action = event.shiftKey
        ? () => this.reopenTab({ allowSessionFallback: true })
        : () => this.newTab();
    } else if (!this.singleProfileMode && event.altKey && !event.ctrlKey && !event.metaKey &&
               !event.shiftKey && /^[1-9]$/.test(key)) {
      const brand = this.rail.orderedBrands[Number(key) - 1];
      if (brand) {
        action = () => this.switchBrand(brand.uuid);
      }
    }
    if (action) {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!event.repeat) {
        this.run(action);
      }
    }
  }

  hideCurtain() {
    if (this.curtainFrame) {
      this.window.cancelAnimationFrame(this.curtainFrame);
      this.curtainFrame = 0;
    }
    this.curtainTarget = null;
    if (this.curtain) {
      this.curtain.hidden = true;
    }
  }

  setCurtainTarget(tab) {
    this.curtainTarget = tab;
    this.curtainStart = this.window.performance.now();
    this.checkCurtain();
  }

  checkCurtain() {
    if (this.destroyed || !this.curtain || this.curtain.hidden || this.curtainFrame) {
      return;
    }
    const checkFrame = frameTime => {
      this.curtainFrame = 0;
      if (this.destroyed) {
        return;
      }
      const now = frameTime ?? this.window.performance.now();
      const tab = this.curtainTarget;
      const browser = tab?.linkedBrowser;
      const expired = now - this.curtainStart >= CURTAIN_TIMEOUT_MS;
      if (!browser || browser.isConnected === false || !tab?.isConnected || tab.closing ||
          tab !== this.browser.selectedTab || !this.isVisibleInBrand(tab, this.active_brand_uuid) ||
          expired) {
        this.hideCurtain();
        return;
      }
      const panels = this.browser.tabpanels;
      // The panel check keeps the old layer tree covered during Gecko's async
      // tab switch. A hung destination may show Firefox's blank/spinner panel.
      const panel = panels?.children?.[panels.selectedIndex];
      const ready = panel?.id === tab.linkedPanel &&
        (!browser.isRemoteBrowser || browser.hasLayers);
      if (ready) {
        this.hideCurtain();
      } else {
        this.curtainFrame = this.window.requestAnimationFrame(checkFrame);
      }
    };
    this.curtainFrame = this.window.requestAnimationFrame(checkFrame);
  }

  updateTitle() {
    const current = this.document.title;
    if (current !== this.renderedTitle) {
      this.baseTitle = current;
    }
    const name = this.activeBrand?.name.replace(/[\t\n\f\r ]+/g, " ").trim();
    let title = this.baseTitle;
    if (name && !this.singleProfileMode) {
      const base = title?.trimEnd();
      title = base ? `[${name}] - ${base}` : `[${name}]`;
    }
    if (current !== title) {
      this.document.title = title;
    }
    this.renderedTitle = this.document.title;
  }

  accent(brand) {
    return validatedAccent(brand?.accent);
  }

  observeActiveThemePref() {
    try {
      Services.prefs?.addObserver?.(ACTIVE_THEME_PREF, this.activeThemeObserver);
    } catch {}
    this.updateChromeTint();
  }

  updateChromeTint() {
    updateChromeTint(this.document.documentElement);
  }

  renderChrome() {
    const brand = this.activeBrand;
    const root = this.document.documentElement;
    const accent = this.accent(brand);
    root.toggleAttribute("brandbrowser-active", Boolean(brand));
    applyAccent(root, accent);
    const prefs = Services.prefs;
    try {
      if (brand && prefs?.getStringPref?.(LAST_ACCENT_PREF, "") !== accent) {
        prefs?.setStringPref?.(LAST_ACCENT_PREF, accent);
      }
    } catch {
      // Keep brand selection working when the startup preference is unwritable.
    }
    this.updateTitle();
    this.rail.render();
    this.darkMode?.refresh();
    this.syncUserContextIndicator();
    this.scheduleUserContextSync();
  }

  monogram(name) {
    return String(name ?? "").trim().split(/\s+/u).slice(0, 2)
      .map(word => Array.from(word.toLocaleUpperCase())[0] ?? "").join("");
  }

  userContextBrand() {
    const uuid = this.brandOfTab(this.browser?.selectedTab);
    return uuid ? this.brandsByUuid.get(uuid) ?? null : null;
  }

  observeUserContext() {
    if (this.userContextObserver || this.destroyed) {
      return;
    }
    const icons = this.document.getElementById("userContext-icons");
    const label = this.document.getElementById("userContext-label");
    if (!icons && !label) {
      return;
    }
    this.userContextObserver = new this.window.MutationObserver(() => {
      this.scheduleUserContextSync();
    });
    const options = { attributes: true, childList: true, characterData: true, subtree: true };
    if (icons) {
      this.userContextObserver.observe(icons, options);
    }
    if (label && !icons?.contains(label)) {
      this.userContextObserver.observe(label, options);
    }
  }

  scheduleUserContextSync() {
    if (this.destroyed || this.userContextSyncQueued) {
      return;
    }
    this.userContextSyncQueued = true;
    const run = () => {
      this.userContextSyncQueued = false;
      if (!this.destroyed) {
        this.syncUserContextIndicator();
      }
    };
    if (typeof queueMicrotask === "function") {
      queueMicrotask(run);
    } else {
      Promise.resolve().then(run);
    }
  }

  setUserContextHidden(node, hidden) {
    if (!node) {
      return;
    }
    node.hidden = hidden;
    if (hidden) {
      if (node.getAttribute("hidden") !== "true") {
        node.setAttribute("hidden", "true");
      }
    } else if (node.hasAttribute("hidden")) {
      node.removeAttribute("hidden");
    }
  }

  setUserContextClass(node, className, present) {
    if (!node) {
      return;
    }
    const has = node.classList.contains(className);
    if (present && !has) {
      node.classList.add(className);
    } else if (!present && has) {
      node.classList.remove(className);
    }
  }

  clearUserContextLogo(indicator) {
    if (!indicator) {
      return;
    }
    this.setUserContextClass(indicator, "stratacat-profile-logo", false);
    if (indicator.style.getPropertyValue("background-image")) {
      indicator.style.removeProperty("background-image");
    }
    if (indicator.style.getPropertyValue("list-style-image")) {
      indicator.style.removeProperty("list-style-image");
    }
    if (indicator.hasAttribute("src")) {
      indicator.removeAttribute("src");
    }
  }

  resetUserContextIndicator() {
    const icons = this.document.getElementById("userContext-icons");
    const label = this.document.getElementById("userContext-label");
    const indicator = this.document.getElementById("userContext-indicator");
    this.vpnTooltip = null;
    if (icons?.hasAttribute("data-vpn-unprotected")) {
      icons.removeAttribute("data-vpn-unprotected");
      icons.removeAttribute("tooltiptext");
    }
    if (icons?.hasAttribute("data-stratacat-profile")) {
      icons.removeAttribute("data-stratacat-profile");
    }
    this.setUserContextClass(label, "stratacat-profile-monogram", false);
    this.clearUserContextLogo(indicator);
  }

  unprotectedMode(brand) {
    const mode = brand.vpnProvenance?.unprotectedMode;
    return mode === "direct_kept_data" || mode === "kill_switch_disabled" ? mode : null;
  }

  profileBadgeText(brand, fallback = this.monogram(brand?.name) || "?") {
    const icon = String(brand?.icon ?? "").trim();
    // Legacy container icon names fall back to the profile monogram.
    return icon && Array.from(icon).length <= 2 ? icon : fallback;
  }

  syncUserContextIndicator() {
    if (this.destroyed || this.syncingUserContext) {
      return;
    }
    const icons = this.document.getElementById("userContext-icons");
    if (!icons) {
      return;
    }
    const label = this.document.getElementById("userContext-label");
    const indicator = this.document.getElementById("userContext-indicator");
    const brand = this.userContextBrand();
    this.syncingUserContext = true;
    try {
      if (!brand) {
        this.resetUserContextIndicator();
        this.setUserContextHidden(icons, true);
        return;
      }
      const fullName = String(brand.name ?? "").replace(/[\t\n\f\r ]+/g, " ").trim();
      const warning = this.unprotectedMode(brand);
      const status = this.backend.getBrandStatus?.(brand.uuid);
      const mode = status?.vpn === "fallback" ? "fallback" : warning;
      if (mode) {
        if (!icons.hasAttribute("data-vpn-unprotected")) {
          icons.setAttribute("data-vpn-unprotected", "true");
        }
        if (this.vpnTooltip?.name !== fullName || this.vpnTooltip.mode !== mode ||
            this.vpnTooltip.warning !== warning) {
          const entry = this.vpnTooltip = { name: fullName, mode, warning };
          const { l10n } = this.document;
          const formatted = mode === "fallback" ?
            l10n.formatMessages([{
              id: "brandbrowser-rail-brand-status",
              args: {
                brand: fullName, vpn: mode, warning: warning ?? "none",
                audio: "off", capture: "off", upload: "off", state: "idle",
                reason: "", reasonState: "none",
              },
            }]).then(([message]) => message?.attributes?.find(attr => attr.name === "title")?.value) :
            l10n.formatValue("brandbrowser-urlbar-unprotected", { brand: fullName, mode });
          formatted
            .then(value => {
              if (this.vpnTooltip === entry) {
                entry.value = value;
                this.syncUserContextIndicator();
              }
            }).catch(() => {});
        }
      } else {
        this.vpnTooltip = null;
        if (icons.hasAttribute("data-vpn-unprotected")) {
          icons.removeAttribute("data-vpn-unprotected");
        }
      }
      const tooltip = this.vpnTooltip?.value ?? fullName;
      if (icons.getAttribute("tooltiptext") !== tooltip) {
        icons.setAttribute("tooltiptext", tooltip);
      }
      this.setUserContextHidden(icons, false);
      const avatarSrc = this.avatarURL(brand.avatar);
      if (avatarSrc) {
        this.applyUserContextLogo(indicator, avatarSrc);
        this.setUserContextClass(label, "stratacat-profile-monogram", false);
        this.setUserContextHidden(label, true);
        if (icons.getAttribute("data-stratacat-profile") !== "logo") {
          icons.setAttribute("data-stratacat-profile", "logo");
        }
      } else {
        this.applyUserContextMonogram(label, this.profileBadgeText(brand));
        this.clearUserContextLogo(indicator);
        this.setUserContextHidden(indicator, true);
        if (icons.getAttribute("data-stratacat-profile") !== "monogram") {
          icons.setAttribute("data-stratacat-profile", "monogram");
        }
      }
    } finally {
      this.userContextObserver?.takeRecords();
      this.syncingUserContext = false;
    }
  }

  applyUserContextLogo(indicator, avatarSrc) {
    if (!indicator) {
      return;
    }
    this.setUserContextHidden(indicator, false);
    this.setUserContextClass(indicator, "stratacat-profile-logo", true);
    const escapedSrc = avatarSrc.replace(/["\\\r\n]/g, "\\$&");
    const image = `url("${escapedSrc}")`;
    if (indicator.style.getPropertyValue("background-image") !== image) {
      indicator.style.setProperty("background-image", image);
    }
    if (indicator.style.getPropertyValue("list-style-image") !== "none") {
      indicator.style.setProperty("list-style-image", "none");
    }
    if (indicator.hasAttribute("src")) {
      indicator.removeAttribute("src");
    }
  }

  applyUserContextMonogram(label, text) {
    if (!label) {
      return;
    }
    this.setUserContextHidden(label, false);
    this.setUserContextClass(label, "stratacat-profile-monogram", true);
    if (label.textContent !== text) {
      label.textContent = text;
    }
    if (label.hasAttribute("value")) {
      label.removeAttribute("value");
    }
  }

  avatar(brand) {
    const avatar = this.element("span", "brandbrowser-avatar");
    avatar.setAttribute("aria-hidden", "true");
    avatar.style.setProperty("--brandbrowser-avatar-accent", this.accent(brand));
    avatar.textContent = this.profileBadgeText(brand);
    const url = this.avatarURL(brand.avatar);
    if (url) {
      const image = this.element("img");
      image.alt = "";
      image.addEventListener("error", () => image.remove(), { once: true });
      image.src = url;
      avatar.append(image);
    }
    return avatar;
  }

  avatarURL(avatar) {
    if (typeof avatar !== "string") {
      return null;
    }
    if (avatar.length < 150000 && /^data:image\/png;base64,[\da-z+/]+={0,2}$/i.test(avatar)) {
      return avatar;
    }
    if (/^avatars\/[\da-f]{32,128}\.png$/i.test(avatar)) {
      const url = this.backend.avatarURL?.(avatar);
      if (typeof url === "string" && /^(?:file:\/\/|chrome:\/\/|blob:)/.test(url)) {
        return url;
      }
    }
    return null;
  }

  *browserWindows() {
    for (const window of Services.wm.getEnumerator("navigator:browser")) {
      if (window.gBrowser && !PrivateBrowsingUtils.isWindowPrivate(window)) {
        yield window;
      }
    }
  }

  openTabCount(brand) {
    let count = 0;
    for (const window of this.browserWindows()) {
      count += Array.from(window.gBrowser.tabs).filter(tab =>
        !tab.closing &&
        tab.getAttribute?.(AGENT_EPHEMERAL) !== "1" &&
        Number(tab.getAttribute("usercontextid")) === Number(brand.userContextId)
      ).length;
    }
    return count;
  }

  queueStatus() {
    if (!this.statusFrame && !this.destroyed) {
      this.statusFrame = this.window.requestAnimationFrame(() => {
        this.statusFrame = 0;
        const status = new Map();
        for (const window of this.browserWindows()) {
          for (const tab of window.gBrowser.tabs) {
            const uuid = this.brandOfTab(tab);
            if (uuid && !tab.closing) {
              const flags = status.get(uuid) ?? { audio: false, capture: false };
              flags.audio ||= tab.hasAttribute("soundplaying");
              flags.capture ||= tab.hasAttribute("sharing") || tab.hasAttribute("sharingstate");
              status.set(uuid, flags);
            }
          }
        }
        this.tabStatus = status;
        for (const tab of this.browser.tabs) {
          this.updateTabAgentState(tab);
        }
        this.updateAgentShareControls();
        this.rail.updateStatus();
        this.syncUserContextIndicator();
      });
    }
  }

  notifyTabStatusChanged() {
    for (const window of this.browserWindows()) {
      controllers.get(window)?.queueStatus();
    }
  }

  badgeTypes(brand, status) {
    const tabs = this.tabStatus?.get(brand.uuid);
    const types = [];
    if (status.audio || tabs?.audio) {
      types.push("audio");
    }
    if (status.capture || tabs?.capture) {
      types.push("capture");
    }
    if (status.upload) {
      types.push("upload");
    }
    const agentType = {
      active: "agentActive",
      paused: "agentPaused",
      handoff: "agentHandoff",
    }[status.agent];
    if (agentType) {
      types.push(agentType);
    }
    if (status.vpn === "fallback" || (brand.route?.type && brand.route.type !== "direct")) {
      const reported = status.vpn;
      types.push(["connected", "blocked", "fallback", "disconnected"].includes(reported) ?
        reported : "pending");
    }
    const warning = this.unprotectedMode(brand);
    if (warning) {
      types.push(warning);
    }
    return types;
  }

  badges(types, reason) {
    return types.map(type => {
      const [symbol, id] = BADGES[type];
      const agentClass = type.startsWith("agent") ? ` ${id}` : "";
      const badge = this.element("span", `brandbrowser-badge is-${type}${agentClass}`);
      badge.setAttribute("role", "img");
      badge.setAttribute("data-l10n-attrs", "tooltiptext");
      this.label(badge, id, type === "agentHandoff" ?
        { reason, reasonState: reason ? "some" : "none" } : undefined);
      badge.textContent = symbol;
      return badge;
    });
  }

  railBadges(types, reason) {
    if (types.length <= 2) {
      return this.badges(types, reason);
    }
    const primary = RAIL_BADGE_PRIORITY.find(type => types.includes(type));
    const overflow = this.element("span", "brandbrowser-badge is-overflow");
    overflow.setAttribute("aria-hidden", "true");
    overflow.textContent = `+${types.length - 1}`;
    return [...this.badges([primary], reason), overflow];
  }

  webURL(value) {
    try {
      const url = new this.window.URL(value);
      return /^(https?):$/.test(url.protocol) && !url.username && !url.password ? url.href : null;
    } catch {
      return null;
    }
  }

  async openExternalLink(url) {
    const safeURL = this.webURL(url);
    if (!safeURL) {
      return false;
    }
    const uuid = await this.dialogs.chooseExternalLink(safeURL);
    if (!uuid) {
      return false;
    }
    return this.newTab(uuid, safeURL) || this.pendingSelection?.uuid === uuid;
  }

  async openInNewWindow(uuid) {
    if (!this.isAvailable(uuid)) {
      return;
    }
    const args = Cc["@mozilla.org/supports-string;1"].createInstance(Ci.nsISupportsString);
    args.data = "about:blank";
    const window = typeof this.window.OpenBrowserWindow === "function"
      ? this.window.OpenBrowserWindow({ args })
      : BrowserWindowTracker.openWindow?.({ openerWindow: this.window, args });
    if (!window || window.closed) {
      return;
    }
    initialBrands.set(window, uuid);
    const started = await new Promise(resolve => {
      const observer = (subject, topic) => {
        if (subject !== window) {
          return;
        }
        Services.obs.removeObserver(observer, "browser-delayed-startup-finished");
        Services.obs.removeObserver(observer, "domwindowclosed");
        resolve(topic === "browser-delayed-startup-finished");
      };
      Services.obs.addObserver(observer, "browser-delayed-startup-finished");
      Services.obs.addObserver(observer, "domwindowclosed");
    });
    if (!started || window.closed) {
      initialBrands.delete(window);
      return;
    }
    await BrandWindowController.attach(window, this.backend, {
      contentBase: this.contentBase,
      localeResource: this.localeResource,
    });
  }

  async pickFile(titleId, { folder = false, extension } = {}) {
    const title = await this.document.l10n.formatValue("brandbrowser-" + titleId);
    const picker = Cc["@mozilla.org/filepicker;1"].createInstance(Ci.nsIFilePicker);
    picker.init(this.window.browsingContext, title,
      folder ? Ci.nsIFilePicker.modeGetFolder : Ci.nsIFilePicker.modeOpen);
    if (extension) {
      picker.appendFilter(extension, "*" + extension);
    }
    return new Promise(resolve => {
      picker.open(result => resolve(result === Ci.nsIFilePicker.returnOK ? picker.file : null));
    });
  }

  revealDirectory(path) {
    const directory = Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);
    directory.initWithPath(path);
    if (!directory.isDirectory()) {
      throw new Error("Brand download directory is unavailable");
    }
    directory.launch();
  }

  destroy() {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.abort.abort();
    try {
      Services.prefs?.removeObserver?.(ACTIVE_THEME_PREF, this.activeThemeObserver);
    } catch {}
    try {
      Services.prefs?.removeObserver?.(SINGLE_PROFILE_PREF, this.singleProfileObserver);
    } catch {}
    if (this._handoffObserved) {
      this._handoffObserved = false;
      try {
        Services.obs?.removeObserver?.(this.handoffObserver, "brandbrowser-agent-handoff-requested");
      } catch {}
      try {
        Services.obs?.removeObserver?.(this.handoffObserver, "brandbrowser-agent-handoff-resolved");
      } catch {}
    }
    if (this._singleWindowRestoredObserved) {
      this._singleWindowRestoredObserved = false;
      try {
        Services.obs?.removeObserver?.(
          this.singleWindowRestoredObserver,
          "sessionstore-single-window-restored",
        );
      } catch {}
    }
    this.profileSidebarMenuItems = [];
    this.unsubscribe?.();
    this.titleObserver?.disconnect();
    if (this.progressListener) {
      this.browser?.removeTabsProgressListener?.(this.progressListener);
      this.progressListener = null;
    }
    this.userContextObserver?.disconnect();
    this.userContextObserver = null;
    this.resetUserContextIndicator();
    this.window.cancelAnimationFrame(this.curtainFrame ?? 0);
    this.window.cancelAnimationFrame(this.statusFrame ?? 0);
    this.darkMode?.destroy();
    this.dialogs?.destroy();
    this.rail?.destroy();
    this.drawer?.destroy();
    this.agentShareContextTab = null;
    this.imageSearchMenuItem?.remove();
    this.imageSearchMenuItem = null;
    this.contentBox?.classList.remove("brandbrowser-content-box");
    for (const node of this.createdNodes) {
      node.remove();
    }
    for (const tab of this.browser.tabs) {
      tab.removeAttribute(HIDDEN);
      tab.removeAttribute(EXTENSION_TAB);
      tab.removeAttribute(SESSION_RESTORE_TAB);
      tab.removeAttribute(AGENT_STATE);
      tab.removeAttribute(AGENT_HOLDER_ATTR);
    }
    const root = this.document.documentElement;
    root.removeAttribute("brandbrowser-ready");
    root.removeAttribute("brandbrowser-active");
    root.removeAttribute("brandbrowser-tint-chrome");
    root.style.removeProperty("--brandbrowser-accent");
    root.style.removeProperty("--brandbrowser-monogram-accent");
    root.style.removeProperty("--brandbrowser-accent-ink");
    if (this.document.title === this.renderedTitle) {
      this.document.title = this.baseTitle;
    }
    controllers.delete(this.window);
    this.notifyTabStatusChanged();
  }
}
