import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

import {
  constantTimeStringEqual,
  parseClientAclDocument,
  isBrandAllowedByAcl,
  authorizeRpcCall,
  sanitizeAuditEntry,
  auditDateKey,
  isAuditFileExpired,
  filterAuditEntries,
} from "../../overlay/browser/components/brandbrowser/core/BrandAgentAuthLogic.mjs";
import {
  AGENT_CAPABILITIES,
  AGENT_PROTOCOL_VERSION,
  METHOD_META,
  NdjsonFramer,
  computeAgentSocketLayout,
  isControlLaneMethod,
  isRpcMethod,
  lookupErrorMeta,
  makeRpcErrorResponse,
  makeRpcResult,
  validateRpcRequest,
} from "../../overlay/browser/components/brandbrowser/core/BrandAgentProtocol.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

test("constantTimeStringEqual validates exact UTF-8 equality and rejects empty/mismatched strings", () => {
  assert.equal(constantTimeStringEqual("secret-token-123", "secret-token-123"), true);
  assert.equal(constantTimeStringEqual("secret-token-123", "secret-token-124"), false);
  assert.equal(constantTimeStringEqual("short", "much-longer-token"), false);
  assert.equal(constantTimeStringEqual("", ""), false);
  assert.equal(constantTimeStringEqual(null, ""), false);
});

test("parseClientAclDocument validates token length, brands, and scopes (#16/#35)", () => {
  assert.equal(parseClientAclDocument(null), null);
  assert.equal(parseClientAclDocument({ client: "bot", token: "short", brands: ["Acme"] }), null);
  assert.equal(parseClientAclDocument({ client: "bot", token: "0123456789abcdef", brands: [] }), null);
  assert.equal(
    parseClientAclDocument({ client: "bot", token: "0123456789abcdef", brands: ["Acme"], scopes: ["bogus"] }),
    null,
  );

  const parsed = parseClientAclDocument({
    client: "n8n-worker",
    token: "0123456789abcdef0123456789abcdef",
    brands: ["Acme", "Acme", "Beta"],
    scopes: ["read", "session"],
  });
  assert.ok(parsed);
  assert.equal(parsed.client, "n8n-worker");
  assert.deepEqual([...parsed.brands], ["Acme", "Beta"]);
  assert.deepEqual([...parsed.scopes], ["read", "session"]);
  assert.equal(isBrandAllowedByAcl(parsed, { name: "Acme", slug: "acme", uuid: "u-1" }), true);
  assert.equal(isBrandAllowedByAcl(parsed, { name: "Gamma", slug: "gamma", uuid: "u-2" }), false);

  const wildcard = parseClientAclDocument({
    client: "ops",
    token: "0123456789abcdef0123456789abcdef",
    brands: ["*"],
  });
  assert.equal(isBrandAllowedByAcl(wildcard, { name: "Anything" }), true);
});

test("authorizeRpcCall enforces strict 3-tier + client ACL scopes (#16)", () => {
  assert.equal(authorizeRpcCall({ authenticated: false, method: "auth", methodMeta: METHOD_META["auth"] }).ok, true);
  const preHealth = authorizeRpcCall({
    authenticated: false,
    method: "agent.health",
    methodMeta: METHOD_META["agent.health"],
  });
  assert.equal(preHealth.ok, true);
  assert.equal(preHealth.minimalHealth, true);
  assert.equal(
    authorizeRpcCall({ authenticated: false, method: "brands.list", methodMeta: METHOD_META["brands.list"] }).agentCode,
    "not_authenticated",
  );

  // Bootstrap can list brands & start sessions, but CANNOT drive or stop a session without session_token proof (#16).
  assert.equal(
    authorizeRpcCall({
      authenticated: true,
      authScope: "bootstrap",
      method: "brands.list",
      methodMeta: METHOD_META["brands.list"],
    }).ok,
    true,
  );
  assert.equal(
    authorizeRpcCall({
      authenticated: true,
      authScope: "bootstrap",
      method: "session.stop",
      params: { session_id: "sess-1" },
      methodMeta: METHOD_META["session.stop"],
      hasValidSessionTokenParam: false,
    }).agentCode,
    "unauthorized",
  );
  assert.equal(
    authorizeRpcCall({
      authenticated: true,
      authScope: "bootstrap",
      method: "tab.open",
      params: { session_id: "sess-1" },
      methodMeta: METHOD_META["tab.open"],
      hasValidSessionTokenParam: false,
    }).agentCode,
    "unauthorized",
  );
  // With valid per-request session_token proof (used by multi-brand MCP #28), session call succeeds.
  assert.equal(
    authorizeRpcCall({
      authenticated: true,
      authScope: "bootstrap",
      method: "tab.open",
      params: { session_id: "sess-1" },
      methodMeta: METHOD_META["tab.open"],
      hasValidSessionTokenParam: true,
    }).ok,
    true,
  );
  // Bootstrap cannot call management methods even when management mode is enabled.
  assert.equal(
    authorizeRpcCall({
      authenticated: true,
      authScope: "bootstrap",
      managementEnabled: true,
      method: "audit.query",
      methodMeta: METHOD_META["audit.query"],
    }).agentCode,
    "unauthorized_scope",
  );

  // Session scope is locked to its single session_id and cannot call bootstrap/management methods.
  assert.equal(
    authorizeRpcCall({
      authenticated: true,
      authScope: "session",
      sessionId: "sess-1",
      method: "input.click",
      params: { session_id: "sess-1" },
      methodMeta: METHOD_META["input.click"],
    }).ok,
    true,
  );
  assert.equal(
    authorizeRpcCall({
      authenticated: true,
      authScope: "session",
      sessionId: "sess-1",
      method: "input.click",
      params: { session_id: "sess-2" },
      methodMeta: METHOD_META["input.click"],
    }).agentCode,
    "session_mismatch",
  );
  assert.equal(
    authorizeRpcCall({
      authenticated: true,
      authScope: "session",
      sessionId: "sess-1",
      method: "brands.list",
      methodMeta: METHOD_META["brands.list"],
    }).agentCode,
    "session_mismatch",
  );

  // Read-only client ACL can take snapshots on its own session, cannot click or stop, and cannot access unowned sessions.
  const readAcl = parseClientAclDocument({
    client: "observer",
    token: "0123456789abcdef0123456789abcdef",
    brands: ["Acme"],
    scopes: ["read"],
  });
  const owned = new Set(["sess-own"]);
  assert.equal(
    authorizeRpcCall({
      authenticated: true,
      authScope: "client_acl",
      acl: readAcl,
      ownedSessionIds: owned,
      method: "page.snapshot",
      params: { session_id: "sess-own" },
      methodMeta: METHOD_META["page.snapshot"],
    }).ok,
    true,
  );
  assert.equal(
    authorizeRpcCall({
      authenticated: true,
      authScope: "client_acl",
      acl: readAcl,
      ownedSessionIds: owned,
      method: "input.click",
      params: { session_id: "sess-own" },
      methodMeta: METHOD_META["input.click"],
    }).agentCode,
    "unauthorized_scope",
  );
  assert.equal(
    authorizeRpcCall({
      authenticated: true,
      authScope: "client_acl",
      acl: readAcl,
      ownedSessionIds: owned,
      method: "page.snapshot",
      params: { session_id: "sess-other" },
      methodMeta: METHOD_META["page.snapshot"],
    }).agentCode,
    "unauthorized",
  );

  // Management scope requires managementEnabled === true (#16, errors.json).
  assert.equal(
    authorizeRpcCall({
      authenticated: true,
      authScope: "management",
      managementEnabled: false,
      method: "audit.query",
      methodMeta: METHOD_META["audit.query"],
    }).agentCode,
    "management_disabled",
  );
  assert.equal(
    authorizeRpcCall({
      authenticated: true,
      authScope: "management",
      managementEnabled: true,
      method: "audit.query",
      methodMeta: METHOD_META["audit.query"],
    }).ok,
    true,
  );
});

test("sanitizeAuditEntry redacts input text & secret values and never leaks credentials (#37)", () => {
  const fillEntry = sanitizeAuditEntry({
    session: "s-1",
    client: "bot-a",
    brand: "Acme",
    tab: "t-1",
    method: "input.fill",
    params: { ref: "@e5", text: "super-secret-password-999", session_token: "tok-xyz" },
    url: "https://alice:hunter2@acme.example/login?code=oauth-secret-42#frag",
    outcome: "ok",
    ms: 42.6,
  });
  assert.equal(fillEntry.text_len, 25);
  assert.deepEqual(fillEntry.target, { ref: "@e5" });
  assert.equal(fillEntry.ms, 43);
  assert.equal(fillEntry.url, "https://acme.example/login");
  const serialized = JSON.stringify(fillEntry);
  assert.equal(serialized.includes("super-secret-password-999"), false);
  assert.equal(serialized.includes("tok-xyz"), false);
  assert.equal(serialized.includes("hunter2"), false);
  assert.equal(serialized.includes("oauth-secret-42"), false);

  const secretEntry = sanitizeAuditEntry({
    method: "input.fill_secret",
    params: { ref: "@e6", secret_ref: "acme_login.password", secret_value: "raw-secret!" },
  });
  assert.equal(secretEntry.secret, "ref:acme_login.password");
  assert.equal(secretEntry.text_len, 11);
  assert.equal(JSON.stringify(secretEntry).includes("raw-secret!"), false);
});

test("audit retention and filtering helpers (#37)", () => {
  const now = Date.UTC(2026, 11, 12, 12, 0, 0);
  assert.equal(auditDateKey(now), "2026-12-12");
  assert.equal(isAuditFileExpired("2026-12-01.jsonl", now, 30), false);
  assert.equal(isAuditFileExpired("2026-10-01.jsonl", now, 30), true);
  assert.equal(isAuditFileExpired("notes.txt", now, 30), false);

  const entries = [
    { ts: "2026-12-10T10:00:00Z", brand: "Acme", client: "bot-a", method: "input.click" },
    { ts: "2026-12-11T10:00:00Z", brand: "Beta", client: "bot-b", method: "tab.open" },
    { ts: "2026-12-12T10:00:00Z", brand: "Acme", client: "bot-a", method: "page.snapshot" },
  ];
  const filtered = filterAuditEntries(entries, {
    brand: "acme",
    since: "2026-12-11T00:00:00Z",
    limit: 10,
  });
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].method, "page.snapshot");
});

test("computeAgentSocketLayout prioritizes explicit socketDir, XDG_STATE_HOME, HOME, and respects 103-byte Unix cap (#19)", () => {
  const explicit = computeAgentSocketLayout({
    socketDir: "/srv/stratacat/sock",
    stateHome: "/home/alice/.local/state",
    profileHash: "deadbeef1234",
    pid: 1234,
    uid: 1000,
  });
  assert.equal(explicit.directory, "/srv/stratacat/sock");
  assert.match(explicit.socketPath, /^\/srv\/stratacat\/sock\/deadbeef-1234\.sock$/);

  const xdgState = computeAgentSocketLayout({
    stateHome: "/home/alice/.local/state",
    runtimeDir: "/run/user/1000",
    profileHash: "deadbeef1234",
    pid: 1234,
    uid: 1000,
  });
  assert.equal(xdgState.directory, "/home/alice/.local/state/stratacat/agent");

  const homeFallback = computeAgentSocketLayout({
    homeDir: "/home/alice",
    profileHash: "deadbeef1234",
    pid: 1234,
    uid: 1000,
  });
  assert.equal(homeFallback.directory, "/home/alice/.local/state/stratacat/agent");

  // Long stateHome exceeds 103-byte sun_path limit -> falls back cleanly to /tmp/bb-<uid>.
  const overlong = computeAgentSocketLayout({
    stateHome: "/very/long/container/workspace/path/" + "a".repeat(80),
    profileHash: "deadbeef1234",
    pid: 1234,
    uid: 1000,
  });
  assert.equal(overlong.directory, "/tmp/bb-1000");
  assert.equal(overlong.usedFallback, true);
  assert.ok(overlong.socketPathBytes <= 103);
});

test("BrandAgentServer enforces #16 bootstrap isolation, strips session_token, and keeps management token off discovery sidecar", async () => {
  const src = fs
    .readFileSync(path.join(REPO_ROOT, "overlay/browser/components/brandbrowser/BrandAgentServer.sys.mjs"), "utf8")
    .replace(/^import\s[\s\S]*?;\s*$/gm, "")
    .replace(/\bexport const BrandAgentServer\b/, "const BrandAgentServer");

  const dispatched = [];
  const audited = [];
  const writtenFiles = new Map();
  const movedFiles = new Map();
  const sessionObj = { id: "sess-1", token: "secret-session-token-1234567890", brandName: "Acme", tabs: new Map() };
  const authLogic = await import("../../overlay/browser/components/brandbrowser/core/BrandAgentAuthLogic.mjs");

  const prefs = {
    "stratacat.agent.enabled": true,
    "stratacat.agent.management.enabled": true,
    "stratacat.agent.instanceName": "ci-inst-1",
  };
  const sandbox = {
    console,
    Date,
    Math,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    JSON,
    Error,
    Promise,
    Uint8Array,
    TextEncoder,
    TextDecoder,
    Cc: {},
    Ci: {},
    ChromeUtils: { generateQI: () => () => {} },
    FileUtils: { File: class {} },
    Subprocess: {},
    Services: {
      appinfo: { OS: "Linux", processID: 4242, version: "148.0" },
      prefs: {
        getBoolPref: (k, d) => (k in prefs ? prefs[k] : d),
        getStringPref: (k, d) => (k in prefs ? prefs[k] : d),
      },
      env: { get: () => "" },
      obs: { addObserver() {}, removeObserver() {} },
    },
    PathUtils: {
      profileDir: "/tmp/fake-prof",
      join: (...parts) => parts.join("/"),
      filename: p => p.split("/").pop(),
    },
    IOUtils: {
      createUniqueFile: async (dir, prefix) => `${dir}/${prefix}tmp`,
      writeUTF8: async (p, text) => writtenFiles.set(p, text),
      move: async (from, to) => {
        movedFiles.set(to, writtenFiles.get(from));
      },
      setPermissions: async () => {},
      makeDirectory: async () => {},
      exists: async () => false,
      getChildren: async () => [],
      remove: async () => {},
    },
    crypto: globalThis.crypto,
    setTimeout,
    clearTimeout,
    BrandAgentAudit: {
      init: async () => {},
      record: entry => audited.push(entry),
      flush: async () => {},
      query: async () => ({ entries: audited }),
    },
    BrandAgentManager: {
      _sessions: new Map([["sess-1", sessionObj]]),
      sessionForToken: tok => (tok === sessionObj.token ? sessionObj : null),
      bindConnectionToSession: () => {},
      getHealthSummary: () => ({ ok: true, active_sessions: 1 }),
      dispatch: async (method, params, ctx) => {
        dispatched.push({ method, params: structuredClone(params), ctx });
        return { ok: true, method };
      },
    },
    AGENT_CAPABILITIES,
    AGENT_PROTOCOL_VERSION,
    AGENT_SERVER_VERSION: "1.6.1",
    METHOD_META,
    NdjsonFramer,
    computeAgentSocketLayout,
    isControlLaneMethod,
    isRpcMethod,
    lookupErrorMeta,
    makeRpcErrorResponse,
    makeRpcResult,
    validateRpcRequest,
    ...authLogic,
    __export: null,
  };

  vm.runInNewContext(
    `${src}\n__export = { BrandAgentServer, AgentClientConnection };`,
    sandbox,
    { filename: "BrandAgentServer.sys.mjs" },
  );
  const { BrandAgentServer: Server, AgentClientConnection } = sandbox.__export;
  Server.authToken = "boot-token-1234567890abcdef";
  Server.managementToken = "mgmt-token-1234567890abcdef";
  Server._listening = true;
  Server._startedAt = Date.now() - 1000;
  Server._startedAtIso = "2026-12-12T00:00:00Z";
  Server._clientAcls = [
    parseClientAclDocument({
      client: "beta-bot",
      token: "beta-acl-token-0123456789abcdef",
      brands: ["Beta"],
      scopes: ["session", "management"],
    }),
  ];

  // Verify discovery sidecar contains instance_name, management_enabled, and NEVER leaks managementToken!
  const layout = computeAgentSocketLayout({
    socketDir: "/tmp/sc-sock",
    profileHash: "deadbeef1234",
    pid: 4242,
    uid: 1000,
  });
  await Server._publishDiscovery(layout, Server._startedAtIso, null);
  const publishedRaw = movedFiles.get(layout.discoveryPath);
  assert.ok(publishedRaw);
  assert.equal(publishedRaw.includes(Server.managementToken), false);
  const published = JSON.parse(publishedRaw);
  assert.equal(published.instance_name, "ci-inst-1");
  assert.equal(published.management_enabled, true);
  assert.equal(published.protocol_version, AGENT_PROTOCOL_VERSION);

  const makeConn = () => {
    const conn = Object.create(AgentClientConnection.prototype);
    conn.server = Server;
    conn.connectionId = "conn-test";
    conn.authenticated = false;
    conn.authScope = null;
    conn.sessionId = null;
    conn.boundSessionIds = new Set();
    conn.clientAcl = null;
    conn.clientName = "";
    conn.clientId = "";
    conn.closed = false;
    conn.sent = [];
    conn.send = payload => conn.sent.push(payload);
    return conn;
  };

  // 1. Pre-auth agent.health returns minimal liveness + public version fields (never runtime telemetry), and pre-auth session_token does NOT leak oracle (#4).
  const conn = makeConn();
  const preHealth = await conn._dispatchAuthenticated({ id: 1, method: "agent.health", params: {} });
  assert.deepEqual(JSON.parse(JSON.stringify(preHealth)), {
    ok: true,
    version: "1.6.1",
    browser_version: "148.0",
    protocol_version: AGENT_PROTOCOL_VERSION,
  });
  assert.equal("sessions" in preHealth, false);
  assert.equal("tabs" in preHealth, false);
  assert.equal("memory_bytes" in preHealth, false);
  assert.equal("last_error" in preHealth, false);
  await assert.rejects(
    () => conn._dispatchAuthenticated({
      id: 11,
      method: "input.click",
      params: { session_id: "sess-1", session_token: "wrong-token" },
    }),
    err => err.agentCode === "not_authenticated",
  );

  // 2. Authenticate with bootstrap token.
  const authRes = await conn._dispatchAuthenticated({
    id: 2,
    method: "auth",
    params: { token: Server.authToken, client_name: "mcp-test" },
  });
  assert.equal(authRes.ok, true);
  assert.equal(conn.authScope, "bootstrap");

  // 2b. session.attach on bootstrap connection MUST NOT downgrade authScope to single-session (#2).
  await conn._dispatchAuthenticated({
    id: 22,
    method: "session.attach",
    params: { session_id: "sess-1", session_token: sessionObj.token },
  });
  assert.equal(conn.authScope, "bootstrap");

  // 3. #16: Bootstrap connection CANNOT stop or drive sess-1 without session_token!
  await assert.rejects(
    () => conn._dispatchAuthenticated({ id: 3, method: "session.stop", params: { session_id: "sess-1" } }),
    err => err.agentCode === "unauthorized",
  );

  // 4. With valid session_token parameter, server authorizes AND strips session_token before Manager.dispatch!
  const clickRes = await conn._dispatchAuthenticated({
    id: 4,
    method: "input.click",
    params: { session_id: "sess-1", tab_id: "t-1", ref: "@e1", session_token: sessionObj.token },
  });
  assert.equal(clickRes.ok, true);
  assert.equal(dispatched.length, 2); // session.attach + input.click
  assert.equal("session_token" in dispatched[1].params, false);

  // 4b. Client ACL restricted to Beta cannot use Acme's session_token to bypass brand ACL (#3).
  const betaConn = makeConn();
  await betaConn._dispatchAuthenticated({
    id: 40,
    method: "auth",
    params: { token: "beta-acl-token-0123456789abcdef" },
  });
  assert.equal(betaConn.authScope, "client_acl");
  await assert.rejects(
    () => betaConn._dispatchAuthenticated({
      id: 41,
      method: "input.click",
      params: { session_id: "sess-1", tab_id: "t-1", ref: "@e1", session_token: sessionObj.token },
    }),
    err => err.agentCode === "unauthorized_scope",
  );

  // 5. Management token grants audit.query when management mode is enabled, and loses access when disabled (#6).
  const mgmtConn = makeConn();
  await mgmtConn._dispatchAuthenticated({ id: 5, method: "auth", params: { token: Server.managementToken } });
  assert.equal(mgmtConn.authScope, "management");
  const auditRes = await mgmtConn._dispatchAuthenticated({ id: 6, method: "audit.query", params: {} });
  assert.ok(Array.isArray(auditRes.entries));
  prefs["stratacat.agent.management.enabled"] = false;
  await assert.rejects(
    () => mgmtConn._dispatchAuthenticated({ id: 7, method: "input.click", params: { session_id: "sess-1" } }),
    err => err.agentCode === "management_disabled",
  );
});
