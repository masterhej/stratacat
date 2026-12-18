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
    // Seed placeholder SQLite file (read via mock Sqlite returning real v10+v24 encrypted blobs)
    fs.writeFileSync(path.join(netDir, "Cookies"), "SQLite format 3\0");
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
      wal: fs.readFileSync(path.join(lsDir, "000003.log"), "hex"),
      bookmarks: fs.readFileSync(path.join(defaultDir, "Bookmarks"), "utf8"),
    });

    const v10AppCookie = encryptChromeV10("real-secret-cookie-val", { hostKey: ".app.example.com", dbVersion: 24 });
    const v10TrackerCookie = encryptChromeV10("track-me", { hostKey: ".doubleclick.net", dbVersion: 24 });

    const writtenCookies = [];
    const writtenLocalStorage = {};
    const writtenBookmarks = [];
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
        BrandActivityStore: { async recordCommittedNavigation() {} },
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
              async execute(sql) {
                if (sql.includes("FROM meta")) {
                  return [{ getResultByName: () => "24" }];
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
      import_history: false,
      import_logins: false,
    });

    assert.equal(summary.ok, true);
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

    // Verify source Chrome directory is 100% untouched and staging temp is cleaned up!
    const afterSnapshot = JSON.stringify({
      cookies: fs.readFileSync(path.join(netDir, "Cookies"), "hex"),
      wal: fs.readFileSync(path.join(lsDir, "000003.log"), "hex"),
      bookmarks: fs.readFileSync(path.join(defaultDir, "Bookmarks"), "utf8"),
    });
    assert.equal(afterSnapshot, beforeSnapshot);
    assert.deepStrictEqual(fs.readdirSync(stagingTemp), [], "ephemeral staging temp dir must be cleaned up");
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});
