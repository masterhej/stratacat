/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

const lazy = {};

ChromeUtils.defineESModuleGetters(lazy, {
  BrandCatalog: "resource:///modules/brandbrowser/BrandCatalog.sys.mjs",
  BrandWindowController:
    "resource:///modules/brandbrowser/BrandWindowController.sys.mjs",
});

const authorizedAgentFills = new WeakSet();

function normalizeUuid(value) {
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

export const BrandLoginScope = {
  /**
   * Derive the immutable brand scope strictly in the parent process from a
   * BrowsingContext's container identity (userContextId).
   * Fails closed (returns null) for private browsing, context 0, or unknown containers.
   */
  scopeForBrowsingContext(bc) {
    if (!bc) {
      return null;
    }
    const top = bc.top ?? bc;
    if (top.usePrivateBrowsing || bc.usePrivateBrowsing) {
      return null;
    }
    const embedder = top.embedderElement;
    if (embedder?.getAttribute?.("privatebrowsing") === "true") {
      return null;
    }
    const uci = Number(
      top.originAttributes?.userContextId ??
        bc.originAttributes?.userContextId ??
        embedder?.getAttribute?.("usercontextid") ??
        0
    );
    if (!Number.isInteger(uci) || uci <= 0) {
      return null;
    }
    const brand = lazy.BrandCatalog.getCachedBrandByContextId?.(uci);
    const brandUuid = normalizeUuid(brand?.uuid);
    return brandUuid ? { brandUuid, userContextId: uci } : null;
  },

  /**
   * Derive brand scope for chrome UI surfaces such as about:logins or auth prompts.
   * Prefers the tab's own BrowsingContext container when present, then the window's
   * active brand. Fails closed (returns null) if no brand is active or private window.
   */
  scopeForChromeWindow(win, browsingContext = null) {
    if (browsingContext) {
      const bcScope = this.scopeForBrowsingContext(browsingContext);
      if (bcScope) {
        return bcScope;
      }
      if (browsingContext.top?.usePrivateBrowsing || browsingContext.usePrivateBrowsing) {
        return null;
      }
    }
    if (!win || win.closed) {
      return null;
    }
    try {
      if (win.docShell?.QueryInterface?.(Ci.nsILoadContext)?.usePrivateBrowsing) {
        return null;
      }
    } catch {}
    const controller = lazy.BrandWindowController?.forWindow?.(win);
    const activeUuid = normalizeUuid(controller?.active_brand_uuid);
    if (activeUuid) {
      const brand = lazy.BrandCatalog.getCachedBrand?.(activeUuid);
      return {
        brandUuid: activeUuid,
        userContextId: Number(brand?.userContextId ?? 0),
      };
    }
    const selectedTab = win.gBrowser?.selectedTab;
    const uci = Number(
      selectedTab?.userContextId ??
        selectedTab?.getAttribute?.("usercontextid") ??
        0
    );
    if (Number.isInteger(uci) && uci > 0) {
      const brand = lazy.BrandCatalog.getCachedBrandByContextId?.(uci);
      const brandUuid = normalizeUuid(brand?.uuid);
      if (brandUuid) {
        return { brandUuid, userContextId: uci };
      }
    }
    return null;
  },

  /**
   * Returns true while a tab is actively leased by an AI agent (not handed off to human).
   */
  isAgentLeased(bc) {
    const top = bc?.top ?? bc;
    if (!top) {
      return false;
    }
    return Number(top.agentJobOwnerId ?? 0) > 0;
  },

  /**
   * Marks an active parent-authorized credential fill so LoginManagerParent.fillForm
   * can distinguish BrandCredentialService fills from ambient page autofill.
   */
  beginAuthorizedAgentFill(bc) {
    const top = bc?.top ?? bc;
    if (top) {
      authorizedAgentFills.add(top);
    }
  },

  endAuthorizedAgentFill(bc) {
    const top = bc?.top ?? bc;
    if (top) {
      authorizedAgentFills.delete(top);
    }
  },

  isAuthorizedAgentFill(bc) {
    const top = bc?.top ?? bc;
    return Boolean(top && authorizedAgentFills.has(top));
  },
};
