import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  CONTRACT_METHOD_META,
  CONTRACT_RPC_METHODS,
} from "../../overlay/browser/components/brandbrowser/core/BrandAgentContract.generated.mjs";
import {
  isRpcMethod,
  validateRpcParams,
} from "../../overlay/browser/components/brandbrowser/core/BrandAgentProtocol.mjs";
import {
  filterAuditEntries,
  isBrandAllowedByAcl,
  parseClientAclDocument,
  sanitizeAuditEntry,
} from "../../overlay/browser/components/brandbrowser/core/BrandAgentAuthLogic.mjs";
import * as RealChromeProfileCodec from "../../overlay/browser/components/brandbrowser/core/ChromeProfileCodec.mjs";
import { loadGeckoModule } from "./_helpers/load_gecko_module.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function encryptChromeV10(plaintext, { hostKey = "", dbVersion = 24 } = {}) {
  const key = crypto.pbkdf2Sync("peanuts", "saltysalt", 1, 16, "sha1");
  const iv = Buffer.alloc(16, 0x20);
  const body = Buffer.from(plaintext, "utf8");
  const payload = dbVersion >= 24 && hostKey
    ? Buffer.concat([crypto.createHash("sha256").update(hostKey, "utf8").digest(), body])
    : body;
  const cipher = crypto.createCipheriv("aes-128-cbc", key, iv);
  return new Uint8Array(Buffer.concat([Buffer.from("v10", "ascii"), cipher.update(payload), cipher.final()]));
}

function encodeVarint32(n) {
  const out = [];
  let v = n >>> 0;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
  return Uint8Array.from(out);
}

function buildLevelDbWal(entries) {
  const batchParts = [];
  const header = Buffer.alloc(12);
  header.writeBigUInt64LE(1n, 0);
  header.writeUInt32LE(entries.length, 8);
  batchParts.push(header);
  for (const { key, value } of entries) {
    batchParts.push(Buffer.from([1]));
    batchParts.push(Buffer.from(encodeVarint32(key.length)));
    batchParts.push(Buffer.from(key));
    batchParts.push(Buffer.from(encodeVarint32(value.length)));
    batchParts.push(Buffer.from(value));
  }
  const batch = Buffer.concat(batchParts);
  const recHeader = Buffer.alloc(7);
  recHeader.writeUInt32LE(0, 0);
  recHeader.writeUInt16LE(batch.length, 4);
  recHeader.writeUInt8(1, 6); // FULL record
  return new Uint8Array(Buffer.concat([recHeader, batch]));
}

function createNodeIOUtils(tempRoot) {
  return {
    async stat(p) {
      const l = fs.lstatSync(p);
      return {
        type: l.isSymbolicLink() ? "symlink" : l.isDirectory() ? "directory" : l.isFile() ? "regular" : "other",
        size: l.size,
        permissions: l.mode & 0o777,
      };
    },
    async exists(p) {
      return fs.existsSync(p);
    },
    async makeDirectory(p) {
      fs.mkdirSync(p, { recursive: true, mode: 0o700 });
    },
    async setPermissions(p, mode) {
      fs.chmodSync(p, mode);
    },
    async getChildren(p) {
      return fs.readdirSync(p).map(name => path.join(p, name));
    },
    async copy(src, dest) {
      fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
      fs.copyFileSync(src, dest);
    },
    async read(p) {
      return new Uint8Array(fs.readFileSync(p));
    },
    async readUTF8(p) {
      return fs.readFileSync(p, "utf8");
    },
    async remove(p, { recursive = false, ignoreAbsent = false } = {}) {
      if (!fs.existsSync(p)) {
        if (ignoreAbsent) return;
        const err = new Error(`ENOENT: ${p}`);
        err.name = "NotFoundError";
        throw err;
      }
      fs.rmSync(p, { recursive, force: ignoreAbsent });
    },
    _tempRoot: tempRoot,
  };
}

test("generated contract registers all 4 new management RPCs without adding MCP tools", () => {
  const newMethods = [
    "brand.import_chrome",
    "client.token.create",
    "client.token.list",
    "client.token.revoke",
  ];
  for (const method of newMethods) {
    assert.equal(CONTRACT_RPC_METHODS.includes(method), true, `${method} in CONTRACT_RPC_METHODS`);
    assert.equal(isRpcMethod(method), true, `${method} recognized by isRpcMethod`);
  }
  const mcpTools = Object.values(CONTRACT_METHOD_META).filter(m => Boolean(m.mcp_tool));
  assert.equal(mcpTools.length, 61, "MCP tools count must remain 61");
  assert.equal(validateRpcParams("brand.import_chrome", { source_path: "/tmp/p", brand_name: "acme" }).ok, true);
  assert.equal(validateRpcParams("brand.import_chrome", { source: "/tmp/p", brand: "acme" }).ok, false);
  assert.equal(validateRpcParams("client.token.create", { client: "bot1", brands: ["acme"] }).ok, true);
  assert.equal(validateRpcParams("client.token.list", {}).ok, true);
  assert.equal(validateRpcParams("client.token.revoke", { client: "bot1" }).ok, true);
});

test("BrandAgentAuthLogic enforces standalone wildcard, catalog exact-UUID matching, and brand_uuid audit preservation", () => {
  assert.equal(parseClientAclDocument({ client: "b", token: "a".repeat(24), brands: ["*", " "] }), null);
  assert.equal(parseClientAclDocument({ client: "b", token: "a".repeat(24), brands: ["acme", "*"] }), null);
  const acl = parseClientAclDocument({ client: "b", token: "a".repeat(24), brands: ["u-1"], scopes: ["session"] });
  assert.ok(acl);
  const catalog = [
    { uuid: "u-1", slug: "u-1", name: "Acme Work" },
    { uuid: "u-2", slug: "u-2", name: "u-1" },
  ];
  assert.equal(isBrandAllowedByAcl(acl, catalog[0], catalog), true);
  assert.equal(isBrandAllowedByAcl(acl, catalog[1], catalog), false);

  const slugAcl = parseClientAclDocument({ client: "b2", token: "b".repeat(24), brands: ["acme-work"] });
  assert.equal(isBrandAllowedByAcl(slugAcl, catalog[0], catalog), true);
  assert.equal(isBrandAllowedByAcl(slugAcl, catalog[1], catalog), false);

  const entry = sanitizeAuditEntry({ brand: "Acme Work", brand_uuid: "u-1", method: "brand.cookies.export" });
  assert.equal(entry.brand_uuid, "u-1");
  const filtered = filterAuditEntries(
    [
      sanitizeAuditEntry({ brand: "Acme", brand_uuid: "u-2", method: "tab.open" }),
      sanitizeAuditEntry({ brand: "Acme", brand_uuid: "u-1", method: "tab.open" }),
    ],
    { allowedBrandUuids: ["u-1"], allowedBrands: ["Acme"] },
  );
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].brand_uuid, "u-1");
});

test("REAL ChromeProfileCodec.mjs + REAL BrandChromeImporter.sys.mjs end-to-end import without mocking codec", async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "stratacat-real-codec-int-"));
  const chromeRoot = path.join(workDir, "dealpanic-chrome");
  const defaultDir = path.join(chromeRoot, "Default");
  const netDir = path.join(defaultDir, "Network");
  const lsDir = path.join(defaultDir, "Local Storage", "leveldb");
  const stagingTemp = path.join(workDir, "staging-tmp");
  fs.mkdirSync(netDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(lsDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(stagingTemp, { recursive: true, mode: 0o700 });

  try {
    // Seed placeholder SQLite files (read via mock Sqlite enforcing Mozilla LIKE binding rules)
    fs.writeFileSync(path.join(netDir, "Cookies"), "SQLite format 3\0");
    fs.writeFileSync(path.join(defaultDir, "History"), "SQLite format 3\0");
    // Seed REAL LevelDB WAL with UTF-8 Local Storage entries (first-party + tracker + partitioned)
    const lsWal = buildLevelDbWal([
      {
        key: Buffer.concat([Buffer.from("_https://app.example.com\x00\x01auth_token", "utf8")]),
        value: Buffer.concat([Buffer.from([0x01]), Buffer.from("sess-xyz-123", "utf8")]),
      },
      {
        key: Buffer.concat([Buffer.from("_https://app.example.com^0https://other.test\x00\x01auth_token", "utf8")]),
        value: Buffer.concat([Buffer.from([0x01]), Buffer.from("partitioned-should-not-overwrite", "utf8")]),
      },
      {
        key: Buffer.concat([Buffer.from("_https://doubleclick.net\x00\x01ad_id", "utf8")]),
        value: Buffer.concat([Buffer.from([0x01]), Buffer.from("tracker-999", "utf8")]),
      },
    ]);
    fs.writeFileSync(path.join(lsDir, "000003.log"), lsWal);
    fs.writeFileSync(
      path.join(defaultDir, "Bookmarks"),
      JSON.stringify({
        roots: {
          bookmark_bar: {
            type: "folder",
            name: "Bookmarks Bar",
            children: [
              { type: "url", name: "App Dashboard", url: "https://app.example.com/home" },
              { type: "url", name: "Ad Tracker", url: "https://doubleclick.net/pixel" },
            ],
          },
        },
      }),
    );

    const beforeSnapshot = JSON.stringify({
      cookies: fs.readFileSync(path.join(netDir, "Cookies"), "hex"),
      history: fs.readFileSync(path.join(defaultDir, "History"), "hex"),
      wal: fs.readFileSync(path.join(lsDir, "000003.log"), "hex"),
      bookmarks: fs.readFileSync(path.join(defaultDir, "Bookmarks"), "utf8"),
    });

    const v10AppCookie = encryptChromeV10("real-secret-cookie-val", { hostKey: ".app.example.com", dbVersion: 24 });
    const v10TrackerCookie = encryptChromeV10("track-me", { hostKey: ".doubleclick.net", dbVersion: 24 });

    const writtenCookies = [];
    const writtenLocalStorage = {};
    const writtenBookmarks = [];
    const writtenHistory = [];
    let createdBrand = null;

    const ioUtils = createNodeIOUtils(stagingTemp);
    const PathUtils = {
      tempDir: stagingTemp,
      join: (...parts) => path.join(...parts),
      parent: p => path.dirname(p),
      filename: p => path.basename(p),
    };

    const mocks = {
      "resource:///modules/brandbrowser/core/ChromeProfileCodec.mjs": RealChromeProfileCodec,
      "resource:///modules/brandbrowser/BrandCatalog.sys.mjs": {
        BrandCatalog: {
          async init() {},
          async listBrands() { return createdBrand ? [createdBrand] : []; },
          async getBrand(uuid) { return createdBrand && createdBrand.uuid === uuid ? createdBrand : null; },
        },
      },
      "resource:///modules/brandbrowser/BrandAgentAdmin.sys.mjs": {
        BrandAgentAdmin: {
          async createBrand(spec) {
            createdBrand = {
              uuid: "u-dealpanic",
              slug: "dealpanic",
              name: spec.name,
              userContextId: 42,
              agentAllowed: Boolean(spec.agent?.enabled),
              persistSessionCookies: Boolean(spec.privacy?.persist_session_cookies),
              allowedOrigins: spec.agent?.navigate_allow ?? ["*"],
            };
            return { brand: createdBrand };
          },
          async updateBrand() { return { brand: createdBrand }; },
        },
        async writeLocalStorageToBrand(_brand, originsMap) {
          Object.assign(writtenLocalStorage, originsMap);
          return { origins: Object.keys(originsMap).length, keys: Object.values(originsMap).reduce((a, o) => a + Object.keys(o).length, 0) };
        },
        async writeIndexedDBToBrand() { return { origins: 0, databases: 0, records: 0 }; },
      },
      "resource:///modules/brandbrowser/agent/BrandAgentCookiePersistence.sys.mjs": {
        writeCookiesForContext(_uci, cookies) {
          writtenCookies.push(...cookies);
          return { imported: cookies.length, skipped: 0, domains: [...new Set(cookies.map(c => c.host))] };
        },
      },
      "resource:///modules/brandbrowser/BrandAgentManager.sys.mjs": {
        BrandAgentManager: { async _flushBrandSessionCookies() {} },
      },
      "resource:///modules/brandbrowser/BrandBookmarks.sys.mjs": {
        BrandBookmarks: { async ensureBrandFolder() { return "folder-guid-1"; } },
      },
      "resource:///modules/brandbrowser/BrandActivityStore.sys.mjs": {
        BrandActivityStore: {
          async recordCommittedNavigation(entry) {
            writtenHistory.push(entry);
          },
        },
      },
      "resource:///modules/brandbrowser/BrandLoginScope.sys.mjs": {
        BrandLoginScope: { stampLoginForBrand() { return null; } },
      },
      "resource:///modules/brandbrowser/BrandRouter.sys.mjs": {
        BrandRouter: { isContextBlocked: () => false },
      },
      "resource:///modules/brandbrowser/BrandTunnelManager.sys.mjs": {
        BrandTunnelManager: { isContextBlocked: () => false, getTunnelStatus: () => "disconnected" },
      },
      "resource://gre/modules/Sqlite.sys.mjs": {
        Sqlite: {
          async openConnection({ path: dbPath, readOnly }) {
            assert.equal(readOnly, true);
            assert.equal(dbPath.startsWith(stagingTemp), true, "SQLite must read only from staging copy, never source Chrome dir");
            return {
              async execute(sql, params = null) {
                // Enforce Mozilla Sqlite.sys.mjs likeSqlRegex = /\bLIKE\b\s(?![@:?])/i
                if (/\bLIKE\b\s(?![@:?])/i.test(sql)) {
                  throw new Error("Please enter a LIKE clause with bindings");
                }
                if (sql.includes("FROM meta")) {
                  return [{ getResultByName: () => "24" }];
                }
                if (sql.includes("FROM urls")) {
                  assert.equal(params?.httpPrefix, "http://%");
                  assert.equal(params?.httpsPrefix, "https://%");
                  const nowMicros = (Math.floor(Date.now() / 1000) + 11644473600) * 1e6;
                  return [
                    {
                      getResultByName: col => ({
                        url: "https://app.example.com/dashboard",
                        title: "App Dashboard",
                        visit_time: nowMicros,
                      })[col],
                    },
                    {
                      getResultByName: col => ({
                        url: "https://doubleclick.net/ad",
                        title: "Tracker",
                        visit_time: nowMicros,
                      })[col],
                    },
                  ];
                }
                if (sql.includes("FROM cookies")) {
                  const futureMicros = (Math.floor(Date.now() / 1000) + 86400 + 11644473600) * 1e6;
                  return [
                    {
                      getResultByName: col => ({
                        host_key: ".app.example.com",
                        name: "sid",
                        value: "",
                        encrypted_value: v10AppCookie,
                        path: "/",
                        expires_utc: futureMicros,
                        is_secure: 1,
                        is_httponly: 1,
                        samesite: 1,
                        has_expires: 1,
                        source_scheme: 2,
                      })[col],
                    },
                    {
                      getResultByName: col => ({
                        host_key: ".doubleclick.net",
                        name: "IDE",
                        value: "",
                        encrypted_value: v10TrackerCookie,
                        path: "/",
                        expires_utc: futureMicros,
                        is_secure: 1,
                        is_httponly: 0,
                        samesite: 0,
                        has_expires: 1,
                        source_scheme: 2,
                      })[col],
                    },
                  ];
                }
                return [];
              },
              async close() {},
            };
          },
        },
      },
      "resource://gre/modules/PlacesUtils.sys.mjs": {
        PlacesUtils: {
          bookmarks: {
            TYPE_BOOKMARK: 1,
            async fetch() { return null; },
            async insert(bm) { writtenBookmarks.push(bm); return bm; },
          },
        },
      },
    };

    const { BrandChromeImporter } = loadGeckoModule(
      path.join(REPO, "overlay/browser/components/brandbrowser/BrandChromeImporter.sys.mjs"),
      mocks,
      {
        IOUtils: ioUtils,
        PathUtils,
        ChromeUtils: {
          defineESModuleGetters(target, map) {
            for (const [key, uri] of Object.entries(map)) {
              if (mocks[uri] && key in mocks[uri]) {
                target[key] = mocks[uri][key];
              }
            }
          },
          generateQI: () => () => ({}),
        },
        Services: { logins: { isLoggedIn: false } },
        Ci: {},
        Cr: {},
      },
    );

    const summary = await BrandChromeImporter.importChromeProfile({
      source_path: chromeRoot,
      brand_name: "dealpanic",
      skip_trackers: true,
      import_history: true,
      import_logins: false,
    });

    assert.equal(summary.ok, true);
    assert.deepStrictEqual([...summary.warnings], [], "Chrome History import must emit zero LIKE clause warnings");
    assert.equal(summary.brand.name, "dealpanic");
    assert.equal(summary.brand.created, true);
    assert.equal(writtenCookies.length, 1, "tracker cookie filtered out, v10+v24 app cookie decrypted");
    assert.equal(writtenCookies[0].name, "sid");
    assert.equal(writtenCookies[0].value, "real-secret-cookie-val");
    assert.deepStrictEqual(writtenLocalStorage, {
      "https://app.example.com": { auth_token: "sess-xyz-123" },
    });
    assert.equal(writtenBookmarks.length, 1);
    assert.equal(writtenBookmarks[0].url, "https://app.example.com/home");
    assert.equal(writtenHistory.length, 1, "non-tracker Chrome History entry imported cleanly");
    assert.equal(writtenHistory[0].url, "https://app.example.com/dashboard");

    // Verify source Chrome directory is 100% untouched and staging temp is cleaned up!
    const afterSnapshot = JSON.stringify({
      cookies: fs.readFileSync(path.join(netDir, "Cookies"), "hex"),
      history: fs.readFileSync(path.join(defaultDir, "History"), "hex"),
      wal: fs.readFileSync(path.join(lsDir, "000003.log"), "hex"),
      bookmarks: fs.readFileSync(path.join(defaultDir, "Bookmarks"), "utf8"),
    });
    assert.equal(afterSnapshot, beforeSnapshot);
    assert.deepStrictEqual(fs.readdirSync(stagingTemp), [], "ephemeral staging temp dir must be cleaned up");
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("BrandAgentSessionService.listAgentBrands and findBrand derive human slugs instead of leaking UUID placeholders", async () => {
  const { normalizedBrandSlug } = await import("../../overlay/browser/components/brandbrowser/core/BrandAgentAdminLogic.mjs");
  const { isBrandAllowedByAcl } = await import("../../overlay/browser/components/brandbrowser/core/BrandAgentAuthLogic.mjs");
  const { BrandAgentLifecycle } = { BrandAgentLifecycle: await import("../../overlay/browser/components/brandbrowser/core/BrandAgentLifecycle.mjs") };
  const brandA = {
    uuid: "a0997c4a-d06c-4d44-b83c-cc0e7004ba20",
    name: "Privacy Bro",
    slug: "a0997c4a-d06c-4d44-b83c-cc0e7004ba20",
    userContextId: 7,
    agentAllowed: true,
  };
  const brandB = {
    uuid: "b1111111-2222-3333-4444-555555555555",
    name: "DealPanic",
    slug: "b1111111-2222-3333-4444-555555555555",
    userContextId: 8,
    agentAllowed: true,
  };
  const brandC = {
    uuid: "c2222222-3333-4444-5555-666666666666",
    name: "Custom Display",
    slug: "custom-explicit",
    userContextId: 9,
    agentAllowed: true,
  };
  const catalog = {
    async init() {},
    async listBrands() { return [brandA, brandB, brandC]; },
    getCachedBrands() { return [brandA, brandB, brandC]; },
  };
  const emptyObj = {};
  const { BrandAgentSessionService } = loadGeckoModule(
    path.join(REPO, "overlay/browser/components/brandbrowser/agent/BrandAgentSessionService.sys.mjs"),
    {
      "resource://gre/modules/Timer.sys.mjs": { setTimeout, clearTimeout },
      "resource:///modules/brandbrowser/agent/BrandAgentCommon.sys.mjs": {
        KeyedWaiterQueue: class {},
        agentError: (c, m) => Object.assign(new Error(m), { agentCode: c }),
        constantTimeEqual: (a, b) => a === b,
        effectiveTabUrl: () => "",
        markAgentTabAttributes: () => {},
        numberOrZero: v => Number(v) || 0,
        randomHexToken: () => "tok",
        sha256HexString: async () => "hex",
        summarizeDialog: () => null,
        tabJobOwnerId: () => "",
        tabUserContextId: () => 0,
        tabWindow: () => null,
      },
      "resource:///modules/brandbrowser/agent/BrandAgentStorageIO.sys.mjs": {
        assertNotSymlink: async () => {},
        sharedSerializedPathWriter: () => ({ write: async () => {} }),
      },
      "resource:///modules/brandbrowser/agent/BrandAgentRegistry.sys.mjs": { BrandAgentRegistry: class {} },
      "resource:///modules/brandbrowser/agent/BrandAgentPolicyEnforcer.sys.mjs": {
        BrandAgentPolicyEnforcer: class {},
        validateRequestedOriginPatterns: () => [],
      },
      "resource:///modules/brandbrowser/agent/BrandAgentTabController.sys.mjs": { BrandAgentTabController: class {} },
      "resource:///modules/brandbrowser/agent/BrandAgentDialogsAndAuth.sys.mjs": { BrandAgentDialogsAndAuth: class {} },
      "resource:///modules/brandbrowser/agent/BrandAgentCookiePersistence.sys.mjs": { BrandAgentCookiePersistence: emptyObj },
      "resource:///modules/brandbrowser/agent/BrandAgentHandoffService.sys.mjs": { BrandAgentHandoffService: class {} },
      "resource:///modules/brandbrowser/agent/BrandAgentArtifactsAndMedia.sys.mjs": { BrandAgentArtifactsAndMedia: class {} },
      "resource:///modules/brandbrowser/BrandCatalog.sys.mjs": { BrandCatalog: catalog },
      "resource:///modules/brandbrowser/BrandAgentFileBroker.sys.mjs": { BrandAgentFileBroker: emptyObj },
      "resource:///modules/brandbrowser/BrandFileGuard.sys.mjs": {
        ensureBrandRoots: async () => {},
        resolveBrandDownloadRoot: () => "",
        resolveBrandUploadRoot: () => "",
      },
      "resource:///modules/brandbrowser/core/BrandSchema.mjs": { MIN_USER_CONTEXT_ID: 6 },
      "resource:///modules/brandbrowser/core/BrandAgentLifecycle.mjs": BrandAgentLifecycle.default ?? BrandAgentLifecycle,
      "resource:///modules/brandbrowser/core/BrandAgentAuthLogic.mjs": { isBrandAllowedByAcl },
      "resource:///modules/brandbrowser/core/BrandAgentAdminLogic.mjs": { normalizedBrandSlug },
      "resource:///modules/brandbrowser/core/BrandAgentObservers.mjs": { normalizeDialogPolicy: v => v },
      "resource:///modules/brandbrowser/core/BrandAgentProtocol.mjs": {
        normalizeAllowedOrigins: v => v ?? [],
        parseOriginPattern: v => v,
      },
      "resource:///modules/brandbrowser/core/BrandAgentInputLogic.mjs": {
        normalizeInputProfile: () => "instant",
        normalizeSoftYieldMode: () => "hold",
      },
      "resource:///modules/brandbrowser/BrandTabUnloader.sys.mjs": {
        BrandTabUnloader: { isCompactMemoryProfile: () => false },
      },
    },
    {
      Services: { prefs: { getIntPref: (_k, d) => d } },
      ChromeUtils: { defineESModuleGetters() {} },
    },
  );

  const service = Object.create(BrandAgentSessionService.prototype);
  service.catalog = catalog;
  service.registry = { sessionsForBrand: () => [] };
  service._sharedTabsResolver = () => [];
  service.statusForBrand = () => ({ agent: "idle" });

  const listed = await service.listAgentBrands({});
  assert.deepStrictEqual(
    listed.brands.map(b => b.slug),
    ["privacy-bro", "dealpanic", "custom-explicit"],
  );
  assert.equal(service.findBrand("privacy-bro")?.uuid, brandA.uuid);
  assert.equal(service.findBrand("dealpanic")?.uuid, brandB.uuid);
  assert.equal(service.findBrand("custom-explicit")?.uuid, brandC.uuid);
  assert.equal(service.findBrand(brandA.uuid)?.uuid, brandA.uuid);
});
