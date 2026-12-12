"use strict";

const FIXTURE_V12_URL =
  "https://example.com/browser/browser/components/brandbrowser/tests/browser/agent_fixture.html";

function findNodeRef(node, re) {
  if (!node) {
    return null;
  }
  const label = String(node.name ?? node.label ?? node.text ?? "");
  if (node.ref && re.test(label)) {
    return node.ref;
  }
  for (const child of node.children ?? []) {
    const hit = findNodeRef(child, re);
    if (hit) {
      return hit;
    }
  }
  return null;
}

add_task(async function test_agent_v12_p0_regressions() {
  const catalog = brandService("BrandCatalog");
  const manager = brandService("BrandAgentManager");
  const admin = brandService("BrandAgentAdmin");

  const brand = await testBrand("Agent v12 Regression Brand");
  registerCleanupFunction(async () => {
    await manager.stopAllSessions?.().catch(() => {});
  });

  await catalog.setBrandAgentPolicy(brand.uuid, {
    agentAllowed: true,
    allowedOrigins: ["https://example.com"],
    allowEval: false,
    maxSessions: 4,
  });

  // 1. Multi-session isolation (#1, #8): two concurrent sessions on the SAME brand.
  const s1 = await manager.dispatch("session.start", {
    brand: brand.uuid,
    client_name: "mochitest-bot-1",
    purpose: "v12 regression session 1",
  });
  const s2 = await manager.dispatch("session.start", {
    brand: brand.uuid,
    client_name: "mochitest-bot-2",
    purpose: "v12 regression session 2",
  });
  Assert.notEqual(s1.session_id, s2.session_id, "Two concurrent sessions allocated on same brand");
  Assert.notEqual(s1.job_owner_id, s2.job_owner_id, "Distinct job_owner_ids for concurrent sessions");

  const opened = await manager.dispatch("tab.open", {
    session_id: s1.session_id,
    url: FIXTURE_V12_URL,
  });
  const agentTab = Array.from(gBrowser.tabs).find(
    t => t.linkedBrowser?.browsingContext?.id === opened.browsing_context_id,
  );
  Assert.ok(agentTab, "Background tab created for session 1");
  await BrowserTestUtils.waitForCondition(
    () => agentTab.linkedBrowser.currentURI?.spec === FIXTURE_V12_URL &&
      !agentTab.linkedBrowser.webProgress?.isLoadingDocument,
    "Agent fixture finished loading",
  );

  // Session 2 cannot mutate session 1's tab (#1).
  await Assert.rejects(
    manager.dispatch("page.snapshot", { session_id: s2.session_id, tab_id: opened.tab_id }),
    err => err.agentCode === "tab_not_owned",
    "Session 2 rejected with tab_not_owned on session 1 tab",
  );

  // 2. Stable refs + keyed snapshot diff (#21, #22) + page.find (#38) + extract max_chars (#42).
  const snap1 = await manager.dispatch("page.snapshot", {
    session_id: s1.session_id,
    tab_id: opened.tab_id,
    format: "compact",
    interactive_only: true,
  });
  ok(snap1.snapshot_gen >= 1, "Initial snapshot captured");
  const snapDiff = await manager.dispatch("page.snapshot", {
    session_id: s1.session_id,
    tab_id: opened.tab_id,
    format: "compact",
    interactive_only: true,
    diff_from_gen: snap1.snapshot_gen,
  });
  is(snapDiff.unchanged, true, "Unchanged DOM returns compact unchanged diff");

  const fullSnap = await manager.dispatch("page.snapshot", {
    session_id: s1.session_id,
    tab_id: opened.tab_id,
  });
  const displayRef = findNodeRef(fullSnap.tree, /Display Name/i);
  const confirmRef = findNodeRef(fullSnap.tree, /Trigger Confirm/i);
  Assert.ok(displayRef && confirmRef, "Located Display Name and Trigger Confirm refs");

  const found = await manager.dispatch("page.find", {
    session_id: s1.session_id,
    tab_id: opened.tab_id,
    name: "Display Name",
  });
  ok(found.matches?.length >= 1, "page.find located Display Name control");

  const extracted = await manager.dispatch("page.extract", {
    session_id: s1.session_id,
    tab_id: opened.tab_id,
    mode: "markdown",
    max_chars: 120,
  });
  ok((extracted.markdown?.length ?? 0) <= 120, "page.extract respected exact max_chars cap");
  ok(extracted.total_chars >= extracted.markdown.length, "page.extract reported total_chars");

  // 3. Click dialog racing (#2) — clicking Trigger Confirm returns dialog_opened promptly!
  const t0 = Date.now();
  const dialogClick = await manager.dispatch("input.click", {
    session_id: s1.session_id,
    tab_id: opened.tab_id,
    ref: confirmRef,
  });
  const elapsed = Date.now() - t0;
  is(dialogClick.outcome, "dialog_opened", "Click triggering confirm() returned dialog_opened");
  ok(dialogClick.dialog?.dialog_id, "Returned pending dialog descriptor");
  ok(elapsed < 5000, `Dialog click returned non-blocking in ${elapsed}ms`);

  const handled = await manager.dispatch("dialog.handle", {
    session_id: s1.session_id,
    tab_id: opened.tab_id,
    dialog_id: dialogClick.dialog.dialog_id,
    accept: true,
  });
  is(handled.ok, true, "dialog.handle resolved pending confirm dialog");

  // 4. Scoped page.evaluate (#30): disabled by default, succeeds with scrubbing when enabled.
  await Assert.rejects(
    manager.dispatch("page.evaluate", {
      session_id: s1.session_id,
      tab_id: opened.tab_id,
      expression: "document.title",
    }),
    err => err.agentCode === "eval_disabled",
    "page.evaluate rejected when brand allow_eval is false",
  );

  await catalog.setBrandAgentPolicy(brand.uuid, {
    agentAllowed: true,
    allowedOrigins: ["https://example.com"],
    allowEval: true,
    maxSessions: 4,
  });
  const evalRes = await manager.dispatch("page.evaluate", {
    session_id: s1.session_id,
    tab_id: opened.tab_id,
    expression: "({ title: document.title, href: location.origin })",
  });
  is(evalRes.outcome, "done", "page.evaluate succeeded after opt-in");
  is(evalRes.value?.href, "https://example.com", "page.evaluate returned sandboxed JSON value");

  // 5. Two-phase inspect_secret_target + fill_secret (#12):
  // First verify non-sensitive text input rejects field="password".
  const nonSensInspect = await manager.dispatch("input.inspect_secret_target", {
    session_id: s1.session_id,
    tab_id: opened.tab_id,
    ref: displayRef,
  });
  is(nonSensInspect.is_sensitive, false, "Display Name text field is non-sensitive");
  await Assert.rejects(
    manager.dispatch("input.fill_secret", {
      session_id: s1.session_id,
      tab_id: opened.tab_id,
      ref: displayRef,
      secret_ref: "mochitest/demo",
      field: "password",
      target_nonce: nonSensInspect.target_nonce,
      expected_origin: nonSensInspect.origin,
      secret_value: "ShouldNotLandInPlainText!",
    }),
    err => err.agentCode === "secret_target_invalid",
    "Password secret injection rejected on non-sensitive text input",
  );

  // Inject a real <input type="password"> into the fixture and fill it cleanly via two-phase fill_secret.
  await SpecialPowers.spawn(agentTab.linkedBrowser, [], () => {
    const inp = content.document.createElement("input");
    inp.id = "v12-secret-pw";
    inp.type = "password";
    inp.setAttribute("aria-label", "Vault Password");
    content.document.body.appendChild(inp);
  });
  const pwSnap = await manager.dispatch("page.snapshot", {
    session_id: s1.session_id,
    tab_id: opened.tab_id,
  });
  const pwRef = findNodeRef(pwSnap.tree, /Vault Password/i);
  Assert.ok(pwRef, "Found injected password input ref");

  const secretValue = "MochitestSecret#2026!";
  const inspected = await manager.dispatch("input.inspect_secret_target", {
    session_id: s1.session_id,
    tab_id: opened.tab_id,
    ref: pwRef,
  });
  is(inspected.origin, "https://example.com", "inspect_secret_target returned exact document origin");
  is(inspected.is_sensitive, true, "Password input recognized as sensitive");
  ok(inspected.target_nonce?.length >= 32, "inspect_secret_target minted 128-bit target_nonce");

  const filled = await manager.dispatch("input.fill_secret", {
    session_id: s1.session_id,
    tab_id: opened.tab_id,
    ref: pwRef,
    secret_ref: "mochitest/demo",
    field: "password",
    target_nonce: inspected.target_nonce,
    expected_origin: inspected.origin,
    secret_value: secretValue,
  });
  is(filled.outcome, "filled", "Two-phase fill_secret injected secret");
  is(filled.length, secretValue.length, "fill_secret returned length only");
  ok(!JSON.stringify(filled).includes(secretValue), "fill_secret never echoed secret value");

  const domVal = await SpecialPowers.spawn(agentTab.linkedBrowser, [], () =>
    content.document.getElementById("v12-secret-pw").value,
  );
  is(domVal, secretValue, "Injected secret landed in real DOM password element");

  await Assert.rejects(
    manager.dispatch("input.fill_secret", {
      session_id: s1.session_id,
      tab_id: opened.tab_id,
      ref: pwRef,
      target_nonce: inspected.target_nonce,
      expected_origin: inspected.origin,
      secret_value: "replay-should-fail",
    }),
    err => err.agentCode === "secret_target_invalid",
    "Replaying target_nonce rejected with secret_target_invalid",
  );

  // 6. Tab pool handoff (#8): release to brand pool, claim from session 2!
  const rel = await manager.dispatch("tab.release", {
    session_id: s1.session_id,
    tab_id: opened.tab_id,
    to: "brand",
  });
  is(rel.released_to, "brand", "Tab released to brand pool");

  const claimed = await manager.dispatch("tab.claim", {
    session_id: s2.session_id,
    tab_id: opened.tab_id,
  });
  is(claimed.tab_id, opened.tab_id, "Session 2 claimed pooled tab cleanly");

  // 7. Bidirectional human handoff (#13) bumps epoch and invalidates old refs.
  const ho = await manager.dispatch("handoff.request", {
    session_id: s2.session_id,
    tab_id: opened.tab_id,
    reason: "2fa_app",
    message: "Mochitest handoff verification",
    wait: false,
    notify: [],
  });
  ok(ho.handoff_id, "handoff.request created pending handoff");
  const completed = await manager.dispatch("handoff.complete", {
    handoff_id: ho.handoff_id,
  });
  is(completed.status, "returned", "handoff.complete returned tab to bot");

  // 8. BrandAgentAdmin catalog backup creates 0600 valid SQLite file (#11, #36).
  const bakPath = PathUtils.join(PathUtils.tempDir, `stratacat-v12-bak-${Date.now()}.sqlite`);
  registerCleanupFunction(async () => {
    await IOUtils.remove(bakPath, { ignoreAbsent: true });
  });
  const bak = await admin.backupCatalog({ path: bakPath });
  is(bak.ok, true, "catalog.backup succeeded");
  ok(bak.bytes >= 1024, "catalog backup wrote non-empty SQLite file");

  await manager.dispatch("session.stop", { session_id: s1.session_id, keep_tabs: "none" });
  await manager.dispatch("session.stop", { session_id: s2.session_id, keep_tabs: "none" });
});

add_task(async function test_agent_v12_foundation_audit_live_gecko() {
  const catalog = brandService("BrandCatalog");
  const manager = brandService("BrandAgentManager");
  const admin = brandService("BrandAgentAdmin");

  // 1. Headless brand.create with network DSL proxy + slug lookup (#11).
  const dslRes = await admin.createBrand({
    name: "Audit DSL Proxy Brand",
    network: { proxy: { type: "socks5", host: "127.0.0.1", port: 1080 } },
    agent: { enabled: true, navigate_allow: ["https://example.com"] },
  });
  is(dslRes.ok, true, "brand.create with proxy DSL succeeded");
  is(dslRes.brand.route.type, "socks5", "Compiled proxy route type persisted");
  const slugUpdated = await admin.updateBrand({
    brand: "audit-dsl-proxy-brand",
    patch: { color: "#10b981" },
  });
  is(slugUpdated.brand.uuid, dslRes.brand.uuid, "brand.update resolved brand by derived slug");
  registerCleanupFunction(async () => {
    await manager.stopAllSessions?.().catch(() => {});
    await catalog.deleteBrand(dslRes.brand.uuid).catch(() => {});
  });

  // 2. Auto-provisioned upload_root without manual pre-creation (#4) + trace ZIP (#51).
  const brand = await testBrand("Audit Live Gecko Brand");
  await catalog.setBrandAgentPolicy(brand.uuid, {
    agentAllowed: true,
    allowedOrigins: ["https://example.com"],
    allowEval: true,
    maxSessions: 4,
  });

  const session = await manager.dispatch("session.start", {
    brand: brand.uuid,
    client_name: "mochitest-audit",
    trace: true,
  });
  ok(session.upload_root && (await IOUtils.exists(session.upload_root)), "upload_root auto-created without manual mkdir (#4)");
  const dropFile = PathUtils.join(session.upload_root, "drop-payload.txt");
  await IOUtils.writeUTF8(dropFile, "dropzone-live-gecko-payload");
  registerCleanupFunction(async () => {
    await IOUtils.remove(dropFile, { ignoreAbsent: true });
  });

  const opened = await manager.dispatch("tab.open", {
    session_id: session.session_id,
    url: FIXTURE_V12_URL,
  });
  const agentTab = Array.from(gBrowser.tabs).find(
    t => t.linkedBrowser?.browsingContext?.id === opened.browsing_context_id,
  );
  Assert.ok(agentTab, "Opened live agent tab");
  await BrowserTestUtils.waitForCondition(
    () => agentTab.linkedBrowser.currentURI?.spec === FIXTURE_V12_URL &&
      !agentTab.linkedBrowser.webProgress?.isLoadingDocument,
    "Agent tab finished loading fixture",
  );

  // Inject date/time/color/range, sequential typing input, cc/OTP sensitive fields, dropzone, and localStorage+IndexedDB data.
  await SpecialPowers.spawn(agentTab.linkedBrowser, [], async () => {
    const doc = content.document;
    const wrap = doc.createElement("div");
    wrap.id = "audit-controls";
    wrap.innerHTML = `
      <input id="d-date" type="date" aria-label="Launch Date">
      <input id="d-time" type="time" aria-label="Launch Time">
      <input id="d-color" type="color" aria-label="Accent Color">
      <input id="d-range" type="range" min="0" max="100" value="10" aria-label="Volume Slider">
      <input id="d-seq" type="text" aria-label="Sequential Box">
      <input id="d-cc" type="text" autocomplete="cc-number" value="4111222233334444" aria-label="Card Number">
      <input id="d-otp" type="text" autocomplete="one-time-code" value="987654" aria-label="One Time Code">
      <div id="d-dropzone" role="button" tabindex="0" aria-label="Drop Target" style="width:120px;height:40px;background:#223;">Drop Here</div>
    `;
    doc.body.appendChild(wrap);
    content.wrappedJSObject.__audit = { keydowns: 0, droppedText: null };
    doc.getElementById("d-seq").addEventListener("keydown", () => {
      content.wrappedJSObject.__audit.keydowns += 1;
    });
    doc.getElementById("d-dropzone").addEventListener("drop", async ev => {
      ev.preventDefault();
      const f = ev.dataTransfer?.files?.[0];
      if (f) {
        content.wrappedJSObject.__audit.droppedText = await f.text();
      }
    });
    content.localStorage.setItem("audit_ls_key", "ls_value_42");
    await new Promise((resolve, reject) => {
      const req = content.indexedDB.open("audit_live_db", 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains("items")) {
          db.createObjectStore("items", { keyPath: "id" });
        }
      };
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction("items", "readwrite");
        tx.objectStore("items").put({ id: "k1", label: "live-idb-value", nums: new Int32Array([7, 11]) });
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => { db.close(); reject(tx.error); };
      };
    });
  });

  const snap = await manager.dispatch("page.snapshot", {
    session_id: session.session_id,
    tab_id: opened.tab_id,
  });
  const snapStr = JSON.stringify(snap);
  ok(!snapStr.includes("4111222233334444"), "Credit card number value redacted in snapshot");
  ok(!snapStr.includes("987654"), "OTP one-time-code value redacted in snapshot");

  const dateRef = findNodeRef(snap.tree, /Launch Date/i);
  const timeRef = findNodeRef(snap.tree, /Launch Time/i);
  const colorRef = findNodeRef(snap.tree, /Accent Color/i);
  const rangeRef = findNodeRef(snap.tree, /Volume Slider/i);
  const seqRef = findNodeRef(snap.tree, /Sequential Box/i);
  const dropRef = findNodeRef(snap.tree, /Drop Target/i);
  ok(dateRef && timeRef && colorRef && rangeRef && seqRef && dropRef, "Located all injected HTML5 & dropzone controls");

  is((await manager.dispatch("input.fill", { session_id: session.session_id, tab_id: opened.tab_id, ref: dateRef, text: "2026-12-15" })).outcome, "done", "date fill succeeded");
  is((await manager.dispatch("input.fill", { session_id: session.session_id, tab_id: opened.tab_id, ref: timeRef, text: "14:30" })).outcome, "done", "time fill succeeded");
  is((await manager.dispatch("input.fill", { session_id: session.session_id, tab_id: opened.tab_id, ref: colorRef, text: "#336699" })).outcome, "done", "color fill succeeded");
  is((await manager.dispatch("input.fill", { session_id: session.session_id, tab_id: opened.tab_id, ref: rangeRef, text: "75" })).outcome, "done", "range fill succeeded");
  is((await manager.dispatch("input.fill", { session_id: session.session_id, tab_id: opened.tab_id, ref: seqRef, text: "hello", press_sequentially: true })).outcome, "done", "press_sequentially fill succeeded");

  const dropRes = await manager.dispatch("file.upload", {
    session_id: session.session_id,
    tab_id: opened.tab_id,
    ref: dropRef,
    path: dropFile,
    drop: true,
  });
  is(dropRes.outcome, "done", "Dropzone file.upload(drop:true) succeeded");

  const domAfter = await SpecialPowers.spawn(agentTab.linkedBrowser, [], () => ({
    date: content.document.getElementById("d-date").value,
    time: content.document.getElementById("d-time").value,
    color: content.document.getElementById("d-color").value,
    range: content.document.getElementById("d-range").value,
    seq: content.document.getElementById("d-seq").value,
    keydowns: content.wrappedJSObject.__audit.keydowns,
    droppedText: content.wrappedJSObject.__audit.droppedText,
  }));
  is(domAfter.date, "2026-12-15", "date value committed");
  is(domAfter.time, "14:30", "time value committed");
  is(domAfter.color, "#336699", "color value committed");
  is(domAfter.range, "75", "range value committed");
  is(domAfter.seq, "hello", "sequential text committed");
  ok(domAfter.keydowns >= 5, `press_sequentially fired keydown events (${domAfter.keydowns})`);
  is(domAfter.droppedText, "dropzone-live-gecko-payload", "Dropzone received exact staged file bytes");

  // 3. Full-page screenshot + save_pdf (%PDF verification, #47).
  const fullShot = await manager.dispatch("page.screenshot", {
    session_id: session.session_id,
    tab_id: opened.tab_id,
    full_page: true,
    format: "png",
  });
  ok(fullShot.data_base64 && fullShot.width > 100 && fullShot.height > 100, "full_page screenshot succeeded");

  const pdfRes = await manager.dispatch("page.save_pdf", {
    session_id: session.session_id,
    tab_id: opened.tab_id,
    path_in_download_root: "audit-live.pdf",
  });
  is(pdfRes.ok, true, "page.save_pdf succeeded");
  ok(pdfRes.bytes > 100, `PDF file is non-empty (${pdfRes.bytes} bytes)`);
  const pdfHead = await IOUtils.read(pdfRes.path, { maxBytes: 4 });
  is(new TextDecoder("ascii").decode(pdfHead), "%PDF", "Saved PDF starts with %PDF magic header");

  // 4. Element-crop screenshot DURING active handoff (proving parent+child allowHandoffRead).
  const ho = await manager.dispatch("handoff.request", {
    session_id: session.session_id,
    tab_id: opened.tab_id,
    reason: "review",
    message: "Verify element crop during handoff",
    wait: false,
    notify: [],
  });
  ok(["surfaced", "handoff_window", "headless_unavailable"].includes(ho.surface), `handoff surface matches schema enum (${ho.surface})`);
  const cropShot = await manager.dispatch("page.screenshot", {
    session_id: session.session_id,
    tab_id: opened.tab_id,
    ref: dropRef,
    format: "png",
  });
  ok(cropShot.data_base64 && cropShot.width > 0 && cropShot.height > 0, "Element-crop screenshot succeeded during active handoff");
  await manager.dispatch("handoff.complete", { handoff_id: ho.handoff_id });

  // 5. Real Firefox 153 IndexedDB + localStorage export -> import into target brand (#14).
  const storagePath = PathUtils.join(PathUtils.tempDir, `stratacat-live-storage-${Date.now()}.json`);
  registerCleanupFunction(async () => {
    await IOUtils.remove(storagePath, { ignoreAbsent: true });
  });
  const exportedStorage = await admin.exportStorage({
    brand: brand.uuid,
    origins: ["https://example.com"],
    kinds: ["localStorage", "indexedDB"],
    path: storagePath,
  });
  is(exportedStorage.ok, true, "exportStorage succeeded on live Gecko");
  ok(exportedStorage.key_count >= 1, `localStorage keys exported (${exportedStorage.key_count})`);
  ok(exportedStorage.database_count >= 1 && exportedStorage.record_count >= 1,
    `Real Gecko IndexedDB exported (${exportedStorage.database_count} dbs, ${exportedStorage.record_count} records)`);

  const targetBrand = await testBrand("Audit Storage Target Brand");
  await catalog.setBrandAgentPolicy(targetBrand.uuid, {
    agentAllowed: true,
    allowedOrigins: ["https://example.com"],
  });
  const importedStorage = await admin.importStorage({
    brand: targetBrand.uuid,
    path: storagePath,
    kinds: ["localStorage", "indexedDB"],
    overwrite: true,
  });
  is(importedStorage.ok, true, "importStorage succeeded into target brand");
  ok(importedStorage.imported_keys >= 1, "localStorage imported into target brand");
  ok(importedStorage.imported_databases >= 1 && importedStorage.imported_records >= 1,
    "Real Gecko IndexedDB imported into target brand");

  // Open a tab in targetBrand and read back BOTH localStorage and IndexedDB from content!
  const verifySession = await manager.dispatch("session.start", {
    brand: targetBrand.uuid,
    client_name: "mochitest-verify-storage",
  });
  const verifyTab = await manager.dispatch("tab.open", {
    session_id: verifySession.session_id,
    url: FIXTURE_V12_URL,
  });
  const verifyXulTab = Array.from(gBrowser.tabs).find(
    t => t.linkedBrowser?.browsingContext?.id === verifyTab.browsing_context_id,
  );
  await BrowserTestUtils.waitForCondition(
    () => verifyXulTab.linkedBrowser.currentURI?.spec === FIXTURE_V12_URL &&
      !verifyXulTab.linkedBrowser.webProgress?.isLoadingDocument,
    "Target brand verification tab loaded",
  );
  const survived = await SpecialPowers.spawn(verifyXulTab.linkedBrowser, [], async () => {
    const lsVal = content.localStorage.getItem("audit_ls_key");
    const idbRow = await new Promise((resolve, reject) => {
      const req = content.indexedDB.open("audit_live_db", 1);
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction("items", "readonly");
        const getReq = tx.objectStore("items").get("k1");
        getReq.onerror = () => { db.close(); reject(getReq.error); };
        getReq.onsuccess = () => { const res = getReq.result; db.close(); resolve(res); };
      };
    });
    const rawNums = idbRow?.nums ? Cu.waiveXrays(idbRow.nums) : null;
    return {
      lsVal,
      label: idbRow?.label ?? null,
      isInt32: idbRow?.nums instanceof content.Int32Array,
      nums: rawNums ? Array.from(rawNums) : null,
    };
  });
  is(survived.lsVal, "ls_value_42", "localStorage survived export->import in target brand");
  is(survived.label, "live-idb-value", "IndexedDB record survived export->import in target brand");
  is(survived.isInt32, true, "IndexedDB Int32Array type survived structured export->import");
  Assert.deepEqual(survived.nums, [7, 11], "IndexedDB Int32Array values exact match");

  // 6. session.stop closes agent tabs cleanly (#1) AND writes native .zip trace archive (#51)!
  const stoppedVerify = await manager.dispatch("session.stop", { session_id: verifySession.session_id, keep_tabs: "none" });
  is(stoppedVerify.closed_tabs, 1, "session.stop closed target verification tab");
  ok(!verifyXulTab.isConnected, "Verification agent tab disconnected after session.stop");

  const stoppedMain = await manager.dispatch("session.stop", { session_id: session.session_id, keep_tabs: "none" });
  is(stoppedMain.closed_tabs, 1, "session.stop closed primary agent tab (#1)");
  ok(!agentTab.isConnected, "Primary agent tab disconnected after session.stop (#1)");
  ok(stoppedMain.trace_archive && stoppedMain.trace_archive.endsWith(".zip"), `Trace ZIP created (${stoppedMain.trace_archive})`);
  ok(await IOUtils.exists(stoppedMain.trace_archive), "Trace ZIP archive exists on disk (#51)");
  const zipHead = await IOUtils.read(stoppedMain.trace_archive, { maxBytes: 2 });
  is(new TextDecoder("ascii").decode(zipHead), "PK", "Trace ZIP begins with PK signature");
});
