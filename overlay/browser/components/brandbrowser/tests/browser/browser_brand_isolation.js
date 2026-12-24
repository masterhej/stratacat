add_task(async function unloaderKeepsEvictingAfterFirstDiscard() {
  const brand = await testBrand("Unloadable");
  await switchToBrand(brand);
  await removeOtherTabs(gBrowser.selectedTab);
  const tabs = [brandTab(brand), brandTab(brand)];
  try {
    for (const [i, tab] of tabs.entries()) {
      const url = "https://example.com/?eviction=" + i;
      const loaded = BrowserTestUtils.browserLoaded(tab.linkedBrowser, false, url);
      BrowserTestUtils.startLoadingURIString(tab.linkedBrowser, url);
      await loaded;
      Object.defineProperty(tab, "lastAccessed", {
        configurable: true,
        value: Date.now() - 7 * 24 * 60 * 60 * 1000 + i,
      });
    }
    const unloader = brandService("BrandTabUnloader");
    await TestUtils.waitForCondition(() => unloader.collectTabSignals()
      .filter(signal => tabs.includes(signal.tab)).every(signal => !signal.activeFetch));
    const hadEnabled = Services.prefs.prefHasUserValue("stratacat.unloader.enabled");
    const prevEnabled = Services.prefs.getBoolPref("stratacat.unloader.enabled", false);
    try {
      Services.prefs.setBoolPref("stratacat.unloader.enabled", false);
      const skipped = await unloader.evaluate({ reason: "periodic" });
      is(skipped.length, 0, "Disabled unloader leaves background tabs loaded");

      Services.prefs.setBoolPref("stratacat.unloader.enabled", true);
      for (let pass = 0; pass < tabs.length; pass++) {
        const evicted = await unloader.evaluate({ reason: "periodic" });
        is(evicted.length, 1, "One eligible tab is discarded on each pass");
        is(tabs.filter(tab => tab.hasAttribute("pending")).length, pass + 1);
      }
    } finally {
      if (hadEnabled) {
        Services.prefs.setBoolPref("stratacat.unloader.enabled", prevEnabled);
      } else {
        Services.prefs.clearUserPref("stratacat.unloader.enabled");
      }
    }
  } finally {
    for (const tab of tabs) {
      gBrowser.removeTab(tab, { skipPermitUnload: true });
    }
  }
});

add_task(async function sameOriginCookiesStayInTheirContainer() {
  const a = await testBrand("Cookie A");
  const b = await testBrand("Cookie B");
  const read = async (brand, value) => {
    const tab = brandTab(brand);
    const url = "https://example.com/";
    const loaded = BrowserTestUtils.browserLoaded(
      tab.linkedBrowser,
      false,
      url,
    );
    BrowserTestUtils.startLoadingURIString(tab.linkedBrowser, url);
    await loaded;
    return SpecialPowers.spawn(tab.linkedBrowser, [value], (marker) => {
      if (marker) {
        content.document.cookie = "brand_probe=" + marker + "; Path=/";
      }
      return content.document.cookie;
    });
  };
  ok((await read(a, "alpha")).includes("brand_probe=alpha"));
  ok(!(await read(b)).includes("brand_probe="));
  ok((await read(b, "beta")).includes("brand_probe=beta"));
  ok((await read(a)).includes("brand_probe=alpha"));
});

add_task(async function closingTheLastVisibleBrandTabKeepsTheWindowAlive() {
  const a = await testBrand("Visible brand");
  const b = await testBrand("Background brand");
  const visibleTab = brandTab(a);
  const backgroundTab = brandTab(b);
  await switchToBrand(a);
  await removeOtherTabs(visibleTab, backgroundTab);
  is(gBrowser.tabs.length, 2, "Only the two test tabs are open");
  is(gBrowser.selectedTab, visibleTab, "Brand A's only tab is selected");
  is(
    backgroundTab.getAttribute("brand-hidden"),
    "true",
    "Brand B's background tab is hidden",
  );

  await BrowserTestUtils.removeTab(visibleTab);
  await TestUtils.waitForCondition(() => {
    const tab = gBrowser.selectedTab;
    return (
      !visibleTab.isConnected &&
      !window.closed &&
      !tab?.closing &&
      tab?.linkedBrowser?.isConnected &&
      !tab.hidden &&
      !tab.hasAttribute("brand-hidden")
    );
  }, "The window has a live, visible selected browser after the close");
  ok(backgroundTab.isConnected, "Brand B's tab remains open");
});

add_task(async function tabDragAndDropExcludesBrandHiddenAndOtherBrandPinnedTabs() {
  const a = await testBrand("DnD A");
  const b = await testBrand("DnD B");
  const a1 = brandTab(a, "https://example.com/?a1");
  const a2 = brandTab(a, "https://example.com/?a2");
  const bPinned = brandTab(b, "https://example.com/?bpinned");
  const bUnpinned = brandTab(b, "https://example.com/?bunpinned");
  gBrowser.pinTab(bPinned);
  await switchToBrand(a);
  await removeOtherTabs(a1, a2, bPinned, bUnpinned);

  ok(bPinned.pinned && bPinned.getAttribute("brand-hidden") === "true", "Brand B pinned tab is brand-hidden");
  ok(!bPinned.visible && !bUnpinned.visible, "Brand-hidden tabs report tab.visible === false");
  ok(a1.visible && a2.visible, "Active brand tabs report tab.visible === true");
  is(gBrowser.tabContainer.visiblePinnedTabCount, 0, "Brand B pinned tab is excluded from active brand visiblePinnedTabCount");
  is(gBrowser.tabContainer.visibleTabs.length, 2, "tabContainer.visibleTabs excludes brand-hidden tabs");
  is(
    gBrowser.tabContainer.dragAndDropElements.filter(el => el.getAttribute?.("brand-hidden") === "true").length,
    0,
    "dragAndDropElements excludes all brand-hidden tabs",
  );
  is(
    gBrowser.tabContainer.ariaFocusableItems.filter(el => el.getAttribute?.("brand-hidden") === "true").length,
    0,
    "ariaFocusableItems excludes all brand-hidden tabs",
  );
  is(a1.elementIndex, 0, "First visible tab has elementIndex 0");
  is(a2.elementIndex, 1, "Second visible tab has elementIndex 1");

  // Reordering via elementIndex moves a2 before a1 cleanly even with another brand's pinned tab present.
  gBrowser.moveTabTo(a2, { elementIndex: 0 });
  is(gBrowser.tabContainer.dragAndDropElements[0], a2, "Moved tab becomes first dragAndDropElement");
  is(gBrowser.tabContainer.dragAndDropElements[1], a1, "Original first tab shifts to second dragAndDropElement");

  // Switching to Brand B refreshes visiblePinnedTabCount and dragAndDropElements immediately.
  await switchToBrand(b);
  is(gBrowser.tabContainer.visiblePinnedTabCount, 1, "Brand B sees its own pinned tab");
  is(gBrowser.tabContainer.dragAndDropElements.length, 2, "Brand B sees only its two tabs in dragAndDropElements");
  is(gBrowser.tabContainer.dragAndDropElements[0], bPinned, "Brand B pinned tab is first dragAndDropElement");
  is(gBrowser.tabContainer.dragAndDropElements[1], bUnpinned, "Brand B unpinned tab is second dragAndDropElement");
});

add_task(async function filesFilterAllowsPageDropHandlersWhileBlockingPlainPathLeaks() {
  const brand = await testBrand("Drop Target");
  const tab = brandTab(brand, "https://example.com/");
  await switchToBrand(brand);
  await BrowserTestUtils.browserLoaded(tab.linkedBrowser, false, "https://example.com/");

  const tmpFile = Services.dirsvc.get("TmpD", Ci.nsIFile);
  tmpFile.append("stratacat-filesfilter-drop-test.txt");
  if (!tmpFile.exists()) {
    tmpFile.create(Ci.nsIFile.NORMAL_FILE_TYPE, 0o600);
  }
  await IOUtils.writeUTF8(tmpFile.path, "drop-content");
  registerCleanupFunction(() => IOUtils.remove(tmpFile.path, { ignoreAbsent: true }));
  const parentDomFile = await File.createFromNsIFile(tmpFile);

  const res = await SpecialPowers.spawn(tab.linkedBrowser, [parentDomFile], async domFile => {
    const doc = content.document;
    doc.body.innerHTML = `
      <textarea id="handled-ta"></textarea>
      <input id="handled-inp" type="text">
      <textarea id="plain-ta"></textarea>
    `;
    const received = [];
    for (const id of ["handled-ta", "handled-inp"]) {
      doc.getElementById(id).addEventListener("drop", event => {
        event.preventDefault();
        received.push({
          id,
          count: event.dataTransfer?.files?.length ?? 0,
          name: event.dataTransfer?.files?.[0]?.name ?? "",
        });
      });
    }

    const states = {};
    for (const id of ["handled-ta", "handled-inp", "plain-ta"]) {
      const el = doc.getElementById(id);
      const dt = new content.DataTransfer();
      dt.items.add(domFile);
      const ev = new content.DragEvent("drop", {
        bubbles: true,
        cancelable: true,
        dataTransfer: dt,
      });
      el.dispatchEvent(ev);
      states[id] = {
        defaultPrevented: ev.defaultPrevented,
        value: el.value,
      };
    }
    return { received, states, mozFullPath: domFile.mozFullPath };
  });

  ok(Boolean(res.mozFullPath), "Synthetic local File carries mozFullPath");
  is(res.received.length, 2, "Web page drop handlers on textarea and input both received the dropped file");
  is(res.received[0].id, "handled-ta");
  is(res.received[1].id, "handled-inp");
  ok(res.states["plain-ta"].defaultPrevented, "Unhandled textarea drop is still canceled by FilesFilterChild in system group");
  is(res.states["plain-ta"].value, "", "Unhandled textarea does not receive a local filesystem path");
});
