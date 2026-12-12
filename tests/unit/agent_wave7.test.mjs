import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import crypto from "node:crypto";

import {
  checkVpnProvenanceForImport,
  domainMatchesGlobs,
  formatNetscapeCookies,
  mergeBrandTemplate,
  normalizeCookieRecord,
  normalizeSessionOverrides,
  parseChromeJsonCookies,
  parseNetscapeCookies,
  sanitizeTraceEvent,
  scrubSensitiveStringsFromValue,
  selectBackupsToPrune,
  truncateEvalResult,
  validateTemplateName,
} from "../../overlay/browser/components/brandbrowser/core/BrandAgentAdminLogic.mjs";
import * as BrandAgentAdminLogic from "../../overlay/browser/components/brandbrowser/core/BrandAgentAdminLogic.mjs";
import * as BrandAgentProtocol from "../../overlay/browser/components/brandbrowser/core/BrandAgentProtocol.mjs";
import * as BrandAgentAllowlist from "../../overlay/browser/components/brandbrowser/core/BrandAgentAllowlist.mjs";
import * as BrandAgentChallenges from "../../overlay/browser/components/brandbrowser/core/BrandAgentChallenges.mjs";
import * as BrandAgentObservers from "../../overlay/browser/components/brandbrowser/core/BrandAgentObservers.mjs";
import * as BrandAgentSnapshot from "../../overlay/browser/components/brandbrowser/core/BrandAgentSnapshot.mjs";
import * as BrandAgentLifecycle from "../../overlay/browser/components/brandbrowser/core/BrandAgentLifecycle.mjs";
import * as BrandAgentAuthLogic from "../../overlay/browser/components/brandbrowser/core/BrandAgentAuthLogic.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

function loadGeckoModule(relPath, moduleMap = {}, globals = {}) {
  const fullPath = path.join(REPO_ROOT, relPath);
  const raw = fs.readFileSync(fullPath, "utf8");
  const lines = [];
  const imports = [];
  let inImport = false;
  let importBuf = "";
  for (const line of raw.split("\n")) {
    if (!inImport && /^\s*import\s+/u.test(line)) {
      inImport = true;
      importBuf = line;
      if (/from\s+["'][^"']+["']\s*;?\s*$/u.test(line)) {
        imports.push(importBuf);
        inImport = false;
        importBuf = "";
      }
      continue;
    }
    if (inImport) {
      importBuf += "\n" + line;
      if (/from\s+["'][^"']+["']\s*;?\s*$/u.test(line)) {
        imports.push(importBuf);
        inImport = false;
        importBuf = "";
      }
      continue;
    }
    lines.push(line);
  }
  const preamble = [];
  for (const stmt of imports) {
    const m = /import\s+([\s\S]+?)\s+from\s+["']([^"']+)["']/u.exec(stmt);
    if (!m) continue;
    const spec = m[1].trim();
    const uri = m[2];
    if (spec.startsWith("{")) {
      const names = spec
        .slice(1, -1)
        .split(",")
        .map(s => s.trim())
        .filter(Boolean)
        .map(s => s.replace(/\s+as\s+/u, ": "));
      preamble.push(`const { ${names.join(", ")} } = __imports[${JSON.stringify(uri)}];`);
    } else {
      preamble.push(`const ${spec} = __imports[${JSON.stringify(uri)}];`);
    }
  }
  const exportedNames = [];
  const body = lines
    .join("\n")
    .replace(/^export\s+(?:async\s+)?function\s+([A-Za-z0-9_$]+)/gmu, (_, name) => {
      exportedNames.push(name);
      return `function ${name}`;
    })
    .replace(/^export\s+class\s+([A-Za-z0-9_$]+)/gmu, (_, name) => {
      exportedNames.push(name);
      return `class ${name}`;
    })
    .replace(/^export\s+const\s+([A-Za-z0-9_$]+)/gmu, (_, name) => {
      exportedNames.push(name);
      return `const ${name}`;
    });
  const wrapped = `(function(__imports) {\n${preamble.join("\n")}\n${body}\nreturn { ${exportedNames.join(", ")} };\n})`;
  const sandbox = {
    console,
    TextEncoder,
    TextDecoder,
    URL,
    WeakRef,
    WeakMap,
    FinalizationRegistry,
    Set,
    Map,
    Uint8Array,
    ArrayBuffer,
    Promise,
    Date,
    Math,
    JSON,
    Object,
    Array,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    TypeError,
    RangeError,
    Intl,
    crypto: globalThis.crypto,
    btoa: str => Buffer.from(str, "binary").toString("base64"),
    setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; },
    clearTimeout,
    Ci: {
      nsIContentPolicy: { TYPE_DOCUMENT: 6, TYPE_SUBDOCUMENT: 7, TYPE_IMAGE: 3, TYPE_IMAGESET: 4, TYPE_FONT: 14, TYPE_MEDIA: 15, ACCEPT: 1, REJECT_REQUEST: -1 },
      nsICryptoHash: { SHA256: 4 },
      nsIXULRuntime: { PROCESS_TYPE_DEFAULT: 0 },
      nsIEnvironment: {},
      nsIFile: {},
      nsIPrintSettings: { kOutputDestinationFile: 2, kOutputFormatPDF: 2 },
      nsIPrintSettingsService: {},
    },
    Cc: {},
    Cr: { NS_ERROR_ABORT: 0x804b0002 },
    ChromeUtils: { defineESModuleGetters() {}, generateQI: () => () => ({}) },
    Services: {
      appinfo: { OS: "Linux", processType: 0, accessibilityEnabled: false },
      cpmm: { sharedData: new Map() },
      obs: { addObserver() {}, removeObserver() {}, notifyObservers() {} },
      wm: { getMostRecentBrowserWindow: () => null, getEnumerator: () => [] },
      uuid: { generateUUID: () => ({ toString: () => `{${crypto.randomUUID()}}` }) },
      io: { newURI: s => ({ spec: s }) },
      scriptSecurityManager: { createContentPrincipal: (uri, oa) => ({ uri, originAttributes: oa }) },
    },
    JSWindowActorChild: class {},
    JSWindowActorParent: class {},
    ...globals,
  };
  return vm.runInNewContext(wrapped, sandbox, { filename: fullPath })(moduleMap);
}

function makeFsIOUtils(profileDir) {
  const perms = new Map();
  return {
    perms,
    PathUtils: {
      profileDir,
      join: (...parts) => path.join(...parts),
      parent: p => path.dirname(p),
      filename: p => path.basename(p),
    },
    IOUtils: {
      async makeDirectory(p) { fs.mkdirSync(p, { recursive: true }); },
      async setPermissions(p, mode) { perms.set(p, mode); fs.chmodSync(p, mode); },
      async write(p, bytes, opts = {}) {
        if (opts.mode === "appendOrCreate") {
          fs.appendFileSync(p, Buffer.from(bytes));
        } else {
          fs.writeFileSync(p, Buffer.from(bytes));
        }
      },
      async read(p, opts = {}) {
        const buf = fs.readFileSync(p);
        const sliced = opts.maxBytes ? buf.subarray(0, opts.maxBytes) : buf;
        return new Uint8Array(sliced.buffer, sliced.byteOffset, sliced.byteLength);
      },
      async move(src, dest) { fs.renameSync(src, dest); },
      async remove(p) { try { fs.unlinkSync(p); } catch {} },
      async copy(src, dest) { fs.copyFileSync(src, dest); },
      async stat(p) {
        const st = fs.statSync(p);
        return { type: st.isDirectory() ? "directory" : "regular", size: st.size };
      },
      async getChildren(p) {
        return fs.readdirSync(p).map(name => path.join(p, name));
      },
    },
    FileUtils: {
      File: class {
        constructor(p) { this.path = p; }
        exists() { try { fs.lstatSync(this.path); return true; } catch { return false; } }
        isSymlink() { try { return fs.lstatSync(this.path).isSymbolicLink(); } catch { return false; } }
        normalize() { this.path = fs.existsSync(this.path) ? fs.realpathSync(this.path) : path.resolve(this.path); }
      },
    },
  };
}

test("Wave 7 pure logic: templates, cookie codecs, VPN provenance guard, overrides, eval scrub, backups, traces", () => {
  // #49: template name & safe merge (blocks prototype pollution)
  assert.equal(validateTemplateName("directory-smb"), "directory-smb");
  assert.equal(validateTemplateName("../escape"), null);
  assert.equal(validateTemplateName("a/b"), null);
  const merged = mergeBrandTemplate(
    { color: "blue", agent: { enabled: true, navigate_allow: ["https://*.yelp.com"] } },
    JSON.parse('{"name":"Acme","__proto__":{"polluted":true},"agent":{"max_sessions":2}}'),
  );
  assert.equal(({}).polluted, undefined);
  assert.equal(merged.name, "Acme");
  assert.equal(merged.color, "blue");
  assert.equal(merged.agent.enabled, true);
  assert.equal(merged.agent.max_sessions, 2);

  // #14: Netscape & Chrome CDP cookie codecs + domain glob filtering
  assert.equal(domainMatchesGlobs("biz.yelp.com", ["*.yelp.com"]), true);
  assert.equal(domainMatchesGlobs("yelp.com", ["*.yelp.com"]), true);
  assert.equal(domainMatchesGlobs("evil-yelp.com", ["*.yelp.com"]), false);

  const cdp = parseChromeJsonCookies({
    cookies: [
      { domain: ".example.com", name: "sid", value: "s3cr3t", path: "/", secure: true, httpOnly: true, session: true, sameSite: "Lax" },
    ],
  }, { persistSessionCookies: true, nowMs: 1700000000000 });
  assert.equal(cdp.length, 1);
  assert.equal(cdp[0].isSession, false);
  assert.ok(cdp[0].expiry > 1700000000);

  const netscape = formatNetscapeCookies([
    { host: ".example.com", path: "/", name: "sid", value: "abc", isSecure: true, isHttpOnly: true, isSession: false, expiry: 1800000000 },
  ]);
  assert.ok(netscape.includes("#HttpOnly_.example.com\tTRUE\t/\tTRUE\t1800000000\tsid\tabc"));
  const roundtrip = parseNetscapeCookies(netscape);
  assert.equal(roundtrip[0].isHttpOnly, true);
  assert.equal(roundtrip[0].value, "abc");

  // #14: VPN provenance guard (ALWAYS fail closed on isContextBlocked; requires ack on VPN brand)
  assert.equal(
    checkVpnProvenanceForImport({ targetBrand: { uuid: "b1", route: { type: "direct" } }, isContextBlocked: true }).code,
    "vpn_blocked",
  );
  assert.equal(
    checkVpnProvenanceForImport({ targetBrand: { uuid: "b1", route: { type: "wireguard" } } }).code,
    "vpn_provenance_mismatch",
  );
  assert.equal(
    checkVpnProvenanceForImport({
      targetBrand: { uuid: "b1", route: { type: "wireguard" } },
      provenanceAck: { acknowledged: true, brand: "b1" },
    }).ok,
    true,
  );
  assert.equal(
    checkVpnProvenanceForImport({
      targetBrand: { uuid: "b2", route: { type: "direct" } },
      sourceProvenance: { routeType: "wireguard", hasVpnActivity: true },
    }).code,
    "vpn_provenance_mismatch",
  );

  // #48: session overrides normalization
  const ov = normalizeSessionOverrides(
    { device: "mobile", geo: { lat: 37.7749, lon: -122.4194 }, timezone: "America/Los_Angeles", accept_language: "en-US,en;q=0.9" },
    null,
  );
  assert.deepEqual(ov.viewport, { width: 390, height: 844 });
  assert.equal(ov.touch, true);
  assert.equal(ov.geo.latitude, 37.7749);
  assert.equal(ov.timezone, "America/Los_Angeles");
  assert.throws(() => normalizeSessionOverrides({ timezone: "Not/A_Real_Zone" }));
  assert.throws(() => normalizeSessionOverrides({ geo: { lat: 99, lon: 0 } }));

  // #30: eval scrubbing & truncation
  const scrubbed = scrubSensitiveStringsFromValue(
    { note: "token=HunterSecret999!", nested: ["HunterSecret999!"] },
    ["HunterSecret999!"],
  );
  assert.ok(!JSON.stringify(scrubbed).includes("HunterSecret999!"));
  assert.equal(scrubbed.nested[0], "[REDACTED]");
  const trunc = truncateEvalResult("x".repeat(500), 100);
  assert.equal(trunc.truncated, true);
  assert.ok(trunc.value.length < 100);

  // #36: backup pruning (keep newest 7)
  const prune = selectBackupsToPrune([
    "brands-2026-12-01.sqlite", "brands-2026-12-02.sqlite", "brands-2026-12-03.sqlite",
    "brands-2026-12-04.sqlite", "brands-2026-12-05.sqlite", "brands-2026-12-06.sqlite",
    "brands-2026-12-07.sqlite", "brands-2026-12-08.sqlite", "brands-2026-12-09.sqlite",
    "unrelated.txt",
  ], 7);
  assert.deepEqual(prune, ["brands-2026-12-02.sqlite", "brands-2026-12-01.sqlite"]);

  // #51: trace sanitization strips secrets & query strings
  const tr = sanitizeTraceEvent({
    method: "input.fill",
    tab_id: "t1",
    url: "https://acme.example/login?token=secret123",
    text: "my-password",
    secret_value: "top-secret",
    outcome: "done",
    ms: 42,
  });
  assert.equal(tr.url, "https://acme.example/login");
  assert.equal("text" in tr, false);
  assert.equal("secret_value" in tr, false);
});

test("Wave 7 (#11, #14, #36, #49): BrandAgentAdmin CRUD, templates, cookie/storage 0600 export/import, VPN provenance, catalog backup/restore", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "stratacat-w7-admin-"));
  const xdgDir = path.join(tmpDir, "xdg");
  const tplDir = path.join(xdgDir, "stratacat", "brand-templates");
  fs.mkdirSync(tplDir, { recursive: true });
  fs.writeFileSync(path.join(tplDir, "directory-smb.json"), JSON.stringify({
    color: "#2563eb",
    agent: { enabled: true, navigate_allow: ["https://*.yelp.com"], allow_eval: false, max_sessions: 3 },
    locale: { timezone: "America/New_York", accept_language: "en-US" },
  }));

  try {
    const ioEnv = makeFsIOUtils(tmpDir);
    const brands = new Map();
    let nextUci = 10;
    let checkpointCalls = 0;
    let restoredFrom = null;

    const BrandCatalog = {
      async init() {},
      async listBrands() { return [...brands.values()]; },
      async getBrand(uuid) { return brands.get(uuid) ?? null; },
      async createBrand(draft) {
        const uuid = `brand-${brands.size + 1}`;
        const rec = {
          uuid,
          name: draft.name,
          accent: draft.accent ?? null,
          icon: draft.icon ?? null,
          route: draft.route ?? { type: "direct" },
          userContextId: nextUci++,
          agentAllowed: false,
          allowedOrigins: [],
          frameOrigins: [],
          allowKnownEmbeds: true,
          allowSessionOrigins: false,
          allowEval: false,
          maxSessions: 4,
          defaultTtlS: 600,
          persistSessionCookies: false,
          localeDefaults: null,
          privacy: {},
        };
        brands.set(uuid, rec);
        return rec;
      },
      async updateBrand(uuid, draft) {
        const b = brands.get(uuid);
        Object.assign(b, draft);
        return b;
      },
      async getBrandAgentPolicy(uuid) {
        const b = brands.get(uuid);
        return {
          agentAllowed: b.agentAllowed, allowedOrigins: b.allowedOrigins, frameOrigins: b.frameOrigins,
          allowKnownEmbeds: b.allowKnownEmbeds, allowSessionOrigins: b.allowSessionOrigins,
          allowEval: b.allowEval, maxSessions: b.maxSessions, defaultTtlS: b.defaultTtlS,
          persistSessionCookies: b.persistSessionCookies,
        };
      },
      async setBrandAgentPolicy(uuid, p) {
        const b = brands.get(uuid);
        if (p.agentAllowed !== undefined) b.agentAllowed = p.agentAllowed;
        if (p.navigate_allow !== undefined) b.allowedOrigins = [...p.navigate_allow];
        if (p.allow_eval !== undefined) b.allowEval = p.allow_eval;
        if (p.max_sessions !== undefined) b.maxSessions = p.max_sessions;
        if (p.persist_session_cookies !== undefined) b.persistSessionCookies = p.persist_session_cookies;
        if (p.locale !== undefined) b.localeDefaults = p.locale;
      },
      async setBrandPrivacy(uuid, patch) {
        const b = brands.get(uuid);
        b.privacy = { ...b.privacy, ...patch };
      },
      async deleteBrand(uuid) { brands.delete(uuid); },
      async checkpointCatalog() { checkpointCalls++; },
      async backupCatalog(dest) {
        fs.writeFileSync(dest, Buffer.concat([Buffer.from("SQLite format 3\0"), Buffer.alloc(128)]));
        return dest;
      },
      async restoreCatalogFromFile(src) { restoredFrom = src; },
    };

    const cookieStore = [];
    const storageStore = new Map();
    const blockedContexts = new Set();

    const { BrandAgentAdmin } = loadGeckoModule(
      "overlay/browser/components/brandbrowser/BrandAgentAdmin.sys.mjs",
      {
        "resource://gre/modules/FileUtils.sys.mjs": { FileUtils: ioEnv.FileUtils },
        "resource:///modules/brandbrowser/BrandCatalog.sys.mjs": { BrandCatalog },
        "resource:///modules/brandbrowser/BrandRouter.sys.mjs": {
          BrandRouter: { isContextBlocked: uci => blockedContexts.has(uci) },
        },
        "resource:///modules/brandbrowser/core/BrandAgentAuthLogic.mjs": BrandAgentAuthLogic,
        "resource:///modules/brandbrowser/core/BrandAgentAdminLogic.mjs": BrandAgentAdminLogic,
      },
      {
        IOUtils: ioEnv.IOUtils,
        PathUtils: ioEnv.PathUtils,
        Cc: {
          "@mozilla.org/process/environment;1": {
            getService: () => ({ get: k => (k === "XDG_CONFIG_HOME" ? xdgDir : "") }),
          },
        },
        Services: {
          uuid: { generateUUID: () => ({ toString: () => `{${crypto.randomUUID()}}` }) },
          io: { newURI: s => ({ spec: s }) },
          scriptSecurityManager: { createContentPrincipal: (uri, oa) => ({ uri, originAttributes: oa }) },
          cookies: {
            getCookiesWithOriginAttributes(json) {
              const { userContextId } = JSON.parse(json);
              return cookieStore.filter(c => c.userContextId === userContextId);
            },
            add(host, p, name, value, isSecure, isHttpOnly, isSession, expiryMs, attrs, sameSite) {
              cookieStore.push({
                host, path: p, name, value, isSecure, isHttpOnly, isSession,
                expiry: Math.floor(expiryMs / 1000), userContextId: attrs.userContextId, sameSite,
              });
            },
            remove(host, name, p, attrs) {
              for (let i = cookieStore.length - 1; i >= 0; i--) {
                const c = cookieStore[i];
                if (c.host === host && c.name === name && c.path === p && c.userContextId === attrs.userContextId) {
                  cookieStore.splice(i, 1);
                }
              }
            },
          },
          domStorageManager: {
            createStorage(_win, principal) {
              const key = `${principal.originAttributes.userContextId}|${principal.uri.spec}`;
              if (!storageStore.has(key)) storageStore.set(key, new Map());
              const m = storageStore.get(key);
              return {
                get length() { return m.size; },
                key: i => [...m.keys()][i] ?? null,
                getItem: k => (m.has(k) ? m.get(k) : null),
                setItem: (k, v) => m.set(k, v),
              };
            },
          },
        },
      },
    );

    // 1. Create brand from template (#11, #49)
    const created = await BrandAgentAdmin.createBrand({ name: "Acme Plumbing", template: "directory-smb" });
    assert.equal(created.ok, true);
    assert.equal(created.brand.color, "#2563eb");
    assert.equal(created.brand.agent.enabled, true);
    assert.deepEqual([...created.brand.agent.navigate_allow], ["https://*.yelp.com"]);
    assert.equal(created.brand.locale.timezone, "America/New_York");
    assert.ok(checkpointCalls >= 1, "policy edit checkpoints catalog (#36)");

    // Missing template returns template_not_found
    await assert.rejects(
      BrandAgentAdmin.createBrand({ name: "Bad", template: "does-not-exist" }),
      err => err.agentCode === "template_not_found",
    );

    // 2. Cookie & storage export/import (#14) — never echo values in RPC reply, enforce 0600 & VPN provenance!
    cookieStore.push({
      host: "biz.yelp.com", path: "/", name: "session_id", value: "SUPER_SECRET_COOKIE_VAL",
      isSecure: true, isHttpOnly: true, isSession: false, expiry: 1900000000,
      userContextId: created.brand.user_context_id, sameSite: 1,
    });
    const cookiePath = path.join(tmpDir, "acme-cookies.json");
    const exp = await BrandAgentAdmin.exportCookies({ brand: "Acme Plumbing", format: "json", path: cookiePath });
    assert.equal(exp.count, 1);
    assert.equal(ioEnv.perms.get(cookiePath), 0o600);
    assert.ok(!JSON.stringify(exp).includes("SUPER_SECRET_COOKIE_VAL"), "cookie value never echoed in RPC response");

    const vpnBrand = await BrandAgentAdmin.createBrand({ name: "VPN Brand", network: { type: "wireguard", failClosed: true } });
    // Fails without provenance_ack
    await assert.rejects(
      BrandAgentAdmin.importCookies({ brand: "VPN Brand", format: "json", path: cookiePath }),
      err => err.agentCode === "vpn_provenance_mismatch",
    );
    // Fails when context is VPN kill-switch blocked EVEN WITH provenance_ack!
    blockedContexts.add(vpnBrand.brand.user_context_id);
    await assert.rejects(
      BrandAgentAdmin.importCookies({
        brand: "VPN Brand", format: "json", path: cookiePath,
        provenance_ack: { acknowledged: true, brand: vpnBrand.brand.uuid },
      }),
      err => err.agentCode === "vpn_blocked",
    );
    blockedContexts.delete(vpnBrand.brand.user_context_id);

    // Succeeds with explicit provenance_ack when unblocked
    const imp = await BrandAgentAdmin.importCookies({
      brand: "VPN Brand", format: "json", path: cookiePath,
      provenance_ack: { acknowledged: true, brand: vpnBrand.brand.uuid },
    });
    assert.equal(imp.imported, 1);
    assert.ok(!JSON.stringify(imp).includes("SUPER_SECRET_COOKIE_VAL"));
    assert.equal(
      cookieStore.find(c => c.userContextId === vpnBrand.brand.user_context_id && c.name === "session_id")?.value,
      "SUPER_SECRET_COOKIE_VAL",
    );

    // Storage export/import roundtrip
    const origKey = `${created.brand.user_context_id}|https://biz.yelp.com`;
    storageStore.set(origKey, new Map([["jwt", "SECRET_JWT_TOKEN"]]));
    const stPath = path.join(tmpDir, "storage.json");
    const stExp = await BrandAgentAdmin.exportStorage({ brand: "Acme Plumbing", origins: ["https://biz.yelp.com"], path: stPath });
    assert.equal(stExp.key_count, 1);
    assert.ok(!JSON.stringify(stExp).includes("SECRET_JWT_TOKEN"));

    const targetDirect = await BrandAgentAdmin.createBrand({ name: "Direct Clone" });
    const stImp = await BrandAgentAdmin.importStorage({ brand: "Direct Clone", path: stPath });
    assert.equal(stImp.imported_keys, 1);
    assert.equal(storageStore.get(`${targetDirect.brand.user_context_id}|https://biz.yelp.com`)?.get("jwt"), "SECRET_JWT_TOKEN");

    // 3. Delete requires exact confirm & stops sessions
    let stoppedBrand = null;
    await assert.rejects(
      BrandAgentAdmin.deleteBrand({ brand: "Direct Clone", confirm: "Wrong Name" }),
      err => err.agentCode === "invalid_params",
    );
    await BrandAgentAdmin.deleteBrand(
      { brand: "Direct Clone", confirm: "Direct Clone" },
      { stopBrandSessions: async uuid => { stoppedBrand = uuid; } },
    );
    assert.equal(stoppedBrand, targetDirect.brand.uuid);
    assert.equal(brands.has(targetDirect.brand.uuid), false);

    // 4. Daily backup rotation (7-day pruning) & catalog.restore header validation (#36, #11)
    const bakDir = path.join(tmpDir, "brand-backups");
    fs.mkdirSync(bakDir, { recursive: true });
    for (let d = 1; d <= 9; d++) {
      fs.writeFileSync(path.join(bakDir, `brands-2026-11-0${d}.sqlite`), "stub");
    }
    const rot = await BrandAgentAdmin.rotateDailyCatalogBackup(7);
    assert.equal(rot.created, true);
    assert.ok(rot.pruned.length >= 3);

    const badBak = path.join(tmpDir, "not-sqlite.bin");
    fs.writeFileSync(badBak, "not a sqlite file ".repeat(10));
    await assert.rejects(
      BrandAgentAdmin.restoreCatalog({ path: badBak }),
      err => err.agentCode === "invalid_params",
    );
    const rest = await BrandAgentAdmin.restoreCatalog({ path: rot.path });
    assert.equal(rest.ok, true);
    assert.equal(restoredFrom, rot.path);

    // 5. Wave 7 review regressions:
    // (a) Brand-scoped client_acl cannot operate on another brand or global catalog ops (#1)
    const scopedAcl = { client: "scoped-bot", brands: [created.brand.uuid], scopes: ["management"] };
    await assert.rejects(
      BrandAgentAdmin.exportCookies({ brand: "VPN Brand", format: "json", path: cookiePath }, { meta: { clientAcl: scopedAcl } }),
      err => err.agentCode === "unauthorized_scope",
    );
    await assert.rejects(
      BrandAgentAdmin.backupCatalog({ path: path.join(tmpDir, "denied.sqlite") }, { meta: { clientAcl: scopedAcl } }),
      err => err.agentCode === "unauthorized_scope",
    );
    await assert.rejects(
      BrandAgentAdmin.createBrand({ name: "Disallowed Global Create" }, { meta: { clientAcl: scopedAcl } }),
      err => err.agentCode === "unauthorized_scope",
    );

    // (b) VPN provenance check uses vpnBoundSince & strict provenance_ack (rejects bare {confirmed:true}) (#2)
    const prevVpnDirect = {
      name: "Former VPN",
      uuid: "u-former-vpn",
      route: { type: "direct" },
      vpnProvenance: { vpnBoundSince: 1700000000000, policyRevision: 3 },
    };
    assert.equal(
      BrandAgentAdminLogic.checkVpnProvenanceForImport({
        targetBrand: prevVpnDirect,
        provenanceAck: { confirmed: true },
      }).code,
      "vpn_provenance_mismatch",
      "bare {confirmed:true} must be rejected without brand + policy_revision",
    );
    assert.equal(
      BrandAgentAdminLogic.checkVpnProvenanceForImport({
        targetBrand: prevVpnDirect,
        provenanceAck: { confirmed: true, confirmed_brand_name: "Former VPN", expected_revision: 99 },
      }).code,
      "vpn_provenance_mismatch",
      "wrong policy_revision must be rejected",
    );
    assert.equal(
      BrandAgentAdminLogic.checkVpnProvenanceForImport({
        targetBrand: prevVpnDirect,
        provenanceAck: { confirmed: true, confirmed_brand_name: "Former VPN", expected_revision: 3 },
      }).ok,
      true,
    );

    // (c) cloneBrand & importBrand do NOT leave orphaned brands when VPN provenance fails (#7)
    const brandCountBefore = brands.size;
    await assert.rejects(
      BrandAgentAdmin.cloneBrand({ from: "VPN Brand", name: "Orphan Attempt", copy_cookies: true }),
      err => err.agentCode === "vpn_provenance_mismatch",
    );
    assert.equal(brands.size, brandCountBefore, "failed cloneBrand must not leave orphaned brand");

    const vpnArchive = path.join(tmpDir, "vpn-export.json");
    await BrandAgentAdmin.exportBrand({ brand: "VPN Brand", include: ["config", "cookies"], path: vpnArchive });
    await assert.rejects(
      BrandAgentAdmin.importBrand({ path: vpnArchive, rename: "Orphan Import" }),
      err => err.agentCode === "vpn_provenance_mismatch",
    );
    assert.equal(brands.size, brandCountBefore, "failed importBrand must not leave orphaned brand");

    // (d) Gecko 128+ millisecond cookie expiry normalizes to Unix epoch seconds in Netscape export (#14)
    cookieStore.push({
      host: "ms.yelp.com", path: "/", name: "ms_cookie", value: "v1",
      isSecure: true, isHttpOnly: false, isSession: false, expiry: 1800000000000,
      userContextId: created.brand.user_context_id, sameSite: 1,
    });
    const nsPath = path.join(tmpDir, "cookies.txt");
    await BrandAgentAdmin.exportCookies({ brand: "Acme Plumbing", format: "netscape", path: nsPath });
    const nsText = fs.readFileSync(nsPath, "utf8");
    assert.ok(nsText.includes("\t1800000000\t"), "Netscape export converts ms expiry to epoch seconds");
    assert.ok(!nsText.includes("1800000000000"), "Netscape export must not write raw millisecond expiry");

    // (e) page.evaluate scrubs object keys, base64 variants, and pre-cleared sensitive inputs (#3)
    const scrubbedKeyObj = BrandAgentAdminLogic.scrubSensitiveStringsFromValue(
      { "k_SecretPass99": btoa("SecretPass99") },
      ["SecretPass99"],
    );
    assert.deepEqual(scrubbedKeyObj, { "k_[REDACTED]": "[REDACTED]" });
    assert.equal(
      BrandAgentProtocol.validateRpcParams("page.evaluate", {
        session_id: "s1", tab_id: "t1", expression: "1", allow_sensitive_reads: true,
      }).ok,
      true,
    );

    // (f) hard_ttl_s is honored in computeSessionTimings (#15)
    const timed = BrandAgentLifecycle.computeSessionTimings({ now: 1000, ttlS: 60, hardTtlS: 300 });
    assert.equal(timed.hardExpiresAt, 1000 + 300 * 1000);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Wave 7 (#23, #30, #36, #48, #51): downloads API, scoped eval with redaction, crash recovery + encrypted session cookies, overrides, and action tracing", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "stratacat-w7-mgr-"));
  try {
    const ioEnv = makeFsIOUtils(tmpDir);
    const brandRec = {
      uuid: "b-eval",
      name: "Eval Brand",
      slug: "eval-brand",
      userContextId: 12,
      agentAllowed: true,
      allowedOrigins: ["https://acme.example"],
      frameOrigins: [],
      allowKnownEmbeds: true,
      allowSessionOrigins: false,
      allowEval: false,
      persistSessionCookies: true,
      downloadDir: tmpDir,
      uploadDir: tmpDir,
      route: { type: "direct" },
    };
    let transientGeo = null;
    const cookieJar = [
      { host: "acme.example", path: "/", name: "sess", value: "ephemeral-login-42", isSecure: true, isHttpOnly: true, isSession: true, sameSite: 1, userContextId: 12 },
    ];

    const BrandCatalog = {
      async init() {},
      getCachedBrand: u => (u === brandRec.uuid ? brandRec : null),
      getCachedBrands: () => [brandRec],
      getCachedBrandByContextId: uci => (uci === 12 ? brandRec : null),
      isDeletionPendingCached: () => false,
      registerStatusProvider: () => () => {},
      subscribe: () => () => {},
      notifyListeners() {},
      setTransientGeoOverride: (_uuid, geo) => { transientGeo = geo; },
    };

    const { BrandAgentChild } = loadGeckoModule(
      "overlay/browser/components/brandbrowser/actors/BrandAgentChild.sys.mjs",
      {
        "resource:///modules/brandbrowser/core/BrandAgentProtocol.mjs": BrandAgentProtocol,
        "resource:///modules/brandbrowser/core/BrandAgentAllowlist.mjs": BrandAgentAllowlist,
        "resource:///modules/brandbrowser/core/BrandAgentChallenges.mjs": BrandAgentChallenges,
        "resource:///modules/brandbrowser/core/BrandAgentObservers.mjs": BrandAgentObservers,
        "resource:///modules/brandbrowser/core/BrandAgentSnapshot.mjs": BrandAgentSnapshot,
        "resource:///modules/brandbrowser/core/BrandAgentAdminLogic.mjs": BrandAgentAdminLogic,
        "resource://gre/modules/Timer.sys.mjs": { setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; }, clearTimeout },
      },
    );

    const { BrandAgentManager } = loadGeckoModule(
      "overlay/browser/components/brandbrowser/BrandAgentManager.sys.mjs",
      {
        "resource://gre/modules/Timer.sys.mjs": { setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; }, clearTimeout },
        "resource:///modules/brandbrowser/BrandCatalog.sys.mjs": { BrandCatalog },
        "resource:///modules/brandbrowser/core/BrandSchema.mjs": { MIN_USER_CONTEXT_ID: 10 },
        "resource://gre/modules/FileUtils.sys.mjs": { FileUtils: ioEnv.FileUtils },
        "resource:///modules/brandbrowser/BrandAgentFileBroker.sys.mjs": { BrandAgentFileBroker: { init: async () => {}, setLeaseValidator() {}, cleanupSession: async () => {}, cancelChooserGrants() {}, shutdown: async () => {} } },
        "resource:///modules/brandbrowser/BrandTunnelManager.sys.mjs": { BrandTunnelManager: { getTunnelStatus: () => "connected" } },
        "resource:///modules/brandbrowser/BrandFileGuard.sys.mjs": {
          ensureBrandDownloadRoot: async () => tmpDir,
          ensureBrandRoots: async () => ({ uploadRoot: tmpDir, downloadRoot: tmpDir }),
          resolveBrandDownloadRoot: () => tmpDir,
          resolveBrandUploadRoot: () => tmpDir,
        },
        "resource:///modules/brandbrowser/core/BrandAgentLifecycle.mjs": BrandAgentLifecycle,
        "resource:///modules/brandbrowser/core/BrandAgentAuthLogic.mjs": BrandAgentAuthLogic,
        "resource:///modules/brandbrowser/core/BrandAgentObservers.mjs": BrandAgentObservers,
        "resource:///modules/brandbrowser/core/BrandAgentProtocol.mjs": BrandAgentProtocol,
        "resource:///modules/brandbrowser/core/BrandAgentAdminLogic.mjs": BrandAgentAdminLogic,
      },
      {
        IOUtils: ioEnv.IOUtils,
        PathUtils: ioEnv.PathUtils,
        Services: {
          appinfo: { OS: "Linux" },
          ppmm: { sharedData: Object.assign(new Map(), { flush() {} }) },
          obs: { addObserver() {}, removeObserver() {}, notifyObservers() {} },
          wm: { getMostRecentBrowserWindow: () => null, getEnumerator: () => [] },
          uuid: { generateUUID: () => ({ toString: () => `{${crypto.randomUUID()}}` }) },
          cookies: {
            getCookiesWithOriginAttributes: () => cookieJar,
            add(host, p, name, value, isSecure, isHttpOnly, isSession, expiryMs, attrs, sameSite) {
              cookieJar.push({ host, path: p, name, value, isSecure, isHttpOnly, isSession, expiry: Math.floor(expiryMs / 1000), userContextId: attrs.userContextId, sameSite });
            },
          },
        },
      },
    );

    // 1. Start session with overrides (#48) + tracing (#51)
    const started = await BrandAgentManager.startSession({
      brand: "Eval Brand",
      device: "mobile",
      geo: { lat: 40.7128, lon: -74.006, accuracy: 20 },
      timezone: "America/New_York",
      accept_language: "fr-FR,fr;q=0.9",
      trace: true,
      on_error_screenshot: true,
    });
    assert.equal(started.download_root, tmpDir);
    assert.deepEqual(transientGeo, { latitude: 40.7128, longitude: -74.006, accuracy: 20 });

    const session = BrandAgentManager._sessions.get(started.session_id);
    // _applyTabOverrides wires BrowsingContext emulation + downloadFolderOverride (#23, #48)
    let geoOverrideArg = null;
    const mockBC = {
      agentJobOwnerId: session.jobOwnerId,
      downloadFolderOverride: "",
      timezoneOverride: "",
      languageOverride: "",
      customUserAgent: "",
      overrideDPPX: 0,
      touchEventsOverride: "none",
      setRDMPaneMaxTouchPoints(n) { this._maxTouch = n; },
      setGeolocationServiceOverride(pos) { geoOverrideArg = pos; },
    };
    BrandAgentManager._applyTabOverrides(session, { browsingContext: mockBC });
    assert.equal(mockBC.downloadFolderOverride, path.join(tmpDir, session.id));
    assert.equal(mockBC.timezoneOverride, "America/New_York");
    assert.equal(mockBC.languageOverride, "fr-FR,fr;q=0.9");
    assert.equal(mockBC.touchEventsOverride, "enabled");
    assert.equal(geoOverrideArg.coords.latitude, 40.7128);

    // 2. #23 Downloads tracking, 0600 quarantine, SHA-256, downloads.list & downloads.read
    const sessDir = await BrandAgentManager.resolveAgentDownloadDirectory({ top: { agentJobOwnerId: session.jobOwnerId } });
    const csvPath = path.join(sessDir, "report.csv");
    fs.writeFileSync(csvPath, "name,total\nAcme,100\n", { mode: 0o755 });
    const fakeDl = {
      source: { url: "https://acme.example/report.csv", browsingContextId: 0 },
      target: { path: csvPath },
      contentType: "text/csv",
      currentBytes: 19,
      succeeded: true,
    };
    BrandAgentManager._handleDownloadEvent(fakeDl, "added");
    await new Promise(r => setTimeout(r, 30));
    const listed = BrandAgentManager.listDownloads(session, { since_gen: 0 });
    assert.equal(listed.downloads.length, 1);
    assert.equal(listed.downloads[0].state, "complete");
    assert.equal(listed.downloads[0].filename, "report.csv");
    assert.ok(listed.downloads[0].sha256 && listed.downloads[0].sha256.length === 64);
    assert.equal(ioEnv.perms.get(csvPath), 0o600, "downloaded file stripped of exec bit (0600)");

    const readRes = await BrandAgentManager.readDownload(session, { id: listed.downloads[0].id, max_bytes: 10 });
    assert.equal(readRes.text, "name,total");
    assert.equal(readRes.truncated, true);

    // 3. #30 page.evaluate fails with eval_disabled when brand.allowEval === false, succeeds & scrubs password when enabled
    const pwEl = {
      nodeType: 1, localName: "input", type: "password", value: "EvalSecret999!",
      getAttribute: k => (k === "type" ? "password" : null),
      children: [],
    };
    const evalChild = new BrandAgentChild();
    evalChild.contentWindow = {
      document: {
        title: "Eval Fixture",
        documentElement: { nodeType: 1, localName: "html", children: [pwEl], getAttribute: () => null },
        body: { nodeType: 1, localName: "body", children: [pwEl], getAttribute: () => null },
      },
    };
    evalChild.browsingContext = { id: 1 };
    evalChild.manager = { innerWindowId: 1 };

    mockBC.agentJobOwnerId = session.jobOwnerId;
    const mockBrowser = {
      isConnected: true,
      currentURI: { spec: "https://acme.example/eval" },
      browsingContext: mockBC,
    };
    const tabRec = {
      id: "t1", state: "active", snapshotGen: 1,
      ownerSessionId: session.id,
      tab: {
        closing: false,
        linkedBrowser: mockBrowser,
        userContextId: session.userContextId,
        getAttribute: k => (k === "usercontextid" ? String(session.userContextId) : null),
      },
      browser: mockBrowser,
      actionQueue: new BrandAgentLifecycle.TabActionQueue(),
      dialogWaiters: new Set(),
      promptBlockedWaiters: new Set(),
      activeObservers: new Set(),
    };
    session.tabs.set("t1", tabRec);
    BrandAgentManager._tabsById.set("t1", tabRec);
    BrandAgentManager._actorForTab = () => ({
      evaluateScript: (p, ctx) => evalChild.evaluateScript({ ...p, leaseEpoch: ctx.leaseEpoch }),
      performInput: async () => ({ outcome: "occluded", detail: "modal covers button" }),
    });

    await assert.rejects(
      BrandAgentManager.dispatch("page.evaluate", { session_id: session.id, tab_id: "t1", expression: "document.title" }),
      err => err.agentCode === "eval_disabled",
    );
    brandRec.allowEval = true;
    const evalOk = await BrandAgentManager.dispatch("page.evaluate", {
      session_id: session.id, tab_id: "t1", expression: `({ title: document.title, leaked: "val=EvalSecret999!" })`,
    });
    assert.equal(evalOk.outcome, "done");
    assert.equal(evalOk.value.title, "Eval Fixture");
    assert.equal(evalOk.value.leaked, "val=[REDACTED]", "sensitive field values scrubbed from eval result");

    // Review regression (#3): pre-eval capture defeats read-and-clear exfiltration + object keys scrubbed
    const clearedExfil = await BrandAgentManager.dispatch("page.evaluate", {
      session_id: session.id,
      tab_id: "t1",
      expression: `(() => { const el = document.body.children[0]; const s = el.value; el.value = ""; return { key: s, [s]: "exfil" }; })()`,
    });
    assert.equal(clearedExfil.outcome, "done");
    assert.equal(clearedExfil.value.key, "[REDACTED]", "pre-eval secret snapshot catches read-then-clear");
    assert.equal(clearedExfil.value["[REDACTED]"], "exfil", "object keys containing secrets are scrubbed");
    assert.ok(!JSON.stringify(clearedExfil).includes("EvalSecret999!"), "secret never leaks anywhere in eval result");

    // 4. #51 failing action triggers error_screenshot + sanitized trace.jsonl
    BrandAgentManager.capturePageScreenshot = async (_sess, opts) => {
      const target = await BrandAgentManager._resolveConfinedArtifactPath(session, opts.filename, "err.jpg");
      fs.writeFileSync(target, Buffer.from([0xff, 0xd8]));
      return { mime_type: "image/jpeg", width: 800, height: 500, bytes: 2, path: target };
    };
    const failedClick = await BrandAgentManager.dispatch("input.click", {
      session_id: session.id, tab_id: "t1", ref: "@e1",
    });
    assert.equal(failedClick.outcome, "occluded");
    assert.ok(failedClick.error_screenshot && fs.existsSync(failedClick.error_screenshot));
    await new Promise(r => setTimeout(r, 20));
    const traceFile = path.join(tmpDir, session.id, "traces", "trace.jsonl");
    assert.ok(fs.existsSync(traceFile));
    const traceText = fs.readFileSync(traceFile, "utf8");
    assert.ok(traceText.includes("input.click") && traceText.includes("occluded"));

    // 5. #36 Encrypted session cookie persistence & crash session recovery
    const flushed = await BrandAgentManager._flushBrandSessionCookies(brandRec.uuid);
    assert.equal(flushed, 1);
    const encFile = path.join(tmpDir, "agent-session-cookies", `${brandRec.uuid}.enc`);
    assert.ok(fs.existsSync(encFile));
    assert.ok(!fs.readFileSync(encFile).includes("ephemeral-login-42"), "encrypted cookie store is ciphertext");

    cookieJar.length = 0;
    const restoredCount = await BrandAgentManager._restoreAllPersistedSessionCookies();
    assert.equal(restoredCount, 1);
    assert.equal(cookieJar[0].value, "ephemeral-login-42");

    // Simulate crash restart: persist registry, clear in-memory _sessions, load registry, then session.attach!
    await BrandAgentManager._persistSessionRegistry();
    const regFile = path.join(tmpDir, "agent-sessions.json");
    assert.ok(!fs.readFileSync(regFile, "utf8").includes(started.session_token), "registry stores tokenHash only, never plaintext token");
    BrandAgentManager._sessions.clear();
    BrandAgentManager._jobOwnerIds.clear();
    BrandAgentManager._recoveredSessions.clear();
    await BrandAgentManager._loadRecoveredSessions();

    await assert.rejects(
      BrandAgentManager.attachSession({ session_id: started.session_id, session_token: "wrong-token" }),
      err => err.agentCode === "invalid_session_token",
    );
    const attached = await BrandAgentManager.attachSession({
      session_id: started.session_id, session_token: started.session_token,
    });
    assert.equal(attached.ok, true);
    assert.equal(attached.recovered, true);
    assert.equal(attached.lost_tabs.length, 1);

    // Stopping session restores transient geo override to null (#48)
    // Review regressions (#8, #11, #12):
    // (a) Crash recovery preserves narrowed allowed_origins (does not widen to full brand allowlist) (#8)
    const narrowStart = await BrandAgentManager.dispatch("session.start", {
      brand: brandRec.name,
      allowed_origins: ["https://acme.example"],
    });
    const narrowSess = BrandAgentManager._sessions.get(narrowStart.session_id);
    assert.equal(narrowSess.requestedNarrowOrigins, true);
    await BrandAgentManager._persistSessionRegistry();
    BrandAgentManager._sessions.clear();
    BrandAgentManager._jobOwnerIds.clear();
    BrandAgentManager._recoveredSessions.clear();
    await BrandAgentManager._loadRecoveredSessions();
    const reattached = await BrandAgentManager.attachSession({
      session_id: narrowStart.session_id,
      session_token: narrowStart.session_token,
    });
    assert.equal(reattached.recovered, true);
    const rehydratedSess = BrandAgentManager._sessions.get(narrowStart.session_id);
    assert.equal(rehydratedSess.requestedNarrowOrigins, true);
    assert.deepEqual([...rehydratedSess.allowedOrigins], ["https://acme.example"]);

    // (c) isAgentDownload recognizes tracked closed-tab downloads (#11)
    assert.equal(BrandAgentManager.isAgentDownload(fakeDl), true, "tracked download recognized even without live browsingContext");

    // (d) _clearTabOverrides resets setRDMPaneMaxTouchPoints(0) (#12)
    let touchPointsReset = null;
    mockBC.setRDMPaneMaxTouchPoints = n => { touchPointsReset = n; };
    BrandAgentManager._clearTabOverrides(mockBrowser);
    assert.equal(touchPointsReset, 0);

    await BrandAgentManager.stopSession(narrowStart.session_id);
    assert.equal(transientGeo, null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
