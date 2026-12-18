import assert from "node:assert/strict";
import test from "node:test";
import { CATALOG_DDL } from "../../overlay/browser/components/brandbrowser/core/BrandSchema.mjs";

import {
  AGENT_CAPABILITIES, CONTROL_LANE_METHODS, ERROR_CATALOG, METHOD_META,
  OBSERVER_LANE_METHODS, NdjsonFramer, RPC_METHODS,
  computeAgentSocketLayout, formatFrameRef, isOriginAllowed, isRedirectAllowed,
  lookupErrorMeta, makeRpcErrorResponse, makeRpcResult, normalizeAllowedOrigins,
  parseFrameRef, validateRpcParams, validateRpcRequest,
} from "../../overlay/browser/components/brandbrowser/core/BrandAgentProtocol.mjs";

test("navigation compares complete origins including scheme and effective port", () => {
  const policy = ["HTTPS://example.org:443/"];
  assert.ok(isOriginAllowed("https://example.org/a?q=1", policy));
  assert.ok(isOriginAllowed("about:blank", []));
  for (const url of [
    "http://example.org", "https://example.org:444", "https://example.org.invalid",
    "https://example.org@elsewhere.invalid", "https://child.example.org",
  ]) {
    assert.equal(isOriginAllowed(url, policy), false, url);
  }
  assert.equal(isOriginAllowed("https://example.org", []), false);
  assert.ok(isOriginAllowed("https://example.org:8443", ["*"]));
  for (const url of [
    "javascript:void(0)", "file:///tmp/foo", "chrome://browser/content/",
    "resource:///modules/", "about:config", "about:blanket", "data:text/html,test",
    "blob:https://example.org/uuid", "tel:123", "ftp://example.org", "garbage",
  ]) {
    assert.equal(isOriginAllowed(url, ["*"]), false, url);
  }
});

test("policy normalization never promotes an invalid rule to wildcard", () => {
  assert.deepEqual(normalizeAllowedOrigins([
    " https://a.example:443 ", "https://A.example/", "http://b.example:8080",
    "https://*", "https://*.example", "a.example", "https://a.example/upload",
    "https://user@a.example", null, "", "https://a.example?query",
  ]), ["https://a.example", "http://b.example:8080"]);
  assert.deepEqual(normalizeAllowedOrigins("*"), []);
});

test("both ends of a redirect require permission", () => {
  const policy = ["https://one.example", "https://two.example"];
  assert.ok(isRedirectAllowed("https://one.example", "https://two.example/page", policy));
  assert.equal(isRedirectAllowed("https://one.example", "https://blocked.example", policy), false);
  assert.equal(isRedirectAllowed("https://blocked.example", "https://one.example", policy), false);
  assert.equal(isRedirectAllowed("https://one.example", "file:///tmp", ["*"]), false);
});

test("socket layout reserves 28 bytes and measures the full encoded pathname", () => {
  const layout = runtimeDir => computeAgentSocketLayout({
    runtimeDir, uid: 1234, pid: 4294967295, profileHash: "abcd1234ffffffff",
  });
  const boundary = "/" + "é".repeat(35) + "a";
  const exact = layout(boundary);
  assert.equal(exact.directory, boundary + "/bb");
  assert.equal(Buffer.byteLength(exact.directory) + 28, 103);
  assert.equal(exact.socketPath, boundary + "/bb/abcd1234-4294967295.sock");
  assert.equal(exact.discoveryName, "abcd1234-4294967295.json");
  for (const path of [boundary + "a", "/" + "界".repeat(32), "", "relative", null, 42, {}]) {
    const result = layout(path);
    assert.equal(result.directory, "/tmp/bb-1234");
    assert.ok(result.usedFallback);
    assert.ok(Buffer.byteLength(result.socketPath) <= 103);
  }
});

test("NDJSON frames survive every split including UTF-8 and CRLF boundaries", () => {
  const frames = [{ id: 0, text: "雪🌱" }, false, null, [1]];
  const bytes = new TextEncoder().encode("\n" + frames.map(JSON.stringify).join("\r\n") + "\r\n");
  for (let i = 0; i <= bytes.length; i++) {
    const parser = new NdjsonFramer();
    assert.deepEqual([...parser.push(bytes.subarray(0, i)), ...parser.push(bytes.subarray(i))], frames);
    assert.equal(parser.pendingBytes, 0);
  }
});

test("NDJSON enforces a byte limit per frame independently of chunking", () => {
  const parser = new NdjsonFramer({ maxLineBytes: 5 });
  assert.deepEqual(parser.push('"雪"\r'), []);
  assert.deepEqual(parser.push("\n" + "true\n".repeat(5000)), ["雪", ...Array(5000).fill(true)]);
  for (const chunk of ['"🌱"\n', '"🌱"', " ".repeat(10000)]) {
    assert.throws(() => parser.push(chunk), { code: "NDJSON_LINE_TOO_LONG" });
    assert.equal(parser.pendingBytes, 0);
  }
  parser.push("123");
  assert.throws(() => parser.end({ allowPartial: false }), { code: "NDJSON_TRUNCATED_FRAME" });
  assert.deepEqual(parser.push("null\n"), [null]);
  assert.throws(() => parser.push(Uint8Array.of(255, 10)), { code: "NDJSON_INVALID_UTF8" });
  assert.throws(() => parser.push("!\n"), { code: "NDJSON_INVALID_JSON" });
  assert.throws(() => new NdjsonFramer({ maxLineBytes: 0 }), RangeError);
});

test("refs are qualified by frame and use safe integer indexes", () => {
  assert.deepEqual(parseFrameRef("@f0e12"), { frameIndex: 0, elementIndex: 12 });
  assert.equal(formatFrameRef(24, 8192), "@f24e8192");
  for (const ref of ["e1", "@f1e", "@f-1e2", "@f1e2x", "@f0e9007199254740992", null]) {
    assert.equal(parseFrameRef(ref), null);
  }
});

test("RPC helpers preserve IDs and distinguish notifications from invalid frames", () => {
  const frame = { jsonrpc: "2.0", method: "brands.list" };
  assert.equal(validateRpcRequest(frame).value.notification, true);
  for (const id of [null, 0, "client-7"]) {
    assert.deepEqual(validateRpcRequest({ ...frame, id }).value, { ...frame, id, params: {}, notification: false });
    assert.deepEqual(makeRpcResult(id, false), { jsonrpc: "2.0", id, result: false });
    assert.equal(makeRpcErrorResponse(id, -32602, "invalid parameters").error.code, -32602);
  }
  for (const invalid of [[], null, { ...frame, id: {} }, { ...frame, params: [] }, { ...frame, jsonrpc: "1.0" }]) {
    assert.equal(validateRpcRequest(invalid).ok, false);
  }
  assert.deepEqual(AGENT_CAPABILITIES, RPC_METHODS.filter(method => method !== "auth"));
  assert.ok(CONTROL_LANE_METHODS.includes("dialog.handle"));
  assert.ok(CONTROL_LANE_METHODS.includes("session.status"));
  assert.ok(CONTROL_LANE_METHODS.includes("session.stop"));
  assert.ok(CONTROL_LANE_METHODS.includes("session.heartbeat"));
  assert.ok(OBSERVER_LANE_METHODS.includes("page.wait_for"));
  assert.ok(OBSERVER_LANE_METHODS.includes("tab.list"));
  assert.equal(lookupErrorMeta("dialog_pending").cli_exit, 5);
  assert.equal(lookupErrorMeta("handoff_pending").cli_exit, 7);
  assert.equal(lookupErrorMeta("origin_not_allowed").cli_exit, 4);
  assert.ok(Object.keys(ERROR_CATALOG).length >= 50);
  assert.ok(Object.keys(METHOD_META).length === RPC_METHODS.length);
});

test("RPC parameter validation rejects partial coordinates, malformed refs and missing text", () => {
  const target = { session_id: "session", tab_id: "tab" };
  for (const [method, params] of [
    ["input.click", { ...target, x: 1 }],
    ["input.hover", { ...target, ref: "node-3" }],
    ["input.fill", { ...target, ref: "@f0e1" }],
    ["dialog.handle", { ...target, accept: 1 }],
    ["session.start", { brand: "example", ttl_ms: "5" }],
  ]) {
    assert.equal(validateRpcParams(method, params).ok, false, method);
  }
  assert.ok(validateRpcParams("input.fill", { ...target, ref: "@f0e1", text: "" }).ok);
  assert.ok(validateRpcParams("input.click", { ...target, x: 0, y: 0 }).ok);
  assert.ok(validateRpcParams("tab.navigate", { ...target, action: "reload" }).ok);
});

test("every advertised method accepts its documented parameter form", () => {
  const session = { session_id: "session" };
  const tab = { ...session, tab_id: "tab" };
  const target = { ...tab, ref: "@f0e2" };
  const requests = {
    auth: { token: "token" },
    "agent.info": {},
    "agent.health": {},
    "brands.list": {},
    "brand.create": { name: "Acme" },
    "brand.update": { brand: "Acme", patch: { color: "#123456" } },
    "brand.clone": { from: "Acme", name: "Acme Clone" },
    "brand.delete": { brand: "Acme", confirm: "Acme" },
    "brand.export": { brand: "Acme", path: "/tmp/acme-export.json" },
    "brand.import": { path: "/tmp/acme.json" },
    "brand.import_chrome": { source_path: "/tmp/acme-chrome", brand_name: "acme" },
    "brand.lock": { ...session, name: "edit" },
    "client.token.create": { client: "acme-bot", brands: ["acme"], scopes: ["session"] },
    "client.token.list": {},
    "client.token.revoke": { client: "acme-bot" },
    "brand.policy.add_origin": { brand: "Acme", pattern: "https://example.org" },
    "brand.policy.remove_origin": { brand: "Acme", pattern: "https://example.org" },
    "brand.cookies.export": { brand: "Acme", path: "/tmp/cookies.json" },
    "brand.cookies.import": { brand: "Acme", path: "/tmp/cookies.json" },
    "brand.storage.export": { brand: "Acme", origins: ["https://example.org"], path: "/tmp/storage.json" },
    "brand.storage.import": { brand: "Acme", path: "/tmp/storage.json" },
    "catalog.backup": {},
    "catalog.restore": { path: "/tmp/backup.sqlite" },
    "audit.query": {},
    "session.start": { brand: "brand", allowed_origins: ["https://example.org"] },
    "session.attach": { session_id: "session", session_token: "token" },
    "session.detach": session,
    "session.status": session,
    "session.heartbeat": session,
    "session.renew": session,
    "session.stop": session,
    "session.force_stop": { target_session_id: "session" },
    "events.poll": session,
    "tab.open": { ...session, url: "about:blank", viewport: { width: 1280, height: 800 } },
    "tab.list": session,
    "tab.close": tab,
    "tab.claim": tab,
    "tab.release": tab,
    "tab.navigate": { ...tab, action: "forward" },
    "page.snapshot": { ...tab, scope_ref: "@f0e2", diff_from_gen: 7 },
    "page.observe": { ...tab, scope_ref: "@f0e2", max_actions: 25, max_bytes: 8192, include_images: false },
    "page.find": { ...tab, text: "Submit" },
    "page.screenshot": { ...target, format: "webp", padding: 12 },
    "page.save_pdf": { ...tab, path_in_download_root: "receipt.pdf" },
    "page.extract": { ...tab, mode: "all", format: "compact", frames: "allowed", scope_ref: "@f0e2", max_chars: 2048 },
    "page.fetch": { ...tab, url: "https://example.org", method: "POST", body: "query",
      cache: "no-cache", response_type: "json", headers: { Accept: "application/json" } },
    "page.evaluate": { ...tab, expression: "document.title" },
    "input.batch": { ...tab, steps: [{ action: "fill", ref: "@f0e2", text: "test" },
      { action: "wait_for", state: "complete" }], snapshot_after: true },
    "input.batch_continue": { ...tab, batch_id: "b-1", step_index: 0, slot: "s0", target_nonce: "n-1", secret_value: "pw" },
    "input.click": { ...target, settle: "auto", settle_ms: 1500 },
    "input.hover": { ...tab, x: 5, y: 17 },
    "input.drag": { ...tab, from_ref: "@f0e2", to_x: 50, to_y: 20 },
    "input.scroll": { ...tab, delta_y: 500 },
    "input.fill": { ...target, text: "" },
    "input.insert_text": { ...tab, text: "hello" },
    "input.press_key": { ...tab, key: "Enter", settle: "none", settle_ms: 0 },
    "input.select_option": { ...target, values: ["one", "two"], settle: "auto", settle_ms: 250 },
    "input.inspect_secret_target": target,
    "input.fill_secret": target,
    "input.fill_http_auth": tab,
    "file.stage": { ...session, path: "example.txt" },
    "file.upload": { ...target, asset_ids: ["asset"], settle: "none", settle_ms: 0 },
    "downloads.list": session,
    "downloads.read": { ...session, id: "dl-1" },
    "downloads.history": { ...session, limit: 25, cursor: 0 },
    "credential.status": session,
    "credential.list": tab,
    "credential.fill": { ...tab, password_ref: "@f0e2" },
    "credential.generate_password": { ...tab, password_ref: "@f0e2", request_id: "signup-1" },
    "bookmarks.list": { ...session, limit: 25, cursor: 0 },
    "bookmarks.add": { ...session, url: "https://example.org", title: "Example" },
    "bookmarks.remove": { ...session, id: "bm-1" },
    "history.search": { ...session, query: "example", limit: 25, cursor: 0 },
    "page.wait_for": { ...tab, text: "Complete" },
    "dialog.handle": { ...tab, accept: false },
    "handoff.request": { ...tab, reason: "review", message: "Review before submitting", wait: true },
    "handoff.status": { ...session, handoff_id: "ho-1" },
    "handoff.wait": { ...session, handoff_id: "ho-1", include_observation: false },
    "handoff.complete": { handoff_id: "ho-1" },
    "network.log": tab,
    "network.capture": { ...tab, enabled: true },
    "network.body": { ...tab, id: "req-1" },
    "console.log": tab,
  };
  assert.deepEqual(Object.keys(requests).sort(), [...RPC_METHODS].sort());
  for (const [method, params] of Object.entries(requests)) {
    assert.deepEqual(validateRpcParams(method, params), { ok: true, errors: [] }, method);
  }
  assert.ok(validateRpcParams("file.upload", { ...target, path: "single.txt" }).ok);
  assert.equal(validateRpcParams("file.upload", { ...target, path: "" }).ok, false);
  assert.ok(validateRpcParams("page.wait_for", { ...tab, state: "load" }).ok);
  assert.ok(validateRpcParams("page.wait_for", { ...tab, selector: "#submit", any_of: [{ text: "Done" }, { network_idle_ms: 500 }] }).ok);
  // Phase R0 schema-driven reconciliation assertions:
  assert.ok(validateRpcParams("brand.create", { template: "yelp-client" }).ok);
  assert.equal(validateRpcParams("brand.create", {}).ok, false);
  assert.ok(validateRpcParams("brand.storage.export", { brand: "Acme", origins: ["https://example.org"], kinds: ["localStorage", "indexedDB"], path: "/tmp/s.json" }).ok);
  assert.equal(validateRpcParams("brand.storage.export", { brand: "Acme", origins: ["https://example.org"], kinds: ["bogus"], path: "/tmp/s.json" }).ok, false);
  assert.ok(validateRpcParams("events.poll", { ...session, since: 5, max_events: 20 }).ok);
  assert.ok(validateRpcParams("events.poll", { ...session, since_seq: 5, limit: 20 }).ok);
  assert.equal(validateRpcParams("handoff.request", { ...tab, reason: "invalid_reason" }).ok, false);
  assert.ok(validateRpcParams("input.fill_secret", { ...target, secret: { source: "env", name: "MY_PW", origins: ["https://example.org"] } }).ok);
  assert.equal(validateRpcParams("input.fill_secret", { ...target, secret: { source: "bogus" } }).ok, false);
});

test("agent policy has a separate opt-in table with empty origins by default", () => {
  const policy = CATALOG_DDL.match(/CREATE TABLE IF NOT EXISTS brand_agent_policy \(([^;]+)\);/u)?.[1];
  assert.match(policy, /brand_id TEXT PRIMARY KEY REFERENCES brands\(id\) ON DELETE CASCADE/u);
  assert.match(policy, /agent_allowed INTEGER NOT NULL DEFAULT 0/u);
  assert.match(policy, /allowed_origins_json TEXT NOT NULL DEFAULT '\[\]'/u);
  const items = CATALOG_DDL.match(/CREATE TABLE IF NOT EXISTS brand_items \(([^;]+)\);/u)[1];
  assert.doesNotMatch(items, /agent_allowed|allowed_origins/u);
});

test("optional nulls preserve required fields and coordinate pairs", () => {
  const tab = { session_id: "s", tab_id: "t" };
  for (const [method, params] of [
    ["session.start", { brand: "b", allowed_origins: null, ttl_ms: null, client_name: null }],
    ["tab.open", { ...tab, url: "about:blank", viewport: null }],
    ["page.screenshot", { ...tab, ref: null, format: null }],
    ["input.click", { ...tab, ref: null, x: 0, y: 1 }],
    ["input.scroll", { ...tab, ref: null, x: null, y: null }],
    ["file.upload", { ...tab, ref: "@f0e1", asset_ids: ["a"], paths: null }],
  ]) {
    assert.ok(validateRpcParams(method, params).ok, method);
  }
  assert.ok(!validateRpcParams("input.fill", { ...tab, text: "", ref: null }).ok);
  assert.ok(!validateRpcParams("input.click", { ...tab, x: null, y: 1 }).ok);
});

test("waits require meaningful document or element criteria", () => {
  const tab = { session_id: "s", tab_id: "t" };
  const valid = criteria => validateRpcParams("page.wait_for", { ...tab, ...criteria }).ok;
  for (const criteria of [{}, { other: true }, { state: "unknown" }, { text: "" },
    { url_pattern: "" }, { state: "detached" }, { value: "" }]) {
    assert.equal(valid(criteria), false, JSON.stringify(criteria));
  }
  assert.ok(valid({ state: "complete", ref: null }));
  for (const state of ["attached", "detached", "hidden", "visible"]) {
    assert.ok(valid({ state, ref: "@f1e5" }), state);
  }
  assert.ok(valid({ value: "", ref: "@f1e5" }));
});

test("fetch validates HTTP requests before the content actor receives them", () => {
  const request = { session_id: "s", tab_id: "t", url: "https://allowed.example/a" };
  const valid = overrides => validateRpcParams("page.fetch", { ...request, ...overrides }).ok;
  for (const url of ["//outside.example", "file:///tmp/file", "about:blank", "data:,secret", "https://u:p@example.org"]) {
    assert.equal(valid({ url }), false, url);
  }
  for (const overrides of [{ method: "CONNECT" }, { body: "" }, { method: "HEAD", body: "x" },
    { method: "POST", body: {} }, { cache: "only-if-cached" }, { response_type: "raw" },
    { max_bytes: -1 }, { max_bytes: 0 }, { max_bytes: 1.5 }, { headers: [] }, { headers: { "bad name": "x" } },
    { headers: { Accept: "a\r\nb" } }, { headers: { Cookie: "secret" } },
    { headers: { Origin: "elsewhere" } }, { headers: { "Sec-Fetch-Site": "same-origin" } }]) {
    assert.equal(valid(overrides), false, JSON.stringify(overrides));
  }
  for (const method of ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]) {
    assert.ok(valid({ method, cache: "force-cache", max_bytes: 3000000 }));
  }
  assert.ok(valid({ max_bytes: 1 }));
});

test("extract, compact snapshots, media blocking and release validate their parameters", () => {
  const tab = { session_id: "s", tab_id: "t" };
  for (const mode of ["markdown", "links", "forms", "tables", "text", "all"]) {
    assert.ok(validateRpcParams("page.extract", { ...tab, mode, max_chars: 100001 }).ok);
  }
  for (const [method, args] of [
    ["page.extract", { mode: "cookies" }], ["page.extract", { max_chars: "256" }],
    ...[-1, 0, 1.5].map(max_chars => ["page.extract", { max_chars }]),
    ["page.extract", { scope_ref: "document" }], ["page.extract", { format: "yaml" }],
    ["page.extract", { frames: "iframes" }], ["page.screenshot", { padding: 129 }],
    ["page.observe", { max_actions: 0 }], ["page.observe", { max_actions: 101 }],
    ["page.observe", { max_bytes: 255 }], ["page.observe", { include_images: "yes" }],
    ["page.snapshot", { format: "text" }],
    ...[0, 1.5, 3001].map(max_nodes => ["page.snapshot", { max_nodes }]),
    ["tab.open", { url: "about:blank", block_media: "yes" }], ["tab.release", { tab_id: null }],
  ]) {
    assert.equal(validateRpcParams(method, { ...tab, ...args }).ok, false, method);
  }
  for (const max_nodes of [1, 3000]) {
    assert.ok(validateRpcParams("page.snapshot", { ...tab, format: "compact", max_nodes }).ok);
  }
  assert.ok(validateRpcParams("tab.open", { ...tab, url: "about:blank", block_media: true }).ok);
  assert.ok(validateRpcParams("page.extract", { ...tab, max_chars: 1 }).ok);
});

test("batch validates every step and keeps all actions bound to the outer tab", () => {
  const click = { action: "click", ref: "@f0e1" };
  const valid = (steps, extra = {}) => validateRpcParams("input.batch", {
    session_id: "s", tab_id: "t", steps, ...extra,
  }).ok;
  for (const steps of [[], null, [null], Array(65).fill(click), [click, { action: "batch" }],
    [click, { action: "wait_for" }], [{ action: "fill", text: "" }], [{ action: "drag", from_ref: click.ref }],
    [{ ...click, tab_id: "elsewhere" }], [{ ...click, params: {} }], [{ action: "click", params: null }],
    [{ action: "scroll", delta_y: "bad" }], [{ action: "select_option", ref: click.ref, values: [1] }],
    [{ action: "set", ref: click.ref }], [{ action: "set", ref: click.ref, checked: "yes" }],
    [{ action: "upload_file", ref: click.ref }], [{ ...click, if_ok: "yes" }]]) {
    assert.equal(valid(steps), false, JSON.stringify(steps));
  }
  for (const flag of ["snapshot_after", "continue_on_error", "interactive_only"]) {
    assert.equal(valid([click], { [flag]: 1 }), false);
  }
  for (const timeout_ms of [0, -1, 120001, 1.5, "500"]) {
    assert.equal(valid([click], { timeout_ms }), false);
  }
  for (const deadline_ms of [0, -1, "500", Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(valid([click], { deadline_ms }), false);
  }
  for (const extra of [{ settle: "sometimes" }, { settle_ms: -1 }, { settle_ms: 5001 }, { settle_ms: 1.5 }]) {
    assert.equal(valid([click], extra), false, JSON.stringify(extra));
  }
  assert.ok(valid([click], { timeout_ms: 120000, deadline_ms: Date.now() + 120000 }));
  assert.ok(valid([click], { settle: "none", settle_ms: 0 }));
  assert.ok(valid(Array(64).fill(click)));
  assert.ok(valid([{ action: "click", params: { x: 1, y: 2 }, if_ok: true }, { action: "wait_for", state: "complete" }]));
  assert.ok(valid([
    { action: "set", ref: click.ref, checked: true, if_ok: true },
    { action: "set", ref: click.ref, date: "2026-12-15" },
    { action: "upload_file", ref: click.ref, path: "photo.jpg", drop: false },
    { action: "upload_file", ref: click.ref, paths: ["a.txt"], asset_ids: ["asset"], drop: true },
  ]));
});
