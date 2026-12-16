import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import crypto from "node:crypto";
import { pathToFileURL } from "node:url";

import {
  checkVpnProvenanceForImport,
  compileBrandNetworkSpec,
  decodeStructuredValue,
  domainMatchesGlobs,
  encodeStructuredValue,
  formatNetscapeCookies,
  mergeBrandTemplate,
  normalizedBrandSlug,
  normalizeCookieRecord,
  normalizeSessionOverrides,
  normalizeStorageKinds,
  parseChromeJsonCookies,
  parseNetscapeCookies,
  sanitizeOriginForQuotaDir,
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

import { loadGeckoModule as loadGeckoModuleRecursive } from "./_helpers/load_gecko_module.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

function loadGeckoModule(relPath, moduleMap = {}, globals = {}) {
  const defaultGlobals = {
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
  return loadGeckoModuleRecursive(path.join(REPO_ROOT, relPath), moduleMap, defaultGlobals);
}

function makeFsIOUtils(profileDir) {
  const perms = new Map();
  return {
    perms,
    PathUtils: {
      profileDir,
      normalize: p => path.normalize(String(p)),
      join: (...parts) => path.join(...parts),
      parent: p => path.dirname(p),
      filename: p => path.basename(p),
    },
    IOUtils: {
      async makeDirectory(p, opts = {}) {
        fs.mkdirSync(p, { recursive: true, mode: opts.permissions ?? 0o700 });
        if (opts.permissions != null) {
          perms.set(p, opts.permissions);
          fs.chmodSync(p, opts.permissions);
        }
      },
      async setPermissions(p, mode) { perms.set(p, mode); fs.chmodSync(p, mode); },
      async createUniqueFile(parent, leaf, permissions = 0o600) {
        const uniq = path.join(parent, `${leaf}.${crypto.randomBytes(4).toString("hex")}`);
        fs.writeFileSync(uniq, Buffer.alloc(0), { mode: permissions });
        perms.set(uniq, permissions);
        return uniq;
      },
      async write(p, bytes, opts = {}) {
        if (opts && opts.mode !== undefined && typeof opts.mode !== "string") {
          throw new TypeError(`IOUtils.write mode must be a WriteMode string, got ${typeof opts.mode}`);
        }
        if (opts.mode === "appendOrCreate") {
          fs.appendFileSync(p, Buffer.from(bytes));
        } else {
          fs.writeFileSync(p, Buffer.from(bytes));
        }
      },
      async read(p, opts = {}) {
        const buf = fs.readFileSync(p);
        const start = Number(opts.offset) || 0;
        const end = opts.maxBytes != null ? start + Number(opts.maxBytes) : buf.length;
        const sliced = buf.subarray(start, end);
        return new Uint8Array(sliced.buffer, sliced.byteOffset, sliced.byteLength);
      },
      async computeHexDigest(p, algo) {
        return crypto.createHash(algo).update(fs.readFileSync(p)).digest("hex");
      },
      async move(src, dest) { fs.renameSync(src, dest); },
      async remove(p, opts = {}) {
        try {
          fs.rmSync(p, { recursive: Boolean(opts.recursive), force: true });
        } catch (ex) {
          if (!opts.ignoreAbsent) throw ex;
        }
      },
      async copy(src, dest) { fs.copyFileSync(src, dest); },
      async stat(p) {
        const st = fs.statSync(p);
        return {
          type: st.isDirectory() ? "directory" : "regular",
          size: st.size,
          permissions: st.mode & 0o777,
        };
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
          slug: draft.slug ?? null,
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
          allowSensitiveReads: false,
          agentPermissions: {},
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
          allowEval: b.allowEval, allowSensitiveReads: b.allowSensitiveReads,
          agentPermissions: { ...(b.agentPermissions ?? {}) },
          maxSessions: b.maxSessions, defaultTtlS: b.defaultTtlS,
          persistSessionCookies: b.persistSessionCookies,
        };
      },
      async setBrandAgentPolicy(uuid, p) {
        const b = brands.get(uuid);
        if (p.agentAllowed !== undefined) b.agentAllowed = p.agentAllowed;
        if (p.navigate_allow !== undefined) b.allowedOrigins = [...p.navigate_allow];
        if (p.frame_allow !== undefined) b.frameOrigins = [...p.frame_allow];
        if (p.allow_known_embeds !== undefined) b.allowKnownEmbeds = p.allow_known_embeds;
        if (p.allow_session_origins !== undefined) b.allowSessionOrigins = p.allow_session_origins;
        if (p.allow_eval !== undefined) b.allowEval = p.allow_eval;
        const sensitive = p.allowSensitiveReads ?? p.allow_sensitive_reads;
        if (sensitive !== undefined) b.allowSensitiveReads = Boolean(sensitive);
        const perms = p.agentPermissions ?? p.permissions;
        if (perms !== undefined) b.agentPermissions = { ...perms };
        const maxS = p.maxSessions ?? p.max_sessions_per_brand ?? p.max_sessions;
        if (maxS !== undefined) b.maxSessions = maxS;
        if (p.default_ttl_s !== undefined) b.defaultTtlS = p.default_ttl_s;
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
        Ci: { nsIFile: {}, nsIZipWriter: {}, nsIArrayBufferInputStream: {} },
        Cc: {
          "@mozilla.org/file/local;1": {
            createInstance: () => ({ path: "", initWithPath(p) { this.path = p; } }),
          },
          "@mozilla.org/io/arraybuffer-input-stream;1": {
            createInstance: () => ({ bytes: new Uint8Array(0), setData(buf, off, len) { this.bytes = new Uint8Array(buf, off, len); } }),
          },
          "@mozilla.org/zipwriter;1": {
            createInstance() {
              const entries = [];
              let targetPath = "";
              return {
                COMPRESSION_DEFAULT: 6,
                open(file) { targetPath = file.path; },
                addEntryDirectory(name) { entries.push(Buffer.from(name)); },
                addEntryFile(name, _c, file) { entries.push(Buffer.from(name), fs.readFileSync(file.path)); },
                addEntryStream(name, _t, _c, stream) { entries.push(Buffer.from(name), Buffer.from(stream.bytes)); },
                close() {
                  fs.writeFileSync(targetPath, Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), ...entries]));
                },
              };
            },
          },
        },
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
    // v1.4 isolation: geo overrides are strictly per leased BrowsingContext, never leaked brand-wide.
    assert.equal(transientGeo, null);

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

    // Phase R1b regressions (#15/#23, #51, allowSensitiveReads + captureTabDelta on page.evaluate):
    const r1bStart = await BrandAgentManager.dispatch("session.start", {
      brand: brandRec.name,
      trace: true,
    });
    const r1bSess = BrandAgentManager._sessions.get(r1bStart.session_id);
    const r1bTabRec = {
      id: "t-r1b", state: "active", snapshotGen: 1, leaseEpoch: r1bSess.leaseEpoch,
      ownerSessionId: r1bSess.id,
      tab: {
        closing: false,
        linkedBrowser: mockBrowser,
        userContextId: r1bSess.userContextId,
        getAttribute: k => (k === "usercontextid" ? String(r1bSess.userContextId) : null),
      },
      browser: mockBrowser,
      actionQueue: new BrandAgentLifecycle.TabActionQueue(),
      dialogWaiters: new Set(),
      promptBlockedWaiters: new Set(),
      activeObservers: new Set(),
    };
    mockBC.agentJobOwnerId = r1bSess.jobOwnerId;
    r1bSess.tabs.set("t-r1b", r1bTabRec);
    BrandAgentManager._tabsById.set("t-r1b", r1bTabRec);

    // (a) downloads.list / downloads.read cursor paging + tab_id attribution
    const dlDir = path.join(tmpDir, r1bSess.id);
    fs.mkdirSync(dlDir, { recursive: true });
    const dl1Path = path.join(dlDir, "first.txt");
    const dl2Path = path.join(dlDir, "second.txt");
    fs.writeFileSync(dl1Path, "ABCDEFGHIJ");
    fs.writeFileSync(dl2Path, "0123456789");
    BrandAgentManager._handleDownloadEvent({
      source: { url: "https://acme.example/1.txt", browsingContext: mockBC },
      target: { path: dl1Path }, contentType: "text/plain", succeeded: true, currentBytes: 10,
    }, "added");
    BrandAgentManager._handleDownloadEvent({
      source: { url: "https://acme.example/2.txt", browsingContext: mockBC },
      target: { path: dl2Path }, contentType: "text/plain", succeeded: true, currentBytes: 10,
    }, "added");
    await new Promise(r => setTimeout(r, 30));
    const page1 = await BrandAgentManager.dispatch("downloads.list", { session_id: r1bSess.id, limit: 1, cursor: 0 });
    assert.equal(page1.downloads.length, 1);
    assert.equal(page1.downloads[0].tab_id, "t-r1b");
    assert.equal(page1.next_cursor, 1);
    const page2 = await BrandAgentManager.dispatch("downloads.list", { session_id: r1bSess.id, limit: 1, cursor: page1.next_cursor });
    assert.equal(page2.downloads.length, 1);
    assert.equal(page2.downloads[0].tab_id, "t-r1b");
    assert.equal(page2.next_cursor, null);
    const chunk1 = await BrandAgentManager.dispatch("downloads.read", { session_id: r1bSess.id, id: page1.downloads[0].id, max_bytes: 4, cursor: 0 });
    assert.equal(chunk1.text, "ABCD");
    assert.equal(chunk1.truncated, true);
    assert.equal(chunk1.next_cursor, 4);
    const chunk2 = await BrandAgentManager.dispatch("downloads.read", { session_id: r1bSess.id, id: page1.downloads[0].id, max_bytes: 10, cursor: chunk1.next_cursor });
    assert.equal(chunk2.text, "EFGHIJ");
    assert.equal(chunk2.truncated, false);

    // (b) page.evaluate forwards allowSensitiveReads from policy & returns new_tabs (captureTabDelta: true)
    let capturedAllowSensitive = null;
    BrandAgentManager._actorForTab = () => ({
      async evaluateScript(p) {
        capturedAllowSensitive = p.allowSensitiveReads;
        r1bSess.events.emit("tab_opened", { tab_id: "t-popup", opener_tab_id: "t-r1b", url: "https://acme.example/pop" });
        return { outcome: "done", value: "ok" };
      },
      async releaseInput() { return { outcome: "done" }; },
    });
    brandRec.allowEval = true;
    brandRec.allowSensitiveReads = false;
    const evalDelta = await BrandAgentManager.dispatch("page.evaluate", {
      session_id: r1bSess.id, tab_id: "t-r1b", expression: "1+1", allow_sensitive_reads: true,
    });
    assert.equal(capturedAllowSensitive, false, "policyEnforcer gates allowSensitiveReads even if caller requests true");
    assert.equal(evalDelta.new_tabs?.[0]?.tab_id, "t-popup", "page.evaluate captures tab delta");

    // (c) session.stop writes native ZIP archive at download_root/traces/<session_id>.zip (#51)
    await new Promise(r => setTimeout(r, 30));
    await BrandAgentManager.stopSession(r1bSess.id);
    const traceZip = path.join(tmpDir, "traces", `${r1bSess.id}.zip`);
    assert.ok(fs.existsSync(traceZip), "trace ZIP archive written on session stop");
    const zipBytes = fs.readFileSync(traceZip);
    assert.equal(zipBytes[0], 0x50);
    assert.equal(zipBytes[1], 0x4b);
    assert.equal(zipBytes[2], 0x03);
    assert.equal(zipBytes[3], 0x04);
    assert.ok(zipBytes.includes(Buffer.from("trace.jsonl")), "trace ZIP includes trace.jsonl entry");
  } finally {
    try { await BrandAgentManager.shutdown(); } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function createMockIndexedDBEnv() {
  // Map key: `${uci}|${origin}|${storage}|${dbName}` -> { name, version, storage, stores: Map<name, storeDef> }
  const databases = new Map();
  let openConnections = 0;
  const openCalls = [];

  function serializeKey(k) {
    if (k instanceof Date) return `D:${k.getTime()}`;
    if (k instanceof Uint8Array) return `U:${Buffer.from(k).toString("hex")}`;
    if (k instanceof ArrayBuffer) return `B:${Buffer.from(k).toString("hex")}`;
    if (Array.isArray(k)) return `A:[${k.map(serializeKey).join(",")}]`;
    return `P:${typeof k}:${String(k)}`;
  }

  function extractPath(obj, kp) {
    if (Array.isArray(kp)) return kp.map(p => extractPath(obj, p));
    let cur = obj;
    for (const seg of String(kp).split(".")) {
      if (cur == null || typeof cur !== "object") return undefined;
      cur = cur[seg];
    }
    return cur;
  }

  function cloneVal(v) {
    return structuredClone(v);
  }

  function makeStoreHandle(storeDef, mode, txHooks) {
    return {
      get name() { return storeDef.name; },
      get keyPath() { return storeDef.keyPath; },
      get autoIncrement() { return storeDef.autoIncrement; },
      get indexNames() { return [...storeDef.indexes.keys()]; },
      createIndex(name, keyPath, opts = {}) {
        storeDef.indexes.set(name, {
          name,
          keyPath: Array.isArray(keyPath) ? [...keyPath] : keyPath,
          unique: Boolean(opts.unique),
          multiEntry: Boolean(opts.multiEntry),
        });
        return this.index(name);
      },
      index(name) {
        const idx = storeDef.indexes.get(name);
        if (!idx) throw new Error(`Index not found: ${name}`);
        return { ...idx };
      },
      openCursor() {
        const req = { result: null, error: null, onsuccess: null, onerror: null };
        const entries = [...storeDef.records.values()];
        let idx = 0;
        const step = () => {
          queueMicrotask(() => {
            if (idx >= entries.length) {
              req.result = null;
              req.onsuccess?.({ target: req });
              txHooks.finishRequest();
              return;
            }
            const cur = entries[idx++];
            req.result = {
              key: cloneVal(cur.key),
              primaryKey: cloneVal(cur.key),
              value: cloneVal(cur.value),
              continue: () => step(),
            };
            req.onsuccess?.({ target: req });
          });
        };
        txHooks.startRequest();
        step();
        return req;
      },
      getKey(key) {
        const req = { result: undefined, error: null, onsuccess: null, onerror: null };
        const sk = serializeKey(key);
        txHooks.startRequest();
        queueMicrotask(() => {
          const found = storeDef.records.get(sk);
          req.result = found ? cloneVal(found.key) : undefined;
          req.onsuccess?.({ target: req });
          txHooks.finishRequest();
        });
        return req;
      },
      add(value, key) {
        return this._write(value, key, false);
      },
      put(value, key) {
        return this._write(value, key, true);
      },
      _write(value, key, allowOverwrite) {
        if (mode !== "readwrite") {
          throw new Error("Transaction is readonly");
        }
        const hasKeyPath = storeDef.keyPath !== null && storeDef.keyPath !== undefined;
        if (hasKeyPath && key !== undefined) {
          const err = new Error("The object store uses in-line keys and the key parameter was provided");
          err.name = "DataError";
          throw err;
        }
        let resolvedKey;
        if (hasKeyPath) {
          resolvedKey = extractPath(value, storeDef.keyPath);
          if (resolvedKey === undefined && storeDef.autoIncrement) {
            resolvedKey = ++storeDef.nextAutoKey;
            if (typeof storeDef.keyPath === "string" && !storeDef.keyPath.includes(".")) {
              value = { ...value, [storeDef.keyPath]: resolvedKey };
            }
          }
        } else {
          resolvedKey = key !== undefined ? key : (storeDef.autoIncrement ? ++storeDef.nextAutoKey : undefined);
        }
        if (resolvedKey === undefined) {
          const err = new Error("Missing key for out-of-line object store");
          err.name = "DataError";
          throw err;
        }
        const sk = serializeKey(resolvedKey);
        const req = { result: undefined, error: null, onsuccess: null, onerror: null };
        txHooks.startRequest();
        queueMicrotask(() => {
          if (!allowOverwrite && storeDef.records.has(sk)) {
            const err = new Error(`Key already exists: ${sk}`);
            err.name = "ConstraintError";
            req.error = err;
            let prevented = false;
            req.onerror?.({ target: req, preventDefault: () => { prevented = true; }, stopPropagation() {} });
            if (!prevented) {
              txHooks.fail(err);
            }
            txHooks.finishRequest();
            return;
          }
          storeDef.records.set(sk, { key: cloneVal(resolvedKey), value: cloneVal(value) });
          req.result = cloneVal(resolvedKey);
          req.onsuccess?.({ target: req });
          txHooks.finishRequest();
        });
        return req;
      },
    };
  }

  function makeDbHandle(dbRec) {
    let closed = false;
    openConnections += 1;
    const handle = {
      get name() { return dbRec.name; },
      get version() { return dbRec.version; },
      get objectStoreNames() { return [...dbRec.stores.keys()]; },
      createObjectStore(name, opts = {}) {
        const storeDef = {
          name,
          keyPath: opts.keyPath ?? null,
          autoIncrement: Boolean(opts.autoIncrement),
          nextAutoKey: 0,
          indexes: new Map(),
          records: new Map(),
        };
        dbRec.stores.set(name, storeDef);
        return makeStoreHandle(storeDef, "readwrite", { startRequest() {}, finishRequest() {}, fail() {} });
      },
      transaction(storeNames, mode = "readonly") {
        const names = Array.isArray(storeNames) ? storeNames : [storeNames];
        for (const n of names) {
          if (!dbRec.stores.has(n)) {
            const err = new Error(`Object store not found: ${n}`);
            err.name = "NotFoundError";
            throw err;
          }
        }
        let pending = 0;
        let failed = null;
        let settled = false;
        const tx = {
          mode,
          error: null,
          oncomplete: null,
          onerror: null,
          onabort: null,
          abort() {
            if (settled) return;
            settled = true;
            const err = new Error("Transaction aborted");
            err.name = "AbortError";
            tx.error = err;
            queueMicrotask(() => tx.onabort?.({ target: tx }));
          },
          objectStore(name) {
            if (!names.includes(name)) throw new Error(`Store ${name} not in transaction scope`);
            return makeStoreHandle(dbRec.stores.get(name), mode, {
              startRequest() { pending += 1; },
              finishRequest() {
                pending -= 1;
                if (pending === 0 && !settled) {
                  queueMicrotask(() => {
                    if (pending === 0 && !settled) {
                      settled = true;
                      if (failed) {
                        tx.error = failed;
                        tx.onerror?.({ target: tx });
                      } else {
                        tx.oncomplete?.({ target: tx });
                      }
                    }
                  });
                }
              },
              fail(err) { failed = err; },
            });
          },
        };
        queueMicrotask(() => {
          if (pending === 0 && !settled) {
            settled = true;
            tx.oncomplete?.({ target: tx });
          }
        });
        return tx;
      },
      close() {
        if (!closed) {
          closed = true;
          openConnections -= 1;
        }
      },
    };
    return handle;
  }

  const factory = {
    openForPrincipal(principal, dbName, versionOrOptions) {
      const uci = Number(principal?.originAttributes?.userContextId ?? 0);
      const origin = new URL(principal.uri.spec).origin;
      const version = typeof versionOrOptions === "number"
        ? versionOrOptions
        : versionOrOptions?.version;
      const storage = typeof versionOrOptions === "object" && versionOrOptions?.storage
        ? versionOrOptions.storage
        : "default";
      openCalls.push({ uci, origin, dbName, version, storage });
      const key = `${uci}|${origin}|${storage}|${dbName}`;
      const req = { result: null, error: null, transaction: null, onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null };

      queueMicrotask(() => {
        const existing = databases.get(key);
        if (existing && version !== undefined && version < existing.version) {
          const err = new Error(`Requested version ${version} < existing version ${existing.version}`);
          err.name = "VersionError";
          req.error = err;
          req.onerror?.({ target: req });
          return;
        }
        const needsCreate = !existing;
        const targetVer = version ?? (existing ? existing.version : 1);
        const needsUpgrade = needsCreate || targetVer > existing.version;
        const dbRec = existing ?? { name: dbName, version: targetVer, storage, stores: new Map() };
        const prevVersion = existing?.version ?? 0;
        if (needsUpgrade) {
          dbRec.version = targetVer;
          if (needsCreate) {
            databases.set(key, dbRec);
          }
          const handle = makeDbHandle(dbRec);
          let aborted = false;
          const upgradeTx = {
            abort() { aborted = true; },
            objectStore(name) {
              return makeStoreHandle(dbRec.stores.get(name), "readwrite", { startRequest() {}, finishRequest() {}, fail() {} });
            },
          };
          req.result = handle;
          req.transaction = upgradeTx;
          req.onupgradeneeded?.({ target: req, oldVersion: prevVersion, newVersion: targetVer });
          req.transaction = null;
          if (aborted) {
            handle.close();
            if (needsCreate) {
              databases.delete(key);
            } else {
              dbRec.version = prevVersion;
            }
            const err = new Error("Upgrade aborted");
            err.name = "AbortError";
            req.result = null;
            req.error = err;
            req.onerror?.({ target: req });
            return;
          }
          req.onsuccess?.({ target: req });
          return;
        }
        req.result = makeDbHandle(dbRec);
        req.onsuccess?.({ target: req });
      });
      return req;
    },
  };

  return {
    factory,
    databases,
    openCalls,
    get openConnections() { return openConnections; },
    seedDatabase({ uci, origin, storage = "default", name, version = 1, stores = [] }) {
      const key = `${uci}|${origin}|${storage}|${name}`;
      const storeMap = new Map();
      for (const s of stores) {
        const indexMap = new Map();
        for (const idx of s.indexes ?? []) {
          indexMap.set(idx.name, { ...idx });
        }
        const recordMap = new Map();
        for (const rec of s.records ?? []) {
          recordMap.set(serializeKey(rec.key), { key: cloneVal(rec.key), value: cloneVal(rec.value) });
        }
        storeMap.set(s.name, {
          name: s.name,
          keyPath: s.keyPath ?? null,
          autoIncrement: Boolean(s.autoIncrement),
          nextAutoKey: s.records?.length ?? 0,
          indexes: indexMap,
          records: recordMap,
        });
      }
      databases.set(key, { name, version, storage, stores: storeMap });
    },
    getDatabase({ uci, origin, storage = "default", name }) {
      return databases.get(`${uci}|${origin}|${storage}|${name}`) ?? null;
    },
  };
}

test("R3b pure logic: normalizedBrandSlug, mergeBrandTemplate, compileBrandNetworkSpec, storage kinds, structured value codec, sanitizeTraceEvent", () => {
  // Slug normalization
  assert.equal(normalizedBrandSlug("Acme Plumbing"), "acme-plumbing");
  assert.equal(normalizedBrandSlug("  Café  Client #2! "), "cafe-client-2");
  assert.equal(normalizedBrandSlug(""), "");

  // Template-only create & override precedence + max_sessions alias coherence
  const tplOnly = mergeBrandTemplate(
    { name: "Template Co", color: "#111111", agent: { max_sessions: 3 } },
    { template: "tpl" },
  );
  assert.equal(tplOnly.name, "Template Co");
  const blankOverride = mergeBrandTemplate(
    { name: "Template Co", agent: { max_sessions_per_brand: 5 } },
    { template: "tpl", name: "   ", agent: { max_sessions: 2 } },
  );
  assert.equal(blankOverride.name, "Template Co");
  assert.equal(blankOverride.agent.max_sessions, 2);
  assert.equal(blankOverride.agent.max_sessions_per_brand, 2);
  const explicitOverride = mergeBrandTemplate(
    { name: "Template Co" },
    { template: "tpl", name: "Override Co", agent: { max_sessions_per_brand: 6 } },
  );
  assert.equal(explicitOverride.name, "Override Co");
  assert.equal(explicitOverride.agent.max_sessions, 6);

  // #11 compileBrandNetworkSpec: direct, vpn:<id>, openvpn, proxy, native routes
  assert.deepEqual(compileBrandNetworkSpec(undefined), { type: "direct" });
  assert.deepEqual(compileBrandNetworkSpec(null), { type: "direct" });
  assert.deepEqual(compileBrandNetworkSpec({ route: "direct" }), { type: "direct" });
  assert.deepEqual(compileBrandNetworkSpec({ route: "vpn:us-east" }), {
    type: "wireguard",
    id: "us-east",
    failClosed: true,
  });
  assert.deepEqual(compileBrandNetworkSpec({ route: "vpn:eu-1", failClosed: false }), {
    type: "wireguard",
    id: "eu-1",
    failClosed: false,
  });
  assert.deepEqual(compileBrandNetworkSpec({ route: "vpn:eu-ovpn", type: "openvpn" }), {
    type: "openvpn",
    id: "eu-ovpn",
    failClosed: true,
  });
  assert.deepEqual(compileBrandNetworkSpec({ route: "vpn:eu-ovpn2", openvpn: true }), {
    type: "openvpn",
    id: "eu-ovpn2",
    failClosed: true,
  });
  const shaId = "a".repeat(64);
  assert.deepEqual(compileBrandNetworkSpec({ route: `vpn:${shaId}` }), {
    type: "wireguard",
    id: shaId,
    configId: shaId,
    failClosed: true,
  });
  assert.deepEqual(
    compileBrandNetworkSpec({
      proxy: { type: "socks5", host: "127.0.0.1", port: 1080, username: "alice", password: "pw" },
    }),
    {
      type: "socks5",
      host: "127.0.0.1",
      port: 1080,
      username: "alice",
      password: "pw",
      failClosed: true,
    },
  );
  assert.deepEqual(
    compileBrandNetworkSpec({
      proxy: { type: "http", host: "proxy.internal", port: "8080", failClosed: false },
    }),
    {
      type: "http",
      host: "proxy.internal",
      port: 8080,
      failClosed: false,
    },
  );
  assert.deepEqual(compileBrandNetworkSpec({ type: "direct" }), { type: "direct" });
  assert.deepEqual(compileBrandNetworkSpec({ type: "wireguard", configId: "abc123" }), {
    type: "wireguard",
    configId: "abc123",
    failClosed: true,
  });
  assert.deepEqual(compileBrandNetworkSpec({ type: "socks5", host: "10.0.0.2", port: 1080 }), {
    type: "socks5",
    host: "10.0.0.2",
    port: 1080,
    failClosed: true,
  });

  // #11 compileBrandNetworkSpec rejects invalid specs with invalid_params
  for (const bad of [
    { route: "tor:exit" },
    { route: "vpn:" },
    { route: "vpn:../escape" },
    { route: "direct", proxy: { type: "socks5", host: "127.0.0.1", port: 1080 } },
    { proxy: { type: "socks5", host: "127.0.0.1", port: 0 } },
    { proxy: { type: "socks5", host: "127.0.0.1", port: 65536 } },
    { proxy: { type: "socks5", host: "127.0.0.1", port: 12.5 } },
    { proxy: { type: "socks5", host: "", port: 1080 } },
    { proxy: { type: "ftp", host: "127.0.0.1", port: 21 } },
    { type: "bogus" },
    {},
    "direct",
  ]) {
    assert.throws(
      () => compileBrandNetworkSpec(bad),
      err => err.agentCode === "invalid_params",
      `Expected invalid_params for ${JSON.stringify(bad)}`,
    );
  }

  // Storage kinds validation & QuotaManager origin sanitization
  assert.deepEqual(normalizeStorageKinds(undefined), ["localStorage", "indexedDB"]);
  assert.deepEqual(normalizeStorageKinds(["localStorage"]), ["localStorage"]);
  assert.deepEqual(normalizeStorageKinds(["indexedDB", "localStorage", "indexedDB"]), ["indexedDB", "localStorage"]);
  assert.throws(() => normalizeStorageKinds([]), err => err.agentCode === "invalid_params");
  assert.throws(() => normalizeStorageKinds(["cookies"]), err => err.agentCode === "invalid_params");
  assert.equal(sanitizeOriginForQuotaDir("https://biz.yelp.com"), "https+++biz.yelp.com");
  assert.equal(sanitizeOriginForQuotaDir("http://localhost:8080"), "http+++localhost+8080");

  // Structured value encoding/decoding round-trip (Date, Uint8Array, ArrayBuffer, RegExp, Map, Set, BigInt, JSON)
  const sampleDate = new Date("2026-05-15T10:20:30.456Z");
  const sampleBytes = new Uint8Array([0, 1, 127, 128, 255]);
  const sampleBuf = new Uint8Array([10, 20, 30, 40]).buffer;
  const sampleRegex = /^acme-\d+$/giu;
  const sampleMap = new Map([["created", sampleDate], ["bin", sampleBytes]]);
  const sampleSet = new Set(["a", 42, sampleRegex]);
  const complex = {
    str: "hello",
    num: 3.14,
    nan: Number.NaN,
    inf: Number.POSITIVE_INFINITY,
    undef: undefined,
    big: 9007199254740993n,
    date: sampleDate,
    bytes: sampleBytes,
    buf: sampleBuf,
    regex: sampleRegex,
    map: sampleMap,
    set: sampleSet,
    nested: [{ __stratacat_idb_type__: "literal-user-field", ok: true }],
  };
  const encoded = JSON.parse(JSON.stringify(encodeStructuredValue(complex)));
  const decoded = decodeStructuredValue(encoded);
  assert.equal(decoded.str, "hello");
  assert.equal(decoded.num, 3.14);
  assert.ok(Number.isNaN(decoded.nan));
  assert.equal(decoded.inf, Number.POSITIVE_INFINITY);
  assert.equal(decoded.undef, undefined);
  assert.equal(decoded.big, 9007199254740993n);
  assert.ok(decoded.date instanceof Date);
  assert.equal(decoded.date.toISOString(), sampleDate.toISOString());
  assert.ok(decoded.bytes instanceof Uint8Array);
  assert.deepEqual([...decoded.bytes], [...sampleBytes]);
  assert.ok(decoded.buf instanceof ArrayBuffer);
  assert.deepEqual([...new Uint8Array(decoded.buf)], [10, 20, 30, 40]);
  assert.ok(decoded.regex instanceof RegExp);
  assert.equal(decoded.regex.source, sampleRegex.source);
  assert.equal(decoded.regex.flags, sampleRegex.flags);
  assert.ok(decoded.map instanceof Map);
  assert.equal(decoded.map.get("created").toISOString(), sampleDate.toISOString());
  assert.deepEqual([...decoded.map.get("bin")], [...sampleBytes]);
  assert.ok(decoded.set instanceof Set);
  assert.equal(decoded.set.has("a"), true);
  assert.equal(decoded.set.has(42), true);
  assert.deepEqual(decoded.nested, [{ __stratacat_idb_type__: "literal-user-field", ok: true }]);

  // Prototype pollution blocked in structured decode
  const polluted = decodeStructuredValue(JSON.parse('{"__proto__":{"polluted":true},"safe":1}'));
  assert.equal(({}).polluted, undefined);
  assert.equal(polluted.safe, 1);

  // sanitizeTraceEvent accepts BOTH { total, errors, in_flight, captured_bodies } and { total_requests, failed_requests, in_flight, captured_bodies }
  const trShort = sanitizeTraceEvent({
    method: "tab.navigate",
    network_summary: { total: 12, errors: 3, in_flight: 1, captured_bodies: 4 },
  });
  assert.deepEqual(trShort.network_summary, {
    total: 12,
    errors: 3,
    total_requests: 12,
    failed_requests: 3,
    in_flight: 1,
    captured_bodies: 4,
  });
  const trRing = sanitizeTraceEvent({
    method: "tab.navigate",
    network_summary: { total_requests: 9, failed_requests: 2, in_flight: 0, captured_bodies: 5 },
  });
  assert.deepEqual(trRing.network_summary, {
    total: 9,
    errors: 2,
    total_requests: 9,
    failed_requests: 2,
    in_flight: 0,
    captured_bodies: 5,
  });
});

test("R3b BrandAgentAdmin: slug lookup, template-only create, network DSL, permissions/allow_sensitive_reads, fail-closed restoreCatalog, IndexedDB + localStorage kinds", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "stratacat-r3b-admin-"));
  const xdgDir = path.join(tmpDir, "xdg");
  const tplDir = path.join(xdgDir, "stratacat", "brand-templates");
  fs.mkdirSync(tplDir, { recursive: true });
  fs.writeFileSync(path.join(tplDir, "named-vpn.json"), JSON.stringify({
    name: "Template VPN Brand",
    color: "#10b981",
    network: { route: "vpn:tpl-us-east" },
    agent: {
      enabled: true,
      navigate_allow: ["https://app.example"],
      allow_sensitive_reads: true,
      permissions: { notifications: "allow", geolocation: "deny" },
      max_sessions_per_brand: 6,
    },
  }));
  fs.writeFileSync(path.join(tplDir, "nameless.json"), JSON.stringify({
    color: "#3b82f6",
  }));

  try {
    const ioEnv = makeFsIOUtils(tmpDir);
    const brands = new Map();
    let nextUci = 20;
    let backupShouldFail = false;
    let restoreCalls = 0;

    const BrandCatalog = {
      async init() {},
      async listBrands() { return [...brands.values()]; },
      async getBrand(uuid) { return brands.get(uuid) ?? null; },
      async createBrand(draft) {
        const uuid = `brand-${brands.size + 1}`;
        const rec = {
          uuid,
          name: draft.name,
          slug: draft.slug ?? null,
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
          allowSensitiveReads: false,
          agentPermissions: {},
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
          allowEval: b.allowEval, allowSensitiveReads: b.allowSensitiveReads,
          agentPermissions: { ...(b.agentPermissions ?? {}) },
          maxSessions: b.maxSessions, defaultTtlS: b.defaultTtlS,
          persistSessionCookies: b.persistSessionCookies,
        };
      },
      async setBrandAgentPolicy(uuid, p) {
        const b = brands.get(uuid);
        if (p.agentAllowed !== undefined) b.agentAllowed = p.agentAllowed;
        if (p.navigate_allow !== undefined) b.allowedOrigins = [...p.navigate_allow];
        if (p.frame_allow !== undefined) b.frameOrigins = [...p.frame_allow];
        if (p.allow_eval !== undefined) b.allowEval = p.allow_eval;
        const sensitive = p.allowSensitiveReads ?? p.allow_sensitive_reads;
        if (sensitive !== undefined) b.allowSensitiveReads = Boolean(sensitive);
        const perms = p.agentPermissions ?? p.permissions;
        if (perms !== undefined) b.agentPermissions = { ...perms };
        const maxS = p.maxSessions ?? p.max_sessions_per_brand ?? p.max_sessions;
        if (maxS !== undefined) b.maxSessions = maxS;
        if (p.persist_session_cookies !== undefined) b.persistSessionCookies = p.persist_session_cookies;
        if (p.locale !== undefined) b.localeDefaults = p.locale;
      },
      async deleteBrand(uuid) { brands.delete(uuid); },
      async checkpointCatalog() {},
      async backupCatalog(dest) {
        if (backupShouldFail) {
          throw new Error("ENOSPC: no space left on device");
        }
        fs.writeFileSync(dest, Buffer.concat([Buffer.from("SQLite format 3\0"), Buffer.alloc(128)]));
        return dest;
      },
      async restoreCatalogFromFile() { restoreCalls += 1; },
    };

    const cookieStore = [];
    const storageStore = new Map();
    const idbEnv = createMockIndexedDBEnv();
    let sqliteOpenCount = 0;
    const sqliteOpenCalls = [];
    let sandboxCalls = 0;

    const mockSqlite = {
      async openConnection(opts) {
        sqliteOpenCalls.push(opts);
        assert.equal(opts.readOnly, true, "IndexedDB sqlite enumeration must open readOnly:true");
        sqliteOpenCount += 1;
        const dbName = fs.readFileSync(opts.path, "utf8").trim();
        return {
          async execute(sql) {
            if (sql === "PRAGMA integrity_check") {
              return [{ getResultByName: col => (col === "integrity_check" ? "ok" : null) }];
            }
            if (sql.includes("sqlite_master")) {
              return [{ getResultByName: col => (col === "name" ? "brands" : null) }];
            }
            assert.equal(sql, "SELECT name FROM database");
            return [{ getResultByName: col => (col === "name" ? dbName : null) }];
          },
          async close() {
            sqliteOpenCount -= 1;
          },
        };
      },
    };

    const { BrandAgentAdmin } = loadGeckoModule(
      "overlay/browser/components/brandbrowser/BrandAgentAdmin.sys.mjs",
      {
        "resource://gre/modules/FileUtils.sys.mjs": { FileUtils: ioEnv.FileUtils },
        "resource:///modules/brandbrowser/BrandCatalog.sys.mjs": { BrandCatalog },
        "resource:///modules/brandbrowser/BrandRouter.sys.mjs": {
          BrandRouter: { isContextBlocked: () => false },
        },
        "resource:///modules/brandbrowser/core/BrandAgentAuthLogic.mjs": BrandAgentAuthLogic,
        "resource:///modules/brandbrowser/core/BrandAgentAdminLogic.mjs": BrandAgentAdminLogic,
      },
      {
        IOUtils: ioEnv.IOUtils,
        PathUtils: ioEnv.PathUtils,
        Cu: {
          Sandbox(principal, opts) {
            sandboxCalls += 1;
            assert.equal(principal.isSystemPrincipal, true);
            assert.deepEqual([...opts.wantGlobalProperties], ["indexedDB"]);
            return { indexedDB: idbEnv.factory };
          },
        },
        Cc: {
          "@mozilla.org/process/environment;1": {
            getService: () => ({ get: k => (k === "XDG_CONFIG_HOME" ? xdgDir : "") }),
          },
        },
        Services: {
          appinfo: { OS: "Linux" },
          uuid: { generateUUID: () => ({ toString: () => `{${crypto.randomUUID()}}` }) },
          io: { newURI: s => ({ spec: s }) },
          scriptSecurityManager: {
            getSystemPrincipal: () => ({ isSystemPrincipal: true }),
            createContentPrincipal: (uri, oa) => ({
              uri,
              originAttributes: oa,
              originSuffix: oa?.userContextId ? `^userContextId=${oa.userContextId}` : "",
            }),
          },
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
    BrandAgentAdmin._sqlite = mockSqlite;

    // 1. Template-only brand.create({ template }) + compiled network DSL + permissions/allow_sensitive_reads/max_sessions_per_brand
    const tplCreated = await BrandAgentAdmin.createBrand({ template: "named-vpn" });
    assert.equal(tplCreated.ok, true);
    assert.equal(tplCreated.brand.name, "Template VPN Brand");
    assert.equal(tplCreated.brand.slug, "template-vpn-brand");
    assert.deepEqual({ ...tplCreated.brand.route }, {
      type: "wireguard",
      id: "tpl-us-east",
      failClosed: true,
    });
    assert.equal(tplCreated.brand.agent.allow_sensitive_reads, true);
    assert.deepEqual({ ...tplCreated.brand.agent.permissions }, { notifications: "allow", geolocation: "deny" });
    assert.equal(tplCreated.brand.agent.max_sessions, 6);
    assert.equal(tplCreated.brand.agent.max_sessions_per_brand, 6);

    // Explicit name override takes precedence over template name
    const overrideCreated = await BrandAgentAdmin.createBrand({
      template: "named-vpn",
      name: "Explicit Override Brand",
      slug: "custom-override-slug",
    });
    assert.equal(overrideCreated.brand.name, "Explicit Override Brand");
    assert.equal(overrideCreated.brand.slug, "custom-override-slug");

    // Template without name rejects with invalid_params
    await assert.rejects(
      BrandAgentAdmin.createBrand({ template: "nameless" }),
      err => err.agentCode === "invalid_params",
    );

    // Invalid permissions & invalid network DSL reject before creating brand rows
    const countBeforeInvalid = brands.size;
    await assert.rejects(
      BrandAgentAdmin.createBrand({
        name: "Bad Perms",
        agent: { permissions: { notifications: "sometimes" } },
      }),
      err => err.agentCode === "invalid_params",
    );
    await assert.rejects(
      BrandAgentAdmin.createBrand({
        name: "Bad Proxy",
        network: { proxy: { type: "socks5", host: "127.0.0.1", port: 70000 } },
      }),
      err => err.agentCode === "invalid_params",
    );
    assert.equal(brands.size, countBeforeInvalid);

    // 2. Slug resolution in resolveBrandRef (explicit slug, case-insensitive, derived normalizedBrandSlug)
    const updExplicitSlug = await BrandAgentAdmin.updateBrand({
      brand: "CUSTOM-OVERRIDE-SLUG",
      patch: {
        network: { proxy: { type: "socks5", host: "127.0.0.1", port: 1080, username: "u1" } },
        agent: { permissions: { camera: "deny" }, allow_sensitive_reads: false, max_sessions_per_brand: 2 },
      },
    });
    assert.deepEqual({ ...updExplicitSlug.brand.route }, {
      type: "socks5",
      host: "127.0.0.1",
      port: 1080,
      username: "u1",
      failClosed: true,
    });
    assert.equal(updExplicitSlug.brand.agent.allow_sensitive_reads, false);
    assert.deepEqual({ ...updExplicitSlug.brand.agent.permissions }, { camera: "deny" });
    assert.equal(updExplicitSlug.brand.agent.max_sessions, 2);
    assert.equal(updExplicitSlug.brand.agent.max_sessions_per_brand, 2);

    // Derived slug lookup when brand.slug is absent
    const updDerivedSlug = await BrandAgentAdmin.updateBrand({
      brand: "template-vpn-brand",
      patch: { network: { route: "vpn:eu-west", type: "openvpn" } },
    });
    assert.equal(updDerivedSlug.brand.uuid, tplCreated.brand.uuid);
    assert.deepEqual({ ...updDerivedSlug.brand.route }, {
      type: "openvpn",
      id: "eu-west",
      failClosed: true,
    });

    // 3. Fail-closed restoreCatalog (#36): aborts with backup_failed without touching live catalog!
    const validBak = path.join(tmpDir, "valid-bak.sqlite");
    fs.writeFileSync(validBak, Buffer.concat([Buffer.from("SQLite format 3\0"), Buffer.alloc(128)]));
    backupShouldFail = true;
    let stopSessionsCalled = 0;
    await assert.rejects(
      BrandAgentAdmin.restoreCatalog(
        { path: validBak },
        { stopAllSessions: async () => { stopSessionsCalled += 1; } },
      ),
      err => err.agentCode === "backup_failed",
    );
    assert.equal(restoreCalls, 0, "live catalog must NOT be touched when pre-restore backup fails");
    assert.equal(stopSessionsCalled, 0, "sessions must NOT be disrupted when pre-restore backup fails");
    backupShouldFail = false;

    // 4. Real IndexedDB + localStorage export/import (#14) honoring kinds + structured values + overwrite + MAX_IMPORT_BYTES
    const srcBrand = await BrandAgentAdmin.createBrand({
      name: "Storage Source",
      agent: { enabled: true, navigate_allow: ["https://app.example"] },
    });
    const srcUci = srcBrand.brand.user_context_id;
    const origin = "https://app.example";
    storageStore.set(`${srcUci}|${origin}`, new Map([["theme", "dark"], ["jwt", "TOP_SECRET_LS_JWT"]]));

    // Seed on-disk QuotaManager sqlite files for both default and permanent buckets
    const defaultIdbDir = path.join(tmpDir, "storage", "default", `https+++app.example^userContextId=${srcUci}`, "idb");
    const permIdbDir = path.join(tmpDir, "storage", "permanent", `https+++app.example^userContextId=${srcUci}`, "idb");
    fs.mkdirSync(defaultIdbDir, { recursive: true });
    fs.mkdirSync(permIdbDir, { recursive: true });
    fs.writeFileSync(path.join(defaultIdbDir, "111.sqlite"), "app-db\n");
    fs.writeFileSync(path.join(permIdbDir, "222.sqlite"), "perm-db\n");

    const ts = new Date("2026-08-01T12:00:00.000Z");
    const rawBin = new Uint8Array([9, 8, 7, 6]);
    const rawBuf = new Uint8Array([1, 2, 3]).buffer;
    idbEnv.seedDatabase({
      uci: srcUci,
      origin,
      storage: "default",
      name: "app-db",
      version: 2,
      stores: [
        {
          name: "users",
          keyPath: "id",
          autoIncrement: true,
          indexes: [{ name: "by_email", keyPath: "email", unique: true, multiEntry: false }],
          records: [
            {
              key: 1,
              value: {
                id: 1,
                email: "alice@example.com",
                createdAt: ts,
                bin: rawBin,
                buf: rawBuf,
                re: /alice/i,
                meta: new Map([["role", "admin"]]),
                tags: new Set(["vip", "beta"]),
              },
            },
          ],
        },
        {
          name: "kv",
          keyPath: null,
          autoIncrement: false,
          indexes: [],
          records: [
            { key: "session", value: { secret: "TOP_SECRET_IDB_TOKEN", ok: true } },
            { key: "counter", value: 42 },
          ],
        },
      ],
    });
    idbEnv.seedDatabase({
      uci: srcUci,
      origin,
      storage: "persistent",
      name: "perm-db",
      version: 1,
      stores: [
        {
          name: "prefs",
          keyPath: null,
          autoIncrement: false,
          indexes: [],
          records: [{ key: "locale", value: "en-US" }],
        },
      ],
    });

    // Invalid kinds rejected
    await assert.rejects(
      BrandAgentAdmin.exportStorage({
        brand: "storage-source",
        origins: [origin],
        kinds: ["cookies"],
        path: path.join(tmpDir, "bad-kinds.json"),
      }),
      err => err.agentCode === "invalid_params",
    );

    // Export using Cu.Sandbox lazy-cached path first (_indexedDBFactory === null)
    const idbOnlyPath = path.join(tmpDir, "idb-only.json");
    const idbOnlyExp = await BrandAgentAdmin.exportStorage({
      brand: "storage-source",
      origins: [origin],
      kinds: ["indexedDB"],
      path: idbOnlyPath,
    });
    assert.equal(sandboxCalls, 1, "Cu.Sandbox called lazily to obtain indexedDB");
    assert.equal(idbOnlyExp.key_count, 0);
    assert.equal(idbOnlyExp.database_count, 2);
    assert.equal(idbOnlyExp.record_count, 4);
    assert.equal(sqliteOpenCount, 0, "all Sqlite connections closed in finally");
    assert.equal(idbEnv.openConnections, 0, "all IndexedDB connections closed in finally");
    assert.ok(!JSON.stringify(idbOnlyExp).includes("TOP_SECRET_IDB_TOKEN"), "IDB values never echoed in RPC response");
    assert.equal(ioEnv.perms.get(idbOnlyPath), 0o600);
    const idbOnlyPayload = JSON.parse(fs.readFileSync(idbOnlyPath, "utf8"));
    assert.equal("localStorage" in idbOnlyPayload, false);
    assert.equal(idbOnlyPayload.indexedDB[origin].length, 2);

    // Export localStorage-only (does not include indexedDB)
    const lsOnlyPath = path.join(tmpDir, "ls-only.json");
    const lsOnlyExp = await BrandAgentAdmin.exportStorage({
      brand: "storage-source",
      origins: [origin],
      kinds: ["localStorage"],
      path: lsOnlyPath,
    });
    assert.equal(lsOnlyExp.key_count, 2);
    assert.equal(lsOnlyExp.database_count, 0);
    assert.equal("indexedDB" in JSON.parse(fs.readFileSync(lsOnlyPath, "utf8")), false);

    // Export default kinds (both localStorage and indexedDB) using _indexedDBFactory injection
    BrandAgentAdmin._indexedDBFactory = idbEnv.factory;
    const fullStoragePath = path.join(tmpDir, "both-storage.json");
    const fullExp = await BrandAgentAdmin.exportStorage({
      brand: "storage-source",
      origins: [origin],
      path: fullStoragePath,
    });
    assert.deepEqual([...fullExp.kinds], ["localStorage", "indexedDB"]);
    assert.equal(fullExp.key_count, 2);
    assert.equal(fullExp.database_count, 2);
    assert.equal(fullExp.record_count, 4);
    assert.equal(sandboxCalls, 1, "injection overrides Cu.Sandbox");

    // Import indexedDB-only into target brand and verify structured values & schema
    const dstBrand = await BrandAgentAdmin.createBrand({ name: "Storage Target" });
    const dstUci = dstBrand.brand.user_context_id;
    const idbImp = await BrandAgentAdmin.importStorage({
      brand: "storage-target",
      kinds: ["indexedDB"],
      path: fullStoragePath,
    });
    assert.equal(idbImp.imported_keys, 0);
    assert.equal(idbImp.imported_databases, 2);
    assert.equal(idbImp.imported_records, 4);
    assert.equal(idbImp.skipped_records, 0);
    assert.equal(idbEnv.openConnections, 0);
    assert.equal(storageStore.get(`${dstUci}|${origin}`), undefined, "localStorage untouched when kinds=['indexedDB']");

    const importedAppDb = idbEnv.getDatabase({ uci: dstUci, origin, storage: "default", name: "app-db" });
    assert.ok(importedAppDb);
    assert.equal(importedAppDb.version, 2);
    const usersStore = importedAppDb.stores.get("users");
    assert.equal(usersStore.keyPath, "id");
    assert.equal(usersStore.autoIncrement, true);
    assert.equal(usersStore.indexes.get("by_email").unique, true);
    const importedUser = [...usersStore.records.values()][0].value;
    assert.equal(importedUser.email, "alice@example.com");
    assert.equal(importedUser.createdAt.toISOString(), ts.toISOString());
    assert.deepEqual([...importedUser.bin], [9, 8, 7, 6]);
    assert.deepEqual([...new Uint8Array(importedUser.buf)], [1, 2, 3]);
    assert.equal(importedUser.re.source, "alice");
    assert.equal(importedUser.meta.get("role"), "admin");
    assert.equal(importedUser.tags.has("vip"), true);

    const importedPermDb = idbEnv.getDatabase({ uci: dstUci, origin, storage: "persistent", name: "perm-db" });
    assert.ok(importedPermDb);
    assert.equal([...importedPermDb.stores.get("prefs").records.values()][0].value, "en-US");

    // overwrite: false skips existing IndexedDB records while importing new ones; overwrite: true replaces them
    const kvStore = importedAppDb.stores.get("kv");
    kvStore.records.set("P:string:counter", { key: "counter", value: 999 });
    const partialPath = path.join(tmpDir, "partial-idb.json");
    fs.writeFileSync(partialPath, JSON.stringify({
      schema_version: 1,
      indexedDB: {
        [origin]: [
          {
            name: "app-db",
            version: 2,
            storage: "default",
            stores: [
              {
                name: "kv",
                keyPath: null,
                autoIncrement: false,
                indexes: [],
                records: [
                  { key: "counter", value: 77 },
                  { key: "fresh_key", value: "brand-new" },
                ],
              },
            ],
          },
        ],
      },
    }));
    const noOverwriteRes = await BrandAgentAdmin.importStorage({
      brand: "storage-target",
      kinds: ["indexedDB"],
      overwrite: false,
      path: partialPath,
    });
    assert.equal(noOverwriteRes.imported_records, 1);
    assert.equal(noOverwriteRes.skipped_records, 1);
    assert.equal(kvStore.records.get("P:string:counter").value, 999, "overwrite:false preserves existing key");
    assert.equal(kvStore.records.get("P:string:fresh_key").value, "brand-new");

    const overwriteRes = await BrandAgentAdmin.importStorage({
      brand: "storage-target",
      kinds: ["indexedDB"],
      overwrite: true,
      path: partialPath,
    });
    assert.equal(overwriteRes.imported_records, 2);
    assert.equal(kvStore.records.get("P:string:counter").value, 77, "overwrite:true replaces existing key");

    // MAX_IMPORT_BYTES cap rejects oversized IndexedDB export with too_large and closes DB cleanly
    BrandAgentAdmin._maxExportBytes = 64;
    await assert.rejects(
      BrandAgentAdmin.exportStorage({
        brand: "storage-source",
        origins: [origin],
        kinds: ["indexedDB"],
        path: path.join(tmpDir, "too-big.json"),
      }),
      err => err.agentCode === "too_large",
    );
    assert.equal(idbEnv.openConnections, 0, "DB connection closed even after too_large abort");
    BrandAgentAdmin._maxExportBytes = 50 * 1024 * 1024;

    // 5. exportBrand / importBrand round-trip with config (slug, permissions, allow_sensitive_reads), cookies, localStorage, AND indexedDB
    await BrandAgentAdmin.updateBrand({
      brand: "storage-source",
      patch: {
        agent: {
          permissions: { clipboard: "allow" },
          allow_sensitive_reads: true,
          max_sessions_per_brand: 5,
        },
      },
    });
    cookieStore.push({
      host: "app.example", path: "/", name: "auth_tok", value: "BRAND_EXPORT_COOKIE",
      isSecure: true, isHttpOnly: true, isSession: false, expiry: Math.floor(Date.now() / 1000) + 86400,
      userContextId: srcUci, sameSite: 1,
    });
    const fullBundlePath = path.join(tmpDir, "full-brand-bundle.json");
    const expBrand = await BrandAgentAdmin.exportBrand({
      brand: "storage-source",
      include: ["config", "cookies", "storage"],
      path: fullBundlePath,
    });
    assert.equal(expBrand.counts.cookies, 1);
    assert.equal(expBrand.counts.storage_origins, 1);
    assert.equal(expBrand.counts.indexeddb_databases, 2);
    assert.equal(expBrand.counts.indexeddb_records, 4);

    const impBrand = await BrandAgentAdmin.importBrand({
      path: fullBundlePath,
      rename: "Restored Full Brand",
    });
    assert.equal(impBrand.ok, true);
    assert.equal(impBrand.brand.name, "Restored Full Brand");
    assert.equal(impBrand.brand.slug, "restored-full-brand");
    assert.equal(impBrand.brand.agent.allow_sensitive_reads, true);
    assert.deepEqual({ ...impBrand.brand.agent.permissions }, { clipboard: "allow" });
    assert.equal(impBrand.brand.agent.max_sessions_per_brand, 5);
    assert.equal(impBrand.imported_cookies, 1);
    assert.equal(impBrand.imported_storage_keys, 2);
    assert.equal(impBrand.imported_indexeddb_databases, 2);
    assert.equal(impBrand.imported_indexeddb_records, 4);
    assert.ok(
      idbEnv.getDatabase({
        uci: impBrand.brand.user_context_id,
        origin,
        storage: "default",
        name: "app-db",
      }),
      "importBrand restored IndexedDB database into new brand context",
    );

    // 6. importBrand compiles DSL network route and enforces VPN provenance BEFORE creating orphan rows
    const dslBundlePath = path.join(tmpDir, "dsl-vpn-bundle.json");
    fs.writeFileSync(dslBundlePath, JSON.stringify({
      schema_version: 1,
      config: {
        name: "Imported DSL VPN",
        route: { route: "vpn:dsl-edge" },
      },
      indexedDB: {
        [origin]: [
          {
            name: "dsl-db",
            version: 1,
            storage: "default",
            stores: [{ name: "s", keyPath: null, autoIncrement: false, indexes: [], records: [{ key: "k", value: "v" }] }],
          },
        ],
      },
    }));
    const brandsBeforeDsl = brands.size;
    await assert.rejects(
      BrandAgentAdmin.importBrand({ path: dslBundlePath }),
      err => err.agentCode === "vpn_provenance_mismatch",
    );
    assert.equal(brands.size, brandsBeforeDsl, "VPN provenance failure on DSL archive must not leave orphan brand");
    const dslImpOk = await BrandAgentAdmin.importBrand({
      path: dslBundlePath,
      provenance_ack: { acknowledged: true, brand: "Imported DSL VPN" },
    });
    assert.deepEqual({ ...dslImpOk.brand.route }, {
      type: "wireguard",
      id: "dsl-edge",
      failClosed: true,
    });
    assert.equal(dslImpOk.imported_indexeddb_databases, 1);

    // 7. Symlink rejection delegated cleanly to BrandAgentStorageIO.assertNotSymlink
    const symTarget = path.join(tmpDir, "real-file.json");
    const symLink = path.join(tmpDir, "link-file.json");
    fs.writeFileSync(symTarget, "{}");
    fs.symlinkSync(symTarget, symLink);
    await assert.rejects(
      BrandAgentAdmin.exportStorage({ brand: "storage-source", origins: [origin], kinds: ["localStorage"], path: symLink }),
      err => err.agentCode === "symlink_rejected",
    );
    await assert.rejects(
      BrandAgentAdmin.importStorage({ brand: "storage-source", path: symLink }),
      err => err.agentCode === "symlink_rejected",
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("R3b review hardening: BrandRoutePolicy compat, TypedArrays, parent dir mode, IDB onblocked/lock/abort, VPN downgrade & preflight restore", async () => {
  const { resolveRoutePolicy } = await import(
    pathToFileURL(path.join(REPO_ROOT, "overlay/browser/components/brandbrowser/core/BrandRoutePolicy.mjs")).href
  );

  // C1 + M5: compiled routes resolve cleanly through real BrandRoutePolicy (never missing-route)
  const compiledVpn = compileBrandNetworkSpec({ route: "vpn:us-east" });
  const vpnPolicy = resolveRoutePolicy({ ...compiledVpn, status: "up" }, { mandatory: true });
  assert.equal(vpnPolicy.action, "tunnel");
  assert.equal(vpnPolicy.type, "wireguard");

  const compiledAuthProxy = compileBrandNetworkSpec({
    route: "vpn:proxy-edge",
    proxy: { type: "socks5", host: "127.0.0.1", port: 1080, username: "alice", password: "secret" },
  });
  const proxyPolicy = resolveRoutePolicy({ ...compiledAuthProxy, status: "up" }, { mandatory: true });
  assert.equal(proxyPolicy.action, "proxy");
  assert.equal(proxyPolicy.type, "socks5");
  assert.deepEqual(proxyPolicy.proxy, {
    type: "socks5",
    host: "127.0.0.1",
    port: 1080,
    username: "alice",
    password: "secret",
    remoteDns: true,
  });

  // H5 + L3: TypedArray/DataView preservation, Blob rejection, strict base64 padding
  const f64 = new Float64Array([1.25, -3.5]);
  const i32 = new Int32Array([-42, 999999]);
  const dv = new DataView(new ArrayBuffer(4));
  dv.setUint32(0, 0xdeadbeef);
  const decodedViews = decodeStructuredValue(encodeStructuredValue({ f64, i32, dv }));
  assert.ok(decodedViews.f64 instanceof Float64Array);
  assert.deepEqual([...decodedViews.f64], [1.25, -3.5]);
  assert.ok(decodedViews.i32 instanceof Int32Array);
  assert.deepEqual([...decodedViews.i32], [-42, 999999]);
  assert.ok(decodedViews.dv instanceof DataView);
  assert.equal(decodedViews.dv.getUint32(0), 0xdeadbeef);
  assert.throws(
    () => decodeStructuredValue({ __stratacat_idb_type__: "Uint8Array", base64: "AA=A" }),
    err => err.agentCode === "invalid_params",
  );
  assert.throws(
    () => decodeStructuredValue({ __stratacat_idb_type__: "TypedArray", ctor: "Function", base64: "AAAA" }),
    err => err.agentCode === "invalid_params",
  );
  if (typeof Blob === "function") {
    assert.throws(
      () => encodeStructuredValue(new Blob(["abc"])),
      err => err.agentCode === "invalid_params",
    );
  }

  // H1 + C2 + C3 + H3 + H4 + M1 + M2 + M3 + M4 + L1 + L2 integration checks
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "stratacat-r3b-hardening-"));
  try {
    const profileDir = path.join(tmpDir, "profile");
    fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    const sharedExportDir = path.join(tmpDir, "shared-parent");
    fs.mkdirSync(sharedExportDir, { recursive: true, mode: 0o755 });
    fs.chmodSync(sharedExportDir, 0o755);

    const brands = new Map();
    let nextUci = 200;
    let failSetPolicyOnce = false;
    const savedPrivacy = new Map();
    const BrandCatalogMock = {
      async init() {},
      async listBrands() { return [...brands.values()]; },
      async getBrand(uuid) { return brands.get(uuid) ?? null; },
      async createBrand(draft) {
        const uuid = `uuid-${nextUci}`;
        const routed = draft.route && draft.route.type && draft.route.type !== "direct";
        const b = {
          uuid,
          name: draft.name,
          // Simulate real BrandCatalog default slug=uuid unless explicit!
          slug: draft.slug || uuid,
          userContextId: nextUci++,
          route: draft.route ?? { type: "direct" },
          vpnProvenance: routed ? { vpnBoundSince: Date.now(), policyRevision: 1 } : null,
          agentAllowed: false,
          allowedOrigins: [],
          maxSessions: 4,
          defaultTtlS: 600,
        };
        brands.set(uuid, b);
        return b;
      },
      async updateBrand(uuid, draft, options = {}) {
        const b = brands.get(uuid);
        if (b.vpnProvenance && draft.route?.type === "direct") {
          const c = options?.vpnDowngradeConsent;
          if (!c || c.expectedRevision !== b.vpnProvenance.policyRevision || c.confirmedBrandName !== b.name) {
            const err = new Error("Current VPN policy confirmation required for keep_data_expose_ip");
            err.name = "VpnProvenanceError";
            err.code = "VPN_PROVENANCE_REQUIRED";
            err.brandUuid = uuid;
            err.policyRevision = b.vpnProvenance.policyRevision;
            err.action = "keep_data_expose_ip";
            throw err;
          }
        }
        Object.assign(b, draft);
        return b;
      },
      async deleteBrand(uuid) { brands.delete(uuid); },
      async getBrandAgentPolicy() { return { agentAllowed: true, allowedOrigins: [] }; },
      async setBrandAgentPolicy(uuid, patch) {
        if (failSetPolicyOnce) {
          failSetPolicyOnce = false;
          throw new Error("simulated policy failure");
        }
        Object.assign(brands.get(uuid), patch);
      },
      async setBrandPrivacy(uuid, patch) { savedPrivacy.set(uuid, { ...(savedPrivacy.get(uuid) ?? {}), ...patch }); },
      async checkpointCatalog() {},
      async backupCatalog(p) { fs.writeFileSync(p, Buffer.concat([Buffer.from("SQLite format 3\0"), Buffer.alloc(128)])); },
      async restoreCatalogFromFile() {},
    };

    const busySqlite = {
      async openConnection() {
        throw new Error("NS_ERROR_STORAGE_BUSY: database is locked");
      },
    };
    const ioEnv = makeFsIOUtils(profileDir);
    const { BrandAgentAdmin } = loadGeckoModule(
      "overlay/browser/components/brandbrowser/BrandAgentAdmin.sys.mjs",
      {
        "resource:///modules/brandbrowser/BrandCatalog.sys.mjs": { BrandCatalog: BrandCatalogMock },
        "resource:///modules/brandbrowser/BrandRouter.sys.mjs": { BrandRouter: { isContextBlocked: () => false } },
        "resource://gre/modules/FileUtils.sys.mjs": { FileUtils: ioEnv.FileUtils },
      },
      {
        IOUtils: ioEnv.IOUtils,
        PathUtils: ioEnv.PathUtils,
        Services: {
          appinfo: { OS: "Linux" },
          cookies: { getCookiesWithOriginAttributes: () => [], add() {}, remove() {} },
          scriptSecurityManager: {
            createContentPrincipal: (uri, attrs) => ({
              uri,
              origin: uri.spec.replace(/\/+$/u, ""),
              originSuffix: attrs.userContextId ? `^userContextId=${attrs.userContextId}` : "",
              originAttributes: attrs,
            }),
          },
          io: { newURI: s => ({ spec: s }) },
          domStorageManager: {
            createStorage: () => ({ length: 0, key: () => null, getItem: () => null, setItem() {} }),
          },
        },
      },
    );

    // C2 + M4: UUID-defaulted slug falls back to normalizedBrandSlug; legacy privacy aliases map to canonical BrandSchema keys
    const vpnRes = await BrandAgentAdmin.createBrand({
      name: "VPN Alpha",
      network: { route: "vpn:edge-1" },
      privacy: { firstPartyIsolation: true, mockBeacon: true },
    });
    assert.equal(vpnRes.brand.slug, "vpn-alpha");
    assert.deepEqual(savedPrivacy.get(vpnRes.brand.uuid), {
      strictFirstPartyIsolation: true,
      mockBeaconApi: true,
    });

    // M1: updateBrand VPN downgrade throws canonical vpn_provenance_mismatch without consent, succeeds with provenance_ack
    await assert.rejects(
      BrandAgentAdmin.updateBrand({ brand: vpnRes.brand.uuid, patch: { network: { route: "direct" } } }),
      err => err.agentCode === "vpn_provenance_mismatch",
    );
    const downgraded = await BrandAgentAdmin.updateBrand({
      brand: vpnRes.brand.uuid,
      patch: { network: { route: "direct" } },
      provenance_ack: { expected_revision: 1, brand: "VPN Alpha", action: "keep_data_expose_ip" },
    });
    assert.equal(downgraded.brand.route.type, "direct");

    // M2: createBrand rolls back brand row if applyBrandExtras throws
    const beforeRollback = brands.size;
    failSetPolicyOnce = true;
    await assert.rejects(
      BrandAgentAdmin.createBrand({ name: "Will Rollback", agent: { enabled: true } }),
      /simulated policy failure/u,
    );
    assert.equal(brands.size, beforeRollback, "createBrand must delete orphaned brand on applyBrandExtras failure");

    // C3: cloneBrand with source policyRevision=3 succeeds against real BrandCatalog policyRevision=1
    const vpnSrc = await BrandAgentAdmin.createBrand({ name: "VPN Rev3", network: { route: "vpn:r3" } });
    brands.get(vpnSrc.brand.uuid).vpnProvenance.policyRevision = 3;
    const cloned = await BrandAgentAdmin.cloneBrand({
      from: vpnSrc.brand.uuid,
      name: "VPN Cloned",
      copy_cookies: true,
      provenance_ack: { acknowledged: true, brand: "VPN Cloned" },
    });
    assert.equal(cloned.ok, true);

    // H1: exportStorage into existing 0755 parent directory MUST NOT chmod parent to 0700 (file itself is 0600)
    const exportPath = path.join(sharedExportDir, "storage.json");
    await BrandAgentAdmin.exportStorage({
      brand: vpnRes.brand.uuid,
      origins: [],
      kinds: ["localStorage"],
      path: exportPath,
    });
    assert.equal(fs.statSync(sharedExportDir).mode & 0o777, 0o755, "existing parent directory mode must remain unchanged");
    assert.equal(fs.statSync(exportPath).mode & 0o777, 0o600, "exported file itself must be 0600");

    // M3: total serialized export payload respects _maxExportBytes
    BrandAgentAdmin._maxExportBytes = 32;
    await assert.rejects(
      BrandAgentAdmin.exportStorage({
        brand: vpnRes.brand.uuid,
        origins: [],
        kinds: ["localStorage"],
        path: path.join(sharedExportDir, "too-big.json"),
      }),
      err => err.agentCode === "too_large",
    );
    BrandAgentAdmin._maxExportBytes = 50 * 1024 * 1024;

    // H4: locked SQLite during IndexedDB discovery fails closed with storage_unavailable (never silent empty export)
    const originDir = path.join(
      profileDir,
      "storage",
      "default",
      `${sanitizeOriginForQuotaDir("https://locked.example")}^userContextId=${vpnRes.brand.user_context_id}`,
      "idb",
    );
    fs.mkdirSync(originDir, { recursive: true });
    fs.writeFileSync(path.join(originDir, "12345.sqlite"), "locked");
    BrandAgentAdmin._sqlite = busySqlite;
    BrandAgentAdmin._indexedDBFactory = { openForPrincipal() { throw new Error("should not reach"); } };
    await assert.rejects(
      BrandAgentAdmin.exportStorage({
        brand: vpnRes.brand.uuid,
        origins: ["https://locked.example"],
        kinds: ["indexedDB"],
        path: path.join(sharedExportDir, "locked.json"),
      }),
      err => err.agentCode === "storage_unavailable",
    );

    // H3: onblocked rejects cleanly AND closes any late onsuccess DB handle
    let closedLateDb = false;
    BrandAgentAdmin._indexedDBFactory = {
      openForPrincipal() {
        const req = {};
        queueMicrotask(() => {
          req.onblocked?.({});
          req.result = { close() { closedLateDb = true; } };
          req.onsuccess?.({});
        });
        return req;
      },
    };
    const importPath = path.join(sharedExportDir, "idb-blocked.json");
    fs.writeFileSync(importPath, JSON.stringify({
      indexedDB: {
        "https://blocked.example": [{ name: "db1", version: 1, storage: "default", stores: [] }],
      },
    }));
    await assert.rejects(
      BrandAgentAdmin.importStorage({
        brand: vpnRes.brand.uuid,
        path: importPath,
        kinds: ["indexedDB"],
        provenance_ack: { acknowledged: true, brand: "VPN Alpha", expected_revision: 1 },
      }),
      err => err.agentCode === "storage_unavailable",
    );
    assert.equal(closedLateDb, true, "late onsuccess after onblocked must close leaked IDBDatabase");

    // L2: restoreCatalog pre-flight SQLite check rejects corrupt DB BEFORE calling stopAllSessions
    const corruptPath = path.join(sharedExportDir, "corrupt.sqlite");
    fs.writeFileSync(corruptPath, Buffer.concat([Buffer.from("SQLite format 3\0"), Buffer.alloc(128)]));
    BrandAgentAdmin._sqlite = {
      async openConnection() {
        return {
          async execute(sql) {
            if (sql.includes("integrity_check")) return [{ integrity_check: "corrupt page 1" }];
            return [];
          },
          async close() {},
        };
      },
    };
    let stoppedSessions = false;
    await assert.rejects(
      BrandAgentAdmin.restoreCatalog(
        { path: corruptPath },
        { stopAllSessions: async () => { stoppedSessions = true; } },
      ),
      err => err.agentCode === "invalid_params",
    );
    assert.equal(stoppedSessions, false, "corrupt backup must fail preflight before stopping live sessions");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
