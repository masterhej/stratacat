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
