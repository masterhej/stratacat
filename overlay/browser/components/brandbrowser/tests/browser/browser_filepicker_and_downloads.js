add_task(async function nativePickerBagAndDownloadOwnership() {
  const a = await testBrand("File A");
  const b = await testBrand("File B");
  const guard = brandService("BrandFileGuard");
  const activity = brandService("BrandActivityStore");
  const picker = {};
  ok(
    guard.prepareFilePicker(
      { filePicker: picker },
      a.userContextId + ":" + Ci.nsIFilePicker.modeOpen,
    ),
  );
  is(picker.displayDirectory.path, a.uploadDir);
  const file = guard.getDownloadDirForContext(b.userContextId);
  file.append("new-folder");
  file.append("receipt.txt");
  const bag = Cc["@mozilla.org/hash-property-bag;1"].createInstance(
    Ci.nsIWritablePropertyBag2,
  );
  bag.setPropertyAsUint32("userContextId", a.userContextId);
  bag.setPropertyAsInt32("mode", Ci.nsIFilePicker.modeSave);
  bag.setPropertyAsAString("paths", file.path);
  bag.setPropertyAsBool("cancelled", false);
  const confirm = guard._confirmCrossBrandFile;
  let prompts = 0;
  guard._confirmCrossBrandFile = () => {
    prompts++;
    return false;
  };
  try {
    Services.obs.notifyObservers(bag, "brandbrowser-validate-filepicker");
  } finally {
    guard._confirmCrossBrandFile = confirm;
  }
  is(prompts, 1);
  ok(bag.getPropertyAsBool("cancelled"));
  await activity.recordDownload({
    succeeded: true,
    source: {
      userContextId: b.userContextId,
      url: "https://example.org/receipt",
    },
    target: { path: file.path },
    startTime: new Date(),
  });
  is((await activity.listDownloads(b.uuid))[0].name, "receipt.txt");
  is((await activity.listDownloads(a.uuid)).length, 0);
});

add_task(async function pickerFallsBackWhenLastDirectoryIsAFile() {
  const brand = await testBrand("Path guard");
  const guard = brandService("BrandFileGuard");
  const file = guard.getDownloadDirForContext(brand.userContextId);
  file.append("plain-file.txt");
  file.create(Ci.nsIFile.NORMAL_FILE_TYPE, 0o600);
  registerCleanupFunction(() => IOUtils.remove(file.path, { ignoreAbsent: true }));
  await brandService("BrandCatalog").setBrandFileLocations(brand.uuid, {
    uploadLastDir: file.path,
  });

  const picker = {};
  ok(guard.prepareFilePicker(
    { filePicker: picker },
    brand.userContextId + ":" + Ci.nsIFilePicker.modeOpen,
  ));
  is(picker.displayDirectory.path, brand.uploadDir);
});

add_task(async function helperAppDlgHandlesDetachedContextWithoutHanging() {
  const { nsUnknownContentTypeDialog } = ChromeUtils.importESModule(
    "resource://gre/modules/HelperAppDlg.sys.mjs",
  );
  const { DownloadLastDir } = ChromeUtils.importESModule(
    "resource://gre/modules/DownloadLastDir.sys.mjs",
  );
  const a = await testBrand("Save Picker A");
  const b = await testBrand("Save Picker B");
  const tabA = brandTab(a, "https://example.com/");
  await BrowserTestUtils.browserLoaded(tabA.linkedBrowser, false, "https://example.com/");
  await switchToBrand(b);

  const restorePrefs = snapshotUserPrefs("browser.download.useDownloadDir");
  Services.prefs.setBoolPref("browser.download.useDownloadDir", false);

  const MockFilePicker = SpecialPowers.MockFilePicker;
  MockFilePicker.init();
  let seenDisplayDir = null;
  const targetFile = brandService("BrandFileGuard").getDownloadDirForContext(a.userContextId);
  targetFile.append("detached-download.zip");
  registerCleanupFunction(async () => {
    MockFilePicker.cleanup();
    restorePrefs();
    await IOUtils.remove(targetFile.path, { ignoreAbsent: true });
  });

  MockFilePicker.showCallback = picker => {
    seenDisplayDir = picker.displayDirectory?.path ?? null;
    MockFilePicker.setFiles([targetFile]);
    return MockFilePicker.returnOK;
  };

  // Detached/null-window context (e.g., removed hidden iframe or closed popup)
  // must never crash with gDownloadLastDir undefined or hang saveDestinationAvailable.
  const emptyContext = {
    QueryInterface: ChromeUtils.generateQI(["nsIInterfaceRequestor"]),
    getInterface() {
      throw Components.Exception("", Cr.NS_ERROR_NO_INTERFACE);
    },
  };
  const destinationPromise = new Promise(resolve => {
    const dlg = new nsUnknownContentTypeDialog();
    dlg.promptForSaveToFileAsync(
      {
        source: Services.io.newURI("https://example.com/detached-download.zip"),
        MIMEInfo: { primaryExtension: "zip", description: "ZIP archive" },
        browsingContextId: tabA.linkedBrowser.browsingContext.id,
        saveDestinationAvailable(file, shown) {
          resolve({ path: file?.path ?? null, shown: Boolean(shown) });
        },
        cancel(status) {
          resolve({ canceled: status });
        },
      },
      emptyContext,
      "detached-download.zip",
      ".zip",
      false,
    );
  });

  const dest = await destinationPromise;
  is(dest.path, targetFile.path, "Detached context save prompt resolves cleanly instead of hanging");
  is(dest.shown, true, "Save picker was displayed");
  is(
    seenDisplayDir,
    a.downloadDir,
    "Save picker uses initiating brand download directory even after switching active brand",
  );

  // DownloadLastDir also survives a window with a detached/null docShell.
  const detachedDir = new DownloadLastDir({ docShell: null }, false, a.userContextId);
  is(
    (await detachedDir.getFileAsync("https://example.com/")).path,
    a.downloadDir,
    "DownloadLastDir handles detached window with explicit brand context",
  );
});
