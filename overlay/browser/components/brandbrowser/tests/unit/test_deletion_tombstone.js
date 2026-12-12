add_task(async function interruptedRetirementBlocksReuseAndRestore() {
  const catalog = brandModule("BrandCatalog");
  const router = brandModule("BrandRouter");
  const brand = await catalog.createBrand({ name: "Retiring" });
  await catalog.writeRetirementTombstone(brand);
  await catalog.shutdown();
  await catalog.init();
  Assert.equal(
    (await catalog.getRetirementTombstone(brand.uuid)).state,
    "deleting",
  );
  Assert.equal(
    router.resolveUserContextId({ userContextId: brand.userContextId }),
    null,
  );
  await Assert.rejects(
    catalog.saveBrand({ name: "Late write" }, brand.uuid),
    /retired/,
  );
  const fresh = await catalog.createBrand({ name: "New" });
  Assert.notEqual(fresh.userContextId, brand.userContextId);
  const state = {
    cookies: [brand, fresh].map((b) => ({
      originAttributes: { userContextId: b.userContextId },
    })),
    windows: [
      { tabs: [brand, fresh], selected: 2, _closedTabs: [{ state: brand }] },
    ],
  };
  router.validateSessionState(state);
  Assert.deepEqual(state.windows[0].tabs, [fresh]);
  Assert.equal(state.windows[0].selected, 1);
  Assert.equal(state.windows[0]._closedTabs.length, 0);
  Assert.deepEqual(state.cookies, [
    { originAttributes: { userContextId: fresh.userContextId } },
  ]);

  const blankState = {
    windows: [{ tabs: [brand], selected: 1 }],
  };
  router.validateSessionState(blankState);
  const replacement = blankState.windows[0].tabs[0];
  Assert.deepEqual(replacement.entries, []);
  Assert.equal("index" in replacement, false);
  Assert.equal(replacement.index, undefined);

  // Deferred restore windows that intentionally carry only closed tabs must stay empty.
  const deferredClosedOnly = {
    windows: [{ tabs: [], _closedTabs: [{ state: fresh }] }],
  };
  router.validateSessionState(deferredClosedOnly);
  Assert.deepEqual(deferredClosedOnly.windows[0].tabs, []);
  Assert.equal(deferredClosedOnly.windows[0]._closedTabs.length, 1);
});
