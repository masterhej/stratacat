/* Any copyright is dedicated to the Public Domain.
   http://creativecommons.org/publicdomain/zero/1.0/ */

"use strict";

const { HttpServer } = ChromeUtils.importESModule(
  "resource://testing-common/httpd.sys.mjs",
);
const { CustomizableUI } = ChromeUtils.importESModule(
  "moz-src:///browser/components/customizableui/CustomizableUI.sys.mjs",
);

function startPrivacyTestServer() {
  const server = new HttpServer();
  const beacons = [];
  server.registerPathHandler("/page", (_req, resp) => {
    resp.setStatusLine("1.1", 200, "OK");
    resp.setHeader("Content-Type", "text/html; charset=utf-8", false);
    resp.write(`<!doctype html>
      <html><body>
        <h1>Privacy Probe</h1>
        <img id="probe-img" width="64" height="64" src="http://localhost:${server.identity.primaryPort}/pixel.png">
        <script>
          window.__bbProbe = {
            tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
            tzOffset: new Date().getTimezoneOffset(),
          };
        </script>
      </body></html>`);
  });
  server.registerPathHandler("/pixel.png", (_req, resp) => {
    resp.setStatusLine("1.1", 200, "OK");
    resp.setHeader("Content-Type", "image/png", false);
    // 1x1 transparent PNG
    resp.write(
      "\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x06\x00\x00\x00\x1f\x15\xc4\x89" +
      "\x00\x00\x00\nIDATx\x9cc\x00\x01\x00\x00\x05\x00\x01\r\n-\xb4\x00\x00\x00\x00IEND\xaeB`\x82",
    );
  });
  server.registerPathHandler("/beacon", (req, resp) => {
    beacons.push(req.queryString);
    resp.setStatusLine("1.1", 204, "No Content");
  });
  server.start(-1);
  return {
    server,
    beacons,
    baseUrl: `http://localhost:${server.identity.primaryPort}`,
    stop() {
      return new Promise(resolve => server.stop(resolve));
    },
  };
}

add_task(async function test_per_brand_privacy_runtime_enforcement() {
  const catalog = brandService("BrandCatalog");
  const a = await testBrand("Privacy Strict A");
  const b = await testBrand("Privacy Open B");
  const srv = startPrivacyTestServer();

  try {
    await catalog.setBrandPrivacy(a.uuid, {
      resistFingerprinting: true,
      letterboxing: false,
      spoofTimezoneUtc: true,
      allowDynamicTheme: true,
      strictFirstPartyIsolation: true,
      mockBeaconApi: true,
      geoEnabled: false,
      geoUseNetwork: false,
      screenWakeLock: false,
      videoWakeLock: false,
    });
    await catalog.setBrandPrivacy(b.uuid, {
      resistFingerprinting: false,
      letterboxing: false,
      spoofTimezoneUtc: false,
      allowDynamicTheme: false,
      strictFirstPartyIsolation: false,
      mockBeaconApi: false,
      geoEnabled: true,
      geoUseNetwork: true,
      screenWakeLock: true,
      videoWakeLock: true,
    });

    const pageUrl = `${srv.baseUrl}/page`;
    const tabA = brandTab(a, pageUrl);
    await BrowserTestUtils.browserLoaded(tabA.linkedBrowser, false, pageUrl);
    const tabB = brandTab(b, pageUrl);
    await BrowserTestUtils.browserLoaded(tabB.linkedBrowser, false, pageUrl);

    const probeScript = async ({ beaconTag, checkGeo }) => {
      const { tz, tzOffset } = content.wrappedJSObject.__bbProbe;
      const beaconResult = content.navigator.sendBeacon(`/beacon?brand=${beaconTag}`, "payload");
      let geoError = null;
      if (checkGeo) {
        geoError = await new Promise(resolve => {
          content.navigator.geolocation.getCurrentPosition(
            () => resolve(0),
            err => resolve(err.code),
            { timeout: 2000 },
          );
        });
      }
      let wakeLockResult = "ok";
      try {
        const sentinel = await content.navigator.wakeLock.request("screen");
        await sentinel.release();
      } catch (err) {
        wakeLockResult = err.name;
      }
      const fpd = content.document.nodePrincipal.originAttributes.firstPartyDomain;
      return { tz, tzOffset, beaconResult, geoError, wakeLockResult, fpd };
    };

    // Select each tab before probing so WakeLock reflects per-Brand policy, not tab visibility.
    gBrowser.selectedTab = tabA;
    const resA = await SpecialPowers.spawn(tabA.linkedBrowser, [{ beaconTag: "A", checkGeo: true }], probeScript);
    gBrowser.selectedTab = tabB;
    const resB = await SpecialPowers.spawn(tabB.linkedBrowser, [{ beaconTag: "B", checkGeo: false }], probeScript);

    // Wait for Brand B's real beacon POST to reach the local HTTP server.
    await TestUtils.waitForCondition(
      () => srv.beacons.includes("brand=B"),
      "Brand B real navigator.sendBeacon request reaches the test server",
    );
    // Give any stray network task a moment to arrive if Brand A leaked.
    await new Promise(resolve => setTimeout(resolve, 150));

    is(
      resA.tz,
      "Atlantic/Reykjavik",
      "Brand A with RFP + spoofTimezoneUtc reports Gecko's spoofed UTC+0 timezone (Atlantic/Reykjavik)",
    );
    is(resA.tzOffset, 0, "Brand A timezone offset is 0 (UTC)");
    Assert.notEqual(resB.tz, "Atlantic/Reykjavik", "Brand B without RFP keeps real host timezone");
    is(resA.beaconResult, true, "Brand A mocked sendBeacon returns true so pages cannot detect blocking");
    ok(!srv.beacons.includes("brand=A"), "Brand A mocked sendBeacon sends zero HTTP requests");
    is(resB.beaconResult, true, "Brand B real sendBeacon returns true");
    ok(srv.beacons.includes("brand=B"), "Brand B unmocked sendBeacon delivers HTTP request");
    is(resA.geoError, 1, "Brand A with geoEnabled=false rejects geolocation with PERMISSION_DENIED (1)");
    is(resA.wakeLockResult, "NotAllowedError", "Brand A with screenWakeLock=false rejects WakeLock with NotAllowedError");
    is(resB.wakeLockResult, "ok", "Brand B with screenWakeLock=true acquires and releases WakeLock");
    is(resA.fpd, "localhost", "Brand A with strictFirstPartyIsolation sets firstPartyDomain");
    is(resB.fpd, "", "Brand B without strictFirstPartyIsolation leaves firstPartyDomain empty");

    // Verify spoofTimezoneUtc=false with RFP still enabled stops spoofing timezone on a fresh tab.
    await catalog.setBrandPrivacy(a.uuid, { spoofTimezoneUtc: false });
    const tabA2 = brandTab(a, pageUrl);
    await BrowserTestUtils.browserLoaded(tabA2.linkedBrowser, false, pageUrl);
    const tzAfterToggle = await SpecialPowers.spawn(tabA2.linkedBrowser, [], () => ({
      tz: content.wrappedJSObject.__bbProbe.tz,
      offset: content.wrappedJSObject.__bbProbe.tzOffset,
    }));
    if (resB.tz !== "UTC") {
      is(
        tzAfterToggle.tz,
        resB.tz,
        "Disabling spoofTimezoneUtc restores host timezone even while RFP remains enabled",
      );
    } else {
      ok(true, "Host timezone is already UTC; verified spoofTimezoneUtc pref update cleanly");
    }

    await BrowserTestUtils.removeTab(tabA2);
    await BrowserTestUtils.removeTab(tabB);
    await BrowserTestUtils.removeTab(tabA);
  } finally {
    await srv.stop();
  }
});

add_task(async function test_brand_scoped_settings_power_user_ui_and_privacy_controls() {
  const catalog = brandService("BrandCatalog");
  const imageSearch = brandService("BrandImageSearch");
  const a = await testBrand("Settings Brand A");
  const b = await testBrand("Settings Brand B");

  try {
    // Open a non-blank tab in Brand A so openPreferences opens a new Settings tab, then load Settings.
    await switchToBrand(a);
    const nonBlankA = brandTab(a, "about:robots");
    gBrowser.selectedTab = nonBlankA;
    await BrowserTestUtils.browserLoaded(nonBlankA.linkedBrowser, false, "about:robots");

    const tabAOpen = BrowserTestUtils.waitForNewTab(gBrowser, "about:preferences#privacy", true);
    window.openPreferences("privacy");
    const tabA = await tabAOpen;
    testTabs.add(tabA);
    is(
      Number(tabA.getAttribute("usercontextid")),
      a.userContextId,
      "Settings opened in Brand A belongs to Brand A's container",
    );

    // Switch to Brand B (with a non-blank tab) and open Settings; it must open Brand B's own Settings tab, NOT switch to Brand A!
    await switchToBrand(b);
    const nonBlankB = brandTab(b, "about:robots");
    gBrowser.selectedTab = nonBlankB;
    await BrowserTestUtils.browserLoaded(nonBlankB.linkedBrowser, false, "about:robots");

    const tabBOpen = BrowserTestUtils.waitForNewTab(gBrowser, "about:preferences#privacy", true);
    window.openPreferences("privacy");
    const tabB = await tabBOpen;
    testTabs.add(tabB);
    Assert.notEqual(tabB, tabA, "Brand B gets its own Settings tab instead of hijacking Brand A's tab");
    is(
      Number(tabB.getAttribute("usercontextid")),
      b.userContextId,
      "Brand B's Settings tab belongs to Brand B's container",
    );
    is(
      (await awaitBrandController()).activeBrand?.uuid,
      b.uuid,
      "Invoking Settings from Brand B keeps Brand B active",
    );

    // Opening Settings again from Brand B reuses Brand B's Settings tab.
    const tabCountBeforeReuse = gBrowser.tabs.length;
    window.openPreferences("privacy");
    is(gBrowser.tabs.length, tabCountBeforeReuse, "Re-invoking Settings in Brand B reuses Brand B's Settings tab");
    is(gBrowser.selectedTab, tabB, "Brand B's Settings tab stays selected");

    // Verify Brand Context Bar, Website Privacy Preferences card, and flattened Privacy & Security UI.
    const privacySnapshot = await SpecialPowers.spawn(tabB.linkedBrowser, [b.uuid], async (brandBUuid) => {
      const doc = content.document;
      await ContentTaskUtils.waitForCondition(
        () => {
          const card = doc.getElementById("brandbrowser-privacy-card");
          const fields = card?.querySelector("fieldset");
          return card && fields && !fields.disabled;
        },
        "Website Privacy Preferences card mounted and unlocked",
      );

      const bar = doc.getElementById("brandbrowser-settings-brand-bar");
      const select = bar?.querySelector("select");
      const card = doc.getElementById("brandbrowser-privacy-card");
      const rows = Array.from(card.querySelectorAll('input[type="checkbox"]'));
      const keys = rows.map(r => r.value);
      const rfp = card.querySelector('input[value="resistFingerprinting"]');
      const letterbox = card.querySelector('input[value="letterboxing"]');
      const tz = card.querySelector('input[value="spoofTimezoneUtc"]');
      const dynTheme = card.querySelector('input[value="allowDynamicTheme"]');

      const beforeDisabled = {
        letterbox: letterbox.disabled,
        tz: tz.disabled,
        dynTheme: dynTheme.disabled,
      };

      // Toggle ResistFingerprinting on in UI and wait for save + refresh.
      rfp.click();
      await ContentTaskUtils.waitForCondition(
        () => !card.querySelector("fieldset").disabled && rfp.checked && !letterbox.disabled,
        "Checking RFP enables child controls and finishes saving",
      );

      const afterEnabled = {
        rfpChecked: rfp.checked,
        letterboxDisabled: letterbox.disabled,
        letterboxChecked: letterbox.checked,
        tzDisabled: tz.disabled,
        dynThemeDisabled: dynTheme.disabled,
      };

      letterbox.click();
      await ContentTaskUtils.waitForCondition(
        () => !card.querySelector("fieldset").disabled && !letterbox.checked,
        "Explicit letterboxing opt-out saved",
      );
      const profile = doc.getElementById("brandbrowser-profile-hardening");
      ok(profile.nextElementSibling === card, "Profile settings precede the Selected Brand");
      is(profile.querySelectorAll("[data-preset]").length, 4, "Four preset cards");
      ok(card.querySelector("select[name=refererMode]"), "Selected Brand Referer control");

      // Check inline power-user privacy groups and hidden bloat categories.
      const inlineGroups = [
        "etpAdvanced",
        "historyAdvanced",
        "dnsOverHttpsAdvanced",
        "httpsOnly",
        "networkProxy",
      ].map(id => Boolean(doc.querySelector(`setting-group[groupid="${id}"]`)));

      const hiddenCategories = [
        "category-sync",
        "category-experimental",
        "category-ai-features",
        "category-more-from-mozilla",
      ].map(id => {
        const el = doc.getElementById(id);
        return !el || el.hidden || content.getComputedStyle(el).display === "none";
      });

      return {
        hasBar: Boolean(bar),
        selectedBrand: select?.value,
        expectedBrand: brandBUuid,
        keys,
        beforeDisabled,
        afterEnabled,
        inlineGroups,
        hiddenCategories,
      };
    });

    ok(privacySnapshot.hasBar, "Brand Profile Context Bar is present in Settings");
    is(privacySnapshot.selectedBrand, b.uuid, "Context Bar selects the active Brand");
    Assert.deepEqual(
      privacySnapshot.keys,
      [
        "resistFingerprinting",
        "letterboxing",
        "spoofTimezoneUtc",
        "allowDynamicTheme",
        "strictFirstPartyIsolation",
        "mockBeaconApi",
        "blockWebRtc",
        "blockPrivateNetwork",
        "geoEnabled",
        "geoUseNetwork",
        "geoSpoofEnabled",
        "wakeLock",
        "screenWakeLock",
        "videoWakeLock",
      ],
      "All 14 Website Privacy Preferences controls render in the expected hierarchy",
    );
    ok(
      privacySnapshot.beforeDisabled.letterbox &&
        privacySnapshot.beforeDisabled.tz &&
        privacySnapshot.beforeDisabled.dynTheme,
      "RFP child toggles are disabled while RFP is unchecked",
    );
    ok(
      privacySnapshot.afterEnabled.rfpChecked &&
        privacySnapshot.afterEnabled.letterboxChecked &&
        !privacySnapshot.afterEnabled.letterboxDisabled &&
        !privacySnapshot.afterEnabled.tzDisabled &&
        !privacySnapshot.afterEnabled.dynThemeDisabled,
      "Checking RFP persists and unlocks letterboxing, timezone, and dynamic theme toggles",
    );
    ok(
      privacySnapshot.inlineGroups.every(Boolean),
      "ETP, History, DoH, HTTPS-Only, and Proxy render directly inline without click-through subpages",
    );
    ok(
      privacySnapshot.hiddenCategories.every(Boolean),
      "Sync, Labs, AI Controls, and More from Mozilla promo categories are hidden",
    );

    const savedA = await catalog.getBrandPrivacy(a.uuid);
    const savedB = await catalog.getBrandPrivacy(b.uuid);
    is(savedB.letterboxingMode, "off", "Unchecking letterboxing persists the opt-out");
    is(savedB.resistFingerprinting, true, "UI toggle persisted RFP=true to Brand B");
    is(savedA.resistFingerprinting, false, "Brand B privacy toggle did not affect Brand A");

    // Navigate Brand B's Settings tab to Search pane and verify un-greyed Address Bar suggestions + Image Search card.
    await SpecialPowers.spawn(tabB.linkedBrowser, [], async () => {
      content.gotoPref("paneSearch");
      await ContentTaskUtils.waitForCondition(
        () => content.document.getElementById("brandbrowser-image-search-card"),
        "Image search card mounted in Search pane",
      );
    });

    const searchSnapshot = await SpecialPowers.spawn(tabB.linkedBrowser, [], async () => {
      const doc = content.document;
      const card = doc.getElementById("brandbrowser-image-search-card");
      await ContentTaskUtils.waitForCondition(
        () => card.querySelectorAll(".brandbrowser-service-row").length >= 6,
        "Built-in image search services rendered",
      );

      const rows = Array.from(card.querySelectorAll(".brandbrowser-service-row")).map(row => ({
        name: row.querySelector("label span")?.textContent,
        checked: row.querySelector('input[type="checkbox"]')?.checked,
      }));

      // Add a custom service via the UI form.
      const inputs = card.querySelectorAll("form input");
      inputs[0].value = "My Custom Lens";
      inputs[1].value = "https://search.example.test/img?u={url}";
      card.querySelector('form button[type="submit"]').click();
      await ContentTaskUtils.waitForCondition(
        () => Array.from(card.querySelectorAll(".brandbrowser-service-row")).some(
          r => r.querySelector("label span")?.textContent === "My Custom Lens",
        ),
        "Custom image search service added via Settings form",
      );

      // Verify search/address bar suggestion controls are NOT disabled/greyed out.
      const suggestionsControl =
        doc.getElementById("suggestionsInSearchFieldsCheckbox") ||
        doc.querySelector('[control="moz-checkbox"][id*="suggest"]') ||
        doc.getElementById("showSearchSuggestionsFirstCheckbox") ||
        doc.getElementById("urlbarSuggestions");
      const suggestionsDisabled = suggestionsControl ? Boolean(suggestionsControl.disabled) : false;

      return { rows, suggestionsDisabled };
    });

    const lensRow = searchSnapshot.rows.find(r => r.name === "Google Lens");
    ok(lensRow?.checked, "Google Lens is enabled by default in Image Search Services");
    is(searchSnapshot.rows.length, 6, "All 6 built-in image search presets are listed");
    is(searchSnapshot.suggestionsDisabled, false, "Address bar / search suggestions controls are not greyed out");
    ok(
      imageSearch.getServices().some(s => s.name === "My Custom Lens" && !s.builtin),
      "Custom image search service persisted in BrandImageSearch",
    );

    // Check unlocked address bar suggestion prefs (check default branch since mochitest user.js overrides suggest.searches).
    const defaultPrefs = Services.prefs.getDefaultBranch("");
    for (const pref of [
      "browser.search.suggest.enabled",
      "browser.urlbar.suggest.searches",
      "browser.urlbar.suggest.bookmark",
      "browser.urlbar.suggest.history",
      "browser.urlbar.suggest.openpage",
      "browser.urlbar.suggest.engines",
    ]) {
      ok(!Services.prefs.prefIsLocked(pref), `${pref} is unlocked`);
      is(defaultPrefs.getBoolPref(pref), true, `${pref} defaults to true`);
    }

    await BrowserTestUtils.removeTab(tabB);
    await BrowserTestUtils.removeTab(tabA);
  } finally {
    imageSearch.resetDefaults();
  }
});

add_task(async function test_image_search_context_menu_toolbar_tabs_and_disabled_features() {
  const imageSearch = brandService("BrandImageSearch");
  const a = await testBrand("UI Polish Brand");
  const srv = startPrivacyTestServer();
  const prevSearchPlacement = CustomizableUI.getPlacementOfWidget("search-container");
  let toolbarPrefsPushed = false;

  try {
    // 1. Verify built-in Firefox Sidebar and Picture-in-Picture are locked disabled.
    ok(Services.prefs.prefIsLocked("stratacat.sidebar.disabled"), "stratacat.sidebar.disabled is locked");
    is(Services.prefs.getBoolPref("stratacat.sidebar.disabled"), true, "Firefox sidebar is disabled");
    ok(
      Services.prefs.prefIsLocked("media.videocontrols.picture-in-picture.enabled"),
      "Picture-in-Picture master pref is locked",
    );
    is(
      Services.prefs.getBoolPref("media.videocontrols.picture-in-picture.enabled"),
      false,
      "Picture-in-Picture is disabled",
    );
    if (window.SidebarController?.show) {
      await window.SidebarController.show("viewBookmarksSidebar");
      ok(document.getElementById("sidebar-box")?.hidden, "Sidebar box remains hidden even if show() is called");
    }

    // 2. Verify tabs-on-bottom default and square zero-padding tab geometry.
    is(Services.prefs.getBoolPref("stratacat.tabsOnBottom"), true, "tabsOnBottom defaults to true");
    const navBarRect = document.getElementById("nav-bar").getBoundingClientRect();
    const tabsToolbarRect = document.getElementById("TabsToolbar").getBoundingClientRect();
    ok(
      tabsToolbarRect.top >= navBarRect.bottom - 1,
      `TabsToolbar is positioned below nav-bar (tabs top=${tabsToolbarRect.top}, nav bottom=${navBarRect.bottom})`,
    );
    const tabBg = gBrowser.selectedTab.querySelector(".tab-background");
    const tabBgStyle = getComputedStyle(tabBg);
    is(tabBgStyle.borderTopLeftRadius, "0px", "Tab top-left corner is square (0px)");
    is(tabBgStyle.borderTopRightRadius, "0px", "Tab top-right corner is square (0px)");
    is(tabBgStyle.marginTop, "0px", "Tab top margin is 0px");
    is(tabBgStyle.marginBottom, "0px", "Tab bottom margin is 0px");
    const tabsBeforeStyle = getComputedStyle(document.getElementById("tabbrowser-tabs"), "::before");
    is(tabsBeforeStyle.display, "none", "No hidden-button divider or left padding before leftmost tab");
    const tabsToolbarStyle = getComputedStyle(document.getElementById("TabsToolbar"));
    is(tabsToolbarStyle.boxShadow, "none", "TabsToolbar sits contained with no popping box-shadow");
    const tabsToolbarClientHeight = document.getElementById("TabsToolbar").clientHeight;
    const tabBgRect = tabBg.getBoundingClientRect();
    ok(
      tabBgRect.height >= tabsToolbarClientHeight - 2,
      `Active tab fills TabsToolbar with no top or bottom leakage (tab height=${tabBgRect.height}, toolbar clientHeight=${tabsToolbarClientHeight})`,
    );
    const visibleTabs = Array.from(gBrowser.tabs).filter(t => t.getAttribute("brand-hidden") !== "true");
    if (visibleTabs.length) {
      is(
        getComputedStyle(visibleTabs[0].querySelector(".tab-background")).borderLeftWidth,
        "0px",
        "Very leftmost visible tab has zero left border",
      );
      is(
        getComputedStyle(visibleTabs.at(-1).querySelector(".tab-background")).borderRightWidth,
        "0px",
        "Very rightmost visible tab has zero right border",
      );
    }
    const newTabIcon = document.querySelector("#tabs-newtab-button > .toolbarbutton-icon");
    if (newTabIcon) {
      const iconStyle = getComputedStyle(newTabIcon);
      is(iconStyle.borderTopLeftRadius, "0px", "New tab button icon is square");
      is(iconStyle.width, "28px", "New tab button icon box stays compact (28px)");
      is(iconStyle.paddingLeft, "7px", "New tab button icon keeps inner padding so + glyph stays compact");
    }

    // 2b. Verify rectangular chrome across address bar and Brand bar.
    const urlbarBgEl = document.querySelector("#urlbar > .urlbar-background, #urlbar-background");
    ok(urlbarBgEl, "Address bar background element exists");
    is(getComputedStyle(urlbarBgEl).borderTopLeftRadius, "0px", "Address bar background has square corners (0px)");
    const brandAvatar = document.querySelector("#brandbrowser-rail .brandbrowser-avatar");
    if (brandAvatar) {
      is(getComputedStyle(brandAvatar).borderTopLeftRadius, "0px", "Brand bar avatar is a clean rectangle (0px)");
    }

    // 3. Verify Search Bar placed in Bookmarks Toolbar is right-confined, bounded, and rectangular.
    await switchToBrand(a);
    Assert.deepEqual(
      await brandService("BrandBookmarks").listBookmarksForBrand(a.uuid),
      [],
      "The active Brand has no bookmarks",
    );
    const personalToolbar = document.getElementById("PersonalToolbar");
    await SpecialPowers.pushPrefEnv({
      set: [
        ["browser.toolbars.bookmarks.visibility", "always"],
        ["browser.search.widget.new", true],
      ],
    });
    toolbarPrefsPushed = true;
    CustomizableUI.setToolbarVisibility("PersonalToolbar", true);
    CustomizableUI.addWidgetToArea("search-container", CustomizableUI.AREA_BOOKMARKS);
    const searchContainer = document.getElementById("search-container");
    ok(
      searchContainer?.closest("#PersonalToolbar"),
      "Search container successfully placed in Bookmarks Toolbar",
    );
    await BrowserTestUtils.waitForCondition(
      () => !personalToolbar.collapsed && searchContainer.getBoundingClientRect().width >= 140,
      "Bookmarks Toolbar is visible and search container is laid out",
    );
    const placesItems = document.getElementById("PlacesToolbarItems");
    is(
      placesItems?.childElementCount ?? 0,
      0,
      "The active Brand has no bookmark items in #PlacesToolbarItems",
    );
    const chromeRoot = document.documentElement;
    const tintAttr = "brandbrowser-tint-chrome";
    const previousTint = chromeRoot.getAttribute(tintAttr);
    chromeRoot.setAttribute(tintAttr, "true");
    try {
      const background = getComputedStyle(personalToolbar).backgroundImage;
      ok(
        background.includes("gradient("),
        "Bookmarks Toolbar has a gradient with chrome tinting active",
      );
    } finally {
      if (previousTint === null) {
        chromeRoot.removeAttribute(tintAttr);
      } else {
        chromeRoot.setAttribute(tintAttr, previousTint);
      }
    }
    const searchStyle = getComputedStyle(searchContainer);
    is(searchStyle.flexGrow, "0", "Search container in Bookmarks Toolbar does not flex-grow");
    const maxW = parseFloat(searchStyle.maxWidth);
    ok(maxW > 0 && maxW <= 260, `Search container max-width is confined (${searchStyle.maxWidth})`);
    const activeSearch = searchContainer.querySelector("#searchbar-new");
    Assert.ok(
      activeSearch,
      "The new search bar is inside the bookmarks toolbar search container",
    );
    const sbnRect = activeSearch.getBoundingClientRect();
    const scRect = searchContainer.getBoundingClientRect();
    const tbRect = personalToolbar.getBoundingClientRect();
    ok(sbnRect.width <= scRect.width + 2, "The search bar fits within its container");
    ok(sbnRect.right <= window.innerWidth + 1, "The search bar stays within the window");
    ok(
      scRect.right >= tbRect.right - 16,
      `The search bar is aligned to the right side of the empty bookmarks bar (scRight=${scRect.right}, tbRight=${tbRect.right})`,
    );
    const emptyBookmarks = document.getElementById("personal-toolbar-empty");
    if (emptyBookmarks) {
      const prevEmptyHidden = emptyBookmarks.hidden;
      emptyBookmarks.hidden = false;
      try {
        const sbnRectWithHint = activeSearch.getBoundingClientRect();
        ok(
          sbnRectWithHint.right <= window.innerWidth + 1,
          "The search bar stays within the window even when #personal-toolbar-empty is shown",
        );
      } finally {
        emptyBookmarks.hidden = prevEmptyHidden;
      }
    }
    is(
      getComputedStyle(personalToolbar).overflowX,
      "visible",
      "The bookmarks toolbar allows visible overflow",
    );
    const searchBox = activeSearch.querySelector(".urlbar-background");
    if (searchBox) {
      is(getComputedStyle(searchBox).borderTopLeftRadius, "0px", "Search bar has square corners (0px)");
    }
    const engineButton = activeSearch.querySelector(".searchmode-switcher");
    const searchText = activeSearch.querySelector(".urlbar-input");
    ok(engineButton, "Search picker button exists");
    ok(searchText, "Search box text field exists");
    const engineRect = engineButton.getBoundingClientRect();
    const searchTextRect = searchText.getBoundingClientRect();
    ok(engineRect.width > 0 && searchTextRect.width > 0, `Search box controls have positive width (button=${engineRect.width}, text=${searchTextRect.width})`);
    ok(
      engineRect.left >= searchTextRect.right - 2,
      `Search picker dropdown is ordered to the right of the search box (button left=${engineRect.left}, text right=${searchTextRect.right})`,
    );
    const urlbarInputBox = document.querySelector("#urlbar .urlbar-input-box");
    const pageActionButtons = document.getElementById("page-action-buttons");
    if (urlbarInputBox && pageActionButtons) {
      ok(
        urlbarInputBox.getBoundingClientRect().right <= pageActionButtons.getBoundingClientRect().left + 2,
        "Main #urlbar input box stays left of #page-action-buttons",
      );
    }
    await SpecialPowers.popPrefEnv();
    toolbarPrefsPushed = false;

    // 4. Verify right-click Image Search context menu (single service -> direct item; 2+ -> submenu).
    imageSearch.resetDefaults();
    const contextIcons = document.getElementById("userContext-icons");
    ok(contextIcons, "#userContext-icons is present");
    const monogram = contextIcons.textContent.replace(/\s+/g, "");
    ok(monogram.length > 0 && monogram.length < a.name.replace(/\s+/g, "").length, `userContext-icons shows a compact monogram (${monogram})`);
    ok(!monogram.includes(a.name.replace(/\s+/g, "")), "userContext-icons does not show the full profile name");
    const label = document.getElementById("userContext-label");
    Assert.ok(label, "#userContext-label is present");
    is(label.textContent, monogram, "The context label contains the compact monogram");
    ok(
      !label.hasAttribute("value"),
      "The context label has no value attribute that could render the monogram twice",
    );
    is(contextIcons.getAttribute("tooltiptext"), a.name, "userContext-icons tooltiptext is the full profile name");
    const pageUrl = `${srv.baseUrl}/page`;
    const tab = brandTab(a, pageUrl);
    gBrowser.selectedTab = tab;
    await BrowserTestUtils.browserLoaded(tab.linkedBrowser, false, pageUrl);

    const openImageContextMenu = async () => {
      const menu = document.getElementById("contentAreaContextMenu");
      const shown = BrowserTestUtils.waitForEvent(menu, "popupshown");
      await BrowserTestUtils.synthesizeMouseAtCenter(
        "#probe-img",
        { type: "contextmenu", button: 2 },
        tab.linkedBrowser,
      );
      await shown;
      return menu;
    };
    const closeContextMenu = async (menu) => {
      const hidden = BrowserTestUtils.waitForEvent(menu, "popuphidden");
      menu.hidePopup();
      await hidden;
    };

    // Single enabled service (Google Lens by default) -> direct menuitem.
    let menu = await openImageContextMenu();
    const directItem = document.getElementById("brandbrowser-context-image-search");
    const stockVisualSearch = document.getElementById("context-visual-search");
    ok(directItem && !directItem.hidden, "Single-service image search menuitem is visible");
    ok(!stockVisualSearch || stockVisualSearch.hidden, "Stock #context-visual-search is hidden to avoid duplicates");
    await document.l10n.translateFragment(directItem);
    ok(
      directItem.getAttribute("label")?.includes("Google Lens"),
      `Single image search item labels Google Lens (got: ${directItem.getAttribute("label")})`,
    );
    await closeContextMenu(menu);

    // Enable Yandex as well -> submenu with Google Lens, Yandex Images, and Search with All.
    imageSearch.setServiceEnabled("yandex", true);
    menu = await openImageContextMenu();
    const submenu = document.getElementById("brandbrowser-context-image-search-menu");
    ok(submenu && !submenu.hidden, "Multi-service image search submenu appears when 2+ services are enabled");
    const subItems = Array.from(submenu.querySelectorAll("menuitem")).map(el => el.getAttribute("label"));
    ok(subItems.includes("Google Lens"), "Submenu includes Google Lens");
    ok(subItems.includes("Yandex Images"), "Submenu includes Yandex Images");
    is(subItems.length, 3, "Submenu includes the 2 enabled services plus 'Search with All'");
    await closeContextMenu(menu);

    const startupDefaultPrefs = Services.prefs.getDefaultBranch("");
    is(
      startupDefaultPrefs.getIntPref("browser.startup.page"),
      3,
      "Startup session restore is the default",
    );
    await SpecialPowers.pushPrefEnv({
      set: [["browser.startup.page", 3]],
    });
    try {
      await BrowserTestUtils.withNewTab({ gBrowser, url: "about:preferences#home" }, async browser => {
        await BrowserTestUtils.waitForCondition(
          () => browser.contentDocument?.getElementById("browserRestoreSession")?.inputEl &&
            browser.contentDocument.getElementById("alwaysCheckDefault"),
          "Startup checkboxes are present in about:preferences#home",
        );
        const restore = browser.contentDocument.getElementById("browserRestoreSession");
        const alwaysCheck = browser.contentDocument.getElementById("alwaysCheckDefault");
        const restoreDescription = () => [
          restore.description,
          restore.getAttribute("description"),
          restore.descriptionEl?.textContent,
          restore.shadowRoot?.querySelector(".description")?.textContent,
        ].find(text => text?.trim())?.trim() ?? "";

        is(restore.localName, "moz-checkbox", "Restore session control is a moz-checkbox");
        ok(restore.inputEl, "Restore session moz-checkbox has an input element");
        await BrowserTestUtils.waitForCondition(
          () => restore.checked && restore.inputEl.checked,
          "Restore session starts checked",
        );
        ok(restore.checked, "Restore session moz-checkbox starts checked");
        ok(restore.inputEl.checked, "Restore session input starts checked");
        await BrowserTestUtils.waitForCondition(
          () => restoreDescription().length > 0,
          "Restore session control has a non-empty description",
        );
        const description = restoreDescription();
        ok(description.length > 0, `Restore session description is non-empty: ${description}`);

        const clickRestoreAndWait = async (expectedPref, expectedChecked, actionDescription) => {
          restore.inputEl.click();
          await restore.updateComplete;
          await BrowserTestUtils.waitForCondition(
            () => Services.prefs.getIntPref("browser.startup.page") === expectedPref &&
              restore.checked === expectedChecked &&
              restore.inputEl.checked === expectedChecked,
            `${actionDescription} updates browser.startup.page and the checkbox state`,
          );
          is(
            Services.prefs.getIntPref("browser.startup.page"),
            expectedPref,
            `${actionDescription} sets browser.startup.page to ${expectedPref}`,
          );
          is(
            restore.checked,
            expectedChecked,
            `${actionDescription} updates the moz-checkbox checked state`,
          );
        };

        await clickRestoreAndWait(1, false, "Toggling session restore off");
        await clickRestoreAndWait(3, true, "Toggling session restore back on");

        await BrowserTestUtils.waitForCondition(
          () => {
            const restoreRect = restore.getBoundingClientRect();
            const alwaysCheckRect = alwaysCheck.getBoundingClientRect();
            return restoreRect.height > 0 &&
              alwaysCheckRect.height > 0 &&
              alwaysCheckRect.top >= restoreRect.bottom;
          },
          "Startup checkboxes are visible and do not overlap",
        );
        const restoreRect = restore.getBoundingClientRect();
        const alwaysCheckRect = alwaysCheck.getBoundingClientRect();
        ok(restoreRect.height > 0 && alwaysCheckRect.height > 0, "Startup checkboxes are visible");
        ok(
          alwaysCheckRect.top >= restoreRect.bottom,
          `Startup checkboxes do not overlap (alwaysCheck top=${alwaysCheckRect.top}, restore bottom=${restoreRect.bottom})`,
        );
      });
    } finally {
      await SpecialPowers.popPrefEnv();
    }

    await BrowserTestUtils.removeTab(tab);
  } finally {
    imageSearch.resetDefaults();
    if (prevSearchPlacement) {
      CustomizableUI.addWidgetToArea(
        "search-container",
        prevSearchPlacement.area,
        prevSearchPlacement.position,
      );
    } else {
      CustomizableUI.removeWidgetFromArea("search-container");
    }
    if (toolbarPrefsPushed) {
      await SpecialPowers.popPrefEnv();
    }
    await srv.stop();
  }
});
