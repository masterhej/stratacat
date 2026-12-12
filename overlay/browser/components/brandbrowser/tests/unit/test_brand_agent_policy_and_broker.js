const { BrandCatalog: catalog, BrandBackendAdapter: backend } = ChromeUtils.importESModule(
  "resource:///modules/brandbrowser/BrandCatalog.sys.mjs"
);
const broker = brandModule("BrandAgentFileBroker");
const manager = brandModule("BrandAgentManager");

add_setup(async function initializeAgent() {
  await manager.init();
  registerCleanupFunction(() => manager.shutdown());
});

add_task(async function policySurvivesReopenAndLegacyRowsDefaultToDisabled() {
  const brand = await backend.saveBrand({ name: "Policy test" });
  const disabled = {
    agentAllowed: false,
    allowedOrigins: [],
    frameOrigins: [],
    allowKnownEmbeds: true,
    allowSessionOrigins: false,
    allowEval: false,
    allowSensitiveReads: false,
    agentPermissions: {},
    maxSessions: 4,
    defaultTtlS: 600,
    persistSessionCookies: false,
    locale: null,
  };
  Assert.deepEqual(await catalog.getBrandAgentPolicy(brand.uuid), disabled);
  const updated = await backend.saveBrand({
    agentAllowed: true, allowedOrigins: ["https://one.example", "https://two.example"],
  }, brand.uuid);
  await backend.saveBrand({
    name: "Renamed", agentAllowed: undefined, allowedOrigins: undefined,
  }, brand.uuid);
  await catalog.shutdown();
  await catalog.init();
  Assert.deepEqual(await catalog.getBrandAgentPolicy(brand.uuid), {
    ...disabled,
    agentAllowed: true,
    allowedOrigins: updated.allowedOrigins,
  });
  Assert.deepEqual(await backend.setBrandAgentPolicy(brand.uuid, { agentAllowed: false }), {
    ...disabled,
    agentAllowed: false,
    allowedOrigins: updated.allowedOrigins,
  });
  Assert.equal((await catalog.items(brand.uuid, "pin")).length, 0);
  await catalog._db.execute("DELETE FROM brand_agent_policy WHERE brand_id = :id", { id: brand.uuid });
  await catalog._refresh();
  Assert.deepEqual(await catalog.getBrandAgentPolicy(brand.uuid), disabled);
  Assert.equal(backend.getBrandStatus(brand.uuid).agent, "idle");
});

add_task(async function sessionsRespectBrandPolicyAndControlLane() {
  const brand = await backend.saveBrand({ name: "Session policy" });
  await Assert.rejects(manager.dispatch("session.start", { brand: brand.uuid }), /does not allow/);
  await catalog.setBrandAgentPolicy(brand.uuid, {
    agentAllowed: true, allowedOrigins: ["https://one.example", "https://two.example"], maxSessions: 1,
  });
  await Assert.rejects(manager.dispatch("session.start", { brand: brand.uuid, allowed_origins: ["*"] }), /exceed/);
  const started = await manager.dispatch("session.start", { brand: brand.uuid, allowed_origins: ["https://one.example"] });
  const params = { session_id: started.session_id };
  const session = manager.sessionForToken(started.session_token);
  Assert.equal(session.userContextId, brand.userContextId);
  Assert.ok(manager.isLeaseCurrent(started.job_owner_id, session.leaseEpoch));
  await Assert.rejects(manager.dispatch("session.start", { brand: brand.uuid }), /max concurrent sessions/);
  Assert.equal(backend.getAgentBrandSnapshot(brand.uuid).agent, "active");
  Assert.equal(backend.pauseBrandAgent(brand.uuid).agent, "paused");
  await Assert.rejects(manager.dispatch("tab.open", { ...params, url: "about:blank" }), /paused/);
  backend.resumeBrandAgent(brand.uuid);
  await Assert.rejects(manager.dispatch("tab.open", { ...params, url: "https://two.example" }), /allowlist/);

  let release;
  const releasePromise = new Promise(resolve => { release = resolve; });
  session.sessionQueue.enqueue(() => releasePromise);
  let ran = false;
  const queued = manager._withSessionMutation(session.id, false, () => { ran = true; });
  const status = await manager.dispatch("session.status", params);
  Assert.equal(status.brand_uuid, brand.uuid);
  const stopped = manager.dispatch("session.stop", params);
  release();
  await Assert.rejects(queued, /released lease/);
  Assert.deepEqual(await stopped, { ok: true, closed_tabs: 0, kept_tabs: 0 });
  Assert.ok(!ran);
  Assert.equal(manager.sessionForToken(started.session_token), null);
  Assert.equal(backend.getBrandStatus(brand.uuid).agent, "idle");
});

function pickerBag(overrides = {}) {
  const fields = {
    agentJobOwnerId: 1, browsingContextId: 3, innerWindowId: 4,
    principalOrigin: "https://files.example^userContextId=8", mode: Ci.nsIFilePicker.modeOpen,
    ...overrides,
  };
  const bag = Cc["@mozilla.org/hash-property-bag;1"].createInstance(Ci.nsIWritablePropertyBag2);
  bag.QueryInterface(Ci.nsIWritablePropertyBag);
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) {
      continue;
    }
    if (key === "principalOrigin") {
      bag.setPropertyAsACString(key, value);
    } else if (key === "mode") {
      bag.setPropertyAsInt32(key, value);
    } else if (["agentJobOwnerId", "innerWindowId", "browsingContextId", "leaseEpoch"].includes(key)) {
      bag.setPropertyAsUint64(key, value);
    } else if (key === "userContextId") {
      bag.setPropertyAsUint32(key, value);
    } else if (typeof value === "string") {
      bag.setPropertyAsAString(key, value);
    } else {
      bag.setProperty(key, value);
    }
  }
  return bag;
}

add_task(async function nativePickerRequiresOneLiveGrantAndCompleteWindowIdentity() {
  const identity = {
    jobOwnerId: 1, leaseEpoch: 2, browsingContextId: 3, innerWindowId: 4,
    principalOrigin: "https://files.example^userContextId=8", actionId: "chooser",
    paths: [PathUtils.join(PathUtils.profileDir, "staged.txt")],
  };
  const previous = broker._leaseValidator;
  broker.setLeaseValidator((job, epoch) => job === 1 && epoch === 2);
  const pick = overrides => {
    const bag = pickerBag(overrides);
    Services.obs.notifyObservers(bag, "brandbrowser-intercept-filepicker");
    return bag;
  };
  try {
    Assert.ok(!pick({ agentJobOwnerId: 0 }).hasKey("intercepted"));
    Assert.equal(pick().getPropertyAsInt32("result"), 1);
    const uncorrelated = broker.armChooserGrant(identity);
    broker.notePickerOpening({ ...identity, actionId: "different-action" });
    Assert.equal(pick().getPropertyAsInt32("result"), 1);
    Assert.ok(!(await uncorrelated.consumed));
    const grant = broker.armChooserGrant(identity);
    broker.notePickerOpening(identity);
    const accepted = pick();
    Assert.ok(accepted.getPropertyAsBool("intercepted"));
    Assert.equal(accepted.getPropertyAsInt32("result"), 0);
    Assert.equal(accepted.getPropertyAsAString("paths"), identity.paths[0]);
    Assert.ok(await grant.consumed);
    Assert.equal(pick().getPropertyAsInt32("result"), 1);
    const noSuffixGrant = broker.armChooserGrant({ ...identity, userContextId: 8 });
    broker.notePickerOpening(identity);
    const acceptedNoSuffix = pick({ principalOrigin: "https://files.example", userContextId: 8 });
    Assert.equal(acceptedNoSuffix.getPropertyAsInt32("result"), 0);
    Assert.equal(acceptedNoSuffix.getPropertyAsAString("paths"), identity.paths[0]);
    Assert.ok(await noSuffixGrant.consumed);
    for (const overrides of [
      { browsingContextId: 9 }, { innerWindowId: 9 }, { innerWindowId: undefined },
      { principalOrigin: "" }, { principalOrigin: "https://files.example^userContextId=7" },
      { principalOrigin: "https://files.example", userContextId: 7 },
      { leaseEpoch: 3 }, { actionId: "other" }, { mode: Ci.nsIFilePicker.modeGetFolder },
      { mode: Ci.nsIFilePicker.modeSave }, { mode: -1 },
    ]) {
      const pending = broker.armChooserGrant(identity);
      broker.notePickerOpening(identity);
      const cancelled = pick(overrides);
      Assert.equal(cancelled.getPropertyAsInt32("result"), 1);
      Assert.equal(cancelled.getPropertyAsAString("paths"), "");
      Assert.ok(!(await pending.consumed));
    }
    const expires = broker.armChooserGrant({ ...identity, ttlMs: 1 });
    Assert.ok(!(await expires.consumed));
    Assert.equal(pick().getPropertyAsInt32("result"), 1);
    broker.armChooserGrant(identity);
    broker.notePickerOpening(identity);
    broker.setLeaseValidator(() => false);
    Assert.equal(pick().getPropertyAsInt32("result"), 1);
    Assert.throws(() => broker.armChooserGrant({ ...identity, paths: ["/tmp/a\nb"] }), /Incomplete/);
  } finally {
    broker.cancelChooserGrants();
    broker.setLeaseValidator(previous);
  }
});

add_task(async function stagingCleanupOnlyRemovesPrivateSessionCopies() {
  const uploadRoot = await IOUtils.createUniqueDirectory(PathUtils.profileDir, "source-", 0o700);
  const original = PathUtils.join(uploadRoot, "sample.txt");
  await IOUtils.writeUTF8(original, "original");
  const session = { id: "session-a", uploadRoot };
  const stage = await broker.ensureSessionStaging(session);
  const other = await broker.ensureSessionStaging({ ...session, id: "session-b" });
  Assert.equal(PathUtils.parent(stage), broker.stagingRoot);
  Assert.equal((await IOUtils.stat(broker.stagingRoot)).permissions & 0o777, 0o700);
  Assert.notEqual(stage, other);
  Assert.equal(await broker.ensureSessionStaging(session), stage);
  Assert.equal((await IOUtils.stat(stage)).permissions & 0o777, 0o700);
  const absentAsset = { stagingDir: PathUtils.join(stage, "asset-missing") };
  await broker.removeAsset(session.id, absentAsset);
  await IOUtils.remove(stage);
  await broker.removeAsset(session.id, absentAsset);
  await broker.cleanupSession(session.id);
  Assert.ok(!broker._stagingDirs.has(session.id));
  await broker.cleanupSession(session.id);
  Assert.ok(!(await IOUtils.exists(stage)));
  Assert.ok(await IOUtils.exists(other));
  Assert.equal(await IOUtils.readUTF8(original), "original");
  const entry = broker._stagingDirs.get("session-b");
  entry.path = uploadRoot;
  try {
    await Assert.rejects(broker.cleanupSession("session-b"), /Invalid staging directory/);
    Assert.equal(broker._stagingDirs.get("session-b"), entry);
    Assert.equal(await IOUtils.readUTF8(original), "original");
  } finally {
    entry.path = other;
  }
  await broker.shutdown();
  const stale = await IOUtils.createUniqueDirectory(broker.stagingRoot, "agent-stage-", 0o700);
  await IOUtils.writeUTF8(PathUtils.join(stale, "copy"), "stale");
  const init = broker.init();
  Assert.equal(broker.init(), init);
  await init;
  Assert.ok(!(await IOUtils.exists(other)));
  Assert.ok(!(await IOUtils.exists(stale)));
  Assert.equal(await IOUtils.readUTF8(original), "original");
});

function connectAgent(path) {
  const { FileUtils } = ChromeUtils.importESModule("resource://gre/modules/FileUtils.sys.mjs");
  const { NdjsonFramer } = ChromeUtils.importESModule(
    "resource:///modules/brandbrowser/core/BrandAgentProtocol.mjs"
  );
  const transport = Cc["@mozilla.org/network/socket-transport-service;1"]
    .getService(Ci.nsISocketTransportService).createUnixDomainTransport(new FileUtils.File(path));
  const input = transport.openInputStream(0, 0, 0).QueryInterface(Ci.nsIAsyncInputStream);
  const output = transport.openOutputStream(0, 0, 0).QueryInterface(Ci.nsIAsyncOutputStream);
  const binary = Cc["@mozilla.org/binaryinputstream;1"].createInstance(Ci.nsIBinaryInputStream);
  binary.setInputStream(input);
  const framer = new NdjsonFramer();
  const frames = [];
  return {
    async send(id, method, params) {
      const bytes = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";
      let offset = 0;
      while (offset < bytes.length) {
        await new Promise(resolve => output.asyncWait({ onOutputStreamReady: resolve }, 0, 0, Services.tm.mainThread));
        offset += output.write(bytes.slice(offset), bytes.length - offset);
      }
    },
    async read() {
      while (!frames.length) {
        await new Promise(resolve => input.asyncWait({ onInputStreamReady: resolve }, 0, 0, Services.tm.mainThread));
        const length = input.available();
        if (!length) {
          throw new Error("Agent socket closed before replying");
        }
        frames.push(...framer.push(Uint8Array.from(binary.readByteArray(length))));
      }
      return frames.shift();
    },
    close() {
      transport.close(Cr.NS_BINDING_ABORTED);
    },
  };
}

add_task({ skip_if: () => Services.appinfo.OS !== "Linux" }, async function socketAuthControlLaneAndLivePref() {
  const server = brandModule("BrandAgentServer");
  const enabled = "stratacat.agent.enabled";
  const runtimeDir = await IOUtils.createUniqueDirectory(PathUtils.tempDir, "bb-test-", 0o700);
  const previousRuntime = Services.env.get("XDG_RUNTIME_DIR");
  const previousSocketDir = Services.env.get("STRATACAT_AGENT_SOCKET_DIR");
  const previousEnabled = Services.env.get("BRANDBROWSER_ENABLE_AGENT");
  const clients = [];
  let release;
  try {
    Services.env.set("XDG_RUNTIME_DIR", runtimeDir);
    Services.env.set("STRATACAT_AGENT_SOCKET_DIR", PathUtils.join(runtimeDir, "bb"));
    Services.env.set("BRANDBROWSER_ENABLE_AGENT", "");
    Services.prefs.setBoolPref(enabled, false);
    await server.init();
    Assert.ok(!server.listening);
    Services.prefs.setBoolPref(enabled, true);
    await server._syncPromise;
    Assert.ok(server.listening);
    const discoveryPath = server.discoveryPath;
    const discovery = await IOUtils.readJSON(discoveryPath);
    Assert.equal(discovery.version, 1);
    Assert.equal(discovery.pid, Services.appinfo.processID);
    Assert.equal(discovery.socket_path, server.socketPath);
    Assert.equal((await IOUtils.stat(discoveryPath)).permissions & 0o777, 0o600);
    Assert.equal((await IOUtils.stat(server.socketPath)).permissions & 0o777, 0o600);
    Assert.equal((await IOUtils.stat(PathUtils.parent(server.socketPath))).permissions & 0o777, 0o700);

    const brand = await backend.saveBrand({ name: "Socket brand", agentAllowed: true });
    const client = connectAgent(server.socketPath);
    clients.push(client);
    await client.send(1, "brands.list", {});
    Assert.equal((await client.read()).error.code, -32001);
    await client.send(2, "auth", { token: discovery.auth_token });
    Assert.equal((await client.read()).result.server_version, "1.2");
    await client.send(3, "session.start", { brand: brand.uuid });
    const { session_id, session_token } = (await client.read()).result;
    // Bootstrap scope cannot drive or stop a session without authenticating with session_token (#16).
    await client.send(99, "session.stop", { session_id });
    Assert.equal((await client.read()).error.data.agent_code, "unauthorized");
    const scoped = connectAgent(server.socketPath);
    clients.push(scoped);
    await scoped.send(1, "auth", { token: session_token });
    Assert.ok((await scoped.read()).result.ok);
    // A valid session id added to a bootstrap-only request must not authorize it.
    await scoped.send(2, "session.start", { session_id, brand: brand.uuid });
    Assert.equal((await scoped.read()).error.code, -32001);
    await scoped.send(3, "session.status", { session_id: "some-other-session" });
    Assert.equal((await scoped.read()).error.code, -32001);
    const session = manager.sessionForToken(session_token);
    const releasePromise = new Promise(resolve => { release = resolve; });
    session.sessionQueue.enqueue(() => releasePromise);
    await scoped.send(4, "tab.open", { session_id, url: "about:blank" });
    await scoped.send(5, "session.status", { session_id });
    const reply = await scoped.read();
    Assert.equal(reply.id, 5);
    Assert.equal(reply.result.status, "active");
    backend.pauseBrandAgent(brand.uuid);
    release();
    Assert.equal((await scoped.read()).error.data.agent_code, "session_paused");
    Services.prefs.setBoolPref(enabled, false);
    await server._syncPromise;
    Assert.ok(!server.listening);
    Assert.ok(!(await IOUtils.exists(discoveryPath)));
    Assert.ok(!(await IOUtils.exists(discovery.socket_path)));
    Assert.equal(manager.sessionForToken(session_token), null);
  } finally {
    release?.();
    clients.forEach(client => client.close());
    await server.shutdown();
    Services.prefs.clearUserPref(enabled);
    Services.env.set("XDG_RUNTIME_DIR", previousRuntime);
    Services.env.set("STRATACAT_AGENT_SOCKET_DIR", previousSocketDir);
    Services.env.set("BRANDBROWSER_ENABLE_AGENT", previousEnabled);
    await IOUtils.remove(runtimeDir, { recursive: true });
  }
});

add_task(async function redirectsAndDialogsAreBoundToTheirLease() {
  const brand = await backend.saveBrand({
    name: "Lease isolation", agentAllowed: true, allowedOrigins: ["https://one.example"],
  });
  const started = await manager.startSession({ brand: brand.uuid });
  const session = manager.sessionForToken(started.session_token);
  const bc = { id: 101, agentJobOwnerId: session.jobOwnerId };
  bc.top = bc;
  const browser = { browsingContext: bc };
  const record = { id: "tab-one", browser };
  session.tabs.set(record.id, record);
  const info = {
    externalContentPolicyType: Ci.nsIContentPolicy.TYPE_DOCUMENT,
    targetBrowsingContext: bc,
    browsingContext: { top: { agentJobOwnerId: 0 } },
  };
  try {
    const unrelated = Services.io.newURI("https://outside.example");
    Assert.equal(manager.shouldLoad(unrelated, null), Ci.nsIContentPolicy.ACCEPT);
    let result;
    manager.asyncOnChannelRedirect({ loadInfo: null }, { URI: unrelated, loadInfo: null }, 0, {
      onRedirectVerifyCallback(code) { result = code; },
    });
    Assert.equal(result, Cr.NS_OK);
    Assert.equal(manager.shouldLoad(Services.io.newURI("https://one.example/path"), info), Ci.nsIContentPolicy.ACCEPT);
    for (const target of ["https://outside.example", "file:///tmp/example", "about:config"]) {
      const uri = Services.io.newURI(target);
      Assert.equal(manager.shouldLoad(uri, info), Ci.nsIContentPolicy.REJECT_REQUEST);
      let cancelled, verified;
      manager.asyncOnChannelRedirect(
        { loadInfo: info, cancel(code) { cancelled = code; } }, { URI: uri, loadInfo: info }, 0,
        { onRedirectVerifyCallback(code) { verified = code; } }
      );
      Assert.equal(cancelled, Cr.NS_ERROR_ABORT);
      Assert.equal(verified, Cr.NS_ERROR_ABORT);
    }
    const dialog = manager.handleIncomingPrompt({ browser, type: "prompt", message: "Enter name" });
    const [pending] = manager.sessionStatus(session.id).pending_dialogs;
    Assert.equal(pending.message, "Enter name");
    Assert.equal(pending.tab_id, record.id);
    const request = { session_id: session.id, tab_id: record.id, dialog_id: dialog.dialog_id, accept: true, prompt_text: "Ada" };
    await Assert.rejects(manager.dispatch("dialog.handle", { ...request, tab_id: "other" }), /No matching/);
    backend.pauseBrandAgent(brand.uuid);
    await Assert.rejects(manager.dispatch("dialog.handle", request), /paused/);
    Assert.equal(manager.sessionStatus(session.id).pending_dialogs.length, 1);
    backend.resumeBrandAgent(brand.uuid);
    await manager.dispatch("dialog.handle", request);
    Assert.equal((await dialog.response).prompt_text, "Ada");
    Assert.equal(manager.sessionStatus(session.id).pending_dialogs.length, 0);
    const unload = manager.handleBeforeUnload({ browser });
    // Human actions and pending prompts are released when policy is revoked.
    await catalog.setBrandAgentPolicy(brand.uuid, { agentAllowed: false });
    Assert.ok(!(await unload.response).accept);
    Assert.ok(!manager.isLeaseCurrent(session.jobOwnerId, session.leaseEpoch));
  } finally {
    await manager._stopSession(session);
  }
});

add_task(async function rejectedPopupClosesAfterTabOpenDispatch() {
  const calls = [];
  const tab = {
    isConnected: true,
    linkedBrowser: {
      browsingContext: { agentJobOwnerId: 99 },
      stop() { calls.push("stop"); },
    },
    ownerDocument: {
      defaultView: {
        queueMicrotask: callback => Promise.resolve().then(callback),
        gBrowser: { removeTab(closing) { Assert.equal(closing, tab); calls.push("close"); } },
      },
    },
  };
  Assert.equal(manager.registerOpenedPopupTab(tab), null);
  Assert.deepEqual(calls, ["stop"]);
  await Promise.resolve();
  Assert.deepEqual(calls, ["stop", "close"]);
});

add_task(async function staleSnapshotAndCroppedScreenshotPreservePublishedGeneration() {
  const { BrandAgentRegistry } = ChromeUtils.importESModule(
    "resource:///modules/brandbrowser/agent/BrandAgentRegistry.sys.mjs"
  );
  const { BrandAgentNavigationAndWait } = ChromeUtils.importESModule(
    "resource:///modules/brandbrowser/agent/BrandAgentNavigationAndWait.sys.mjs"
  );
  const { BrandAgentArtifactsAndMedia } = ChromeUtils.importESModule(
    "resource:///modules/brandbrowser/agent/BrandAgentArtifactsAndMedia.sys.mjs"
  );
  const registry = new BrandAgentRegistry();
  const session = registry.registerSession({
    id: "snap-test-session",
    brandUuid: "snap-brand",
    brandName: "Snap Brand",
    userContextId: 2,
    status: "active",
    expiresAt: Date.now() + 60000,
  });
  const context = { agentJobOwnerId: session.jobOwnerId };
  const record = {
    id: "snap-tab-1",
    snapshotGen: 7,
    browser: { browsingContext: context },
  };
  registry.registerTab(session, record);
  context.currentWindowGlobal = {
    browsingContext: context,
    drawSnapshot() { throw new Error("A stale crop cannot be drawn"); },
  };
  const actor = {
    captureSnapshot: () => ({ outcome: "stale_ref" }),
    inspectRef(params, options) {
      Assert.equal(options.snapshotGen, 7);
      return { outcome: "stale_ref" };
    },
  };
  const nav = new BrandAgentNavigationAndWait({
    registry,
    tabResolver: () => record,
    actorResolver: () => actor,
  });
  const media = new BrandAgentArtifactsAndMedia({
    registry,
    tabResolver: () => record,
    actorResolver: () => actor,
    isWindowAuthorized: global => global === context.currentWindowGlobal,
  });
  const ref = "@f0e1";
  Assert.deepEqual(await nav.capturePageSnapshot(session, { scope_ref: ref }), { outcome: "stale_ref" });
  Assert.equal(record.snapshotGen, 7);
  actor.captureSnapshot = () => { throw new Error("Screenshot replaced the snapshot"); };
  Assert.deepEqual(await media.capturePageScreenshot(session, { ref, annotate: true }), { outcome: "stale_ref" });
  Assert.equal(record.snapshotGen, 7);
});

add_task({ skip_if: () => Services.appinfo.OS !== "Linux" }, async function nativeStagingValidatesAndCopies() {
  const uploadRoot = await IOUtils.createUniqueDirectory(PathUtils.profileDir, "upload-", 0o700);
  const session = { id: "stage-integration", uploadRoot };
  const outside = await IOUtils.createUniqueFile(PathUtils.profileDir, "outside-", 0o600);
  const source = PathUtils.join(uploadRoot, "sample.txt");
  try {
    await IOUtils.writeUTF8(source, "first");
    const first = await broker.stageFile(session, source);
    Assert.equal(first.name, "sample.txt");
    Assert.equal(first.size, 5);
    Assert.equal(first.sha256, await IOUtils.computeHexDigest(source, "sha256"));
    Assert.equal((await IOUtils.stat(first.path)).permissions & 0o777, 0o600);
    await IOUtils.writeUTF8(source, "second");
    const second = await broker.stageFile(session, source);
    Assert.notEqual(first.path, second.path);
    Assert.equal(await IOUtils.readUTF8(first.path), "first");
    Assert.equal(await IOUtils.readUTF8(second.path), "second");
    await Assert.rejects(broker.stageFile(session, outside), /stage-file/);
    await Assert.rejects(broker.stageFile(session, uploadRoot), /stage-file/);
    await broker.cleanupSession(session.id);
    Assert.ok(!(await IOUtils.exists(first.path)));
    Assert.ok(!(await IOUtils.exists(second.path)));
    Assert.equal(await IOUtils.readUTF8(source), "second");
  } finally {
    await broker.cleanupSession(session.id);
    await IOUtils.remove(outside);
    await IOUtils.remove(uploadRoot, { recursive: true });
  }
});

add_task(async function failedUploadsRollBackOnlyTheirNewCopies() {
  const { BrandAgentArtifactsAndMedia } = ChromeUtils.importESModule(
    "resource:///modules/brandbrowser/agent/BrandAgentArtifactsAndMedia.sys.mjs"
  );
  const session = { id: "rollback", uploadRoot: PathUtils.profileDir, status: "active", stagedAssets: new Map() };
  const stage = await broker.ensureSessionStaging(session);
  const existing = { asset_id: "existing", size: 1 };
  session.stagedAssets.set(existing.asset_id, existing);
  const record = { snapshotGen: 1 };
  let multiple = false;
  const media = new BrandAgentArtifactsAndMedia({
    fileBroker: broker,
    tabResolver: () => record,
    actorResolver: () => ({
      inspectRef: () => ({ outcome: "ready", is_file_input: true, multiple }),
      directUpload: () => ({ outcome: "stale_ref" }),
    }),
  });
  const realStageFile = media.stageFile.bind(media);
  media._assetPayload = () => ({});
  const staged = [];
  media.stageFile = async (_, path) => {
    if (path === "missing") {
      throw new Error("Missing candidate");
    }
    const stagingDir = await IOUtils.createUniqueDirectory(stage, "asset-", 0o700);
    staged.push(stagingDir);
    const asset = { asset_id: path, stagingDir, size: 1 };
    session.stagedAssets.set(path, asset);
    return asset;
  };
  const upload = paths => media.uploadFiles(session, { tab_id: "tab", ref: "@f0e1", asset_ids: ["existing"], paths });
  try {
    Assert.equal((await upload(["first"])).outcome, "multiple_not_allowed");
    Assert.equal(staged.length, 0);
    multiple = true;
    await Assert.rejects(upload(["first", "missing"]), /Missing candidate/);
    Assert.equal((await upload(["second"])).outcome, "stale_ref");
    Assert.deepEqual([...session.stagedAssets.keys()], ["existing"]);
    Assert.equal(staged.length, 2);
    for (const path of staged) {
      Assert.ok(!(await IOUtils.exists(path)));
    }
    const removeAsset = broker.removeAsset;
    try {
      broker.removeAsset = async () => { throw new Error("Rollback failed"); };
      await Assert.rejects(upload(["third", "missing"]), /Missing candidate/);
      Assert.ok(session.stagedAssets.has("third"));
    } finally {
      broker.removeAsset = removeAsset;
    }
    await broker.removeAsset(session.id, session.stagedAssets.get("third"));
    session.stagedAssets.delete("third");
    existing.size = 512 * 1024 * 1024;
    await Assert.rejects(realStageFile(session, "one-more"), /quota/);
    existing.size = 0;
    for (let i = 1; i < 64; i++) {
      session.stagedAssets.set(i, { size: 0 });
    }
    await Assert.rejects(realStageFile(session, "one-more"), /quota/);
  } finally {
    await broker.cleanupSession(session.id);
  }
});

add_task(async function adoptLiveTabsAndReturnThemWithoutNavigation() {
  const policyOrigin = "https://policy.example";
  const brand = await backend.saveBrand({
    name: "Shared tabs", agentAllowed: true, allowedOrigins: [policyOrigin],
  });
  const win = { gBrowser: { tabs: [], removeTab(tab) { tab.closedByAgent = true; } } };
  function makeTab(id, origin, attrs = {}) {
    const tab = {
      isConnected: true, ownerDocument: { defaultView: win },
      linkedBrowser: {
        isConnected: true, audioMuted: true, contentTitle: "Warm tab " + id,
        currentURI: Services.io.newURI(origin + "/warm"),
        browsingContext: {
          id, agentJobOwnerId: 0,
          originAttributes: { privateBrowsingId: 0, userContextId: brand.userContextId, ...attrs },
        },
        getBoundingClientRect: () => ({ width: 931, height: 674 }),
        reload() { Assert.ok(false, "Reload on live attachment or release"); },
        loadURI() { Assert.ok(false, "Navigation on live attachment or release"); },
      },
    };
    win.gBrowser.tabs.push(tab);
    return tab;
  }
  const origSharedTabs = manager._sharedTabsForBrand;
  manager._sharedTabsForBrand = id => origSharedTabs.call(manager, id, [win]);
  registerCleanupFunction(() => { manager._sharedTabsForBrand = origSharedTabs; });
  const agent = manager;
  const first = makeTab(1, "https://first.example");
  const second = makeTab(2, "https://second.example");
  second.linkedBrowser.getBoundingClientRect = () => ({ width: 0, height: 0 });
  const privateTab = makeTab(3, "https://private.example", { privateBrowsingId: 1 });
  const ordinary = makeTab(4, "https://other.example", { userContextId: 0 });
  await Assert.rejects(agent.toggleTabAgentShare(privateTab), /non-private Profile tab/);
  await Assert.rejects(agent.toggleTabAgentShare(ordinary), /non-private Profile tab/);
  const disabled = await backend.saveBrand({ name: "Sharing disabled", agentAllowed: false });
  const disabledTab = makeTab(5, policyOrigin, { userContextId: disabled.userContextId });
  await Assert.rejects(agent.toggleTabAgentShare(disabledTab), /does not allow agent sharing/);
  Assert.equal(agent.getTabAgentState(disabledTab), null);
  // A retired context can be cached before the Brand's deletion state is visible.
  await agent.toggleTabAgentShare(first);
  catalog._retiredContextIds.add(brand.userContextId);
  try {
    Assert.deepEqual(await agent.toggleTabAgentShare(first), { shared: false, state: null });
    await Assert.rejects(agent.toggleTabAgentShare(first), /does not allow agent sharing/);
  } finally {
    catalog._retiredContextIds.delete(brand.userContextId);
  }
  Assert.deepEqual(await agent.toggleTabAgentShare(first), { shared: true, state: "shared" });
  const listed = (await agent.listAgentBrands()).brands.find(item => item.uuid === brand.uuid);
  Assert.equal(listed.shared_tab_count, 1);
  Assert.deepEqual(listed.shared_tabs, [{ title: "Warm tab 1", url: "https://first.example/warm" }]);
  const started = await agent.startSession({ brand: brand.uuid });
  const session = agent.sessionForToken(started.session_token);
  function checkOrigins(...sharedOrigins) {
    const expected = [policyOrigin];
    Assert.deepEqual(session.policyOrigins, [policyOrigin]);
    Assert.deepEqual(session.allowedOrigins, expected);
    const policies = Services.ppmm.sharedData.get("BrandBrowser:AgentPolicies");
    const policy = policies.get(session.jobOwnerId);
    Assert.deepEqual(policy.origins, expected);
    Assert.deepEqual([...new Set(policy.sharedOrigins.values())], sharedOrigins);
  }
  try {
    Assert.equal(started.tabs.length, 1);
    Assert.ok(started.tabs[0].shared_by_user);
    Assert.deepEqual(started.tabs[0].viewport, { width: 931, height: 674 });
    Assert.deepEqual(started.allowed_origins, [policyOrigin]);
    await Assert.rejects(agent.openTab(session, { url: "https://first.example" }), /outside the session allowlist/);
    checkOrigins("https://first.example");
    Assert.equal(first.linkedBrowser.browsingContext.agentJobOwnerId, session.jobOwnerId);
    Assert.ok(first.linkedBrowser._brandAgentKeepAlive);
    Assert.deepEqual(await agent.toggleTabAgentShare(second), { shared: true, state: "active" });
    checkOrigins("https://first.example", "https://second.example");
    const { agentContentLoadDecision } = ChromeUtils.importESModule(
      "resource:///modules/brandbrowser/actors/BrandAgentChild.sys.mjs"
    );
    for (const tab of [first, second]) {
      const top = tab.linkedBrowser.browsingContext;
      top.top = top;
      const cp = Ci.nsIContentPolicy;
      const info = { targetBrowsingContext: { top }, externalContentPolicyType: cp.TYPE_SUBDOCUMENT };
      const uri = first.linkedBrowser.currentURI;
      const expected = tab === first ? cp.ACCEPT : cp.REJECT_REQUEST;
      Assert.equal(agent.shouldLoad(uri, info), expected);
      Assert.equal(agentContentLoadDecision(uri, info, Services.ppmm.sharedData), expected);
    }
    Assert.deepEqual(agent.listTabs(session.id).tabs[1].viewport, { width: 1280, height: 800 });
    agent.pauseBrandAgent(brand.uuid);
    Assert.equal(agent.getTabAgentState(first), "paused");
    agent.resumeBrandAgent(brand.uuid);
    Assert.deepEqual(await agent.dispatch("tab.release", {
      session_id: session.id, tab_id: started.tabs[0].tab_id,
    }), { ok: true, released: true, released_to: "human" });
    Assert.equal(agent.getTabAgentState(first), null);
    Assert.equal(session.tabs.size, 1);
    checkOrigins("https://second.example");
    const unsharing = agent.toggleTabAgentShare(second);
    checkOrigins();
    Assert.deepEqual(await unsharing, { shared: false, state: null });
    Assert.equal(session.tabs.size, 0);
    await agent.toggleTabAgentShare(first);
    Assert.deepEqual(await agent.dispatch("tab.close", {
      session_id: session.id, tab_id: agent.listTabs(session.id).tabs[0].tab_id,
    }), { ok: true, closed_tabs: 0, released: true, released_to: "human" });
    Assert.equal(agent.getTabAgentState(first), null);
    Assert.ok(!first.closedByAgent);
    checkOrigins();
    await agent.toggleTabAgentShare(second);
    const duplicate = makeTab(6, "https://second.example");
    await agent.toggleTabAgentShare(duplicate);
    checkOrigins("https://second.example");
    await agent.toggleTabAgentShare(second);
    checkOrigins("https://second.example");
    agent.handleEvent({ type: "TabClose", target: duplicate });
    checkOrigins();
    await agent.toggleTabAgentShare(second);
  } finally {
    await agent.stopSession(session.id);
  }
  Assert.equal(agent.getTabAgentState(second), "shared");
  for (const tab of [first, second]) {
    Assert.ok(!tab.closedByAgent);
    Assert.equal(tab.linkedBrowser.browsingContext.agentJobOwnerId, 0);
    Assert.equal(tab.linkedBrowser._brandAgentKeepAlive, false);
    Assert.ok(tab.linkedBrowser.audioMuted);
  }
  await agent.toggleTabAgentShare(second);
});

add_task(async function fetchRequiresAllowedOriginsAndTheSameLeasedBrand() {
  const brand = await backend.saveBrand({
    name: "Fetch guard", agentAllowed: true, allowedOrigins: ["https://read.example"],
  });
  const origActorForTab = manager._actorForTab;
  const agent = manager;
  const started = await agent.startSession({ brand: brand.uuid });
  const session = agent.sessionForToken(started.session_token);
  const browser = {
    isConnected: true,
    browsingContext: { agentJobOwnerId: session.jobOwnerId, originAttributes: { userContextId: brand.userContextId } },
  };
  const record = { id: "fetch", ownerSessionId: session.id, browser, tab: { linkedBrowser: browser } };
  session.tabs.set(record.id, record);
  const params = { session_id: session.id, tab_id: record.id };
  let calls = 0;
  let finalURL;
  agent._actorForTab = () => ({
    fetchPage(request, context) {
      calls++;
      Assert.deepEqual(context.allowedOrigins, ["https://read.example"]);
      return { outcome: "done", url: finalURL || request.url, body: "body" };
    },
  });
  try {
    Assert.equal(agent.registerOpenedPopupTab(record.tab), record);
    Assert.equal(session.tabs.get(record.id), record);
    const fetch = url => agent.dispatch("page.fetch", { ...params, url });
    const deniedFetch = await fetch("https://denied.example");
    Assert.equal(deniedFetch.outcome, "blocked");
    Assert.equal(deniedFetch.reason, "origin_not_allowed");
    Assert.equal(deniedFetch.url, "https://denied.example");
    Assert.equal(calls, 0);
    Assert.equal((await fetch("https://read.example")).body, "body");
    finalURL = "https://denied.example/redirect";
    const deniedRedirect = await fetch("https://read.example");
    Assert.equal(deniedRedirect.outcome, "blocked");
    Assert.equal(deniedRedirect.reason, "origin_not_allowed");
    Assert.equal(deniedRedirect.url, "https://denied.example/redirect");
    browser.browsingContext.originAttributes.userContextId++;
    await Assert.rejects(fetch("https://read.example"), /Unknown agent tab/);
    Assert.equal(calls, 2);
    browser.browsingContext.originAttributes.userContextId = brand.userContextId;
    const temporaryTab = {
      isConnected: true,
      linkedBrowser: {
        isConnected: true,
        currentURI: Services.io.newURI("https://temporary.example/page"),
        browsingContext: {
          id: 11, agentJobOwnerId: 0, originAttributes: { userContextId: brand.userContextId, privateBrowsingId: 0 },
        },
      },
    };
    await agent.toggleTabAgentShare(temporaryTab);
    const shared = [...session.tabs.values()].find(item => item.tab === temporaryTab);
    agent._actorForTab = () => ({
      fetchPage(request, context) {
        Assert.ok(context.allowedOrigins.includes("https://temporary.example"));
        return { outcome: "done", url: request.url };
      },
    });
    const url = "https://temporary.example/page";
    Assert.equal((await agent.dispatch("page.fetch", { ...params, tab_id: shared.id, url })).outcome, "done");
    const blockedShared = await fetch(url);
    Assert.equal(blockedShared.outcome, "blocked");
    Assert.equal(blockedShared.reason, "origin_not_allowed");
    agent._actorForTab = () => ({
      fetchPage() {
        agent._noteTabClosed(temporaryTab);
        return { outcome: "done", url };
      },
    });
    Assert.deepEqual(await agent.dispatch("page.fetch", { ...params, tab_id: shared.id, url }), { outcome: "lease_revoked" });
  } finally {
    manager._actorForTab = origActorForTab;
    session.tabs.delete(record.id);
    await agent.stopSession(session.id);
  }
});

add_task(async function contentFetchUsesCredentialsAndBoundsTheResponse() {
  const { AgentRefStore } = ChromeUtils.importESModule(
    "resource:///modules/brandbrowser/actors/child/AgentRefStore.sys.mjs"
  );
  const { AgentDomSnapshotAndExtract } = ChromeUtils.importESModule(
    "resource:///modules/brandbrowser/actors/child/AgentDomSnapshotAndExtract.sys.mjs"
  );
  const url = "https://read.example/data";
  let response = { type: "opaqueredirect", url: "" };
  const win = {
    document: { nodePrincipal: { originAttributes: { userContextId: 7, privateBrowsingId: 0 } } },
    AbortController, async fetch(target, options) {
      Assert.equal(target, url);
      Assert.equal(options.credentials, "include");
      Assert.equal(options.redirect, "manual");
      Assert.equal(options.cache, "force-cache");
      return response;
    },
  };
  const fakeActor = { win, get document() { return win.document; } };
  const domHelper = new AgentDomSnapshotAndExtract(fakeActor, new AgentRefStore(fakeActor));
  const fetch = extra => domHelper.fetchPage({
    url, userContextId: 7, allowedOrigins: ["https://read.example"], expiresAt: Date.now() + 30000, cache: "force-cache", ...extra,
  });
  const denied = await fetch({ url: "https://denied.example" });
  Assert.equal(denied.outcome, "blocked");
  Assert.equal(denied.reason, "origin_not_allowed");
  Assert.equal(denied.url, "https://denied.example");
  const document = win.document;
  win.document = null;
  Assert.deepEqual(await fetch({}), { outcome: "lease_revoked" });
  win.document = document;
  Assert.deepEqual(await fetch({ userContextId: 8 }), { outcome: "lease_revoked" });
  const opaqueBlocked = await fetch({});
  Assert.equal(opaqueBlocked.outcome, "blocked");
  Assert.equal(opaqueBlocked.stage, "redirect");
  response = { url: "https://other.example", status: 200 };
  const otherBlocked = await fetch({});
  Assert.equal(otherBlocked.outcome, "blocked");
  Assert.equal(otherBlocked.url, "https://other.example");
  const payload = '{"ok":true}';
  response = {
    url, status: 200, ok: true, headers: [["content-type", "application/json"], ["Set-Cookie", "secret=value"]],
    get body() {
      return new ReadableStream({ start(controller) {
        controller.enqueue(new TextEncoder().encode(payload));
        controller.close();
      } });
    },
  };
  const short = await fetch({ max_bytes: 3 });
  Assert.equal(short.body, payload.slice(0, 3));
  Assert.ok(short.truncated);
  const json = await fetch({ max_bytes: payload.length, response_type: "json" });
  Assert.deepEqual(json.json, { ok: true });
  Assert.deepEqual(json.headers, { "content-type": "application/json" });
  Assert.ok(!json.truncated);
  Assert.equal((await fetch({ response_type: "headers_only" })).body, null);
});

add_task(async function batchHonorsFailureAndCapturesOnlyTheRequestedSnapshot() {
  const { BrandAgentNavigationAndWait } = ChromeUtils.importESModule(
    "resource:///modules/brandbrowser/agent/BrandAgentNavigationAndWait.sys.mjs"
  );
  const calls = [];
  const nav = new BrandAgentNavigationAndWait({ tabResolver: () => ({}) });
  nav.performInput = async (session, action, params) => {
    calls.push([action, params.tab_id]);
    return { outcome: action === "click" ? "stale_ref" : "done" };
  };
  nav.waitFor = async () => ({ outcome: "done" });
  nav.capturePageSnapshot = async (session, params) => ({ interactive: params.interactive_only });
  const request = {
    tab_id: "one",
    steps: [{ action: "click", ref: "@f0e1" }, { action: "fill", ref: "@f0e2", text: "" },
      { action: "wait_for", state: "complete" }],
  };
  const session = { status: "active" };
  const expired = await nav.inputBatch(session, {
    ...request, deadline_ms: Date.now() - 1, continue_on_error: true, snapshot_after: true,
  });
  Assert.deepEqual(expired, { outcome: "timeout", completed_steps: 0, total_steps: 3, results: [] });
  const stopped = await nav.inputBatch(session, request);
  Assert.deepEqual(stopped, { outcome: "stale_ref", completed_steps: 0, total_steps: 3, results: [{ outcome: "stale_ref" }] });
  const continued = await nav.inputBatch(session, {
    ...request, continue_on_error: true, snapshot_after: true, interactive_only: true,
  });
  Assert.equal(continued.completed_steps, 2);
  Assert.equal(continued.results.length, 3);
  Assert.deepEqual(continued.snapshot, { interactive: true });
  Assert.deepEqual(calls, [["click", "one"], ["click", "one"], ["fill", "one"]]);
});

add_task(async function batchDeadlineAfterStep() {
  const { BrandAgentNavigationAndWait } = ChromeUtils.importESModule(
    "resource:///modules/brandbrowser/agent/BrandAgentNavigationAndWait.sys.mjs"
  );
  const deadline = Date.now() + 1000;
  let now = deadline - 1;
  const nav = new BrandAgentNavigationAndWait({ tabResolver: () => ({}), now: () => now });
  nav.capturePageSnapshot = () => { throw new Error("Snapshot started after deadline"); };
  for (const [outcome, count, snapshot, expected] of [
    ["done", 1, false, "done"],
    ["done", 2, false, "timeout"],
    ["done", 1, true, "timeout"],
    ["stale_ref", 1, false, "stale_ref"],
    ["stale_ref", 2, true, "stale_ref"],
  ]) {
    now = deadline - 1;
    nav.performInput = () => {
      now = deadline;
      return { outcome };
    };
    const response = await nav.inputBatch({ status: "active" }, {
      steps: Array(count).fill({ action: "click", ref: "@f0e1" }), tab_id: "one",
      deadline_ms: deadline, continue_on_error: true, snapshot_after: snapshot,
    });
    Assert.deepEqual(response, {
      outcome: expected, results: [{ outcome }], total_steps: count,
      completed_steps: outcome === "done" ? 1 : 0,
    });
  }
});

add_task(function extractBoundsTextAndOnlyDisclosesCookieNames() {
  const { AgentRefStore } = ChromeUtils.importESModule(
    "resource:///modules/brandbrowser/actors/child/AgentRefStore.sys.mjs"
  );
  const { AgentDomSnapshotAndExtract } = ChromeUtils.importESModule(
    "resource:///modules/brandbrowser/actors/child/AgentDomSnapshotAndExtract.sys.mjs"
  );
  const document = {
    location: { href: "https://allowed.example" }, title: "Account",
    cookie: "session=secret=with=padding; pref=another-secret; session=duplicate; =nameless-secret",
    body: { nodeType: 1, localName: "body", childNodes: [{ nodeType: 3, data: "x".repeat(300) }] },
  };
  const actor = { win: { document }, get document() { return document; } };
  const refStore = new AgentRefStore(actor);
  const domHelper = new AgentDomSnapshotAndExtract(actor, refStore);
  const extract = params => domHelper.extractPage(params);
  const result = extract({ mode: "text", max_chars: 1 });
  Assert.deepEqual(result.cookie_names, ["session", "pref"]);
  Assert.ok(!JSON.stringify(result).includes("secret"));
  Assert.equal(result.text.length, 1);
  Assert.equal(result.truncated, true);
  Assert.equal(result.total_chars, 300);
  Assert.equal(result.next_offset, 1);
  Assert.deepEqual(extract({ scope_ref: "@f0e1" }), { outcome: "stale_ref" });
  document.body = null;
  Assert.deepEqual(extract({}), { outcome: "navigated" });
});

add_task(async function extractReadableContentAndRedactPasswords() {
  const { AgentRefStore } = ChromeUtils.importESModule(
    "resource:///modules/brandbrowser/actors/child/AgentRefStore.sys.mjs"
  );
  const { AgentDomSnapshotAndExtract } = ChromeUtils.importESModule(
    "resource:///modules/brandbrowser/actors/child/AgentDomSnapshotAndExtract.sys.mjs"
  );
  const { AgentInputSynthesizer } = ChromeUtils.importESModule(
    "resource:///modules/brandbrowser/actors/child/AgentInputSynthesizer.sys.mjs"
  );
  const browser = Services.appShell.createWindowlessBrowser(false);
  let elementProto;
  let originalGetBoundingClientRect;
  try {
    const doc = browser.document;
    elementProto = doc.defaultView.Element.prototype;
    originalGetBoundingClientRect = elementProto.getBoundingClientRect;
    // Supply geometry for the layoutless browser while preserving computed styles.
    elementProto.getBoundingClientRect = function() {
      return { x: 0, y: 0, left: 0, top: 0, right: 120, bottom: 20, width: 120, height: 20 };
    };
    doc.body.style.width = "640px";
    doc.body.innerHTML = `<h1>Account</h1>
      <a href="https://allowed.example/help">Read <br>more</a>
      <a href="https://hidden.example/" style="visibility: hidden">Hidden link</a>
      <input aria-label="Passphrase" type="password" name="passphrase">
      <table><caption>Orders</caption><tr><th>Item</th><th>Total</th></tr>
        <tr><td>Book</td><td>12</td></tr></table>`;
    doc.querySelector("input").value = "private-password-value";
    const actor = { win: doc.defaultView, document: doc, browsingContext: { id: 1 }, innerWindowId: 1, principalOrigin: "null" };
    const refStore = new AgentRefStore(actor);
    const domHelper = new AgentDomSnapshotAndExtract(actor, refStore);
    const inputHelper = new AgentInputSynthesizer(actor, refStore);
    const extract = mode => domHelper.extractPage({ mode });
    const all = extract("all");
    Assert.equal(all.outcome, "done");
    for (const mode of ["markdown", "text", "links", "forms", "tables"]) {
      Assert.deepEqual(extract(mode)[mode], all[mode], mode);
    }
    Assert.ok(all.markdown.includes("# Account"));
    Assert.ok(all.markdown.includes("[Read more](https://allowed.example/help)"));
    Assert.ok(!all.markdown.includes("hidden.example"));
    Assert.ok(all.markdown.includes("Item | Total"));
    Assert.ok(all.markdown.includes("Book | 12"));
    Assert.equal(all.links.length, 1);
    Assert.equal(all.links[0].href, "https://allowed.example/help");
    Assert.deepEqual(all.forms, [{
      ref: null, tag: "input", label: "Passphrase", type: "password", name: "passphrase",
      value: "", checked: false, options: [],
    }]);
    Assert.deepEqual(all.tables, [{ caption: "Orders", rows: [["Item", "Total"], ["Book", "12"]] }]);
    Assert.ok(!JSON.stringify(all).includes("private-password-value"));
    const { BrandAgentParent } = ChromeUtils.importESModule(
      "resource:///modules/brandbrowser/actors/BrandAgentParent.sys.mjs"
    );
    const field = doc.querySelector("input");
    refStore.resolveRef = () => ({ element: field });
    refStore.lookupRef = () => ({ element: field });
    inputHelper._focusEditable = () => ({ element: field, outcome: "ready" });
    inputHelper._nextFrame = () => {};
    const parent = {
      _snapshotGen: 0, _assertAgentContext() {},
      _collectTree: gen => domHelper.captureSnapshot({ snapshotGen: gen, scopeRef: "@f0e1" }),
    };
    for (const autocomplete of ["", "section-login current-password", "new-password"]) {
      field.type = autocomplete ? "text" : "password";
      field.setAttribute("autocomplete", autocomplete);
      const secret = field.value = "private-password-value";
      Assert.equal(domHelper.inspectRef({ ref: "@f0e1" }).value, "");
      for (const format of ["json", "compact"]) {
        const snapshot = await BrandAgentParent.prototype.captureSnapshot.call(parent, { format });
        Assert.ok(!JSON.stringify(snapshot).includes(secret));
        if (format === "json") {
          Assert.equal(snapshot.tree.value, "");
        } else {
          Assert.ok(snapshot.compact_tree.includes("Passphrase"));
          Assert.ok(!snapshot.compact_tree.includes("val="));
        }
      }
      for (const method of ["fill", "insertText"]) {
        for (const outcome of ["done", "value_mismatch", "input_failed"]) {
          field.value = secret;
          field.setSelectionRange(secret.length, secret.length);
          inputHelper._textInputProcessor = () => ({
            commitCompositionWith(text) {
              if (outcome === "input_failed") {
                throw new Error(secret);
              }
              if (outcome === "done") {
                field.value += text;
              }
            },
          });
          const reply = await inputHelper[method]({ ref: "@f0e1", text: "x", clear: false });
          Assert.equal(reply.outcome, outcome);
          Assert.equal(reply.value_after, "");
          Assert.ok(!JSON.stringify(reply).includes(secret));
        }
      }
    }

  } finally {
    if (elementProto) {
      elementProto.getBoundingClientRect = originalGetBoundingClientRect;
    }
    browser.close();
  }
});

add_task(async function pageReadsReportLostLeasesAndStaleScopes() {
  const { BrandAgentParent } = ChromeUtils.importESModule(
    "resource:///modules/brandbrowser/actors/BrandAgentParent.sys.mjs"
  );
  const parent = BrandAgentParent.prototype;
  const revoked = { _assertAgentContext() { throw new Error("Lease ended"); } };
  Assert.deepEqual(await parent.extractPage.call(revoked, {}, {}), { outcome: "lease_revoked" });
  Assert.deepEqual(await parent.fetchPage.call(revoked, {}, {}), { outcome: "lease_revoked" });
  Assert.deepEqual(await parent.cancelFetch.call(revoked, {}), { outcome: "lease_revoked" });
  const navigated = {
    _assertAgentContext() {},
    _frameForRef: () => ({
      actor: {}, innerWindowId: 1, browsingContext: { currentWindowGlobal: { innerWindowId: 2 } },
    }),
  };
  Assert.deepEqual(await parent.extractPage.call(navigated, { scope_ref: "@f0e1" }, {}), { outcome: "stale_ref" });
});

add_task(async function compactSnapshotUsesSameGenerationAndRefBindings() {
  const { BrandAgentParent } = ChromeUtils.importESModule(
    "resource:///modules/brandbrowser/actors/BrandAgentParent.sys.mjs"
  );
  const actor = {
    _snapshotGen: 0,
    _assertAgentContext() {},
    async _collectTree(gen, frames, interactive, budget) {
      Assert.equal(budget, 37);
      return { title: "Form", url: "https://form.example", tree: {
        role: "document", children: [{ role: "textbox", name: "Display Name", ref: "@e1", value: "Ada" }],
      } };
    },
  };
  const snapshot = params => BrandAgentParent.prototype.captureSnapshot.call(actor, { ...params, max_nodes: 37 });
  const first = await snapshot({ format: "compact", pending_dialogs: [1] });
  Assert.equal(first.refs_count, 1);
  Assert.equal(first.compact_tree, '[document]\n  @e1 [textbox] "Display Name" val="Ada"');
  Assert.deepEqual(first.pending_dialogs, [1]);
  Assert.ok(!("tree" in first));
  Assert.ok(!("snapshotGen" in first));
  const diff = await snapshot({ format: "compact", diff_from_gen: first.snapshot_gen, pending_dialogs: [1] });
  Assert.ok(diff.unchanged);
  Assert.equal(diff.refs_count, 1);
  Assert.ok(!("compact_tree" in diff));
  Assert.ok(!("tree" in diff));
  Assert.less(JSON.stringify(diff).length, 200);
});

add_task(function fastBrowsingPolicyOnlyBlocksMediaInTheMarkedBrowser() {
  const { agentContentLoadDecision } = ChromeUtils.importESModule(
    "resource:///modules/brandbrowser/actors/BrandAgentChild.sys.mjs"
  );
  const cp = Ci.nsIContentPolicy;
  const uri = Services.io.newURI("https://allowed.example/resource");
  const lease = {
    blockMediaBrowsers: new Set([10]), origins: ["https://allowed.example"], expiresAt: Date.now() + 30000,
  };
  const sharedData = new Map([["BrandBrowser:AgentPolicies", new Map([[7, lease]])]]);
  const load = (type, browserId, owner = 7) => agentContentLoadDecision(uri, {
    browsingContext: { top: { agentJobOwnerId: owner, browserId } }, externalContentPolicyType: type,
  }, sharedData);
  for (const type of [cp.TYPE_IMAGE, cp.TYPE_IMAGESET, cp.TYPE_FONT, cp.TYPE_MEDIA]) {
    Assert.equal(load(type, 10), cp.REJECT_REQUEST);
    Assert.equal(load(type, 20), cp.ACCEPT);
    Assert.equal(load(type, 10, 0), cp.ACCEPT);
  }
  for (const type of [cp.TYPE_DOCUMENT, cp.TYPE_SUBDOCUMENT, cp.TYPE_STYLESHEET, cp.TYPE_SCRIPT, cp.TYPE_XMLHTTPREQUEST]) {
    Assert.equal(load(type, 10), cp.ACCEPT);
  }
});
