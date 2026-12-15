import { BrandCatalog } from "resource:///modules/brandbrowser/BrandCatalog.sys.mjs";
import {
  AGENT_EPHEMERAL_ATTR,
  isAgentEphemeralTabState,
} from "resource:///modules/brandbrowser/core/BrandAgentLifecycle.mjs";

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  BrandWindowController:
    "resource:///modules/brandbrowser/BrandWindowController.sys.mjs",
  PrivateBrowsingUtils: "resource://gre/modules/PrivateBrowsingUtils.sys.mjs",
});

const MAX_CLOSED_TABS_PER_BRAND = 25;

function numberOrZero(value) {
  let numeric = Number(value ?? 0);
  return Number.isFinite(numeric) ? numeric : 0;
}

function explicitContextId(input) {
  return numberOrZero(input.initiatingUserContextId) ||
    numberOrZero(input.userContextId) ||
    numberOrZero(input.triggeringUserContextId);
}

function contextIdFromBrowsingContext(browsingContext) {
  let seen = new Set();
  let current = browsingContext;
  while (current && !seen.has(current)) {
    seen.add(current);
    let userContextId = numberOrZero(current.originAttributes?.userContextId);
    if (userContextId) {
      return userContextId;
    }
    current = current.opener ?? current.openerBrowsingContext ?? null;
  }
  return 0;
}

function contextIdFromBrowserLike(value) {
  if (!value) {
    return 0;
  }
  if (value.browsingContext) {
    let fromContext = contextIdFromBrowsingContext(value.browsingContext);
    if (fromContext) {
      return fromContext;
    }
  }
  if (value.linkedBrowser) {
    let fromLinked = contextIdFromBrowserLike(value.linkedBrowser);
    if (fromLinked) {
      return fromLinked;
    }
  }
  return numberOrZero(
    value.userContextId ??
      value.getAttribute?.("usercontextid") ??
      value.originAttributes?.userContextId ??
      0,
  );
}

function contextIdFromChannel(channel) {
  if (!channel) {
    return 0;
  }
  let loadInfo = channel.loadInfo;
  let direct = numberOrZero(loadInfo?.originAttributes?.userContextId);
  if (direct) {
    return direct;
  }
  try {
    let principal = loadInfo?.triggeringPrincipal;
    let fromPrincipal = numberOrZero(
      principal?.originAttributes?.userContextId,
    );
    if (fromPrincipal) {
      return fromPrincipal;
    }
  } catch (ex) {}
  try {
    let documentContext = loadInfo?.loadingDocument?.browsingContext;
    return contextIdFromBrowsingContext(documentContext);
  } catch (ex) {
    return 0;
  }
}

function tabStateContextId(tabState) {
  return numberOrZero(
    tabState?.userContextId ??
      tabState?.state?.userContextId ??
      tabState?.attributes?.userContextId ??
      0,
  );
}

function replaceArrayContents(target, values) {
  target.splice(0, target.length, ...values);
}

function blankRestorationTab() {
  return {
    entries: [],
    lastAccessed: Date.now(),
    hidden: false,
    attributes: {},
    userContextId: 0,
  };
}

function principalForUserContext(principal, userContextId) {
  const securityManager = Services.scriptSecurityManager;
  if (!principal) {
    return securityManager.createNullPrincipal({ userContextId });
  }
  if (
    principal.isSystemPrincipal ||
    numberOrZero(principal.originAttributes?.userContextId) === userContextId
  ) {
    return principal;
  }
  const attributes = Object.assign({}, principal.originAttributes, {
    userContextId,
  });
  try {
    if (principal.isContentPrincipal) {
      return securityManager.principalWithOA(principal, attributes);
    }
    if (principal.isNullPrincipal) {
      return securityManager.createNullPrincipal(attributes);
    }
  } catch (ex) {
    console.error("BrandRouter: unable to align triggering principal", ex);
  }
  return securityManager.createNullPrincipal(attributes);
}

export const BrandRouter = {
  _initialized: false,
  _attachedWindows: new WeakSet(),
  _selectedContexts: new WeakMap(),
  _closedTabsByBrand: new Map(),
  _blockedContexts: new Map(),

  init() {
    if (this._initialized) {
      return;
    }
    this._initialized = true;
    for (let window of Services.wm.getEnumerator("navigator:browser")) {
      this.attachWindow(window);
    }
    Services.obs.addObserver(this, "domwindowopened");
  },

  shutdown() {
    if (!this._initialized) {
      return;
    }
    this._initialized = false;
    Services.obs.removeObserver(this, "domwindowopened");
    for (let window of Services.wm.getEnumerator("navigator:browser")) {
      this.detachWindow(window);
    }
  },

  QueryInterface: ChromeUtils.generateQI(["nsIObserver"]),

  observe(subject) {
    let window = subject;
    try {
      window = subject?.QueryInterface?.(Ci.nsIDOMWindow) ?? subject;
    } catch (ex) {}
    if (!window?.document) {
      return;
    }
    if (window.gBrowser) {
      this.attachWindow(window);
    } else {
      window.addEventListener(
        "load",
        () => {
          if (window.gBrowser) {
            this.attachWindow(window);
          }
        },
        { once: true },
      );
    }
  },

  attachWindow(window) {
    if (!window || this._attachedWindows.has(window)) {
      return;
    }
    this._attachedWindows.add(window);
    for (const event of ["TabClose", "TabSelect", "TabOpen"]) {
      window.addEventListener(event, this, true);
    }
    this._selectedContexts.set(window, this.activeWindowUserContextId(window));
  },

  detachWindow(window) {
    if (!window || !this._attachedWindows.has(window)) {
      return;
    }
    this._attachedWindows.delete(window);
    for (const event of ["TabClose", "TabSelect", "TabOpen"]) {
      window.removeEventListener(event, this, true);
    }
  },

  handleEvent(event) {
    const tab = event.target;
    const win =
      tab?.ownerDocument?.defaultView ??
      tab?.documentGlobal ??
      event.currentTarget;
    if (!win || typeof win !== "object") {
      return;
    }
    const id = contextIdFromBrowserLike(tab);
    if (event.type === "TabOpen" && this.isContextBlocked(id)) {
      try {
        tab.linkedBrowser?.stop();
      } catch (ex) {}
      win.queueMicrotask(() => {
        if (!tab.isConnected) {
          return;
        }
        try {
          win.gBrowser?.removeTab(tab, {
            skipPermitUnload: true,
            skipSessionStore: true,
            animate: false,
            closeWindowWithLastTab: false,
          });
        } catch (ex) {
          console.error("BrandRouter: unable to remove blocked tab", ex);
        }
      });
    } else if (
      event.type === "TabSelect" &&
      this._selectedContexts.get(win) !== id
    ) {
      this._selectedContexts.set(win, id);
      const doc = win.document;
      if (win.closed || (win.gBrowserInit && !win.gBrowserInit.delayedStartupFinished) ||
          doc?.readyState === "loading" ||
          (typeof doc?.getElementById === "function" && !doc.getElementById("urlbar"))) {
        return;
      }
      win.gURLBar?.controller?.cancelQuery();
      win.gURLBar?.view?.close();
    } else if (event.type === "TabClose" && !this.isContextBlocked(id)) {
      this.noteClosedTab(tab);
    }
  },

  blockContext(userContextId, reason = "blocked") {
    let numeric = numberOrZero(userContextId);
    if (!numeric) {
      return;
    }
    if (!this._blockedContexts.has(numeric)) {
      this._blockedContexts.set(numeric, new Set());
    }
    this._blockedContexts.get(numeric).add(reason);
  },

  unblockContext(userContextId, reason = null) {
    let numeric = numberOrZero(userContextId);
    if (!this._blockedContexts.has(numeric)) {
      return;
    }
    if (reason == null) {
      this._blockedContexts.delete(numeric);
      return;
    }
    let reasons = this._blockedContexts.get(numeric);
    reasons.delete(reason);
    if (!reasons.size) {
      this._blockedContexts.delete(numeric);
    }
  },

  isContextBlocked(userContextId) {
    let numeric = numberOrZero(userContextId);
    return (
      this._blockedContexts.has(numeric) ||
      BrandCatalog.isContextIdRetiredCached(numeric) ||
      BrandCatalog.isDeletionPendingCached(numeric)
    );
  },

  activeWindowUserContextId(window = null) {
    let browserWindow = window ?? Services.wm.getMostRecentBrowserWindow();
    if (browserWindow) {
      try {
        let isPrivate =
          Boolean(browserWindow.docShell) &&
          lazy.PrivateBrowsingUtils.isWindowPrivate(browserWindow);
        if (!isPrivate) {
          let controller = lazy.BrandWindowController.forWindow(browserWindow);
          if (controller?.chromeReady) {
            let activeId = numberOrZero(controller.activeBrand?.userContextId);
            if (activeId > 0) {
              return this.isContextBlocked(activeId) ? 0 : activeId;
            }
          }
        }
      } catch (ex) {}
    }
    let tab = browserWindow?.gBrowser?.selectedTab;
    const id = contextIdFromBrowserLike(tab);
    return this.isContextBlocked(id) ? 0 : id;
  },

  getWindowUserContextId(win) {
    const id = this.activeWindowUserContextId(win);
    return BrandCatalog.getCachedBrandByContextId(id) ? id : 0;
  },

  routeExternalURL(uri, { forcePrivate, triggeringPrincipal } = {}) {
    if (forcePrivate || !["http", "https"].includes(uri.scheme)) {
      return { handled: false };
    }
    this._openExternal(uri, triggeringPrincipal).catch(console.error);
    return { handled: true };
  },

  async _openExternal(uri, principal) {
    const { BrowserWindowTracker } = ChromeUtils.importESModule(
      "resource:///modules/BrowserWindowTracker.sys.mjs",
    );
    let win = BrowserWindowTracker.getTopWindow({ private: false });
    if (!win) {
      win = BrowserWindowTracker.openWindow({ private: false });
    }
    if (!win || win.closed) {
      return;
    }
    if (!win.delayedStartupPromise) {
      await new Promise(resolve => {
        const done = () => {
          win.removeEventListener("load", done);
          win.removeEventListener("unload", done);
          resolve();
        };
        win.addEventListener("load", done, { once: true });
        win.addEventListener("unload", done, { once: true });
      });
      if (win.closed) {
        return;
      }
    }
    await win.delayedStartupPromise;
    if (win.closed) {
      return;
    }
    const target = await this.resolveExternalLink(uri.spec, {
      parentWindow: win,
    });
    if (
      target.blocked ||
      win.closed ||
      this.isContextBlocked(target.userContextId)
    ) {
      return;
    }
    const tab = win.gBrowser.addTab(uri.spec, {
      userContextId: target.userContextId,
      triggeringPrincipal: principalForUserContext(
        principal,
        target.userContextId,
      ),
    });
    const browser = tab.linkedBrowser;
    if (!browser?._brandAgentJobOwnerId && !browser?.browsingContext?.agentJobOwnerId) {
      win.gBrowser.selectedTab = tab;
      win.focus();
    }
  },

  async resolveOpenTarget(input = {}) {
    let explicit = explicitContextId(input);
    let source = explicit ? "explicit" : "default";
    let userContextId = explicit;

    if (!userContextId) {
      userContextId = contextIdFromBrowsingContext(input.browsingContext);
      if (userContextId) {
        source = "browsing-context";
      }
    }
    if (!userContextId) {
      userContextId = contextIdFromBrowserLike(
        input.opener ?? input.openerTab ?? input.openerBrowser,
      );
      if (userContextId) {
        source = "opener";
      }
    }
    if (!userContextId) {
      userContextId = contextIdFromChannel(input.channel);
      if (userContextId) {
        source = "channel";
      }
    }

    if (!userContextId && input.external) {
      return this.resolveExternalLink(input.url ?? "", {
        parentWindow: input.window ?? input.parentWindow ?? null,
      });
    }

    if (!userContextId && input.freshOperatorAction) {
      userContextId = this.activeWindowUserContextId(input.window ?? null);
      if (userContextId) {
        source = "active-window";
      }
    }

    return this._resolutionForContext(userContextId, source);
  },

  resolveUserContextId(input = {}) {
    let explicit = explicitContextId(input);
    let userContextId =
      explicit ||
      contextIdFromBrowsingContext(input.browsingContext) ||
      contextIdFromBrowserLike(
        input.opener ?? input.openerTab ?? input.openerBrowser,
      ) ||
      contextIdFromChannel(input.channel);
    if (!userContextId && input.freshOperatorAction) {
      userContextId = this.activeWindowUserContextId(input.window ?? null);
    }
    if (!userContextId || !this.isContextBlocked(userContextId)) {
      return userContextId;
    }
    return null;
  },

  async resolveTabOwnership(input = {}) {
    return this.resolveOpenTarget(input);
  },

  async resolvePopupOwnership(input = {}) {
    return this.resolveOpenTarget({ ...input, freshOperatorAction: false });
  },

  async _resolutionForContext(userContextId, source) {
    userContextId = numberOrZero(userContextId);
    if (!userContextId) {
      return { userContextId: 0, brand: null, source, blocked: false };
    }
    let brand =
      BrandCatalog.getCachedBrandByContextId(userContextId) ??
      (await BrandCatalog.getByContextId(userContextId).catch(() => null));
    if (this.isContextBlocked(userContextId) || brand?.deletionState) {
      return {
        userContextId: null,
        requestedUserContextId: userContextId,
        brand,
        source,
        blocked: true,
        reason: brand?.deletionState ?? "brand-tombstoned",
      };
    }
    return { userContextId, brand, source, blocked: false };
  },

  async resolveExternalLink(url, { parentWindow = null } = {}) {
    let brand = await this.chooseBrandForExternalLink(url, parentWindow);
    if (!brand) {
      return {
        userContextId: null,
        brand: null,
        source: "external",
        blocked: true,
        cancelled: true,
      };
    }
    return this._resolutionForContext(brand.userContextId, "external");
  },

  async chooseBrandForExternalLink(url, parentWindow = null) {
    await BrandCatalog.init();
    let brands = (await BrandCatalog.listBrands()).filter(
      (brand) =>
        !brand.archived && !brand.deletionState && brand.userContextId != null,
    );
    if (!brands.length) {
      return null;
    }
    if (brands.length == 1) {
      return brands[0];
    }

    let labels = brands.map((brand) => brand.name);
    let selected = { value: 0 };
    try {
      let accepted = Services.prompt.select(
        parentWindow ?? Services.wm.getMostRecentBrowserWindow(),
        "Choose a brand",
        `Open ${url || "this link"} in which brand?`,
        labels,
        selected,
      );
      return accepted ? brands[selected.value] : null;
    } catch (ex) {
      console.error(
        "BrandRouter: external-link brand chooser failed closed",
        ex,
      );
      return null;
    }
  },

  validateSessionState(sessionState) {
    if (!sessionState || typeof sessionState != "object") {
      return sessionState;
    }
    const keepContext = (userContextId) => {
      let numeric = numberOrZero(userContextId);
      if (!numeric) {
        return true;
      }
      if (BrandCatalog.isContextIdRetiredCached(numeric)) {
        return false;
      }
      let brand = BrandCatalog.getCachedBrandByContextId(numeric);
      return !brand?.deletionState;
    };

    const scrubCookies = state => {
      if (Array.isArray(state.cookies)) {
        replaceArrayContents(
          state.cookies,
          state.cookies.filter(cookie =>
            cookie && keepContext(cookie.originAttributes?.userContextId),
          ),
        );
      }
    };
    scrubCookies(sessionState);

    const keepTabState = tab =>
      !isAgentEphemeralTabState(tab) && keepContext(tabStateContextId(tab));

    const keepGroup = group => {
      if (!Array.isArray(group?.tabs)) {
        return false;
      }
      group.tabs = group.tabs.filter(keepTabState);
      return group.tabs.length > 0;
    };
    const scrubWindow = (windowState, keepEmptyWindow) => {
      if (!windowState || typeof windowState != "object") {
        return null;
      }
      if (windowState !== sessionState) {
        scrubCookies(windowState);
      }
      if (Array.isArray(windowState.closedGroups)) {
        windowState.closedGroups = windowState.closedGroups.filter(keepGroup);
      }
      if (Array.isArray(windowState.tabs)) {
        const hadTabs = windowState.tabs.length > 0;
        const selected = windowState.tabs[windowState.selected - 1];
        replaceArrayContents(
          windowState.tabs,
          windowState.tabs.filter(keepTabState),
        );
        if (windowState.selected !== undefined) {
          windowState.selected = Math.max(
            1,
            windowState.tabs.indexOf(selected) + 1,
          );
        }
        if (hadTabs && !windowState.tabs.length && keepEmptyWindow) {
          windowState.tabs.push(blankRestorationTab());
        }
      }
      if (Array.isArray(windowState._closedTabs)) {
        replaceArrayContents(
          windowState._closedTabs,
          windowState._closedTabs.filter((closedTab) =>
            keepTabState(closedTab?.state ?? closedTab),
          ),
        );
      }
      if (Array.isArray(windowState.closedTabs)) {
        replaceArrayContents(
          windowState.closedTabs,
          windowState.closedTabs.filter((closedTab) =>
            keepTabState(closedTab?.state ?? closedTab),
          ),
        );
      }
      return windowState.tabs && !windowState.tabs.length && !keepEmptyWindow
        ? null
        : windowState;
    };

    if (Array.isArray(sessionState.savedGroups)) {
      sessionState.savedGroups = sessionState.savedGroups.filter(keepGroup);
    }
    if (Array.isArray(sessionState.tabs)) {
      scrubWindow(sessionState, true);
    }
    if (Array.isArray(sessionState.windows)) {
      replaceArrayContents(
        sessionState.windows,
        sessionState.windows
          .map((windowState) => scrubWindow(windowState, true))
          .filter(Boolean),
      );
    }
    for (let property of ["closedWindows", "_closedWindows"]) {
      if (Array.isArray(sessionState[property])) {
        replaceArrayContents(
          sessionState[property],
          sessionState[property]
            .map((windowState) => scrubWindow(windowState, false))
            .filter(Boolean),
        );
      }
    }
    return sessionState;
  },

  noteClosedTab(tab) {
    if (
      tab?.getAttribute?.(AGENT_EPHEMERAL_ATTR) === "1" ||
      tab?.linkedBrowser?._brandAgentJobOwnerId ||
      tab?.linkedBrowser?.browsingContext?.agentJobOwnerId
    ) {
      return null;
    }
    let userContextId = contextIdFromBrowserLike(tab);
    if (!userContextId) {
      return null;
    }
    let brand = BrandCatalog.getCachedBrandByContextId(userContextId);
    if (!brand) {
      return null;
    }
    let browser = tab?.linkedBrowser;
    let entry = {
      brandUuid: brand.uuid,
      userContextId,
      title: tab?.label ?? browser?.contentTitle ?? "",
      url: browser?.currentURI?.spec ?? "",
      closedAt: Date.now(),
    };
    if (!this._closedTabsByBrand.has(brand.uuid)) {
      this._closedTabsByBrand.set(brand.uuid, []);
    }
    let entries = this._closedTabsByBrand.get(brand.uuid);
    entries.unshift(entry);
    entries.splice(MAX_CLOSED_TABS_PER_BRAND);
    return entry;
  },

  getClosedTabs(brandUuid) {
    return Array.from(this._closedTabsByBrand.get(brandUuid) ?? []);
  },

  clearClosedTabs(brandUuid) {
    this._closedTabsByBrand.delete(brandUuid);
  },
};
