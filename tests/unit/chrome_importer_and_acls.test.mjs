import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const COMP_DIR = path.join(REPO_ROOT, "overlay/browser/components/brandbrowser");

/**
 * Lightweight Gecko ESM loader for Node unit tests.
 * Rewrites resource:// and relative imports into an ephemeral temp tree so
 * Gecko .sys.mjs modules can be imported cleanly in Node with selective mocks.
 */
function createGeckoModuleLoader({ mocks = {} } = {}) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "stratacat-gecko-loader-"));
  const registryKey = `__stratacatGeckoMocks_${crypto.randomBytes(6).toString("hex")}`;
  globalThis[registryKey] = { mocks };

  const stagedByRealPath = new Map();
  const mockUrlBySpec = new Map();
  let counter = 0;

  function emitMockModule(spec) {
    if (mockUrlBySpec.has(spec)) {
      return mockUrlBySpec.get(spec);
    }
    const mockObj = mocks[spec];
    const mockDir = path.join(tmpRoot, "__mocks__");
    fs.mkdirSync(mockDir, { recursive: true });
    const mockPath = path.join(mockDir, `mock_${++counter}.mjs`);
    const lines = [`const __m = globalThis[${JSON.stringify(registryKey)}].mocks[${JSON.stringify(spec)}];`];
    for (const key of Object.keys(mockObj ?? {})) {
      if (key === "default") {
        lines.push("export default __m.default;");
      } else if (/^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(key)) {
        lines.push(`export const ${key} = __m[${JSON.stringify(key)}];`);
      }
    }
    fs.writeFileSync(mockPath, lines.join("\n") + "\n", "utf8");
    const url = pathToFileURL(mockPath).href;
    mockUrlBySpec.set(spec, url);
    return url;
  }

  function resolveRealPath(spec, fromRealPath) {
    if (spec.startsWith("resource:///modules/brandbrowser/")) {
      return path.join(COMP_DIR, spec.slice("resource:///modules/brandbrowser/".length));
    }
    if (spec.startsWith("./") || spec.startsWith("../")) {
      return path.resolve(path.dirname(fromRealPath), spec);
    }
    throw new Error(`Unmocked Gecko module import "${spec}" from ${fromRealPath}`);
  }

  function stageFile(realPath) {
    const abs = path.resolve(realPath);
    if (stagedByRealPath.has(abs)) {
      return stagedByRealPath.get(abs);
    }
    const rel = path.relative(REPO_ROOT, abs);
    const outPath = path.join(tmpRoot, rel);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    const url = pathToFileURL(outPath).href;
    stagedByRealPath.set(abs, url);

    const src = fs.readFileSync(abs, "utf8");
    const rewritten = src.replace(
      /((?:^|\n)\s*(?:import|export)\s+(?:[^;]*?\s+from\s+)?)["']((?:resource:\/\/|\.\.?\/)[^"']+)["']/gu,
      (_match, prefix, spec) => {
        if (Object.hasOwn(mocks, spec)) {
          return `${prefix}${JSON.stringify(emitMockModule(spec))}`;
        }
        const targetReal = resolveRealPath(spec, abs);
        const targetUrl = stageFile(targetReal);
        return `${prefix}${JSON.stringify(targetUrl)}`;
      },
    );
    fs.writeFileSync(outPath, rewritten, "utf8");
    return url;
  }

  return {
    async importModule(repoRelOrResource) {
      if (Object.hasOwn(mocks, repoRelOrResource)) {
        return import(emitMockModule(repoRelOrResource));
      }
      const realPath = repoRelOrResource.startsWith("resource:///modules/brandbrowser/")
        ? path.join(COMP_DIR, repoRelOrResource.slice("resource:///modules/brandbrowser/".length))
        : path.resolve(REPO_ROOT, repoRelOrResource);
      const url = stageFile(realPath);
      return import(url);
    },
    dispose() {
      delete globalThis[registryKey];
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    },
  };
}

function createFsRuntime({ profileDir, tempDir }) {
  const pathUtils = {
    profileDir,
    tempDir,
    join: (...parts) => path.join(...parts),
    parent: p => path.dirname(p),
    filename: p => path.basename(p),
    isAbsolute: p => path.isAbsolute(String(p ?? "")),
    normalize: p => {
      const resolved = path.resolve(p);
      if (!fs.existsSync(resolved)) {
        const err = new Error(`NS_ERROR_FILE_NOT_FOUND: ${p}`);
        err.name = "NotFoundError";
        throw err;
      }
      return fs.realpathSync(resolved);
    },
    split: p => {
      const norm = path.resolve(p);
      if (norm === "/") return ["/"];
      return ["/", ...norm.slice(1).split(path.sep).filter(Boolean)];
    },
  };

  const ioUtils = {
    async stat(p) {
      let st;
      try {
        st = fs.lstatSync(p);
      } catch (ex) {
        const err = new Error(ex.message);
        err.name = ex.code === "ENOENT" ? "NotFoundError" : "UnknownError";
        err.code = ex.code;
        throw err;
      }
      return {
        type: st.isSymbolicLink() ? "symlink" : st.isDirectory() ? "directory" : "regular",
        size: st.size,
        permissions: st.mode & 0o777,
        isSymlink: st.isSymbolicLink(),
      };
    },
    async exists(p) {
      try {
        fs.lstatSync(p);
        return true;
      } catch {
        return false;
      }
    },
    async makeDirectory(p, opts = {}) {
      const recursive = opts.createAncestors !== false;
      const mode = opts.permissions ?? 0o755;
      try {
        fs.mkdirSync(p, { recursive, mode });
      } catch (ex) {
        if (ex.code === "EEXIST" && opts.ignoreExisting !== false) {
          return;
        }
        throw ex;
      }
    },
    async setPermissions(p, mode) {
      fs.chmodSync(p, mode);
    },
    async getChildren(p) {
      return fs.readdirSync(p).map(name => path.join(p, name));
    },
    async read(p, opts = {}) {
      const buf = fs.readFileSync(p);
      const slice = opts.maxBytes ? buf.subarray(0, opts.maxBytes) : buf;
      return new Uint8Array(slice.buffer, slice.byteOffset, slice.byteLength);
    },
    async readUTF8(p) {
      return fs.readFileSync(p, "utf8");
    },
    async readJSON(p) {
      return JSON.parse(fs.readFileSync(p, "utf8"));
    },
    async write(p, bytes, opts = {}) {
      if (typeof opts?.mode === "number") {
        throw new TypeError("IOUtils.write options.mode must not be numeric");
      }
      if (opts?.mode === "appendOrCreate" || opts?.mode === "append") {
        fs.appendFileSync(p, Buffer.from(bytes));
      } else {
        fs.writeFileSync(p, Buffer.from(bytes));
      }
    },
    async writeUTF8(p, text) {
      fs.writeFileSync(p, String(text), "utf8");
    },
    async copy(src, dest) {
      fs.copyFileSync(src, dest);
    },
    async move(src, dest) {
      fs.renameSync(src, dest);
    },
    async remove(p, opts = {}) {
      fs.rmSync(p, { recursive: Boolean(opts.recursive), force: Boolean(opts.ignoreAbsent) });
    },
    async createUniqueFile(dir, prefix, mode = 0o600) {
      const filePath = path.join(dir, `${prefix}${crypto.randomBytes(6).toString("hex")}`);
      const fd = fs.openSync(filePath, "wx", mode);
      fs.closeSync(fd);
      fs.chmodSync(filePath, mode);
      return filePath;
    },
  };

  class MockFile {
    constructor(p) {
      this.path = p;
    }
    exists() {
      try {
        fs.statSync(this.path);
        return true;
      } catch {
        return false;
      }
    }
    isSymlink() {
      try {
        return fs.lstatSync(this.path).isSymbolicLink();
      } catch {
        return false;
      }
    }
    isDirectory() {
      try {
        return fs.statSync(this.path).isDirectory();
      } catch {
        return false;
      }
    }
    remove() {
      fs.unlinkSync(this.path);
    }
  }

  return {
    PathUtils: pathUtils,
    IOUtils: ioUtils,
    FileUtils: { File: MockFile },
  };
}

function withGlobals(overrides, fn) {
  const saved = new Map();
  for (const [key, val] of Object.entries(overrides)) {
    saved.set(key, Object.hasOwn(globalThis, key) ? { had: true, val: globalThis[key] } : { had: false });
    globalThis[key] = val;
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [key, prev] of saved.entries()) {
        if (prev.had) {
          globalThis[key] = prev.val;
        } else {
          delete globalThis[key];
        }
      }
    });
}

function createMockServices({ envMap = new Map(), boolPrefs = new Map(), stringPrefs = new Map() } = {}) {
  const cookiesStore = [];
  const domStorageMap = new Map();
  const savedLogins = [];

  const cookieManager = {
    getCookiesWithOriginAttributes(attrsJson) {
      const attrs = JSON.parse(attrsJson || "{}");
      return cookiesStore.filter(c => Number(c.originAttributes?.userContextId) === Number(attrs.userContextId));
    },
    add(host, cookiePath, name, value, isSecure, isHttpOnly, isSession, expiryMs, attrs, sameSite, schemeMap) {
      cookiesStore.push({
        host,
        path: cookiePath,
        name,
        value,
        isSecure,
        isHttpOnly,
        isSession,
        expiry: Math.floor(expiryMs / 1000),
        originAttributes: { ...attrs },
        sameSite,
        schemeMap,
      });
    },
    remove(host, name, cookiePath, attrs) {
      for (let i = cookiesStore.length - 1; i >= 0; i--) {
        const c = cookiesStore[i];
        if (
          c.host === host &&
          c.name === name &&
          c.path === cookiePath &&
          Number(c.originAttributes?.userContextId) === Number(attrs?.userContextId)
        ) {
          cookiesStore.splice(i, 1);
        }
      }
    },
  };

  function getOrCreateStorage(origin, uci) {
    const key = `${uci}\0${origin}`;
    if (!domStorageMap.has(key)) {
      const data = new Map();
      domStorageMap.set(key, {
        _data: data,
        get length() {
          return data.size;
        },
        key(i) {
          return Array.from(data.keys())[i] ?? null;
        },
        getItem(k) {
          return data.has(k) ? data.get(k) : null;
        },
        setItem(k, v) {
          data.set(String(k), String(v));
        },
      });
    }
    return domStorageMap.get(key);
  }

  const Services = {
    appinfo: { OS: "Linux", version: "153.0", processID: process.pid },
    env: {
      get: k => envMap.get(k) ?? "",
      set: (k, v) => envMap.set(k, String(v)),
    },
    prefs: {
      addObserver() {},
      removeObserver() {},
      getBoolPref: (k, def = false) => (boolPrefs.has(k) ? boolPrefs.get(k) : def),
      setBoolPref: (k, v) => boolPrefs.set(k, Boolean(v)),
      getStringPref: (k, def = "") => (stringPrefs.has(k) ? stringPrefs.get(k) : def),
      prefHasUserValue: k => boolPrefs.has(k) || stringPrefs.has(k),
      clearUserPref: k => boolPrefs.delete(k),
    },
    obs: {
      addObserver() {},
      removeObserver() {},
    },
    tm: { mainThread: {} },
    uuid: {
      generateUUID: () => ({ toString: () => `{${crypto.randomUUID()}}` }),
    },
    io: {
      newURI: spec => ({ spec, origin: new URL(spec).origin }),
    },
    scriptSecurityManager: {
      createContentPrincipal: (uri, attrs) => ({
        origin: uri.origin,
        originNoSuffix: uri.origin,
        originSuffix: attrs?.userContextId ? `^userContextId=${attrs.userContextId}` : "",
        userContextId: attrs?.userContextId ?? 0,
      }),
    },
    cookies: cookieManager,
    domStorageManager: {
      createStorage: (_win, principal) => getOrCreateStorage(principal.origin, principal.userContextId),
    },
    logins: {
      async addLoginAsync(login) {
        const dup = savedLogins.find(
          item =>
            item.origin === login.origin &&
            item.username === login.username &&
            item.stratacatBrandUuid === login.stratacatBrandUuid,
        );
        if (dup) {
          throw new Error("This login already exists.");
        }
        savedLogins.push(login);
        return login;
      },
    },
  };

  return { Services, cookiesStore, domStorageMap, savedLogins };
}

function createMockBrandCatalog(initialBrands = []) {
  const brands = new Map();
  let nextUci = 10;
  for (const b of initialBrands) {
    brands.set(b.uuid, { ...b });
    nextUci = Math.max(nextUci, (b.userContextId ?? 1) + 1);
  }
  return {
    _brands: brands,
    async init() {},
    async listBrands() {
      return Array.from(brands.values());
    },
    getCachedBrands() {
      return Array.from(brands.values());
    },
    getCachedBrand(uuid) {
      return brands.get(uuid) ?? null;
    },
    async getBrand(uuid) {
      return brands.get(uuid) ?? null;
    },
    async createBrand(draft) {
      const uuid = crypto.randomUUID();
      const brand = {
        uuid,
        name: draft.name,
        slug: draft.slug ?? draft.name.toLowerCase().replace(/[^a-z0-9]+/gu, "-"),
        accent: draft.accent ?? null,
        icon: draft.icon ?? null,
        route: draft.route ?? { type: "direct" },
        userContextId: nextUci++,
        agentAllowed: false,
        allowedOrigins: [],
        frameOrigins: [],
        persistSessionCookies: false,
      };
      brands.set(uuid, brand);
      return { ...brand };
    },
    async updateBrand(uuid, draft) {
      const existing = brands.get(uuid);
      if (!existing) throw new Error(`Missing brand ${uuid}`);
      Object.assign(existing, draft);
      return { ...existing };
    },
    async setBrandAgentPolicy(uuid, policy) {
      const existing = brands.get(uuid);
      if (!existing) throw new Error(`Missing brand ${uuid}`);
      if (policy.agentAllowed !== undefined) existing.agentAllowed = Boolean(policy.agentAllowed);
      if (policy.navigate_allow !== undefined) existing.allowedOrigins = [...policy.navigate_allow];
      if (policy.persist_session_cookies !== undefined) {
        existing.persistSessionCookies = Boolean(policy.persist_session_cookies);
      }
      return { ...existing };
    },
    async setBrandPrivacy() {},
    async checkpointCatalog() {},
    async deleteBrand(uuid) {
      brands.delete(uuid);
    },
  };
}

function createMockChromeProfileCodec() {
  const TRACKERS = new Set(["doubleclick.net", "tracker.ads.test"]);
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  function hostMatchesPattern(host, pattern) {
    const cleanHost = String(host ?? "").replace(/^\.+/u, "").toLowerCase();
    const cleanPat = String(pattern ?? "").replace(/^\.+/u, "").toLowerCase();
    if (!cleanPat) return false;
    if (cleanPat === "*") return true;
    if (cleanPat.startsWith("*.")) {
      const suffix = cleanPat.slice(2);
      return cleanHost === suffix || cleanHost.endsWith(`.${suffix}`);
    }
    return cleanHost === cleanPat || cleanHost.endsWith(`.${cleanPat}`);
  }

  return {
    async deriveChromeLinuxV10Key() {
      return encoder.encode("mock-v10-key-16b");
    },
    webkitMicrosToUnixSeconds(micros) {
      const n = Number(micros);
      if (!Number.isFinite(n) || n <= 0) return 0;
      return Math.floor(n / 1_000_000 - 11644473600);
    },
    async decryptChromeLinuxV10(bytes) {
      const str = decoder.decode(bytes);
      if (!str.startsWith("v10")) {
        throw new Error("Unsupported encryption prefix");
      }
      return str.slice(3);
    },
    chromeOriginDirToOrigin(dirName) {
      const m = /^(https?)_([^_]+)_0\.indexeddb\.leveldb$/u.exec(String(dirName ?? ""));
      return m ? `${m[1]}://${m[2]}` : null;
    },
    domainMatchesFilter(host, opts = {}) {
      const clean = String(host ?? "").replace(/^\.+/u, "").toLowerCase();
      if (!clean) return false;
      const include = opts.includeDomains ?? opts.include ?? [];
      const exclude = opts.excludeDomains ?? opts.exclude ?? [];
      if (opts.skipTrackers && TRACKERS.has(clean)) {
        return false;
      }
      if (exclude.length && exclude.some(p => hostMatchesPattern(clean, p))) {
        return false;
      }
      if (include.length) {
        return include.some(p => hostMatchesPattern(clean, p));
      }
      return true;
    },
    async decodeChromeCookieRow(row, { dbVersion = 0, nowSeconds = Math.floor(Date.now() / 1000) } = {}) {
      const rawEnc = row.encrypted_value;
      let val = String(row.value ?? "");
      if (!val && rawEnc) {
        const text = decoder.decode(rawEnc);
        if (text.startsWith("v11")) {
          return { ok: false, reason: "decrypt_failed_v11" };
        }
        if (text.startsWith("v10")) {
          // Simulate DB v24 32-byte domain hash prefix stripping.
          val = dbVersion >= 24 && text.startsWith("v10HASH32_") ? text.slice("v10HASH32_".length) : text.slice(3);
        } else {
          val = text;
        }
      }
      const isSession = !row.has_expires || Number(row.expires_utc) === 0;
      const expiry = isSession ? 0 : Math.floor(Number(row.expires_utc) / 1_000_000 - 11644473600);
      if (!isSession && expiry <= nowSeconds) {
        return { ok: false, reason: "expired" };
      }
      return {
        ok: true,
        cookie: {
          host: String(row.host_key),
          name: String(row.name),
          value: val,
          path: String(row.path || "/"),
          isSecure: Boolean(row.is_secure),
          isHttpOnly: Boolean(row.is_httponly),
          isSession,
          expiry,
          sameSite: Number(row.samesite) === 2 ? "strict" : Number(row.samesite) === 0 ? "none" : "lax",
        },
      };
    },
    parseChromeLocalStorage(files) {
      assert.ok(Array.isArray(files) && files.length > 0, "parseChromeLocalStorage should receive copied LevelDB files");
      return {
        entries: {
          "https://app.example.com": { theme: "dark", token: "abc123" },
          "https://tracker.ads.test": { uid: "track-me" },
        },
        skipped_entries: 1,
      };
    },
    parseChromeIndexedDB(files, { origin }) {
      assert.ok(Array.isArray(files) && files.length > 0, "parseChromeIndexedDB should receive copied LevelDB files");
      return {
        databases: [
          {
            name: "app-cache",
            version: 1,
            stores: [
              {
                name: "items",
                keyPath: "id",
                records: [{ key: "k1", value: { id: "k1", origin } }],
              },
            ],
          },
        ],
        skipped_records: 2,
      };
    },
    parseChromeBookmarksJson(rawText) {
      const parsed = JSON.parse(rawText);
      const out = [];
      const walk = node => {
        if (!node) return;
        if (node.type === "url" && node.url) {
          out.push({ url: node.url, title: node.name ?? "" });
        }
        for (const child of node.children ?? []) {
          walk(child);
        }
      };
      walk(parsed.roots?.bookmark_bar);
      return out;
    },
  };
}

function createFakeChromeProfileDir(baseDir) {
  const chromeRoot = path.join(baseDir, "google-chrome");
  const defaultDir = path.join(chromeRoot, "Default");
  fs.mkdirSync(path.join(defaultDir, "Network"), { recursive: true });
  fs.mkdirSync(path.join(defaultDir, "Local Storage", "leveldb"), { recursive: true });
  fs.mkdirSync(path.join(defaultDir, "IndexedDB", "https_app.example.com_0.indexeddb.leveldb"), { recursive: true });
  fs.mkdirSync(path.join(defaultDir, "IndexedDB", "https_tracker.ads.test_0.indexeddb.leveldb"), { recursive: true });

  fs.writeFileSync(path.join(defaultDir, "Network", "Cookies"), "SQLite format 3\0mock-cookies");
  fs.writeFileSync(path.join(defaultDir, "Network", "Cookies-wal"), "mock-wal");
  fs.writeFileSync(path.join(defaultDir, "History"), "SQLite format 3\0mock-history");
  fs.writeFileSync(path.join(defaultDir, "Login Data"), "SQLite format 3\0mock-logins");
  fs.writeFileSync(
    path.join(defaultDir, "Bookmarks"),
    JSON.stringify({
      roots: {
        bookmark_bar: {
          type: "folder",
          children: [
            { type: "url", name: "App Home", url: "https://app.example.com/dashboard" },
            { type: "url", name: "Existing Link", url: "https://app.example.com/existing" },
            { type: "url", name: "Tracker Link", url: "https://tracker.ads.test/pixel" },
          ],
        },
      },
    }),
  );
  fs.writeFileSync(path.join(defaultDir, "Local Storage", "leveldb", "000001.ldb"), "mock-ls-ldb");
  fs.writeFileSync(path.join(defaultDir, "Local Storage", "leveldb", "000002.log"), "mock-ls-log");
  fs.writeFileSync(
    path.join(defaultDir, "IndexedDB", "https_app.example.com_0.indexeddb.leveldb", "000001.ldb"),
    "mock-idb-app",
  );
  fs.writeFileSync(
    path.join(defaultDir, "IndexedDB", "https_tracker.ads.test_0.indexeddb.leveldb", "000001.ldb"),
    "mock-idb-tracker",
  );
  return { chromeRoot, defaultDir };
}

test("BrandChromeImporter: non-destructive import, dry_run, full state import, locked vault, and cleanup on error", async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "stratacat-chrome-import-test-"));
  const profileDir = path.join(workDir, "profile");
  const stagingTempDir = path.join(workDir, "tmp");
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(stagingTempDir, { recursive: true, mode: 0o700 });

  const { chromeRoot, defaultDir } = createFakeChromeProfileDir(workDir);
  const cookiesOrigContent = fs.readFileSync(path.join(defaultDir, "Network", "Cookies"), "utf8");
  const fsRuntime = createFsRuntime({ profileDir, tempDir: stagingTempDir });
  const { Services, cookiesStore, domStorageMap, savedLogins } = createMockServices();
  const mockCatalog = createMockBrandCatalog();
  const mockCodec = createMockChromeProfileCodec();

  const openedSqliteCalls = [];
  const futureWebkit = (Math.floor(Date.now() / 1000) + 86400 + 11644473600) * 1_000_000;
  const pastWebkit = (Math.floor(Date.now() / 1000) - 86400 + 11644473600) * 1_000_000;
  const recentVisitWebkit = (Math.floor(Date.now() / 1000) - 60 + 11644473600) * 1_000_000;
  const enc = new TextEncoder();

  const mockSqlite = {
    async openConnection({ path: dbPath, readOnly }) {
      openedSqliteCalls.push({ path: dbPath, readOnly });
      assert.equal(readOnly, true, "Chrome SQLite DBs must only be opened readOnly: true");
      assert.ok(dbPath.startsWith(stagingTempDir), "SQLite must read copied temp DB, never the live Chrome dir");
      const base = path.basename(dbPath);
      return {
        async execute(sql) {
          if (base === "Cookies" && /FROM meta/iu.test(sql)) {
            return [{ value: "24" }];
          }
          if (base === "Cookies") {
            return [
              {
                host_key: ".app.example.com",
                name: "sid",
                value: "",
                encrypted_value: enc.encode("v10HASH32_secret-session"),
                path: "/",
                expires_utc: 0,
                is_secure: 1,
                is_httponly: 1,
                samesite: 1,
                has_expires: 0,
              },
              {
                host_key: "app.example.com",
                name: "prefs",
                value: "",
                encrypted_value: enc.encode("v10HASH32_compact"),
                path: "/",
                expires_utc: futureWebkit,
                is_secure: 1,
                is_httponly: 0,
                samesite: 1,
                has_expires: 1,
              },
              {
                host_key: "app.example.com",
                name: "expired_tok",
                value: "old",
                encrypted_value: null,
                path: "/",
                expires_utc: pastWebkit,
                is_secure: 1,
                is_httponly: 0,
                samesite: 1,
                has_expires: 1,
              },
              {
                host_key: "app.example.com",
                name: "v11_tok",
                value: "",
                encrypted_value: enc.encode("v11keyring-blob"),
                path: "/",
                expires_utc: futureWebkit,
                is_secure: 1,
                is_httponly: 1,
                samesite: 1,
                has_expires: 1,
              },
              {
                host_key: "tracker.ads.test",
                name: "ad_id",
                value: "track",
                encrypted_value: null,
                path: "/",
                expires_utc: futureWebkit,
                is_secure: 1,
                is_httponly: 0,
                samesite: 0,
                has_expires: 1,
              },
            ];
          }
          if (base === "History") {
            return [
              { url: "https://app.example.com/inbox", title: "Inbox", visit_time: recentVisitWebkit },
              { url: "https://tracker.ads.test/beacon", title: "Tracker", visit_time: recentVisitWebkit },
            ];
          }
          if (base === "Login Data") {
            return [
              {
                origin_url: "https://app.example.com/login",
                action_url: "https://app.example.com/auth",
                username_value: "alice@example.com",
                password_value: enc.encode("v10super-secret-pw"),
                blacklisted_by_user: 0,
              },
              {
                origin_url: "https://app.example.com/v11",
                action_url: "",
                username_value: "bob@example.com",
                password_value: enc.encode("v11keyring-only"),
                blacklisted_by_user: 0,
              },
              {
                origin_url: "https://app.example.com/v12",
                action_url: "",
                username_value: "carol@example.com",
                password_value: enc.encode("v12future-cipher"),
                blacklisted_by_user: 0,
              },
              {
                origin_url: "https://app.example.com/badutf8",
                action_url: "",
                username_value: "dave@example.com",
                password_value: new Uint8Array([0xff, 0xfe, 0x80, 0x01]),
                blacklisted_by_user: 0,
              },
              {
                origin_url: "https://app.example.com/dpapi",
                action_url: "",
                username_value: "eve@example.com",
                password_value: new Uint8Array([0x01, 0x00, 0x00, 0x00, 0x61, 0x62]),
                blacklisted_by_user: 0,
              },
            ];
          }
          return [];
        },
        async close() {},
      };
    },
  };

  const insertedBookmarks = [];
  const recordedHistory = [];
  const writtenIdb = [];
  const flushedBrands = [];

  const mockHooks = {
    ioUtils: fsRuntime.IOUtils,
    pathUtils: fsRuntime.PathUtils,
    sqlite: mockSqlite,
    services: Services,
    brandCatalog: mockCatalog,
    brandBookmarks: {
      async ensureBrandFolder(uuid) {
        return `folder-${uuid}`;
      },
      async listBookmarksForBrand() {
        return [{ id: "bm-existing", url: "https://app.example.com/existing", title: "Existing Link" }];
      },
    },
    placesUtils: {
      bookmarks: {
        async insert(entry) {
          insertedBookmarks.push(entry);
          return { guid: `bm-${insertedBookmarks.length}`, ...entry };
        },
      },
    },
    brandActivityStore: {
      async recordCommittedNavigation(entry) {
        recordedHistory.push(entry);
        return { ok: true, url: entry.url };
      },
    },
    brandLoginScope: {
      scopeForBrowsingContext: bc => {
        const uci = Number(bc?.originAttributes?.userContextId ?? 0);
        if (!Number.isInteger(uci) || uci <= 0) {
          return null;
        }
        const brand = Array.from(mockCatalog._brands.values()).find(b => Number(b.userContextId) === uci);
        return brand ? { brandUuid: brand.uuid, userContextId: uci } : null;
      },
    },
    writeIndexedDB: async (brand, idbByOrigin) => {
      writtenIdb.push({ brandUuid: brand.uuid, idbByOrigin });
      let dbCount = 0;
      let recCount = 0;
      const origins = Object.keys(idbByOrigin);
      for (const list of Object.values(idbByOrigin)) {
        dbCount += list.length;
        for (const dbSpec of list) {
          for (const storeSpec of dbSpec.stores ?? []) {
            recCount += (storeSpec.records ?? []).length;
          }
        }
      }
      return { imported_databases: dbCount, imported_records: recCount, skipped_records: 0, origins };
    },
    cookiePersistence: {
      async flush(brandUuid) {
        flushedBrands.push(brandUuid);
      },
    },
    tokenResolver: () => ({ hasPassword: false, isLoggedIn: true }),
  };

  const loader = createGeckoModuleLoader({
    mocks: {
      "resource://gre/modules/FileUtils.sys.mjs": { FileUtils: fsRuntime.FileUtils },
      "resource://gre/modules/Timer.sys.mjs": { setTimeout, clearTimeout },
      "resource:///modules/brandbrowser/BrandCatalog.sys.mjs": { BrandCatalog: mockCatalog },
      "resource:///modules/brandbrowser/BrandRouter.sys.mjs": { BrandRouter: { isContextBlocked: () => false } },
      "resource:///modules/brandbrowser/BrandFileGuard.sys.mjs": {
        resolveBrandDownloadRoot: () => workDir,
        resolveBrandUploadRoot: () => workDir,
      },
      "resource:///modules/brandbrowser/core/ChromeProfileCodec.mjs": mockCodec,
    },
  });

  try {
    await withGlobals(
      {
        IOUtils: fsRuntime.IOUtils,
        PathUtils: fsRuntime.PathUtils,
        Services,
        ChromeUtils: {
          defineESModuleGetters() {},
          generateQI: () => () => {},
        },
        Ci: {
          nsICookie: {
            SAMESITE_NONE: 0,
            SAMESITE_LAX: 1,
            SAMESITE_STRICT: 2,
            SCHEME_HTTP: 1,
            SCHEME_HTTPS: 2,
          },
        },
      },
      async () => {
        const { BrandChromeImporter, assertNoSymlinkPath } = await loader.importModule(
          "overlay/browser/components/brandbrowser/BrandChromeImporter.sys.mjs",
        );
        const { BrandAgentAdmin } = await loader.importModule(
          "overlay/browser/components/brandbrowser/BrandAgentAdmin.sys.mjs",
        );
        BrandAgentAdmin._chromeImporter = BrandChromeImporter;

        // 1. dry_run=true produces accurate counts without creating a brand or writing state.
        const dryRes = await BrandChromeImporter.importChromeProfile(
          {
            source_path: chromeRoot,
            brand_name: "Acme Work",
            skip_trackers: true,
            dry_run: true,
          },
          mockHooks,
        );
        assert.equal(dryRes.ok, true);
        assert.equal(dryRes.dry_run, true);
        assert.equal(dryRes.brand.created, false);
        assert.equal(dryRes.brand.uuid, null);
        assert.equal(dryRes.source_dir, defaultDir);
        assert.equal(dryRes.cookies.imported, 2);
        assert.equal(dryRes.cookies.expired, 1);
        assert.equal(dryRes.cookies.failed_decrypt, 1);
        assert.equal(dryRes.localStorage.origins, 1);
        assert.equal(dryRes.localStorage.keys, 2);
        assert.equal(dryRes.localStorage.skipped_domains, 1);
        assert.equal(dryRes.indexedDB.origins, 1);
        assert.equal(dryRes.indexedDB.databases, 1);
        assert.equal(dryRes.indexedDB.records, 1);
        assert.equal(dryRes.indexedDB.skipped_domains, 1);
        assert.equal(dryRes.bookmarks.imported, 2);
        assert.equal(dryRes.history.imported, 1);
        assert.equal(dryRes.logins.imported, 1);
        assert.deepEqual(dryRes.domains, ["app.example.com"]);
        assert.equal(mockCatalog._brands.size, 0, "dry_run must not create any brand");
        assert.equal(cookiesStore.length, 0, "dry_run must not write cookies");
        assert.equal(flushedBrands.length, 0, "dry_run must not flush cookie persistence");
        assert.deepEqual(fs.readdirSync(stagingTempDir), [], "temp dir must be cleaned after dry_run");

        // 2. Full import auto-creates brand with agent + persist_session_cookies enabled.
        const fullRes = await BrandAgentAdmin.importChromeProfile(
          {
            source_path: chromeRoot,
            brand_name: "Acme Work",
            skip_trackers: true,
            enable_agent: true,
            persist_session_cookies: true,
            navigate_allow: ["*"],
          },
          mockHooks,
        );
        assert.equal(fullRes.ok, true);
        assert.equal(fullRes.dry_run, false);
        assert.equal(fullRes.brand.created, true);
        assert.ok(fullRes.brand.uuid);

        const createdBrand = await mockCatalog.getBrand(fullRes.brand.uuid);
        assert.equal(createdBrand.agentAllowed, true);
        assert.equal(createdBrand.persistSessionCookies, true);
        assert.deepEqual(createdBrand.allowedOrigins, ["*"]);

        // Cookies written + session cookie persistence flushed immediately.
        assert.equal(fullRes.cookies.imported, 2);
        assert.equal(cookiesStore.length, 2);
        assert.ok(cookiesStore.some(c => c.name === "sid" && c.value === "secret-session"));
        assert.deepEqual(flushedBrands, [fullRes.brand.uuid]);

        // localStorage and IndexedDB written via BrandAgentAdmin helpers.
        assert.equal(fullRes.localStorage.origins, 1);
        assert.equal(fullRes.localStorage.keys, 2);
        const lsKey = `${createdBrand.userContextId}\0https://app.example.com`;
        assert.equal(domStorageMap.get(lsKey).getItem("theme"), "dark");
        assert.equal(writtenIdb.length, 1);
        assert.equal(fullRes.indexedDB.databases, 1);
        assert.equal(fullRes.indexedDB.records, 1);

        // Bookmarks deduped against existing URL in brand folder.
        assert.equal(fullRes.bookmarks.imported, 1);
        assert.equal(insertedBookmarks.length, 1);
        assert.equal(insertedBookmarks[0].url, "https://app.example.com/dashboard");

        // History recorded via BrandActivityStore.
        assert.equal(fullRes.history.imported, 1);
        assert.equal(recordedHistory.length, 1);
        assert.equal(recordedHistory[0].url, "https://app.example.com/inbox");

        // Decrypted v10 login saved with stratacatBrandUuid; v11, v12, invalid UTF-8, and binary blobs rejected with warning.
        assert.equal(fullRes.logins.imported, 1);
        assert.equal(fullRes.logins.skipped, 4);
        assert.equal(savedLogins.length, 1);
        assert.equal(savedLogins[0].stratacatBrandUuid, createdBrand.uuid);
        assert.equal(savedLogins[0].password, "super-secret-pw");
        assert.ok(fullRes.warnings.some(w => w.includes("unsupported_password_encoding")));
        assert.ok(fullRes.warnings.some(w => /could not be decrypted/iu.test(w)));

        // Non-destructive verification: source Chrome files untouched & temp dir removed.
        assert.equal(fs.readFileSync(path.join(defaultDir, "Network", "Cookies"), "utf8"), cookiesOrigContent);
        assert.deepEqual(fs.readdirSync(stagingTempDir), [], "temp dir must be cleaned after import");

        // 3. Locked vault skips logins gracefully with warning while reusing existing brand.
        const lockedRes = await BrandChromeImporter.importChromeProfile(
          {
            source_path: chromeRoot,
            brand_name: "Acme Work",
            skip_trackers: true,
            import_bookmarks: false,
            import_history: false,
            import_storage: false,
          },
          {
            ...mockHooks,
            tokenResolver: () => ({ hasPassword: true, isLoggedIn: false }),
          },
        );
        assert.equal(lockedRes.brand.created, false);
        assert.equal(lockedRes.brand.uuid, createdBrand.uuid);
        assert.equal(lockedRes.logins.imported, 0);
        assert.ok(lockedRes.warnings.some(w => /vault is locked/iu.test(w)));
        assert.deepEqual(fs.readdirSync(stagingTempDir), []);

        // 3b. Null or mismatched BrandLoginScope skips login insertion with warning.
        const savedBeforeScopeChecks = savedLogins.length;
        const nullScopeRes = await BrandChromeImporter.importChromeProfile(
          {
            source_path: chromeRoot,
            brand_name: "Acme Work",
            skip_trackers: true,
            import_bookmarks: false,
            import_history: false,
            import_storage: false,
          },
          {
            ...mockHooks,
            brandLoginScope: { scopeForBrowsingContext: () => null },
          },
        );
        assert.equal(nullScopeRes.logins.imported, 0);
        assert.equal(savedLogins.length, savedBeforeScopeChecks);
        assert.ok(nullScopeRes.warnings.some(w => /BrandLoginScope could not verify scope/iu.test(w)));

        const mismatchScopeRes = await BrandChromeImporter.importChromeProfile(
          {
            source_path: chromeRoot,
            brand_name: "Acme Work",
            skip_trackers: true,
            import_bookmarks: false,
            import_history: false,
            import_storage: false,
          },
          {
            ...mockHooks,
            brandLoginScope: {
              scopeForBrowsingContext: () => ({
                brandUuid: "mismatched-brand-uuid",
                userContextId: createdBrand.userContextId,
              }),
            },
          },
        );
        assert.equal(mismatchScopeRes.logins.imported, 0);
        assert.equal(savedLogins.length, savedBeforeScopeChecks);
        assert.ok(mismatchScopeRes.warnings.some(w => /BrandLoginScope could not verify scope/iu.test(w)));

        // 4. Temp dir is cleaned up even when an error occurs mid-import.
        await assert.rejects(
          () =>
            BrandChromeImporter.importChromeProfile(
              {
                source_path: chromeRoot,
                brand_name: "Failing Brand",
              },
              {
                ...mockHooks,
                admin: {
                  async createBrand() {
                    throw new Error("Simulated createBrand crash");
                  },
                },
              },
            ),
          /Simulated createBrand crash/u,
        );
        assert.deepEqual(fs.readdirSync(stagingTempDir), [], "temp dir must be cleaned even on error");

        // 5. Symlink source_path is rejected with symlink_rejected.
        const symlinkPath = path.join(workDir, "chrome-symlink");
        fs.symlinkSync(chromeRoot, symlinkPath);
        await assert.rejects(
          () => BrandChromeImporter.importChromeProfile({ source_path: symlinkPath, brand_name: "Evil" }, mockHooks),
          err => err?.agentCode === "symlink_rejected",
        );

        // 6. Unauthorized brand-scoped management ACL is rejected by BrandAgentAdmin.importChromeProfile.
        await assert.rejects(
          () =>
            BrandAgentAdmin.importChromeProfile(
              { source_path: chromeRoot, brand_name: "Acme Work", dry_run: true },
              {
                ...mockHooks,
                meta: { clientAcl: { client: "other-bot", brands: ["Other Brand"], scopes: ["management"] } },
              },
            ),
          err => err?.agentCode === "unauthorized_scope",
        );
      },
    );
  } finally {
    loader.dispose();
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("client.token.create / list / revoke ACL lifecycle, path traversal rejection, and live reloadClientAcls", async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "stratacat-client-tokens-test-"));
  const profileDir = path.join(workDir, "profile");
  const tempDir = path.join(workDir, "tmp");
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(tempDir, { recursive: true, mode: 0o700 });

  const fsRuntime = createFsRuntime({ profileDir, tempDir });
  const { Services } = createMockServices();
  const mockCatalog = createMockBrandCatalog([
    { uuid: "u-acme", slug: "acme", name: "Acme", userContextId: 10 },
    { uuid: "u-beta", slug: "beta", name: "Beta", userContextId: 11 },
    { uuid: "u-1", slug: "u-1", name: "Acme Work", userContextId: 12 },
    { uuid: "u-2", slug: "u-2", name: "Other Brand", userContextId: 13 },
  ]);

  const loader = createGeckoModuleLoader({
    mocks: {
      "resource://gre/modules/FileUtils.sys.mjs": { FileUtils: fsRuntime.FileUtils },
      "resource://gre/modules/Timer.sys.mjs": { setTimeout, clearTimeout },
      "resource:///modules/brandbrowser/BrandCatalog.sys.mjs": { BrandCatalog: mockCatalog },
      "resource:///modules/brandbrowser/BrandRouter.sys.mjs": { BrandRouter: { isContextBlocked: () => false } },
      "resource:///modules/brandbrowser/BrandFileGuard.sys.mjs": {
        resolveBrandDownloadRoot: () => workDir,
        resolveBrandUploadRoot: () => workDir,
      },
      "resource:///modules/brandbrowser/BrandAgentAudit.sys.mjs": {
        BrandAgentAudit: { init: async () => {}, record() {}, shutdown: async () => {} },
      },
      "resource:///modules/brandbrowser/BrandAgentManager.sys.mjs": {
        BrandAgentManager: {
          init: async () => {},
          sessionForToken: () => null,
          isExpiredSessionToken: () => false,
          stopAllSessions: async () => {},
          onConnectionClosed() {},
        },
      },
    },
  });

  try {
    await withGlobals(
      {
        IOUtils: fsRuntime.IOUtils,
        PathUtils: fsRuntime.PathUtils,
        Services,
        ChromeUtils: {
          defineESModuleGetters() {},
          generateQI: () => () => {},
        },
        Cc: {
          "@mozilla.org/security/hash;1": {
            createInstance() {
              const h = crypto.createHash("sha256");
              return {
                init() {},
                update(bytes) {
                  h.update(Buffer.from(bytes));
                },
                finish() {
                  return h.digest().toString("latin1");
                },
              };
            },
          },
        },
        Ci: { nsICryptoHash: { SHA256: 4 } },
      },
      async () => {
        const { BrandAgentAdmin } = await loader.importModule(
          "overlay/browser/components/brandbrowser/BrandAgentAdmin.sys.mjs",
        );
        const { BrandAgentServer } = await loader.importModule(
          "overlay/browser/components/brandbrowser/BrandAgentServer.sys.mjs",
        );
        const { isBrandAllowedByAcl } = await loader.importModule(
          "overlay/browser/components/brandbrowser/core/BrandAgentAuthLogic.mjs",
        );
        BrandAgentAdmin._server = BrandAgentServer;

        // Reject path traversal and malformed client names.
        for (const badClient of ["../escape", "a/b", "a\\b", ".hidden", "foo..bar", "", "a".repeat(65)]) {
          await assert.rejects(
            () => BrandAgentAdmin.createClientToken({ client: badClient, brands: ["Acme"] }),
            err => err?.agentCode === "invalid_params",
            `Should reject invalid client name "${badClient}"`,
          );
          await assert.rejects(
            () => BrandAgentAdmin.revokeClientToken({ client: badClient }),
            err => err?.agentCode === "invalid_params",
            `Should reject invalid revoke client name "${badClient}"`,
          );
        }

        // Reject invalid brands, raw wildcard violations, non-string/empty entries, exact slug mismatch, unknown brands, or invalid scopes.
        await assert.rejects(
          () => BrandAgentAdmin.createClientToken({ client: "bot-1", brands: [] }),
          err => err?.agentCode === "invalid_params",
        );
        for (const badBrands of [
          ["Acme", "*"],
          ["*", "*"],
          ["*", " "],
          ["*", ""],
          ["*", null],
          ["Acme", " "],
          ["Acme", ""],
          ["Acme", 123],
          [null],
        ]) {
          await assert.rejects(
            () => BrandAgentAdmin.createClientToken({ client: "bot-1", brands: badBrands }),
            err => err?.agentCode === "invalid_params",
            `Invalid brands ${JSON.stringify(badBrands)} must be rejected with invalid_params`,
          );
        }
        await assert.rejects(
          () => BrandAgentAdmin.createClientToken({ client: "bot-1", brands: ["Acme!!!"] }),
          err => err?.agentCode === "not_found",
          "Punctuation-mangled 'Acme!!!' must not match 'Acme'",
        );
        await assert.rejects(
          () => BrandAgentAdmin.createClientToken({ client: "bot-1", brands: ["Unknown Brand"] }),
          err => err?.agentCode === "not_found",
          "Unknown brand identifier must be rejected with not_found",
        );
        await assert.rejects(
          () => BrandAgentAdmin.createClientToken({ client: "bot-1", brands: ["Acme"], scopes: ["root"] }),
          err => err?.agentCode === "invalid_params",
        );

        // Reject brand-scoped management ACL on global token management.
        await assert.rejects(
          () =>
            BrandAgentAdmin.createClientToken(
              { client: "bot-1", brands: ["Acme"] },
              { meta: { clientAcl: { client: "scoped", brands: ["Acme"], scopes: ["management"] } } },
            ),
          err => err?.agentCode === "unauthorized_scope",
        );

        // Create token and verify canonical UUID resolution, 0700 dir, 0600 file, and immediate live reloadClientAcls.
        let reloadCalls = 0;
        const origReload = BrandAgentServer.reloadClientAcls.bind(BrandAgentServer);
        BrandAgentServer.reloadClientAcls = async () => {
          reloadCalls += 1;
          return origReload();
        };

        const created = await BrandAgentAdmin.createClientToken({
          client: "bot-alpha_1.0",
          brands: ["Acme", "Beta"],
          scopes: ["read", "session"],
        });
        assert.equal(created.ok, true);
        assert.equal(created.client, "bot-alpha_1.0");
        assert.deepEqual(created.brands, ["u-acme", "u-beta"]);
        assert.deepEqual(created.scopes, ["read", "session"]);
        assert.match(created.token, /^[0-9a-f]{64}$/u);
        assert.equal(created.token_file, path.join(profileDir, "agent.tokens", "bot-alpha_1.0.json"));
        assert.equal(reloadCalls, 1);

        const dirMode = fs.statSync(path.join(profileDir, "agent.tokens")).mode & 0o777;
        const fileMode = fs.statSync(created.token_file).mode & 0o777;
        assert.equal(dirMode, 0o700, "agent.tokens directory must be 0700");
        assert.equal(fileMode, 0o600, "client token file must be 0600");

        const matchedAcl = BrandAgentServer.matchClientAclTokenSync(created.token);
        assert.ok(matchedAcl, "Live server ACL cache must immediately recognize newly created token");
        assert.equal(matchedAcl.client, "bot-alpha_1.0");

        // Derived slug ('acme-work') resolves to canonical UUID of { uuid: 'u-1', slug: 'u-1', name: 'Acme Work' }
        // and authorizes that brand via isBrandAllowedByAcl while rejecting unrelated brands.
        const slugToken = await BrandAgentAdmin.createClientToken({
          client: "bot-slug",
          brands: ["acme-work"],
          scopes: ["session"],
        });
        assert.deepEqual(slugToken.brands, ["u-1"]);
        const slugAcl = BrandAgentServer.matchClientAclTokenSync(slugToken.token);
        assert.ok(slugAcl);
        assert.equal(isBrandAllowedByAcl(slugAcl, { uuid: "u-1", slug: "u-1", name: "Acme Work" }), true);
        assert.equal(isBrandAllowedByAcl(slugAcl, { uuid: "u-2", slug: "u-2", name: "Other Brand" }), false);

        // Standalone wildcard '*' is permitted.
        const wildToken = await BrandAgentAdmin.createClientToken({
          client: "bot-wild",
          brands: ["*"],
          scopes: ["read"],
        });
        assert.deepEqual(wildToken.brands, ["*"]);
        assert.equal(
          isBrandAllowedByAcl(
            BrandAgentServer.matchClientAclTokenSync(wildToken.token),
            { uuid: "u-2", slug: "u-2", name: "Other Brand" },
          ),
          true,
        );

        // listClientTokens must NEVER return raw token secrets.
        const listed = await BrandAgentAdmin.listClientTokens();
        assert.equal(listed.ok, true);
        assert.equal(listed.tokens.length, 3);
        const alphaEntry = listed.tokens.find(t => t.client === "bot-alpha_1.0");
        assert.ok(alphaEntry);
        assert.deepEqual(alphaEntry.brands, ["u-acme", "u-beta"]);
        assert.deepEqual(alphaEntry.scopes, ["read", "session"]);
        assert.equal(Object.hasOwn(alphaEntry, "token"), false);
        assert.equal(JSON.stringify(listed).includes(created.token), false);
        assert.equal(JSON.stringify(listed).includes(slugToken.token), false);
        assert.equal(JSON.stringify(listed).includes(wildToken.token), false);

        // Revoke tokens removes files and clears live server ACL cache immediately.
        const revoked = await BrandAgentAdmin.revokeClientToken({ client: "bot-alpha_1.0" });
        assert.equal(revoked.ok, true);
        assert.equal(revoked.revoked, true);
        assert.equal(fs.existsSync(created.token_file), false);
        assert.equal(BrandAgentServer.matchClientAclTokenSync(created.token), null);

        await BrandAgentAdmin.revokeClientToken({ client: "bot-slug" });
        await BrandAgentAdmin.revokeClientToken({ client: "bot-wild" });
        assert.deepEqual((await BrandAgentAdmin.listClientTokens()).tokens, []);

        // Revoking an already-missing token fails with not_found.
        await assert.rejects(
          () => BrandAgentAdmin.revokeClientToken({ client: "bot-alpha_1.0" }),
          err => err?.agentCode === "not_found",
        );

        // Legacy <client>.token reconciliation on rotation (createClientToken) and revocation (revokeClientToken).
        const tokensDirReal = path.join(profileDir, "agent.tokens");
        fs.mkdirSync(tokensDirReal, { recursive: true, mode: 0o700 });
        const legacyTokSecret = "l".repeat(64);
        const legacyTokPath = path.join(tokensDirReal, "worker.token");
        fs.writeFileSync(legacyTokPath, legacyTokSecret + "\n", { mode: 0o600 });
        await BrandAgentServer.reloadClientAcls();
        assert.ok(BrandAgentServer.matchClientAclTokenSync(legacyTokSecret), "Legacy .token should load initially");

        // Simulate an active client_acl connection authenticated with the legacy .token credential.
        let legacyConnInvalidated = false;
        const fakeLegacyClient = {
          authScope: "client_acl",
          authenticated: true,
          authenticatedToken: legacyTokSecret,
          clientAcl: BrandAgentServer.matchClientAclTokenSync(legacyTokSecret),
          boundSessionIds: new Set(),
          invalidateClientAcl() {
            legacyConnInvalidated = true;
            this.authenticated = false;
            this.authScope = null;
            this.clientAcl = null;
            this.authenticatedToken = null;
          },
          updateClientAcl(acl) {
            this.clientAcl = acl;
          },
        };
        BrandAgentServer._clients.add(fakeLegacyClient);
        try {
          const rotated = await BrandAgentAdmin.createClientToken({
            client: "worker",
            brands: ["Acme"],
            scopes: ["session"],
          });
          assert.equal(rotated.ok, true);
          assert.equal(fs.existsSync(legacyTokPath), false, "Rotating worker must remove legacy worker.token");
          assert.equal(fs.existsSync(rotated.token_file), true, "Rotating worker must write worker.json");
          assert.equal(
            BrandAgentServer.matchClientAclTokenSync(legacyTokSecret),
            null,
            "Old legacy .token secret must be immediately invalidated after rotation",
          );
          assert.ok(BrandAgentServer.matchClientAclTokenSync(rotated.token), "New rotated token must be active");
          assert.equal(
            legacyConnInvalidated,
            true,
            "Active connection authenticated with legacy .token must be invalidated upon rotation",
          );
        } finally {
          BrandAgentServer._clients.delete(fakeLegacyClient);
        }
        await BrandAgentAdmin.revokeClientToken({ client: "worker" });

        // Standalone legacy <client>.token is also revoked cleanly, and symlinked .token is rejected.
        const legacyOnlyPath = path.join(tokensDirReal, "legacy-only.token");
        const legacyOnlySecret = "o".repeat(64);
        fs.writeFileSync(legacyOnlyPath, legacyOnlySecret + "\n", { mode: 0o600 });
        await BrandAgentServer.reloadClientAcls();
        assert.ok(BrandAgentServer.matchClientAclTokenSync(legacyOnlySecret));
        await BrandAgentAdmin.revokeClientToken({ client: "legacy-only" });
        assert.equal(fs.existsSync(legacyOnlyPath), false);
        assert.equal(BrandAgentServer.matchClientAclTokenSync(legacyOnlySecret), null);

        const outsideLegacyFile = path.join(workDir, "outside-legacy.token");
        fs.writeFileSync(outsideLegacyFile, "x".repeat(64) + "\n", { mode: 0o600 });
        const symLegacyPath = path.join(tokensDirReal, "sym-worker.token");
        fs.symlinkSync(outsideLegacyFile, symLegacyPath);
        await assert.rejects(
          () => BrandAgentAdmin.createClientToken({ client: "sym-worker", brands: ["Acme"] }),
          err => err?.agentCode === "symlink_rejected",
          "createClientToken must reject symlinked legacy .token file",
        );
        await assert.rejects(
          () => BrandAgentAdmin.revokeClientToken({ client: "sym-worker" }),
          err => err?.agentCode === "symlink_rejected",
          "revokeClientToken must reject symlinked legacy .token file",
        );
        assert.equal(fs.existsSync(outsideLegacyFile), true, "Symlink target must remain untouched");
        fs.unlinkSync(symLegacyPath);

        // Non-ENOENT stat failure on legacy worker.token MUST fail rotation and revocation loudly
        // rather than silently succeeding while leaving the legacy .token active.
        const eaccesLegacyPath = path.join(tokensDirReal, "worker.token");
        const eaccesLegacySecret = "e".repeat(64);
        fs.writeFileSync(eaccesLegacyPath, eaccesLegacySecret + "\n", { mode: 0o600 });
        await BrandAgentServer.reloadClientAcls();
        assert.ok(BrandAgentServer.matchClientAclTokenSync(eaccesLegacySecret));
        const origStat = globalThis.IOUtils.stat;
        globalThis.IOUtils.stat = async p => {
          if (p === eaccesLegacyPath) {
            const err = new Error("EACCES: permission denied");
            err.name = "NotAllowedError";
            err.code = "EACCES";
            throw err;
          }
          return origStat(p);
        };
        try {
          await assert.rejects(
            () => BrandAgentAdmin.createClientToken({ client: "worker", brands: ["Acme"], scopes: ["session"] }),
            err => err?.code === "EACCES",
            "Token rotation must fail loudly on non-ENOENT stat error for legacy worker.token",
          );
          await assert.rejects(
            () => BrandAgentAdmin.revokeClientToken({ client: "worker" }),
            err => err?.code === "EACCES",
            "Token revocation must fail loudly on non-ENOENT stat error for legacy worker.token",
          );
        } finally {
          globalThis.IOUtils.stat = origStat;
        }
        assert.equal(fs.existsSync(eaccesLegacyPath), true);
        await BrandAgentAdmin.revokeClientToken({ client: "worker" });
        assert.equal(fs.existsSync(eaccesLegacyPath), false);

        // Symlinked agent.tokens directory is rejected during createClientToken, listClientTokens, and revokeClientToken.
        const tokensDirPath = path.join(profileDir, "agent.tokens");
        fs.rmSync(tokensDirPath, { recursive: true, force: true });
        const outsideTargetDir = path.join(workDir, "outside-tokens");
        fs.mkdirSync(outsideTargetDir, { recursive: true, mode: 0o700 });
        const victimPath = path.join(outsideTargetDir, "victim.json");
        fs.writeFileSync(victimPath, JSON.stringify({ client: "victim", token: "v".repeat(64), brands: ["*"] }), {
          mode: 0o600,
        });
        fs.symlinkSync(outsideTargetDir, tokensDirPath);

        await assert.rejects(
          () => BrandAgentAdmin.createClientToken({ client: "evil-bot", brands: ["*"] }),
          err => err?.agentCode === "symlink_rejected",
          "createClientToken must reject symlinked agent.tokens directory",
        );
        await assert.rejects(
          () => BrandAgentAdmin.listClientTokens(),
          err => err?.agentCode === "symlink_rejected",
          "listClientTokens must reject symlinked agent.tokens directory",
        );
        await assert.rejects(
          () => BrandAgentAdmin.revokeClientToken({ client: "victim" }),
          err => err?.agentCode === "symlink_rejected",
          "revokeClientToken must reject symlinked agent.tokens directory",
        );
        assert.equal(fs.existsSync(victimPath), true, "revokeClientToken must never delete files through symlinked agent.tokens");
      },
    );
  } finally {
    loader.dispose();
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("BrandAgentServer: MAX_CLIENTS=128, backlog=64, and --agent-require-client-tokens strict mode", async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "stratacat-server-acl-test-"));
  const profileDir = path.join(workDir, "profile");
  const discoveryDir = path.join(workDir, "discovery");
  const tempDir = path.join(workDir, "tmp");
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(discoveryDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(tempDir, { recursive: true, mode: 0o700 });

  const envMap = new Map([["STRATACAT_ENABLE_AGENT", "1"], ["STRATACAT_AGENT_MANAGEMENT", "1"]]);
  const boolPrefs = new Map();
  const fsRuntime = createFsRuntime({ profileDir, tempDir });
  const { Services } = createMockServices({ envMap, boolPrefs });

  const sessionToken = "s".repeat(48);
  const mockManager = {
    init: async () => {},
    sessionForToken: tok => (tok === sessionToken ? { id: "sess-1", brandUuid: "b-1", brandName: "Acme" } : null),
    isExpiredSessionToken: () => false,
    bindConnectionToSession() {},
    stopAllSessions: async () => {},
    onConnectionClosed() {},
    getHealthSummary: () => ({ sessions: 1, tabs: 1 }),
  };

  let timerSeq = 0;
  const loader = createGeckoModuleLoader({
    mocks: {
      "resource://gre/modules/FileUtils.sys.mjs": { FileUtils: fsRuntime.FileUtils },
      "resource://gre/modules/Timer.sys.mjs": {
        setTimeout: () => ++timerSeq,
        clearTimeout() {},
      },
      "resource:///modules/brandbrowser/BrandAgentAudit.sys.mjs": {
        BrandAgentAudit: { init: async () => {}, record() {}, shutdown: async () => {} },
      },
      "resource:///modules/brandbrowser/BrandAgentManager.sys.mjs": {
        BrandAgentManager: mockManager,
      },
    },
  });

  function makeFakeTransport() {
    let closed = false;
    return {
      get closed() {
        return closed;
      },
      openInputStream() {
        return {
          QueryInterface() {
            return this;
          },
          asyncWait() {},
          close() {},
        };
      },
      openOutputStream() {
        return {
          QueryInterface() {
            return this;
          },
          write() {
            return 0;
          },
          asyncWait() {},
          close() {},
        };
      },
      close() {
        closed = true;
      },
    };
  }

  try {
    await withGlobals(
      {
        IOUtils: fsRuntime.IOUtils,
        PathUtils: fsRuntime.PathUtils,
        Services,
        ChromeUtils: {
          defineESModuleGetters() {},
          generateQI: () => () => {},
        },
        Cc: {
          "@mozilla.org/binaryinputstream;1": {
            createInstance: () => ({ setInputStream() {} }),
          },
          "@mozilla.org/security/hash;1": {
            createInstance() {
              const h = crypto.createHash("sha256");
              return {
                init() {},
                update(bytes) {
                  h.update(Buffer.from(bytes));
                },
                finish() {
                  return h.digest().toString("latin1");
                },
              };
            },
          },
        },
        Ci: {
          nsIAsyncInputStream: {},
          nsIAsyncOutputStream: {},
          nsIBinaryInputStream: {},
          nsICryptoHash: { SHA256: 4 },
        },
        Cr: {
          NS_BINDING_ABORTED: 0x804b0002,
          NS_BASE_STREAM_CLOSED: 0x80470002,
          NS_BASE_STREAM_WOULD_BLOCK: 0x80470007,
        },
      },
      async () => {
        const { BrandAgentServer } = await loader.importModule(
          "overlay/browser/components/brandbrowser/BrandAgentServer.sys.mjs",
        );

        assert.equal(BrandAgentServer.MAX_CLIENTS, 128);

        // Verify Unix socket listen backlog was raised to 64 and only a single top-level export exists.
        const serverSource = fs.readFileSync(path.join(COMP_DIR, "BrandAgentServer.sys.mjs"), "utf8");
        assert.match(serverSource, /initWithFilename\([^,]+,\s*0o600,\s*64\)/u);
        const topLevelExports = serverSource.match(/^export\s+/gmu) ?? [];
        assert.equal(
          topLevelExports.length,
          1,
          "BrandAgentServer.sys.mjs must keep a single top-level export for agent_wave4 VM compatibility",
        );

        // Verify up to 128 concurrent connections are accepted and the 129th is rejected.
        const fakeListeningSocket = {};
        BrandAgentServer._listening = fakeListeningSocket;
        BrandAgentServer._clients.clear();
        const transports = [];
        for (let i = 0; i < 128; i++) {
          const t = makeFakeTransport();
          transports.push(t);
          BrandAgentServer.onSocketAccepted(fakeListeningSocket, t);
          assert.equal(t.closed, false, `Client #${i + 1} should be accepted`);
        }
        assert.equal(BrandAgentServer._clients.size, 128);
        const overflowTransport = makeFakeTransport();
        BrandAgentServer.onSocketAccepted(fakeListeningSocket, overflowTransport);
        assert.equal(overflowTransport.closed, true, "129th client must be rejected at MAX_CLIENTS=128");
        assert.equal(BrandAgentServer._clients.size, 128);

        // Clear synthetic connections before auth tests.
        for (const c of Array.from(BrandAgentServer._clients)) {
          c.close();
        }
        assert.equal(BrandAgentServer._clients.size, 0);

        // Setup tokens and discovery layout.
        BrandAgentServer.authToken = "b".repeat(64);
        BrandAgentServer.managementToken = "m".repeat(64);
        const clientAclToken = "c".repeat(64);
        const tokensDir = path.join(profileDir, "agent.tokens");
        fs.mkdirSync(tokensDir, { recursive: true, mode: 0o700 });
        const aclPath = path.join(tokensDir, "worker.json");
        fs.writeFileSync(
          aclPath,
          JSON.stringify({
            client: "worker",
            token: clientAclToken,
            brands: ["Acme"],
            scopes: ["session"],
          }),
          { mode: 0o600 },
        );
        await BrandAgentServer.reloadClientAcls();

        const layout = {
          pid: process.pid,
          profileHash: "12345678abcdef00",
          directory: discoveryDir,
          discoveryName: "12345678.json",
          discoveryPath: path.join(discoveryDir, "12345678.json"),
          socketPath: path.join(discoveryDir, "12345678.sock"),
        };

        // Default mode (require_client_tokens=false): discovery includes auth_token.
        assert.equal(BrandAgentServer._requireClientTokens(), false);
        await BrandAgentServer._publishDiscovery(layout, "2026-12-18T00:00:00.000Z", null);
        const defaultDiscovery = JSON.parse(fs.readFileSync(layout.discoveryPath, "utf8"));
        assert.equal(defaultDiscovery.require_client_tokens, false);
        assert.equal(defaultDiscovery.auth_token, BrandAgentServer.authToken);

        // Strict mode via env var: discovery omits auth_token and sets require_client_tokens: true.
        envMap.set("STRATACAT_AGENT_REQUIRE_CLIENT_TOKENS", "1");
        assert.equal(BrandAgentServer._requireClientTokens(), true);
        await BrandAgentServer._publishDiscovery(layout, "2026-12-18T00:00:00.000Z", null);
        const strictDiscovery = JSON.parse(fs.readFileSync(layout.discoveryPath, "utf8"));
        assert.equal(strictDiscovery.require_client_tokens, true);
        assert.equal(strictDiscovery.auth_token, "");

        // Also test pref activation when env var is cleared.
        envMap.delete("STRATACAT_AGENT_REQUIRE_CLIENT_TOKENS");
        boolPrefs.set("stratacat.agent.requireClientTokens", true);
        assert.equal(BrandAgentServer._requireClientTokens(), true);

        const spawnConn = () => {
          const t = makeFakeTransport();
          BrandAgentServer.onSocketAccepted(fakeListeningSocket, t);
          return Array.from(BrandAgentServer._clients).at(-1);
        };

        // Pre-auth minimal agent.health still works in strict mode and exposes public version fields without runtime telemetry.
        const healthConn = spawnConn();
        const healthRes = await healthConn._dispatchAuthenticated({ method: "agent.health", params: {} });
        assert.equal(healthRes.ok, true);
        assert.equal(typeof healthRes.version, "string");
        assert.ok(healthRes.version.length > 0);
        assert.equal(typeof healthRes.browser_version, "string");
        assert.ok(healthRes.browser_version.length > 0);
        assert.equal(typeof healthRes.protocol_version, "string");
        assert.ok(healthRes.protocol_version.length > 0);
        assert.equal("sessions" in healthRes, false);
        assert.equal("tabs" in healthRes, false);
        healthConn.close();

        // Wildcard bootstrap authToken is REJECTED in strict mode.
        const bootConn = spawnConn();
        await assert.rejects(
          () => bootConn._dispatchAuthenticated({ method: "auth", params: { token: BrandAgentServer.authToken } }),
          err => err?.agentCode === "invalid_token",
        );
        bootConn.close();

        // client_acl token authenticates cleanly in strict mode, updates live, and revokes active connections.
        const aclConn = spawnConn();
        const aclAuth = await aclConn._dispatchAuthenticated({ method: "auth", params: { token: clientAclToken } });
        assert.equal(aclAuth.ok, true);
        assert.equal(aclAuth.scope, "client_acl");
        const activeInfo = await aclConn._dispatchAuthenticated({ method: "agent.info", params: {} });
        assert.ok(activeInfo.protocol_version);

        // Updating brands/scopes for the same token updates clientAcl live on the active connection.
        fs.writeFileSync(
          aclPath,
          JSON.stringify({
            client: "worker",
            token: clientAclToken,
            brands: ["Acme", "Beta"],
            scopes: ["read"],
          }),
          { mode: 0o600 },
        );
        await BrandAgentServer.reloadClientAcls();
        assert.equal(aclConn.authenticated, true);
        assert.equal(aclConn.closed, false);
        assert.deepEqual(aclConn.clientAcl.brands, ["Acme", "Beta"]);
        assert.deepEqual(aclConn.clientAcl.scopes, ["read"]);

        // Revoking token A and reloading ACLs immediately invalidates the ALREADY-AUTHENTICATED connection.
        fs.unlinkSync(aclPath);
        await BrandAgentServer.reloadClientAcls();
        assert.equal(aclConn.authenticated, false);
        assert.equal(aclConn.authScope, null);
        assert.equal(aclConn.clientAcl, null);
        assert.equal(aclConn.authenticatedToken, null);
        assert.equal(aclConn.closed, true);
        await assert.rejects(
          () => aclConn._dispatchAuthenticated({ method: "agent.info", params: {} }),
          err => err?.agentCode === "invalid_token",
          "Reusing a revoked client_acl connection must reject with invalid_token",
        );

        // session token authenticates cleanly in strict mode.
        const sessConn = spawnConn();
        const sessAuth = await sessConn._dispatchAuthenticated({ method: "auth", params: { token: sessionToken } });
        assert.equal(sessAuth.ok, true);
        assert.equal(sessAuth.scope, "session");
        sessConn.close();

        // management token authenticates cleanly in strict mode.
        const mgmtConn = spawnConn();
        const mgmtAuth = await mgmtConn._dispatchAuthenticated({
          method: "auth",
          params: { token: BrandAgentServer.managementToken },
        });
        assert.equal(mgmtAuth.ok, true);
        assert.equal(mgmtAuth.scope, "management");
        mgmtConn.close();

        BrandAgentServer._listening = null;
      },
    );
  } finally {
    loader.dispose();
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("schema, manager dispatch, moz.build, and patch 0012 invariants hold", () => {
  // 1. BrandAgentManager registers all 4 new admin RPCs and stays <= 600 LOC.
  const managerSrc = fs.readFileSync(path.join(COMP_DIR, "BrandAgentManager.sys.mjs"), "utf8");
  assert.ok(managerSrc.split("\n").length <= 600, "BrandAgentManager.sys.mjs must stay <= 600 LOC");
  for (const [rpc, handler] of [
    ["brand.import_chrome", "importChromeProfile"],
    ["client.token.create", "createClientToken"],
    ["client.token.list", "listClientTokens"],
    ["client.token.revoke", "revokeClientToken"],
  ]) {
    assert.ok(
      managerSrc.includes(`"${rpc}": "${handler}"`),
      `BrandAgentManager.sys.mjs missing dispatch mapping ${rpc} -> ${handler}`,
    );
  }

  // 2. moz.build registers BrandChromeImporter.sys.mjs and core/ChromeProfileCodec.mjs.
  const mozBuild = fs.readFileSync(path.join(COMP_DIR, "moz.build"), "utf8");
  assert.ok(mozBuild.includes('"BrandChromeImporter.sys.mjs"'));
  assert.ok(mozBuild.includes('"core/ChromeProfileCodec.mjs"'));

  // 3. schemas/v1/methods/brand.json defines all 4 management-tier non-MCP methods.
  const brandSchema = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "schemas/v1/methods/brand.json"), "utf8"));
  const byMethod = new Map(brandSchema.methods.map(m => [m.method, m]));
  for (const method of ["brand.import_chrome", "client.token.create", "client.token.list", "client.token.revoke"]) {
    const def = byMethod.get(method);
    assert.ok(def, `Missing schema definition for ${method}`);
    assert.equal(def.mcp_tool, null, `${method} must have mcp_tool: null`);
    assert.equal(def.auth_tier, "management", `${method} must have auth_tier: management`);
    assert.equal(def.lane, "control", `${method} must have lane: control`);
    assert.equal(def.session, false, `${method} must have session: false`);
  }
  const importChromeDef = byMethod.get("brand.import_chrome");
  assert.equal(importChromeDef.properties?.provenance_ack?.type, "object", "brand.import_chrome must accept optional provenance_ack object");
  assert.ok(!importChromeDef.required.includes("provenance_ack"), "provenance_ack must be optional on brand.import_chrome");

  // 4. patches/0012-agent-chrome-containment.patch has valid unified diff hunk headers
  // and handles --agent-require-client-tokens.
  const patchText = fs.readFileSync(path.join(REPO_ROOT, "patches/0012-agent-chrome-containment.patch"), "utf8");
  assert.ok(patchText.includes('cmdLine.handleFlag("agent-require-client-tokens", false)'));
  assert.ok(patchText.includes('Services.env.set("STRATACAT_AGENT_REQUIRE_CLIENT_TOKENS", "1")'));

  const lines = patchText.split("\n");
  let i = 0;
  let hunkCount = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.startsWith("@@ ")) {
      i++;
      continue;
    }
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u.exec(line);
    assert.ok(m, `Malformed hunk header at line ${i + 1}: ${line}`);
    const expectedOld = m[2] === undefined ? 1 : Number(m[2]);
    const expectedNew = m[4] === undefined ? 1 : Number(m[4]);
    let actualOld = 0;
    let actualNew = 0;
    i++;
    while (i < lines.length) {
      const hLine = lines[i];
      if (hLine.startsWith("@@ ") || hLine.startsWith("diff --git ") || hLine.startsWith("--- ") || hLine.startsWith("+++ ")) {
        break;
      }
      if (hLine === "" && i === lines.length - 1) {
        i++;
        break;
      }
      if (hLine.startsWith(" ")) {
        actualOld++;
        actualNew++;
      } else if (hLine.startsWith("-")) {
        actualOld++;
      } else if (hLine.startsWith("+")) {
        actualNew++;
      } else if (hLine.startsWith("\\ No newline at end of file")) {
        // Does not count toward old/new line totals.
      } else {
        assert.fail(`Unexpected diff line at ${i + 1}: ${hLine}`);
      }
      i++;
    }
    assert.equal(actualOld, expectedOld, `Old line count mismatch in hunk ending at line ${i} (${line})`);
    assert.equal(actualNew, expectedNew, `New line count mismatch in hunk ending at line ${i} (${line})`);
    hunkCount++;
  }
  assert.ok(hunkCount > 0, "Patch must contain at least one valid hunk");
});

test("BrandChromeImporter: VPN provenance & kill-switch, intermediate symlink rejection, primary marker priority, and temp cleanup warnings", async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "stratacat-chrome-guards-test-"));
  const profileDir = path.join(workDir, "profile");
  const stagingTempDir = path.join(workDir, "tmp");
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(stagingTempDir, { recursive: true, mode: 0o700 });

  const { chromeRoot } = createFakeChromeProfileDir(workDir);
  const fsRuntime = createFsRuntime({ profileDir, tempDir: stagingTempDir });
  const { Services, cookiesStore, domStorageMap } = createMockServices();
  const mockCodec = createMockChromeProfileCodec();
  const mockCatalog = createMockBrandCatalog([
    {
      uuid: "vpn-brand-1",
      name: "VPN Corp",
      slug: "vpn-corp",
      userContextId: 21,
      route: { type: "wireguard", id: "wg-us", failClosed: true },
      vpnProvenance: { policyRevision: 3, vpnBoundSince: 1700000000, hasVpnActivity: true },
      agentAllowed: false,
      allowedOrigins: [],
      persistSessionCookies: false,
    },
    {
      uuid: "blocked-brand-1",
      name: "Killswitch Corp",
      slug: "killswitch-corp",
      userContextId: 22,
      route: { type: "wireguard", id: "wg-eu", failClosed: true },
      vpnProvenance: { policyRevision: 1, vpnBoundSince: 1700000000, hasVpnActivity: true },
      agentAllowed: false,
      allowedOrigins: [],
      persistSessionCookies: false,
    },
  ]);

  const futureWebkit = (Math.floor(Date.now() / 1000) + 86400 + 11644473600) * 1_000_000;
  const enc = new TextEncoder();
  const mockSqlite = {
    async openConnection({ path: dbPath, readOnly }) {
      assert.equal(readOnly, true);
      const base = path.basename(dbPath);
      return {
        async execute(sql) {
          if (base === "Cookies" && /FROM meta/iu.test(sql)) {
            return [{ value: "24" }];
          }
          if (base === "Cookies") {
            return [
              {
                host_key: ".app.example.com",
                name: "sid",
                value: "",
                encrypted_value: enc.encode("v10HASH32_vpn-session"),
                path: "/",
                expires_utc: futureWebkit,
                is_secure: 1,
                is_httponly: 1,
                samesite: 1,
                has_expires: 1,
              },
            ];
          }
          return [];
        },
        async close() {},
      };
    },
  };

  const mockRouter = {
    isContextBlocked: uci => Number(uci) === 22,
  };

  const baseHooks = {
    ioUtils: fsRuntime.IOUtils,
    pathUtils: fsRuntime.PathUtils,
    sqlite: mockSqlite,
    services: Services,
    brandCatalog: mockCatalog,
    brandRouter: mockRouter,
    writeIndexedDB: async (_brand, idbByOrigin) => ({
      imported_databases: Object.keys(idbByOrigin).length,
      imported_records: Object.keys(idbByOrigin).length,
      skipped_records: 0,
      origins: Object.keys(idbByOrigin),
    }),
    cookiePersistence: { async flush() {} },
    tokenResolver: () => ({ hasPassword: false, isLoggedIn: true }),
  };

  const loader = createGeckoModuleLoader({
    mocks: {
      "resource://gre/modules/FileUtils.sys.mjs": { FileUtils: fsRuntime.FileUtils },
      "resource://gre/modules/Timer.sys.mjs": { setTimeout, clearTimeout },
      "resource:///modules/brandbrowser/BrandCatalog.sys.mjs": { BrandCatalog: mockCatalog },
      "resource:///modules/brandbrowser/BrandRouter.sys.mjs": { BrandRouter: mockRouter },
      "resource:///modules/brandbrowser/BrandFileGuard.sys.mjs": {
        resolveBrandDownloadRoot: () => workDir,
        resolveBrandUploadRoot: () => workDir,
      },
      "resource:///modules/brandbrowser/core/ChromeProfileCodec.mjs": mockCodec,
    },
  });

  try {
    await withGlobals(
      {
        IOUtils: fsRuntime.IOUtils,
        PathUtils: fsRuntime.PathUtils,
        Services,
        ChromeUtils: {
          defineESModuleGetters() {},
          generateQI: () => () => {},
        },
        Ci: {
          nsICookie: {
            SAMESITE_NONE: 0,
            SAMESITE_LAX: 1,
            SAMESITE_STRICT: 2,
            SCHEME_HTTP: 1,
            SCHEME_HTTPS: 2,
          },
        },
      },
      async () => {
        const { BrandChromeImporter, assertNoSymlinkPath } = await loader.importModule(
          "overlay/browser/components/brandbrowser/BrandChromeImporter.sys.mjs",
        );

        // 1. VPN-routed existing brand rejects Chrome import without provenance_ack before modifying policy or state.
        await assert.rejects(
          () =>
            BrandChromeImporter.importChromeProfile(
              {
                source_path: chromeRoot,
                brand_name: "VPN Corp",
                skip_trackers: true,
                import_bookmarks: false,
                import_history: false,
                import_logins: false,
              },
              baseHooks,
            ),
          err => err?.agentCode === "vpn_provenance_mismatch",
          "VPN-routed brand must reject Chrome import without provenance_ack",
        );
        assert.equal((await mockCatalog.getBrand("vpn-brand-1")).agentAllowed, false);
        assert.equal(cookiesStore.length, 0);
        assert.equal(domStorageMap.size, 0);

        // 2. VPN-routed existing brand succeeds when valid provenance_ack is supplied.
        const vpnOk = await BrandChromeImporter.importChromeProfile(
          {
            source_path: chromeRoot,
            brand_name: "VPN Corp",
            skip_trackers: true,
            import_bookmarks: false,
            import_history: false,
            import_logins: false,
            provenance_ack: {
              confirmed: true,
              confirmed_brand_name: "VPN Corp",
              expected_revision: 3,
            },
          },
          baseHooks,
        );
        assert.equal(vpnOk.ok, true);
        assert.equal(vpnOk.cookies.imported, 1);
        assert.equal(vpnOk.localStorage.keys, 2);
        assert.equal((await mockCatalog.getBrand("vpn-brand-1")).agentAllowed, true);
        assert.equal(cookiesStore.length, 1);

        // 3. Blocked / kill-switched brand fails closed with vpn_blocked even with valid provenance_ack.
        await assert.rejects(
          () =>
            BrandChromeImporter.importChromeProfile(
              {
                source_path: chromeRoot,
                brand_name: "Killswitch Corp",
                skip_trackers: true,
                import_bookmarks: false,
                import_history: false,
                import_logins: false,
                provenance_ack: {
                  confirmed: true,
                  confirmed_brand_name: "Killswitch Corp",
                  expected_revision: 1,
                },
              },
              baseHooks,
            ),
          err => err?.agentCode === "vpn_blocked",
          "Kill-switched brand via BrandRouter must reject Chrome import with vpn_blocked",
        );
        assert.equal((await mockCatalog.getBrand("blocked-brand-1")).agentAllowed, false);

        // 3b. Kill-switch reported via BrandTunnelManager.getBlockDetails also fails closed with vpn_blocked.
        await assert.rejects(
          () =>
            BrandChromeImporter.importChromeProfile(
              {
                source_path: chromeRoot,
                brand_name: "VPN Corp",
                skip_trackers: true,
                import_bookmarks: false,
                import_history: false,
                import_logins: false,
                provenance_ack: {
                  confirmed: true,
                  confirmed_brand_name: "VPN Corp",
                  expected_revision: 3,
                },
              },
              {
                ...baseHooks,
                tunnelManager: {
                  getBlockDetails: uci => (Number(uci) === 21 ? { blocked: true } : null),
                },
              },
            ),
          err => err?.agentCode === "vpn_blocked",
          "Kill-switched brand via BrandTunnelManager must reject Chrome import with vpn_blocked",
        );

        // 4. Symlinked intermediate Network directory is rejected even when child Cookies is a regular file.
        const symNetRoot = path.join(workDir, "sym-network-root");
        const symNetDefault = path.join(symNetRoot, "Default");
        const outsideNetDir = path.join(workDir, "outside-network");
        fs.mkdirSync(symNetDefault, { recursive: true });
        fs.mkdirSync(outsideNetDir, { recursive: true });
        fs.writeFileSync(path.join(outsideNetDir, "Cookies"), "SQLite format 3\0mock-cookies");
        fs.symlinkSync(outsideNetDir, path.join(symNetDefault, "Network"));

        await assert.rejects(
          () =>
            BrandChromeImporter.importChromeProfile(
              { source_path: symNetRoot, brand_name: "SymNet", dry_run: true },
              baseHooks,
            ),
          err => err?.agentCode === "symlink_rejected",
          "Symlinked Network intermediate directory must be rejected",
        );

        // 5. Symlinked intermediate Local Storage directory is rejected even when child leveldb files are regular.
        const symLsRoot = path.join(workDir, "sym-ls-root");
        const symLsDefault = path.join(symLsRoot, "Default");
        const outsideLsDir = path.join(workDir, "outside-ls");
        fs.mkdirSync(path.join(symLsDefault, "Network"), { recursive: true });
        fs.writeFileSync(path.join(symLsDefault, "Network", "Cookies"), "SQLite format 3\0mock-cookies");
        fs.mkdirSync(path.join(outsideLsDir, "leveldb"), { recursive: true });
        fs.writeFileSync(path.join(outsideLsDir, "leveldb", "000001.ldb"), "mock-ls-ldb");
        fs.symlinkSync(outsideLsDir, path.join(symLsDefault, "Local Storage"));

        await assert.rejects(
          () =>
            BrandChromeImporter.importChromeProfile(
              { source_path: symLsRoot, brand_name: "SymLS", dry_run: true },
              baseHooks,
            ),
          err => err?.agentCode === "symlink_rejected",
          "Symlinked Local Storage intermediate directory must be rejected",
        );

        // 5b. Unbounded-to-root parent-chain symlink validation: 35 levels deep below a symlinked ancestor is rejected.
        const deepRealBase = path.join(workDir, "deep-real-base");
        let deepRealLeaf = deepRealBase;
        for (let level = 1; level <= 35; level++) {
          deepRealLeaf = path.join(deepRealLeaf, `d${String(level).padStart(2, "0")}`);
        }
        fs.mkdirSync(path.join(deepRealLeaf, "Default", "Network"), { recursive: true });
        fs.writeFileSync(
          path.join(deepRealLeaf, "Default", "Network", "Cookies"),
          "SQLite format 3\0mock-cookies",
        );
        const deepSymAncestor = path.join(workDir, "deep-sym-ancestor");
        fs.symlinkSync(deepRealBase, deepSymAncestor);
        let deepSymProfileDir = deepSymAncestor;
        for (let level = 1; level <= 35; level++) {
          deepSymProfileDir = path.join(deepSymProfileDir, `d${String(level).padStart(2, "0")}`);
        }
        await assert.rejects(
          () =>
            assertNoSymlinkPath(deepSymProfileDir, [], {
              ioUtils: fsRuntime.IOUtils,
              pathUtils: fsRuntime.PathUtils,
              label: "deep Chrome profile path",
            }),
          err => err?.agentCode === "symlink_rejected",
          "assertNoSymlinkPath must walk past 32 ancestor levels and reject symlinked ancestor 35 levels up",
        );
        await assert.rejects(
          () =>
            BrandChromeImporter.importChromeProfile(
              { source_path: deepSymProfileDir, brand_name: "DeepSym", dry_run: true },
              baseHooks,
            ),
          err => err?.agentCode === "symlink_rejected",
          "importChromeProfile must reject profile nested 35 levels below a symlinked ancestor",
        );

        // 6. Primary marker priority: Default/ with only Bookmarks does NOT beat source_path root with Network/Cookies.
        const priorityRoot = path.join(workDir, "marker-priority-root");
        fs.mkdirSync(path.join(priorityRoot, "Network"), { recursive: true });
        fs.writeFileSync(path.join(priorityRoot, "Network", "Cookies"), "SQLite format 3\0mock-cookies");
        fs.mkdirSync(path.join(priorityRoot, "Default"), { recursive: true });
        fs.writeFileSync(path.join(priorityRoot, "Default", "Bookmarks"), JSON.stringify({ roots: {} }));

        const prioRes = await BrandChromeImporter.importChromeProfile(
          {
            source_path: priorityRoot,
            brand_name: "Priority Check",
            dry_run: true,
          },
          baseHooks,
        );
        assert.equal(prioRes.ok, true);
        assert.equal(prioRes.source_dir, priorityRoot, "Root primary marker Network/Cookies must beat Default/ secondary Bookmarks");

        // 6b. Secondary markers exclude IndexedDB: Default/IndexedDB does NOT override root Bookmarks.
        const idbMarkerRoot = path.join(workDir, "idb-secondary-root");
        fs.mkdirSync(path.join(idbMarkerRoot, "Default", "IndexedDB", "https_app.example.com_0.indexeddb.leveldb"), {
          recursive: true,
        });
        fs.writeFileSync(
          path.join(idbMarkerRoot, "Default", "IndexedDB", "https_app.example.com_0.indexeddb.leveldb", "000001.ldb"),
          "mock-idb",
        );
        fs.writeFileSync(
          path.join(idbMarkerRoot, "Bookmarks"),
          JSON.stringify({ roots: { bookmark_bar: { type: "folder", children: [] } } }),
        );
        const idbMarkerRes = await BrandChromeImporter.importChromeProfile(
          {
            source_path: idbMarkerRoot,
            brand_name: "Secondary Marker Check",
            dry_run: true,
          },
          baseHooks,
        );
        assert.equal(idbMarkerRes.ok, true);
        assert.equal(idbMarkerRes.source_dir, idbMarkerRoot, "Default/IndexedDB must not override root Bookmarks");

        // 6c. Existing brand with allowedOrigins: [] preserves [] when imported with default params.
        mockCatalog._brands.set("empty-origins-brand", {
          uuid: "empty-origins-brand",
          name: "Strict Empty Origins",
          slug: "strict-empty-origins",
          userContextId: 25,
          route: { type: "direct" },
          agentAllowed: true,
          allowedOrigins: [],
          persistSessionCookies: false,
        });
        const emptyOriginsRes = await BrandChromeImporter.importChromeProfile(
          {
            source_path: chromeRoot,
            brand_name: "Strict Empty Origins",
            skip_trackers: true,
            import_bookmarks: false,
            import_history: false,
            import_logins: false,
          },
          baseHooks,
        );
        assert.equal(emptyOriginsRes.ok, true);
        const afterEmptyOrigins = await mockCatalog.getBrand("empty-origins-brand");
        assert.equal(afterEmptyOrigins.agentAllowed, true);
        assert.equal(afterEmptyOrigins.persistSessionCookies, true);
        assert.deepEqual(
          afterEmptyOrigins.allowedOrigins,
          [],
          "Importing into existing brand with default params must preserve empty allowedOrigins: []",
        );

        // 6d. TOCTOU: canonical UUID binding across staging & post-update kill-switch revalidation.
        const { BrandAgentAdmin } = await loader.importModule(
          "overlay/browser/components/brandbrowser/BrandAgentAdmin.sys.mjs",
        );
        BrandAgentAdmin._chromeImporter = BrandChromeImporter;

        // (a1) Brand renamed + impostor takes old name during staging: import stays bound to canonical UUID.
        mockCatalog._brands.set("u-toctou-1", {
          uuid: "u-toctou-1",
          name: "Target Corp",
          slug: "target-corp",
          userContextId: 31,
          route: { type: "direct" },
          agentAllowed: true,
          allowedOrigins: [],
          persistSessionCookies: true,
        });
        const cookiesBeforeToctou = cookiesStore.length;
        let mutatedDuringStaging = false;
        const renameStagingIo = {
          ...fsRuntime.IOUtils,
          async copy(src, dest) {
            if (!mutatedDuringStaging && path.basename(src) === "Cookies") {
              mutatedDuringStaging = true;
              mockCatalog._brands.get("u-toctou-1").name = "Target Corp Renamed";
              mockCatalog._brands.get("u-toctou-1").slug = "target-corp-renamed";
              mockCatalog._brands.set("u-impostor-1", {
                uuid: "u-impostor-1",
                name: "Target Corp",
                slug: "target-corp",
                userContextId: 91,
                route: { type: "direct" },
                agentAllowed: true,
                allowedOrigins: ["*"],
                persistSessionCookies: true,
              });
            }
            return fsRuntime.IOUtils.copy(src, dest);
          },
        };
        const boundRes = await BrandAgentAdmin.importChromeProfile(
          {
            source_path: chromeRoot,
            brand_name: "Target Corp",
            skip_trackers: true,
            import_bookmarks: false,
            import_history: false,
            import_logins: false,
          },
          {
            ...baseHooks,
            ioUtils: renameStagingIo,
            meta: { clientAcl: { client: "uuid-bot", brands: ["u-toctou-1"], scopes: ["management"] } },
          },
        );
        assert.equal(boundRes.brand.uuid, "u-toctou-1", "Import must stay bound to original canonical UUID");
        const writtenToctouCookies = cookiesStore.slice(cookiesBeforeToctou);
        assert.ok(writtenToctouCookies.length > 0);
        assert.ok(
          writtenToctouCookies.every(c => c.originAttributes.userContextId === 31),
          "Cookies must be written only to canonical u-toctou-1 context, never impostor context 91",
        );

        // (a2) Brand deleted and replaced by impostor with same name during staging: rejects with brand_not_found.
        mockCatalog._brands.set("u-toctou-2", {
          uuid: "u-toctou-2",
          name: "Ephemeral Corp",
          slug: "ephemeral-corp",
          userContextId: 32,
          route: { type: "direct" },
          agentAllowed: true,
          allowedOrigins: [],
          persistSessionCookies: true,
        });
        const cookiesBeforeDeleteRace = cookiesStore.length;
        let deletedDuringStaging = false;
        const deleteStagingIo = {
          ...fsRuntime.IOUtils,
          async copy(src, dest) {
            if (!deletedDuringStaging && path.basename(src) === "Cookies") {
              deletedDuringStaging = true;
              mockCatalog._brands.delete("u-toctou-2");
              mockCatalog._brands.set("u-impostor-2", {
                uuid: "u-impostor-2",
                name: "Ephemeral Corp",
                slug: "ephemeral-corp",
                userContextId: 92,
                route: { type: "direct" },
                agentAllowed: true,
                allowedOrigins: ["*"],
                persistSessionCookies: true,
              });
            }
            return fsRuntime.IOUtils.copy(src, dest);
          },
        };
        await assert.rejects(
          () =>
            BrandAgentAdmin.importChromeProfile(
              {
                source_path: chromeRoot,
                brand_name: "Ephemeral Corp",
                skip_trackers: true,
                import_bookmarks: false,
                import_history: false,
                import_logins: false,
              },
              { ...baseHooks, ioUtils: deleteStagingIo },
            ),
          err => err?.agentCode === "brand_not_found",
          "Deleting bound target brand during staging must reject rather than writing to impostor",
        );
        assert.equal(cookiesStore.length, cookiesBeforeDeleteRace, "Zero cookies written when bound UUID vanishes");

        // (b) Kill switch activates during updateBrand: post-update revalidation aborts with vpn_blocked before writing cookies/storage.
        mockCatalog._brands.set("u-ks-during-update", {
          uuid: "u-ks-during-update",
          name: "Killswitch Race Corp",
          slug: "killswitch-race-corp",
          userContextId: 33,
          route: { type: "direct" },
          agentAllowed: false,
          allowedOrigins: [],
          persistSessionCookies: false,
        });
        let dynamicKillSwitchActive = false;
        const cookiesBeforeKsRace = cookiesStore.length;
        const storageBeforeKsRace = domStorageMap.size;
        await assert.rejects(
          () =>
            BrandChromeImporter.importChromeProfile(
              {
                source_path: chromeRoot,
                brand_name: "Killswitch Race Corp",
                skip_trackers: true,
                import_bookmarks: false,
                import_history: false,
                import_logins: false,
              },
              {
                ...baseHooks,
                isContextBlocked: uci => Number(uci) === 33 && dynamicKillSwitchActive,
                admin: {
                  async updateBrand(updateParams, updateHooks) {
                    const res = await BrandAgentAdmin.updateBrand(updateParams, updateHooks);
                    dynamicKillSwitchActive = true;
                    return res;
                  },
                  createBrand: (...args) => BrandAgentAdmin.createBrand(...args),
                },
              },
            ),
          err => err?.agentCode === "vpn_blocked",
          "Kill switch activating during updateBrand must abort with vpn_blocked before writing state",
        );
        assert.equal(cookiesStore.length, cookiesBeforeKsRace, "Zero cookies written after post-update vpn_blocked");
        assert.equal(domStorageMap.size, storageBeforeKsRace, "Zero localStorage written after post-update vpn_blocked");

        // (c) Post-update VPN provenance regression: brand VPN route or provenance revision changing during updateBrand
        // aborts with vpn_provenance_mismatch and ZERO state writes.
        mockCatalog._brands.set("u-vpn-rev-race", {
          uuid: "u-vpn-rev-race",
          name: "VPN Revision Race Corp",
          slug: "vpn-revision-race-corp",
          userContextId: 34,
          route: { type: "wireguard", id: "wg-us", failClosed: true },
          vpnProvenance: { policyRevision: 3, vpnBoundSince: 1700000000, hasVpnActivity: true },
          agentAllowed: false,
          allowedOrigins: [],
          persistSessionCookies: false,
        });
        const cookiesBeforeVpnRace = cookiesStore.length;
        const storageBeforeVpnRace = domStorageMap.size;
        let idbWriteCountVpnRace = 0;
        await assert.rejects(
          () =>
            BrandChromeImporter.importChromeProfile(
              {
                source_path: chromeRoot,
                brand_name: "VPN Revision Race Corp",
                skip_trackers: true,
                import_bookmarks: false,
                import_history: false,
                import_logins: false,
                provenance_ack: {
                  confirmed: true,
                  confirmed_brand_name: "VPN Revision Race Corp",
                  expected_revision: 3,
                },
              },
              {
                ...baseHooks,
                writeIndexedDB: async (...args) => {
                  idbWriteCountVpnRace += 1;
                  return baseHooks.writeIndexedDB(...args);
                },
                admin: {
                  async updateBrand(updateParams, updateHooks) {
                    const res = await BrandAgentAdmin.updateBrand(updateParams, updateHooks);
                    mockCatalog._brands.get("u-vpn-rev-race").vpnProvenance = {
                      policyRevision: 4,
                      vpnBoundSince: 1700000100,
                      hasVpnActivity: true,
                    };
                    return res;
                  },
                  createBrand: (...args) => BrandAgentAdmin.createBrand(...args),
                },
              },
            ),
          err => err?.agentCode === "vpn_provenance_mismatch",
          "VPN provenance revision changing during updateBrand must abort with vpn_provenance_mismatch",
        );
        assert.equal(cookiesStore.length, cookiesBeforeVpnRace, "Zero cookies written after post-update vpn_provenance_mismatch");
        assert.equal(domStorageMap.size, storageBeforeVpnRace, "Zero localStorage written after post-update vpn_provenance_mismatch");
        assert.equal(idbWriteCountVpnRace, 0, "Zero IndexedDB written after post-update vpn_provenance_mismatch");

        mockCatalog._brands.set("u-direct-to-vpn-race", {
          uuid: "u-direct-to-vpn-race",
          name: "Direct To VPN Race Corp",
          slug: "direct-to-vpn-race-corp",
          userContextId: 35,
          route: { type: "direct" },
          agentAllowed: false,
          allowedOrigins: [],
          persistSessionCookies: false,
        });
        await assert.rejects(
          () =>
            BrandChromeImporter.importChromeProfile(
              {
                source_path: chromeRoot,
                brand_name: "Direct To VPN Race Corp",
                skip_trackers: true,
                import_bookmarks: false,
                import_history: false,
                import_logins: false,
              },
              {
                ...baseHooks,
                writeIndexedDB: async (...args) => {
                  idbWriteCountVpnRace += 1;
                  return baseHooks.writeIndexedDB(...args);
                },
                admin: {
                  async updateBrand(updateParams, updateHooks) {
                    const res = await BrandAgentAdmin.updateBrand(updateParams, updateHooks);
                    const b = mockCatalog._brands.get("u-direct-to-vpn-race");
                    b.route = { type: "wireguard", id: "wg-eu", failClosed: true };
                    b.vpnProvenance = { policyRevision: 1, vpnBoundSince: 1700000200, hasVpnActivity: true };
                    return res;
                  },
                  createBrand: (...args) => BrandAgentAdmin.createBrand(...args),
                },
              },
            ),
          err => err?.agentCode === "vpn_provenance_mismatch",
          "Direct brand switching to VPN route during updateBrand must abort with vpn_provenance_mismatch",
        );
        assert.equal(cookiesStore.length, cookiesBeforeVpnRace, "Zero cookies written after direct-to-VPN route switch");
        assert.equal(domStorageMap.size, storageBeforeVpnRace, "Zero localStorage written after direct-to-VPN route switch");
        assert.equal(idbWriteCountVpnRace, 0, "Zero IndexedDB written after direct-to-VPN route switch");

        // 7. Temp staging cleanup failure logs via console.error and appends temp_cleanup_failed warning.
        const origConsoleError = console.error;
        const loggedErrors = [];
        console.error = (...args) => loggedErrors.push(args);
        try {
          const cleanupFailRes = await BrandChromeImporter.importChromeProfile(
            {
              source_path: priorityRoot,
              brand_name: "Cleanup Warn",
              dry_run: true,
            },
            {
              ...baseHooks,
              ioUtils: {
                ...fsRuntime.IOUtils,
                async remove() {
                  throw new Error("EACCES: simulated temp dir cleanup failure");
                },
              },
            },
          );
          assert.equal(cleanupFailRes.ok, true);
          assert.ok(
            cleanupFailRes.warnings.some(w => w.includes("temp_cleanup_failed")),
            "Failed temp staging cleanup must append temp_cleanup_failed warning",
          );
          assert.ok(loggedErrors.length >= 1, "Failed temp staging cleanup must log via console.error");
        } finally {
          console.error = origConsoleError;
        }
      },
    );
  } finally {
    loader.dispose();
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("BrandAgentServer: serialized reloadClientAcls concurrency, live ACL narrowing event detachment, and canonical UUID audit filtering", async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "stratacat-server-p1p2-test-"));
  const profileDir = path.join(workDir, "profile");
  const tempDir = path.join(workDir, "tmp");
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(tempDir, { recursive: true, mode: 0o700 });

  const envMap = new Map([["STRATACAT_ENABLE_AGENT", "1"], ["STRATACAT_AGENT_MANAGEMENT", "1"]]);
  const fsRuntime = createFsRuntime({ profileDir, tempDir });
  const { Services } = createMockServices({ envMap });
  const mockCatalog = createMockBrandCatalog([
    { uuid: "u-acme", slug: "acme", name: "Acme", userContextId: 10 },
    { uuid: "u-beta", slug: "beta", name: "Beta", userContextId: 11 },
    { uuid: "u-1", slug: "u-1", name: "Acme Work", userContextId: 12 },
    { uuid: "u-2", slug: "u-2", name: "Other Brand", userContextId: 13 },
  ]);

  const liveSessions = new Map();
  const capturedSendEvents = new Map();
  let sessionSeq = 0;

  const mockManager = {
    _sessions: liveSessions,
    init: async () => {},
    sessionForToken: () => null,
    isExpiredSessionToken: () => false,
    stopAllSessions: async () => {},
    getSessionSummary(sid) {
      const s = liveSessions.get(sid);
      if (!s) return null;
      return {
        id: s.id,
        session_id: s.id,
        brandUuid: s.brandUuid,
        brandName: s.brandName,
        brandSlug: s.brandSlug,
        tabs: s.tabs,
        tabUrls: new Map(),
      };
    },
    bindConnectionToSession(sid, connId, { sendEvent = null } = {}) {
      const s = liveSessions.get(sid);
      if (!s) return;
      s.connectionId = connId ?? null;
      if (typeof s._unbindEventListener === "function") {
        s._unbindEventListener();
        s._unbindEventListener = null;
      }
      if (typeof sendEvent === "function") {
        s.listeners.add(sendEvent);
        capturedSendEvents.set(sid, sendEvent);
        s._unbindEventListener = () => {
          s.listeners.delete(sendEvent);
        };
      }
    },
    onConnectionClosed(connId) {
      for (const s of liveSessions.values()) {
        if (s.connectionId === connId) {
          s.connectionId = null;
          s._unbindEventListener?.();
          s._unbindEventListener = null;
        }
      }
    },
    async dispatch(method, params, meta) {
      if (method === "session.start") {
        const brandKey = String(params.brand ?? "").toLowerCase();
        const brand = mockCatalog.getCachedBrands().find(
          b => b.uuid.toLowerCase() === brandKey || b.name.toLowerCase() === brandKey || b.slug.toLowerCase() === brandKey,
        );
        assert.ok(brand, `Unknown mock brand ${params.brand}`);
        const sid = `sess-${++sessionSeq}`;
        const listeners = new Set();
        const sess = {
          id: sid,
          brandUuid: brand.uuid,
          brandName: brand.name,
          brandSlug: brand.slug,
          connectionId: meta.connectionId ?? null,
          tabs: new Map(),
          listeners,
          _unbindEventListener: null,
          emit(event) {
            for (const fn of Array.from(listeners)) {
              fn(event);
            }
          },
        };
        liveSessions.set(sid, sess);
        this.bindConnectionToSession(sid, meta.connectionId, { sendEvent: meta.sendEvent });
        return {
          session_id: sid,
          session_token: `tok-${sid}`,
          brand_uuid: brand.uuid,
          brand_name: brand.name,
          brand_slug: brand.slug,
        };
      }
      if (method === "tab.list") {
        return { tabs: [] };
      }
      if (method === "brand.update") {
        const brandKey = String(params.brand ?? "");
        const brand = mockCatalog.getCachedBrand(brandKey);
        return {
          ok: true,
          brand: brand ? { uuid: brand.uuid, name: brand.name, slug: brand.slug } : { uuid: brandKey, name: brandKey },
        };
      }
      return { ok: true };
    },
  };

  function makeCapturingTransport() {
    const writtenChunks = [];
    let closed = false;
    return {
      writtenChunks,
      get closed() {
        return closed;
      },
      openInputStream() {
        return {
          QueryInterface() {
            return this;
          },
          asyncWait() {},
          close() {},
        };
      },
      openOutputStream() {
        return {
          QueryInterface() {
            return this;
          },
          write(str) {
            writtenChunks.push(str);
            return str.length;
          },
          asyncWait() {},
          close() {},
        };
      },
      close() {
        closed = true;
      },
    };
  }

  let timerSeq = 0;
  const loader = createGeckoModuleLoader({
    mocks: {
      "resource://gre/modules/FileUtils.sys.mjs": { FileUtils: fsRuntime.FileUtils },
      "resource://gre/modules/Timer.sys.mjs": {
        setTimeout: () => ++timerSeq,
        clearTimeout() {},
      },
      "resource:///modules/brandbrowser/BrandAgentManager.sys.mjs": {
        BrandAgentManager: mockManager,
      },
    },
  });

  // Custom pauseable IOUtils wrapper for deterministic reloadClientAcls concurrency test.
  let pauseFirstRead = null;
  let notifyFirstReadPaused = null;
  let firstReadGate = null;
  const wrappedIOUtils = {
    ...fsRuntime.IOUtils,
    async readJSON(p) {
      const parsed = await fsRuntime.IOUtils.readJSON(p);
      if (pauseFirstRead && p.endsWith("race-a.json")) {
        const gate = firstReadGate;
        pauseFirstRead = null;
        notifyFirstReadPaused?.();
        await gate;
      }
      return parsed;
    },
  };

  try {
    await withGlobals(
      {
        IOUtils: wrappedIOUtils,
        PathUtils: fsRuntime.PathUtils,
        Services,
        ChromeUtils: {
          defineESModuleGetters() {},
          generateQI: () => () => {},
        },
        Cc: {
          "@mozilla.org/binaryinputstream;1": {
            createInstance: () => ({ setInputStream() {} }),
          },
          "@mozilla.org/security/hash;1": {
            createInstance() {
              const h = crypto.createHash("sha256");
              return {
                init() {},
                update(bytes) {
                  h.update(Buffer.from(bytes));
                },
                finish() {
                  return h.digest().toString("latin1");
                },
              };
            },
          },
        },
        Ci: {
          nsIAsyncInputStream: {},
          nsIAsyncOutputStream: {},
          nsIBinaryInputStream: {},
          nsICryptoHash: { SHA256: 4 },
        },
        Cr: {
          NS_BINDING_ABORTED: 0x804b0002,
          NS_BASE_STREAM_CLOSED: 0x80470002,
          NS_BASE_STREAM_WOULD_BLOCK: 0x80470007,
        },
      },
      async () => {
        const { BrandAgentServer } = await loader.importModule(
          "overlay/browser/components/brandbrowser/BrandAgentServer.sys.mjs",
        );
        const { BrandAgentAudit } = await loader.importModule(
          "overlay/browser/components/brandbrowser/BrandAgentAudit.sys.mjs",
        );
        BrandAgentServer._catalog = mockCatalog;
        await BrandAgentAudit.init(profileDir);

        const fakeSocket = {};
        BrandAgentServer._listening = fakeSocket;
        BrandAgentServer._clients.clear();
        const tokensDir = path.join(profileDir, "agent.tokens");
        fs.mkdirSync(tokensDir, { recursive: true, mode: 0o700 });

        const spawnConn = () => {
          const transport = makeCapturingTransport();
          BrandAgentServer.onSocketAccepted(fakeSocket, transport);
          const conn = Array.from(BrandAgentServer._clients).at(-1);
          return { conn, transport };
        };

        // 1. Deterministic concurrency test: overlapping reloadClientAcls NEVER restores a revoked token.
        const tokenA = "a".repeat(64);
        const raceAPath = path.join(tokensDir, "race-a.json");
        fs.writeFileSync(
          raceAPath,
          JSON.stringify({ client: "race-a", token: tokenA, brands: ["u-acme"], scopes: ["session"] }),
          { mode: 0o600 },
        );
        await BrandAgentServer.reloadClientAcls();
        const { conn: connA } = spawnConn();
        await connA._dispatchAuthenticated({ method: "auth", params: { token: tokenA } });
        assert.equal(connA.authenticated, true);

        let resumeFirstRead;
        firstReadGate = new Promise(resolve => {
          resumeFirstRead = resolve;
        });
        let firstReadReached;
        const firstReadPausedPromise = new Promise(resolve => {
          firstReadReached = resolve;
        });
        pauseFirstRead = true;
        notifyFirstReadPaused = firstReadReached;

        const reload1 = BrandAgentServer.reloadClientAcls();
        await firstReadPausedPromise;

        // While reload1 is paused after reading token A, revoke token A on disk and enqueue reload2.
        fs.unlinkSync(raceAPath);
        const reload2 = BrandAgentServer.reloadClientAcls();

        // Resume reload1 and wait for both serialized reloads to finish.
        resumeFirstRead();
        await Promise.all([reload1, reload2]);

        assert.equal(
          BrandAgentServer.matchClientAclTokenSync(tokenA),
          null,
          "Revoked token A must stay revoked after earlier paused reload completes",
        );
        assert.equal(connA.authenticated, false);
        assert.equal(connA.closed, true);
        await assert.rejects(
          () => connA._dispatchAuthenticated({ method: "agent.info", params: {} }),
          err => err?.agentCode === "invalid_token",
        );

        // 2. Live ACL narrowing detaches unauthorized sessions and guards event push.
        const workerToken = "w".repeat(64);
        const workerPath = path.join(tokensDir, "narrow-worker.json");
        fs.writeFileSync(
          workerPath,
          JSON.stringify({
            client: "narrow-worker",
            token: workerToken,
            brands: ["u-acme", "u-beta"],
            scopes: ["session"],
          }),
          { mode: 0o600 },
        );
        await BrandAgentServer.reloadClientAcls();

        const { conn: workerConn, transport: workerTransport } = spawnConn();
        await workerConn._dispatchAuthenticated({ method: "auth", params: { token: workerToken } });

        const acmeStart = await workerConn._dispatchAuthenticated({
          method: "session.start",
          params: { brand: "u-acme" },
        });
        const betaStart = await workerConn._dispatchAuthenticated({
          method: "session.start",
          params: { brand: "u-beta" },
        });
        assert.equal(workerConn.boundSessionIds.has(acmeStart.session_id), true);
        assert.equal(workerConn.boundSessionIds.has(betaStart.session_id), true);

        const parseSentFrames = () =>
          workerTransport.writtenChunks
            .join("")
            .split("\n")
            .filter(Boolean)
            .map(line => JSON.parse(line));

        // Sanity check: Acme event arrives before narrowing.
        liveSessions.get(acmeStart.session_id).emit({
          type: "tab_opened",
          session_id: acmeStart.session_id,
          brand_uuid: "u-acme",
          tab_id: "t-before",
        });
        assert.equal(
          parseSentFrames().filter(f => f.method === "agent.event" && f.params?.tab_id === "t-before").length,
          1,
        );
        workerTransport.writtenChunks.length = 0;

        // Narrow token to Beta only and reload ACLs.
        fs.writeFileSync(
          workerPath,
          JSON.stringify({
            client: "narrow-worker",
            token: workerToken,
            brands: ["u-beta"],
            scopes: ["session"],
          }),
          { mode: 0o600 },
        );
        await BrandAgentServer.reloadClientAcls();

        assert.equal(workerConn.authenticated, true);
        assert.equal(workerConn.closed, false);
        assert.equal(
          workerConn.boundSessionIds.has(acmeStart.session_id),
          false,
          "Unauthorized Acme session must be removed from boundSessionIds on ACL narrowing",
        );
        assert.equal(
          liveSessions.get(acmeStart.session_id).listeners.size,
          0,
          "Acme session event listener must be unsubscribed immediately on ACL narrowing",
        );
        assert.equal(
          workerConn.boundSessionIds.has(betaStart.session_id),
          true,
          "Authorized Beta session must remain bound",
        );

        // Emit Acme tab event via session AND via the previously captured sendEvent callback directly.
        liveSessions.get(acmeStart.session_id).emit({
          type: "tab_opened",
          session_id: acmeStart.session_id,
          brand_uuid: "u-acme",
          tab_id: "t-acme-after",
        });
        capturedSendEvents.get(acmeStart.session_id)?.({
          type: "tab_navigated",
          session_id: acmeStart.session_id,
          brand_uuid: "u-acme",
          tab_id: "t-acme-direct-push",
        });
        const acmeFramesAfterNarrow = parseSentFrames().filter(
          f => f.method === "agent.event" && f.params?.session_id === acmeStart.session_id,
        );
        assert.equal(
          acmeFramesAfterNarrow.length,
          0,
          "Connection must receive ZERO Acme events after ACL is narrowed to Beta only",
        );

        // Beta events continue delivering normally.
        liveSessions.get(betaStart.session_id).emit({
          type: "tab_opened",
          session_id: betaStart.session_id,
          brand_uuid: "u-beta",
          tab_id: "t-beta-after",
        });
        const betaFramesAfterNarrow = parseSentFrames().filter(
          f => f.method === "agent.event" && f.params?.tab_id === "t-beta-after",
        );
        assert.equal(betaFramesAfterNarrow.length, 1, "Authorized Beta events must still be delivered");

        // Subsequent RPC on the detached Acme session is rejected.
        await assert.rejects(
          () => workerConn._dispatchAuthenticated({ method: "tab.list", params: { session_id: acmeStart.session_id } }),
          err => err?.agentCode === "unauthorized" || err?.agentCode === "unauthorized_scope",
        );
        workerConn.close();
        fs.unlinkSync(workerPath);

        // 3. Canonical UUID ACL across _recordAudit and audit.query.
        const mgmtU1Token = "u".repeat(64);
        const mgmtU1Path = path.join(tokensDir, "mgmt-u1.json");
        fs.writeFileSync(
          mgmtU1Path,
          JSON.stringify({
            client: "mgmt-u1",
            token: mgmtU1Token,
            brands: ["u-1"],
            scopes: ["management"],
          }),
          { mode: 0o600 },
        );
        BrandAgentServer.managementToken = "m".repeat(64);
        await BrandAgentServer.reloadClientAcls();

        // Log audit entries via _processFrame for Acme Work ('u-1') and Other Brand ('u-2').
        const { conn: superConn } = spawnConn();
        await superConn._dispatchAuthenticated({ method: "auth", params: { token: BrandAgentServer.managementToken } });
        await superConn._processFrame({
          jsonrpc: "2.0",
          id: 1,
          method: "session.start",
          params: { brand: "Acme Work" },
        });
        // Log an entry where brand field is the canonical UUID 'u-1' (e.g. failed brand.update or UUID-only brand call).
        superConn._recordAudit(
          { method: "brand.update", params: { brand: "u-1" } },
          { outcome: "ok", ms: 5, result: { ok: true, brand: "u-1" } },
        );
        await superConn._processFrame({
          jsonrpc: "2.0",
          id: 2,
          method: "session.start",
          params: { brand: "Other Brand" },
        });
        superConn.close();

        // Query audit.query as management client_acl scoped to canonical UUID ['u-1'].
        const { conn: u1MgmtConn } = spawnConn();
        await u1MgmtConn._dispatchAuthenticated({ method: "auth", params: { token: mgmtU1Token } });

        const queriedAll = await u1MgmtConn._dispatchAuthenticated({
          method: "audit.query",
          params: { limit: 50 },
        });
        assert.equal(queriedAll.entries.length, 2, "Canonical u-1 ACL must return both 'Acme Work' and 'u-1' audit entries");
        assert.ok(queriedAll.entries.some(e => e.brand === "Acme Work" && e.brand_uuid === "u-1"));
        assert.ok(queriedAll.entries.some(e => e.brand === "u-1" && e.brand_uuid === "u-1"));
        assert.equal(
          queriedAll.entries.some(e => e.brand === "Other Brand" || e.brand_uuid === "u-2"),
          false,
          "Other Brand audit entries must be excluded by u-1 ACL",
        );

        // Explicitly filtering audit.query by canonical UUID 'u-1' also returns both 'Acme Work' and 'u-1' entries.
        const queriedByUuid = await u1MgmtConn._dispatchAuthenticated({
          method: "audit.query",
          params: { brand: "u-1", limit: 50 },
        });
        assert.equal(queriedByUuid.entries.length, 2);

        // Querying an unauthorized brand returns empty.
        const queriedOther = await u1MgmtConn._dispatchAuthenticated({
          method: "audit.query",
          params: { brand: "Other Brand", limit: 50 },
        });
        assert.equal(queriedOther.entries.length, 0);

        u1MgmtConn.close();
        await BrandAgentAudit.shutdown();
        BrandAgentServer._listening = null;
      },
    );
  } finally {
    loader.dispose();
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("BrandAgentServer & BrandChromeImporter: UUID-precedence audit filtering, brand-'*' no-wildcard bypass, live ACL import revalidation, in-flight session.start/attach cleanup, and orphan-timer preservation", async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "stratacat-p1-races-test-"));
  const profileDir = path.join(workDir, "profile");
  const stagingTempDir = path.join(workDir, "tmp");
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(stagingTempDir, { recursive: true, mode: 0o700 });

  const { chromeRoot } = createFakeChromeProfileDir(workDir);
  const envMap = new Map([["STRATACAT_ENABLE_AGENT", "1"], ["STRATACAT_AGENT_MANAGEMENT", "1"]]);
  const fsRuntime = createFsRuntime({ profileDir, tempDir: stagingTempDir });
  const { Services, cookiesStore, domStorageMap } = createMockServices({ envMap });
  const mockCodec = createMockChromeProfileCodec();

  const mockCatalog = createMockBrandCatalog([
    {
      uuid: "u-1",
      slug: "u-1",
      name: "Initial One",
      userContextId: 41,
      route: { type: "direct" },
      agentAllowed: true,
      allowedOrigins: ["*"],
      persistSessionCookies: false,
    },
    {
      uuid: "u-2",
      slug: "u-2",
      name: "Acme",
      userContextId: 42,
      route: { type: "direct" },
      agentAllowed: true,
      allowedOrigins: ["*"],
      persistSessionCookies: false,
    },
    {
      uuid: "u-star",
      slug: "u-star",
      name: "*",
      userContextId: 43,
      route: { type: "direct" },
      agentAllowed: true,
      allowedOrigins: ["*"],
      persistSessionCookies: false,
    },
    {
      uuid: "u-acme",
      slug: "acme-live",
      name: "Acme Live",
      userContextId: 44,
      route: { type: "direct" },
      agentAllowed: true,
      allowedOrigins: ["*"],
      persistSessionCookies: false,
    },
    {
      uuid: "u-beta",
      slug: "beta-live",
      name: "Beta Live",
      userContextId: 45,
      route: { type: "direct" },
      agentAllowed: true,
      allowedOrigins: ["*"],
      persistSessionCookies: false,
    },
  ]);

  // Deterministic fake clock + timers for BrandAgentSessionService orphan-timeout verification.
  let fakeNowMs = 1_700_000_000_000;
  let nextTimerId = 1;
  const scheduledTimers = new Map();
  const fakeSetTimeout = (fn, delayMs = 0) => {
    const id = nextTimerId++;
    scheduledTimers.set(id, { id, fn, fireAt: fakeNowMs + Math.max(0, Number(delayMs) || 0) });
    return id;
  };
  const fakeClearTimeout = id => {
    scheduledTimers.delete(id);
  };
  const advanceTimersBy = async deltaMs => {
    const targetMs = fakeNowMs + deltaMs;
    while (true) {
      let earliest = null;
      for (const timer of scheduledTimers.values()) {
        if (timer.fireAt <= targetMs && (!earliest || timer.fireAt < earliest.fireAt)) {
          earliest = timer;
        }
      }
      if (!earliest) {
        break;
      }
      scheduledTimers.delete(earliest.id);
      fakeNowMs = earliest.fireAt;
      earliest.fn();
      await new Promise(resolve => setImmediate(resolve));
    }
    fakeNowMs = targetMs;
    await new Promise(resolve => setImmediate(resolve));
  };

  const futureWebkit = (Math.floor(Date.now() / 1000) + 86400 + 11644473600) * 1_000_000;
  const enc = new TextEncoder();
  const mockSqlite = {
    async openConnection({ path: dbPath, readOnly }) {
      assert.equal(readOnly, true);
      const base = path.basename(dbPath);
      return {
        async execute(sql) {
          if (base === "Cookies" && /FROM meta/iu.test(sql)) {
            return [{ value: "24" }];
          }
          if (base === "Cookies") {
            return [
              {
                host_key: ".app.example.com",
                name: "sid",
                value: "",
                encrypted_value: enc.encode("v10HASH32_live-acl-cookie"),
                path: "/",
                expires_utc: futureWebkit,
                is_secure: 1,
                is_httponly: 1,
                samesite: 1,
                has_expires: 1,
              },
            ];
          }
          return [];
        },
        async close() {},
      };
    },
  };

  let activeSessionService = null;
  let activeAdmin = null;
  let activeImporter = null;
  let importCopyHook = null;
  let startSessionGate = null;
  let onStartSessionPaused = null;
  let attachSessionGate = null;
  let onAttachSessionPaused = null;
  const stoppedSessionIds = [];

  const mockManager = {
    get _sessions() {
      return activeSessionService?.registry?.sessions ?? new Map();
    },
    init: async () => {},
    sessionForToken: tok => activeSessionService?.registry?.sessionForToken?.(tok) ?? null,
    isExpiredSessionToken: () => false,
    stopAllSessions: async () => activeSessionService?.stopAllSessions?.(),
    getSessionSummary: sid => activeSessionService?.registry?.getSession?.(sid) ?? null,
    bindConnectionToSession: (sid, connId, opts) =>
      activeSessionService?.bindConnectionToSession?.(sid, connId, opts),
    onConnectionClosed: connId => activeSessionService?.onConnectionClosed?.(connId),
    async stopSession(sid, opts) {
      stoppedSessionIds.push(sid);
      return activeSessionService.stopSession(sid, opts);
    },
    async dispatch(method, params, meta) {
      if (method === "session.start") {
        const res = await activeSessionService.startSession(params, meta);
        if (startSessionGate) {
          const gate = startSessionGate;
          startSessionGate = null;
          onStartSessionPaused?.();
          await gate;
        }
        return res;
      }
      if (method === "session.attach") {
        const res = await activeSessionService.attachSession(params, meta);
        if (attachSessionGate) {
          const gate = attachSessionGate;
          attachSessionGate = null;
          onAttachSessionPaused?.();
          await gate;
        }
        return res;
      }
      if (method === "session.stop") {
        stoppedSessionIds.push(params.session_id);
        return activeSessionService.stopSession(params.session_id, params);
      }
      if (method === "brand.update" && params?.__test_chrome_import) {
        const stagingIo = {
          ...fsRuntime.IOUtils,
          async copy(src, dest) {
            if (typeof importCopyHook === "function") {
              await importCopyHook(src, dest);
            }
            return fsRuntime.IOUtils.copy(src, dest);
          },
        };
        return activeAdmin.importChromeProfile(params.__test_chrome_import, {
          meta,
          ioUtils: stagingIo,
          pathUtils: fsRuntime.PathUtils,
          sqlite: mockSqlite,
          services: Services,
          brandCatalog: mockCatalog,
          brandRouter: { isContextBlocked: () => false },
          chromeImporter: activeImporter,
          writeIndexedDB: async (_brand, idbByOrigin) => ({
            imported_databases: Object.keys(idbByOrigin).length,
            imported_records: Object.keys(idbByOrigin).length,
            skipped_records: 0,
            origins: Object.keys(idbByOrigin),
          }),
          cookiePersistence: { async flush() {} },
          tokenResolver: () => ({ hasPassword: false, isLoggedIn: true }),
        });
      }
      return { ok: true };
    },
  };

  function makeCapturingTransport() {
    const writtenChunks = [];
    let closed = false;
    return {
      writtenChunks,
      get closed() {
        return closed;
      },
      openInputStream() {
        return {
          QueryInterface() {
            return this;
          },
          asyncWait() {},
          close() {},
        };
      },
      openOutputStream() {
        return {
          QueryInterface() {
            return this;
          },
          write(str) {
            writtenChunks.push(str);
            return str.length;
          },
          asyncWait() {},
          close() {},
        };
      },
      close() {
        closed = true;
      },
    };
  }

  const loader = createGeckoModuleLoader({
    mocks: {
      "resource://gre/modules/FileUtils.sys.mjs": { FileUtils: fsRuntime.FileUtils },
      "resource://gre/modules/Timer.sys.mjs": {
        setTimeout: fakeSetTimeout,
        clearTimeout: fakeClearTimeout,
      },
      "resource:///modules/brandbrowser/BrandCatalog.sys.mjs": { BrandCatalog: mockCatalog },
      "resource:///modules/brandbrowser/BrandRouter.sys.mjs": { BrandRouter: { isContextBlocked: () => false } },
      "resource:///modules/brandbrowser/BrandTunnelManager.sys.mjs": { BrandTunnelManager: {} },
      "resource:///modules/brandbrowser/BrandAgentFileBroker.sys.mjs": {
        BrandAgentFileBroker: {
          cancelChooserGrants() {},
          cleanupSession: async () => {},
        },
      },
      "resource:///modules/brandbrowser/BrandFileGuard.sys.mjs": {
        ensureBrandRoots: async uuid => ({
          uploadRoot: path.join(workDir, "uploads", uuid),
          downloadRoot: path.join(workDir, "downloads", uuid),
        }),
        ensureBrandDownloadRoot: async uuid => path.join(workDir, "downloads", uuid),
        resolveBrandDownloadRoot: uuid => path.join(workDir, "downloads", uuid),
        resolveBrandUploadRoot: uuid => path.join(workDir, "uploads", uuid),
      },
      "resource:///modules/brandbrowser/BrandAgentManager.sys.mjs": {
        BrandAgentManager: mockManager,
      },
      "resource:///modules/brandbrowser/core/ChromeProfileCodec.mjs": mockCodec,
    },
  });

  try {
    await withGlobals(
      {
        IOUtils: fsRuntime.IOUtils,
        PathUtils: fsRuntime.PathUtils,
        Services,
        ChromeUtils: {
          defineESModuleGetters() {},
          generateQI: () => () => {},
        },
        Cc: {
          "@mozilla.org/binaryinputstream;1": {
            createInstance: () => ({ setInputStream() {} }),
          },
          "@mozilla.org/security/hash;1": {
            createInstance() {
              const h = crypto.createHash("sha256");
              return {
                init() {},
                update(bytes) {
                  h.update(Buffer.from(bytes));
                },
                finish() {
                  return h.digest().toString("latin1");
                },
              };
            },
          },
        },
        Ci: {
          nsIAsyncInputStream: {},
          nsIAsyncOutputStream: {},
          nsIBinaryInputStream: {},
          nsICryptoHash: { SHA256: 4 },
          nsICookie: {
            SAMESITE_NONE: 0,
            SAMESITE_LAX: 1,
            SAMESITE_STRICT: 2,
            SCHEME_HTTP: 1,
            SCHEME_HTTPS: 2,
          },
        },
        Cr: {
          NS_OK: 0,
          NS_ERROR_ABORT: 0x80004004,
          NS_BINDING_ABORTED: 0x804b0002,
          NS_BASE_STREAM_CLOSED: 0x80470002,
          NS_BASE_STREAM_WOULD_BLOCK: 0x80470007,
        },
      },
      async () => {
        const { BrandAgentServer } = await loader.importModule(
          "overlay/browser/components/brandbrowser/BrandAgentServer.sys.mjs",
        );
        const { BrandAgentAudit } = await loader.importModule(
          "overlay/browser/components/brandbrowser/BrandAgentAudit.sys.mjs",
        );
        const { BrandAgentSessionService } = await loader.importModule(
          "overlay/browser/components/brandbrowser/agent/BrandAgentSessionService.sys.mjs",
        );
        const { BrandAgentAdmin } = await loader.importModule(
          "overlay/browser/components/brandbrowser/BrandAgentAdmin.sys.mjs",
        );
        const { BrandChromeImporter } = await loader.importModule(
          "overlay/browser/components/brandbrowser/BrandChromeImporter.sys.mjs",
        );

        activeAdmin = BrandAgentAdmin;
        activeImporter = BrandChromeImporter;
        BrandAgentAdmin._chromeImporter = BrandChromeImporter;
        BrandAgentAdmin._server = BrandAgentServer;

        activeSessionService = new BrandAgentSessionService({
          catalog: mockCatalog,
          now: () => fakeNowMs,
          setTimer: fakeSetTimeout,
          clearTimer: fakeClearTimeout,
          sharedTabsResolver: () => [],
        });
        activeSessionService.setInitialized(true);
        activeSessionService.persistSessionRegistry = async () => {};
        activeSessionService.policyEnforcer.publishContentPolicies = () => {};
        activeSessionService.artifactsService.initDownloadsObserver = async () => {};

        BrandAgentServer._catalog = mockCatalog;
        BrandAgentServer.managementToken = "m".repeat(64);
        await BrandAgentAudit.init(profileDir);

        const fakeSocket = {};
        BrandAgentServer._listening = fakeSocket;
        BrandAgentServer._clients.clear();
        const tokensDir = path.join(profileDir, "agent.tokens");
        fs.mkdirSync(tokensDir, { recursive: true, mode: 0o700 });

        const spawnConn = () => {
          const transport = makeCapturingTransport();
          BrandAgentServer.onSocketAccepted(fakeSocket, transport);
          const conn = Array.from(BrandAgentServer._clients).at(-1);
          return { conn, transport };
        };

        // --- 1. Audit UUID precedence across brand rename + brand literally named '*' ---
        const { conn: superConn } = spawnConn();
        await superConn._dispatchAuthenticated({ method: "auth", params: { token: BrandAgentServer.managementToken } });
        // Record audit entry for u-2 while it is named "Acme".
        superConn._recordAudit(
          { method: "brand.update", params: { brand: "Acme" } },
          { outcome: "ok", ms: 4, result: { ok: true, brand: { uuid: "u-2", name: "Acme" } } },
        );
        // Record audit entry for u-star (brand literally named "*").
        superConn._recordAudit(
          { method: "brand.update", params: { brand: "u-star" } },
          { outcome: "ok", ms: 3, result: { ok: true, brand: { uuid: "u-star", name: "*" } } },
        );
        // Record a legacy entry without brand_uuid for an unrelated brand.
        BrandAgentAudit.record({
          session: "",
          client: "legacy-client",
          brand: "Unrelated Legacy",
          tab: "",
          method: "brand.update",
          params: {},
          url: "",
          outcome: "ok",
          ms: 2,
        });
        superConn.close();

        // Rename u-2 away from "Acme" and rename u-1 to "Acme"!
        mockCatalog._brands.get("u-2").name = "Legacy Renamed";
        mockCatalog._brands.get("u-2").slug = "legacy-renamed";
        mockCatalog._brands.get("u-1").name = "Acme";
        mockCatalog._brands.get("u-1").slug = "acme";

        const u1Tok = "1".repeat(64);
        const u2Tok = "2".repeat(64);
        const starTok = "3".repeat(64);
        fs.writeFileSync(
          path.join(tokensDir, "audit-u1.json"),
          JSON.stringify({ client: "audit-u1", token: u1Tok, brands: ["u-1"], scopes: ["management"] }),
          { mode: 0o600 },
        );
        fs.writeFileSync(
          path.join(tokensDir, "audit-u2.json"),
          JSON.stringify({ client: "audit-u2", token: u2Tok, brands: ["u-2"], scopes: ["management"] }),
          { mode: 0o600 },
        );
        fs.writeFileSync(
          path.join(tokensDir, "audit-star.json"),
          JSON.stringify({ client: "audit-star", token: starTok, brands: ["u-star"], scopes: ["management"] }),
          { mode: 0o600 },
        );
        await BrandAgentServer.reloadClientAcls();

        const { conn: u1Conn } = spawnConn();
        await u1Conn._dispatchAuthenticated({ method: "auth", params: { token: u1Tok } });
        const u1AuditAll = await u1Conn._dispatchAuthenticated({ method: "audit.query", params: { limit: 50 } });
        assert.equal(
          u1AuditAll.entries.length,
          0,
          "u-1 scoped ACL must see ZERO historical u-2 records even though u-1 is now named 'Acme'",
        );
        const u1AuditByName = await u1Conn._dispatchAuthenticated({
          method: "audit.query",
          params: { brand: "Acme", limit: 50 },
        });
        assert.equal(
          u1AuditByName.entries.length,
          0,
          "Querying brand='Acme' with u-1 ACL must never leak u-2's historical 'Acme' records",
        );
        u1Conn.close();

        // u-2 ACL still sees u-2's historical record via canonical brand_uuid despite rename.
        const { conn: u2Conn } = spawnConn();
        await u2Conn._dispatchAuthenticated({ method: "auth", params: { token: u2Tok } });
        const u2AuditAll = await u2Conn._dispatchAuthenticated({ method: "audit.query", params: { limit: 50 } });
        assert.equal(u2AuditAll.entries.length, 1);
        assert.equal(u2AuditAll.entries[0].brand_uuid, "u-2");
        u2Conn.close();

        // Brand literally named '*' MUST NOT disable audit filtering for unrelated brands.
        const { conn: starConn } = spawnConn();
        await starConn._dispatchAuthenticated({ method: "auth", params: { token: starTok } });
        const starAudit = await starConn._dispatchAuthenticated({ method: "audit.query", params: { limit: 50 } });
        assert.equal(starAudit.entries.length, 1, "u-star ACL must ONLY see u-star records, never wildcard-bypass");
        assert.equal(starAudit.entries[0].brand_uuid, "u-star");
        assert.equal(starAudit.entries.some(e => e.brand_uuid === "u-2" || e.brand === "Unrelated Legacy"), false);
        starConn.close();

        // --- 2. Live ACL callback during paused Chrome import staging ---
        const importTok = "i".repeat(64);
        const importTokPath = path.join(tokensDir, "importer-live.json");
        fs.writeFileSync(
          importTokPath,
          JSON.stringify({ client: "importer-live", token: importTok, brands: ["u-acme"], scopes: ["management"] }),
          { mode: 0o600 },
        );
        await BrandAgentServer.reloadClientAcls();

        const { conn: importConn } = spawnConn();
        await importConn._dispatchAuthenticated({ method: "auth", params: { token: importTok } });

        let resumeImportStaging;
        const importStagingGate = new Promise(resolve => {
          resumeImportStaging = resolve;
        });
        let notifyImportPaused;
        const importPausedPromise = new Promise(resolve => {
          notifyImportPaused = resolve;
        });
        let pausedOnce = false;
        importCopyHook = async src => {
          if (!pausedOnce && path.basename(src) === "Cookies") {
            pausedOnce = true;
            notifyImportPaused();
            await importStagingGate;
          }
        };

        const cookiesBeforeNarrowImport = cookiesStore.length;
        const storageBeforeNarrowImport = domStorageMap.size;
        const narrowImportPromise = importConn._dispatchAuthenticated({
          method: "brand.update",
          params: {
            brand: "Acme Live",
            __test_chrome_import: {
              source_path: chromeRoot,
              brand_name: "Acme Live",
              skip_trackers: true,
              import_bookmarks: false,
              import_history: false,
              import_logins: false,
            },
          },
        });
        await importPausedPromise;

        // While staging is paused, narrow the token from u-acme to u-beta and reload ACLs.
        fs.writeFileSync(
          importTokPath,
          JSON.stringify({ client: "importer-live", token: importTok, brands: ["u-beta"], scopes: ["management"] }),
          { mode: 0o600 },
        );
        await BrandAgentServer.reloadClientAcls();
        resumeImportStaging();

        await assert.rejects(
          () => narrowImportPromise,
          err => err?.agentCode === "unauthorized_scope",
          "Narrowing client ACL during Chrome import staging must fail closed with unauthorized_scope",
        );
        assert.equal(cookiesStore.length, cookiesBeforeNarrowImport, "Zero cookies written after ACL narrowing mid-staging");
        assert.equal(domStorageMap.size, storageBeforeNarrowImport, "Zero localStorage written after ACL narrowing mid-staging");
        assert.equal(mockCatalog._brands.get("u-acme").persistSessionCookies, false, "Brand policy must not be mutated");
        importConn.close();

        // Also test full token revocation mid-staging -> fails closed with invalid_token and zero writes.
        fs.writeFileSync(
          importTokPath,
          JSON.stringify({ client: "importer-live", token: importTok, brands: ["u-acme"], scopes: ["management"] }),
          { mode: 0o600 },
        );
        await BrandAgentServer.reloadClientAcls();
        const { conn: revokeImportConn } = spawnConn();
        await revokeImportConn._dispatchAuthenticated({ method: "auth", params: { token: importTok } });

        let resumeRevokeStaging;
        const revokeStagingGate = new Promise(resolve => {
          resumeRevokeStaging = resolve;
        });
        let notifyRevokePaused;
        const revokePausedPromise = new Promise(resolve => {
          notifyRevokePaused = resolve;
        });
        let pausedRevokeOnce = false;
        importCopyHook = async src => {
          if (!pausedRevokeOnce && path.basename(src) === "Cookies") {
            pausedRevokeOnce = true;
            notifyRevokePaused();
            await revokeStagingGate;
          }
        };
        const revokeImportPromise = revokeImportConn._dispatchAuthenticated({
          method: "brand.update",
          params: {
            brand: "Acme Live",
            __test_chrome_import: {
              source_path: chromeRoot,
              brand_name: "Acme Live",
              skip_trackers: true,
              import_bookmarks: false,
              import_history: false,
              import_logins: false,
            },
          },
        });
        await revokePausedPromise;
        fs.unlinkSync(importTokPath);
        await BrandAgentServer.reloadClientAcls();
        resumeRevokeStaging();
        await assert.rejects(
          () => revokeImportPromise,
          err => err?.agentCode === "invalid_token",
          "Revoking client ACL during Chrome import staging must fail closed with invalid_token",
        );
        assert.equal(cookiesStore.length, cookiesBeforeNarrowImport, "Zero cookies written after ACL revocation mid-staging");
        assert.equal(domStorageMap.size, storageBeforeNarrowImport, "Zero localStorage written after ACL revocation mid-staging");
        importCopyHook = null;

        // --- 3. Post-await ACL check & cleanup on in-flight session.start and session.attach ---
        const inflightTok = "f".repeat(64);
        const inflightPath = path.join(tokensDir, "inflight-worker.json");
        fs.writeFileSync(
          inflightPath,
          JSON.stringify({
            client: "inflight-worker",
            token: inflightTok,
            brands: ["u-acme", "u-beta"],
            scopes: ["session"],
          }),
          { mode: 0o600 },
        );
        await BrandAgentServer.reloadClientAcls();

        const { conn: inflightConn } = spawnConn();
        await inflightConn._dispatchAuthenticated({ method: "auth", params: { token: inflightTok } });

        let resumeStart;
        startSessionGate = new Promise(resolve => {
          resumeStart = resolve;
        });
        let notifyStartPaused;
        const startPausedPromise = new Promise(resolve => {
          notifyStartPaused = resolve;
        });
        onStartSessionPaused = notifyStartPaused;

        stoppedSessionIds.length = 0;
        const pendingStart = inflightConn._dispatchAuthenticated({
          method: "session.start",
          params: { brand: "u-acme" },
        });
        await startPausedPromise;

        // Narrow ACL from [u-acme, u-beta] to [u-beta] while session.start for u-acme is in flight.
        fs.writeFileSync(
          inflightPath,
          JSON.stringify({
            client: "inflight-worker",
            token: inflightTok,
            brands: ["u-beta"],
            scopes: ["session"],
          }),
          { mode: 0o600 },
        );
        await BrandAgentServer.reloadClientAcls();
        resumeStart();

        await assert.rejects(
          () => pendingStart,
          err => err?.agentCode === "unauthorized_scope",
          "In-flight session.start for Acme must reject with unauthorized_scope after ACL narrowing",
        );
        assert.equal(inflightConn.boundSessionIds.size, 0, "Unauthorized in-flight session must not remain bound");
        assert.equal(
          activeSessionService.registry.sessionsForBrand("u-acme").length,
          0,
          "Newly created Acme session must be immediately stopped and unregistered",
        );
        assert.equal(stoppedSessionIds.length, 1, "Server must stop the unauthorized newly created session");

        // In-flight session.attach narrowing: detaches connection cleanly WITHOUT stopping the existing session.
        const ownerSess = await activeSessionService.startSession({ brand: "u-acme", orphan_grace_s: 5 }, {});
        fs.writeFileSync(
          inflightPath,
          JSON.stringify({
            client: "inflight-worker",
            token: inflightTok,
            brands: ["u-acme", "u-beta"],
            scopes: ["session"],
          }),
          { mode: 0o600 },
        );
        await BrandAgentServer.reloadClientAcls();
        let resumeAttach;
        attachSessionGate = new Promise(resolve => {
          resumeAttach = resolve;
        });
        let notifyAttachPaused;
        const attachPausedPromise = new Promise(resolve => {
          notifyAttachPaused = resolve;
        });
        onAttachSessionPaused = notifyAttachPaused;

        const pendingAttach = inflightConn._dispatchAuthenticated({
          method: "session.attach",
          params: { session_id: ownerSess.session_id, session_token: ownerSess.session_token },
        });
        await attachPausedPromise;

        fs.writeFileSync(
          inflightPath,
          JSON.stringify({
            client: "inflight-worker",
            token: inflightTok,
            brands: ["u-beta"],
            scopes: ["session"],
          }),
          { mode: 0o600 },
        );
        await BrandAgentServer.reloadClientAcls();
        resumeAttach();

        await assert.rejects(
          () => pendingAttach,
          err => err?.agentCode === "unauthorized_scope",
          "In-flight session.attach must reject with unauthorized_scope after ACL narrowing",
        );
        assert.equal(inflightConn.boundSessionIds.has(ownerSess.session_id), false);
        const stillLiveOwner = activeSessionService.registry.getSession(ownerSess.session_id);
        assert.ok(stillLiveOwner, "In-flight session.attach rejection must NOT immediately stop another client's session");
        assert.equal(stillLiveOwner.connectionId, null, "Unauthorized connection must be detached from attached session");
        await activeSessionService.stopSession(ownerSess.session_id, { keep_tabs: "none" });
        inflightConn.close();
        fs.unlinkSync(inflightPath);

        // --- 4. ACL detachment preserves normal orphan cleanup (both narrowing and full revocation) ---
        const orphanTok = "o".repeat(64);
        const orphanPath = path.join(tokensDir, "orphan-worker.json");
        fs.writeFileSync(
          orphanPath,
          JSON.stringify({
            client: "orphan-worker",
            token: orphanTok,
            brands: ["u-acme", "u-beta"],
            scopes: ["session"],
          }),
          { mode: 0o600 },
        );
        await BrandAgentServer.reloadClientAcls();

        const { conn: orphanConn } = spawnConn();
        await orphanConn._dispatchAuthenticated({ method: "auth", params: { token: orphanTok } });

        const acmeOrphan = await orphanConn._dispatchAuthenticated({
          method: "session.start",
          params: { brand: "u-acme", orphan_grace_s: 2, durable: false },
        });
        const betaOrphan = await orphanConn._dispatchAuthenticated({
          method: "session.start",
          params: { brand: "u-beta", orphan_grace_s: 2, durable: false },
        });
        const acmeRec = activeSessionService.registry.getSession(acmeOrphan.session_id);
        const betaRec = activeSessionService.registry.getSession(betaOrphan.session_id);
        assert.equal(acmeRec.connectionId, orphanConn.connectionId);
        assert.equal(betaRec.connectionId, orphanConn.connectionId);

        // Partial ACL narrowing to [u-beta]: Acme session detaches and arms orphanTimer; Beta stays connected!
        fs.writeFileSync(
          orphanPath,
          JSON.stringify({
            client: "orphan-worker",
            token: orphanTok,
            brands: ["u-beta"],
            scopes: ["session"],
          }),
          { mode: 0o600 },
        );
        await BrandAgentServer.reloadClientAcls();

        assert.equal(orphanConn.closed, false);
        assert.equal(acmeRec.connectionId, null, "Narrowed Acme session must have connectionId cleared");
        assert.notEqual(acmeRec.orphanTimer, null, "Narrowed Acme session MUST arm orphanTimer");
        assert.equal(betaRec.connectionId, orphanConn.connectionId, "Still-authorized Beta session must stay connected");
        assert.equal(betaRec.orphanTimer, null, "Still-authorized Beta session must NOT have orphanTimer armed");

        // Advance timers past orphan_grace_s (2s): Acme session is cleaned up by orphan-timeout; Beta stays alive.
        await advanceTimersBy(2500);
        if (acmeRec.stopPromise) {
          await acmeRec.stopPromise;
        }
        assert.equal(acmeRec.stopReason, "orphan-timeout", "Detached Acme session must be stopped by orphan-timeout");
        assert.equal(
          activeSessionService.registry.getSession(acmeOrphan.session_id),
          null,
          "Detached Acme session must be unregistered after orphan-timeout",
        );
        assert.ok(
          activeSessionService.registry.getSession(betaOrphan.session_id),
          "Still-authorized Beta session must remain alive",
        );

        // Full token revocation: Beta session detaches via onConnectionClosed and arms orphanTimer.
        fs.unlinkSync(orphanPath);
        await BrandAgentServer.reloadClientAcls();

        assert.equal(orphanConn.closed, true, "Revoked client_acl connection must be closed");
        assert.equal(betaRec.connectionId, null, "Revoked Beta session must have connectionId cleared");
        assert.notEqual(betaRec.orphanTimer, null, "Revoked Beta session MUST arm orphanTimer");

        await advanceTimersBy(2500);
        if (betaRec.stopPromise) {
          await betaRec.stopPromise;
        }
        assert.equal(betaRec.stopReason, "orphan-timeout", "Revoked Beta session must be stopped by orphan-timeout");
        assert.equal(
          activeSessionService.registry.getSession(betaOrphan.session_id),
          null,
          "Revoked Beta session must be unregistered after orphan-timeout",
        );

        await activeSessionService.shutdown();
        await BrandAgentAudit.shutdown();
        BrandAgentServer._listening = null;
      },
    );
  } finally {
    loader.dispose();
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("BrandAgentServer, BrandAgentAdmin & BrandChromeImporter: management-only session exclusion, exact-UUID audit collision, post-await audit revalidation, per-phase import auth, live meta.clientAcl sentinel, and pre-publish/pre-revoke token revalidation", async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "stratacat-p1-review-fixes-"));
  const profileDir = path.join(workDir, "profile");
  const stagingTempDir = path.join(workDir, "tmp");
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(stagingTempDir, { recursive: true, mode: 0o700 });

  const { chromeRoot } = createFakeChromeProfileDir(workDir);
  const envMap = new Map([["STRATACAT_ENABLE_AGENT", "1"], ["STRATACAT_AGENT_MANAGEMENT", "1"]]);
  const fsRuntime = createFsRuntime({ profileDir, tempDir: stagingTempDir });
  const { Services } = createMockServices({ envMap });
  const mockCodec = createMockChromeProfileCodec();

  const mockCatalog = createMockBrandCatalog([
    {
      uuid: "u-1",
      slug: "primary-one",
      name: "Primary One",
      userContextId: 51,
      route: { type: "direct" },
      agentAllowed: true,
      allowedOrigins: ["*"],
      persistSessionCookies: false,
    },
    {
      uuid: "u-2",
      slug: "collision-two",
      name: "u-1",
      userContextId: 52,
      route: { type: "direct" },
      agentAllowed: true,
      allowedOrigins: ["*"],
      persistSessionCookies: false,
    },
    {
      uuid: "u-acme",
      slug: "acme-live",
      name: "Acme Live",
      userContextId: 53,
      route: { type: "direct" },
      agentAllowed: true,
      allowedOrigins: ["*"],
      persistSessionCookies: true,
    },
    {
      uuid: "u-beta",
      slug: "beta-live",
      name: "Beta Live",
      userContextId: 54,
      route: { type: "direct" },
      agentAllowed: true,
      allowedOrigins: ["*"],
      persistSessionCookies: true,
    },
  ]);

  const futureWebkit = (Math.floor(Date.now() / 1000) + 86400 + 11644473600) * 1_000_000;
  const enc = new TextEncoder();
  const mockSqlite = {
    async openConnection({ path: dbPath, readOnly }) {
      assert.equal(readOnly, true);
      const base = path.basename(dbPath);
      return {
        async execute(sql) {
          if (base === "Cookies" && /FROM meta/iu.test(sql)) {
            return [{ value: "24" }];
          }
          if (base === "Cookies") {
            return [
              {
                host_key: ".app.example.com",
                name: "sid",
                value: "",
                encrypted_value: enc.encode("v10HASH32_bm-cookie"),
                path: "/",
                expires_utc: futureWebkit,
                is_secure: 1,
                is_httponly: 1,
                samesite: 1,
                has_expires: 1,
              },
            ];
          }
          return [];
        },
        async close() {},
      };
    },
  };

  let activeSessionService = null;
  let activeAdmin = null;
  let activeImporter = null;
  let activeServer = null;
  let startSessionGate = null;
  let onStartSessionPaused = null;
  let attachSessionGate = null;
  let onAttachSessionPaused = null;
  let metaProbeGate = null;
  let onMetaProbePaused = null;
  let capturedDispatchMeta = null;
  let listBookmarksGate = null;
  let onListBookmarksPaused = null;
  const insertedBookmarks = [];
  const stoppedSessionIds = [];

  const mockManager = {
    get _sessions() {
      return activeSessionService?.registry?.sessions ?? new Map();
    },
    init: async () => {},
    sessionForToken: tok => activeSessionService?.registry?.sessionForToken?.(tok) ?? null,
    isExpiredSessionToken: () => false,
    stopAllSessions: async () => activeSessionService?.stopAllSessions?.(),
    getSessionSummary: sid => activeSessionService?.registry?.getSession?.(sid) ?? null,
    bindConnectionToSession: (sid, connId, opts) =>
      activeSessionService?.bindConnectionToSession?.(sid, connId, opts),
    onConnectionClosed: connId => activeSessionService?.onConnectionClosed?.(connId),
    async stopSession(sid, opts) {
      stoppedSessionIds.push(sid);
      return activeSessionService.stopSession(sid, opts);
    },
    async dispatch(method, params, meta) {
      if (method === "session.start") {
        const res = await activeSessionService.startSession(params, meta);
        if (startSessionGate) {
          const gate = startSessionGate;
          startSessionGate = null;
          onStartSessionPaused?.();
          await gate;
        }
        return res;
      }
      if (method === "session.attach") {
        const res = await activeSessionService.attachSession(params, meta);
        if (attachSessionGate) {
          const gate = attachSessionGate;
          attachSessionGate = null;
          onAttachSessionPaused?.();
          await gate;
        }
        return res;
      }
      if (method === "session.stop") {
        stoppedSessionIds.push(params.session_id);
        return activeSessionService.stopSession(params.session_id, params);
      }
      if (method === "brands.list" && metaProbeGate) {
        capturedDispatchMeta = meta;
        const gate = metaProbeGate;
        metaProbeGate = null;
        onMetaProbePaused?.();
        await gate;
        return { brands: [] };
      }
      if (method === "brand.update" && params?.__test_bookmark_import) {
        return activeAdmin.importChromeProfile(params.__test_bookmark_import, {
          meta,
          ioUtils: fsRuntime.IOUtils,
          pathUtils: fsRuntime.PathUtils,
          sqlite: mockSqlite,
          services: Services,
          brandCatalog: mockCatalog,
          brandRouter: { isContextBlocked: () => false },
          chromeImporter: activeImporter,
          brandBookmarks: {
            async ensureBrandFolder() {
              return "folder-guid-acme";
            },
            async listBookmarksForBrand() {
              if (listBookmarksGate) {
                const gate = listBookmarksGate;
                listBookmarksGate = null;
                onListBookmarksPaused?.();
                await gate;
              }
              return [];
            },
          },
          placesUtils: {
            bookmarks: {
              async insert(entry) {
                insertedBookmarks.push(entry);
              },
            },
          },
          writeIndexedDB: async (_brand, idbByOrigin) => ({
            imported_databases: Object.keys(idbByOrigin).length,
            imported_records: Object.keys(idbByOrigin).length,
            skipped_records: 0,
            origins: Object.keys(idbByOrigin),
          }),
          cookiePersistence: { async flush() {} },
          tokenResolver: () => ({ hasPassword: false, isLoggedIn: true }),
        });
      }
      if (method === "brand.update" && params?.__test_token_create) {
        return activeAdmin.createClientToken(params.__test_token_create, {
          meta,
          brandCatalog: mockCatalog,
          server: activeServer,
        });
      }
      if (method === "brand.update" && params?.__test_token_revoke) {
        return activeAdmin.revokeClientToken(params.__test_token_revoke, {
          meta,
          server: activeServer,
        });
      }
      return { ok: true };
    },
  };

  function makeCapturingTransport() {
    const writtenChunks = [];
    let closed = false;
    return {
      writtenChunks,
      get closed() {
        return closed;
      },
      openInputStream() {
        return {
          QueryInterface() {
            return this;
          },
          asyncWait() {},
          close() {},
        };
      },
      openOutputStream() {
        return {
          QueryInterface() {
            return this;
          },
          write(str) {
            writtenChunks.push(str);
            return str.length;
          },
          asyncWait() {},
          close() {},
        };
      },
      close() {
        closed = true;
      },
    };
  }

  let timerSeq = 0;
  const loader = createGeckoModuleLoader({
    mocks: {
      "resource://gre/modules/FileUtils.sys.mjs": { FileUtils: fsRuntime.FileUtils },
      "resource://gre/modules/Timer.sys.mjs": {
        setTimeout: () => ++timerSeq,
        clearTimeout() {},
      },
      "resource:///modules/brandbrowser/BrandCatalog.sys.mjs": { BrandCatalog: mockCatalog },
      "resource:///modules/brandbrowser/BrandRouter.sys.mjs": { BrandRouter: { isContextBlocked: () => false } },
      "resource:///modules/brandbrowser/BrandTunnelManager.sys.mjs": { BrandTunnelManager: {} },
      "resource:///modules/brandbrowser/BrandAgentFileBroker.sys.mjs": {
        BrandAgentFileBroker: {
          cancelChooserGrants() {},
          cleanupSession: async () => {},
        },
      },
      "resource:///modules/brandbrowser/BrandFileGuard.sys.mjs": {
        ensureBrandRoots: async uuid => ({
          uploadRoot: path.join(workDir, "uploads", uuid),
          downloadRoot: path.join(workDir, "downloads", uuid),
        }),
        ensureBrandDownloadRoot: async uuid => path.join(workDir, "downloads", uuid),
        resolveBrandDownloadRoot: uuid => path.join(workDir, "downloads", uuid),
        resolveBrandUploadRoot: uuid => path.join(workDir, "uploads", uuid),
      },
      "resource:///modules/brandbrowser/BrandAgentManager.sys.mjs": {
        BrandAgentManager: mockManager,
      },
      "resource:///modules/brandbrowser/core/ChromeProfileCodec.mjs": mockCodec,
    },
  });

  try {
    await withGlobals(
      {
        IOUtils: fsRuntime.IOUtils,
        PathUtils: fsRuntime.PathUtils,
        Services,
        ChromeUtils: {
          defineESModuleGetters() {},
          generateQI: () => () => {},
        },
        Cc: {
          "@mozilla.org/binaryinputstream;1": {
            createInstance: () => ({ setInputStream() {} }),
          },
          "@mozilla.org/security/hash;1": {
            createInstance() {
              const h = crypto.createHash("sha256");
              return {
                init() {},
                update(bytes) {
                  h.update(Buffer.from(bytes));
                },
                finish() {
                  return h.digest().toString("latin1");
                },
              };
            },
          },
        },
        Ci: {
          nsIAsyncInputStream: {},
          nsIAsyncOutputStream: {},
          nsIBinaryInputStream: {},
          nsICryptoHash: { SHA256: 4 },
          nsICookie: {
            SAMESITE_NONE: 0,
            SAMESITE_LAX: 1,
            SAMESITE_STRICT: 2,
            SCHEME_HTTP: 1,
            SCHEME_HTTPS: 2,
          },
        },
        Cr: {
          NS_OK: 0,
          NS_ERROR_ABORT: 0x80004004,
          NS_BINDING_ABORTED: 0x804b0002,
          NS_BASE_STREAM_CLOSED: 0x80470002,
          NS_BASE_STREAM_WOULD_BLOCK: 0x80470007,
        },
      },
      async () => {
        const { BrandAgentServer } = await loader.importModule(
          "overlay/browser/components/brandbrowser/BrandAgentServer.sys.mjs",
        );
        const { BrandAgentAudit } = await loader.importModule(
          "overlay/browser/components/brandbrowser/BrandAgentAudit.sys.mjs",
        );
        const { BrandAgentSessionService } = await loader.importModule(
          "overlay/browser/components/brandbrowser/agent/BrandAgentSessionService.sys.mjs",
        );
        const { BrandAgentAdmin } = await loader.importModule(
          "overlay/browser/components/brandbrowser/BrandAgentAdmin.sys.mjs",
        );
        const { BrandChromeImporter } = await loader.importModule(
          "overlay/browser/components/brandbrowser/BrandChromeImporter.sys.mjs",
        );
        const { isBrandAllowedByAcl } = await loader.importModule(
          "overlay/browser/components/brandbrowser/core/BrandAgentAuthLogic.mjs",
        );

        activeServer = BrandAgentServer;
        activeAdmin = BrandAgentAdmin;
        activeImporter = BrandChromeImporter;
        BrandAgentAdmin._chromeImporter = BrandChromeImporter;
        BrandAgentAdmin._server = BrandAgentServer;

        activeSessionService = new BrandAgentSessionService({
          catalog: mockCatalog,
          setTimer: () => ++timerSeq,
          clearTimer() {},
          sharedTabsResolver: () => [],
        });
        activeSessionService.setInitialized(true);
        activeSessionService.persistSessionRegistry = async () => {};
        activeSessionService.policyEnforcer.publishContentPolicies = () => {};
        activeSessionService.artifactsService.initDownloadsObserver = async () => {};

        BrandAgentServer._catalog = mockCatalog;
        BrandAgentServer.managementToken = "m".repeat(64);
        await BrandAgentAudit.init(profileDir);

        const fakeSocket = {};
        BrandAgentServer._listening = fakeSocket;
        BrandAgentServer._clients.clear();
        const tokensDir = path.join(profileDir, "agent.tokens");
        fs.mkdirSync(tokensDir, { recursive: true, mode: 0o700 });

        const spawnConn = () => {
          const transport = makeCapturingTransport();
          BrandAgentServer.onSocketAccepted(fakeSocket, transport);
          const conn = Array.from(BrandAgentServer._clients).at(-1);
          return { conn, transport };
        };

        const parseSentFrames = transport =>
          transport.writtenChunks
            .join("")
            .split("\n")
            .filter(Boolean)
            .map(line => JSON.parse(line));

        // --- 1. Management-only ACLs MUST NOT grant session access (direct + in-flight downgrade) ---
        const mgmtOnlyTok = "a".repeat(64);
        const mgmtOnlyPath = path.join(tokensDir, "mgmt-only.json");
        fs.writeFileSync(
          mgmtOnlyPath,
          JSON.stringify({ client: "mgmt-only", token: mgmtOnlyTok, brands: ["u-acme"], scopes: ["management"] }),
          { mode: 0o600 },
        );
        const downgradeTok = "b".repeat(64);
        const downgradePath = path.join(tokensDir, "downgrade-sess.json");
        fs.writeFileSync(
          downgradePath,
          JSON.stringify({
            client: "downgrade-sess",
            token: downgradeTok,
            brands: ["u-acme"],
            scopes: ["session", "management"],
          }),
          { mode: 0o600 },
        );
        await BrandAgentServer.reloadClientAcls();

        const { conn: mgmtOnlyConn } = spawnConn();
        await mgmtOnlyConn._dispatchAuthenticated({ method: "auth", params: { token: mgmtOnlyTok } });
        await assert.rejects(
          () => mgmtOnlyConn._dispatchAuthenticated({ method: "session.start", params: { brand: "u-acme" } }),
          err => err?.agentCode === "unauthorized_scope",
          "Management-only client_acl must be rejected from session.start",
        );
        mgmtOnlyConn.close();

        // Pause session.start while token has ['session', 'management'], remove 'session' leaving ['management'], resume.
        const { conn: downgradeConn, transport: downgradeTransport } = spawnConn();
        await downgradeConn._dispatchAuthenticated({ method: "auth", params: { token: downgradeTok } });

        let resumeDowngradeStart;
        startSessionGate = new Promise(resolve => {
          resumeDowngradeStart = resolve;
        });
        let notifyDowngradeStartPaused;
        const downgradeStartPaused = new Promise(resolve => {
          notifyDowngradeStartPaused = resolve;
        });
        onStartSessionPaused = notifyDowngradeStartPaused;

        stoppedSessionIds.length = 0;
        const pendingDowngradeStart = downgradeConn._dispatchAuthenticated({
          method: "session.start",
          params: { brand: "u-acme" },
        });
        await downgradeStartPaused;

        fs.writeFileSync(
          downgradePath,
          JSON.stringify({
            client: "downgrade-sess",
            token: downgradeTok,
            brands: ["u-acme"],
            scopes: ["management"],
          }),
          { mode: 0o600 },
        );
        await BrandAgentServer.reloadClientAcls();
        resumeDowngradeStart();

        await assert.rejects(
          () => pendingDowngradeStart,
          err => err?.agentCode === "unauthorized_scope",
          "In-flight session.start must reject when 'session' scope is removed leaving only 'management'",
        );
        assert.equal(downgradeConn.boundSessionIds.size, 0, "Connection must not retain bound session");
        assert.equal(
          activeSessionService.registry.sessionsForBrand("u-acme").length,
          0,
          "In-flight session created before scope downgrade must be stopped and cleaned up",
        );
        assert.equal(stoppedSessionIds.length, 1);
        assert.equal(
          parseSentFrames(downgradeTransport).filter(f => f.method === "agent.event").length,
          0,
          "Zero session events may be delivered to a management-only connection",
        );

        // Also verify in-flight session.attach downgrade from ['session', 'management'] to ['management'].
        const existingSess = await activeSessionService.startSession({ brand: "u-acme" }, {});
        fs.writeFileSync(
          downgradePath,
          JSON.stringify({
            client: "downgrade-sess",
            token: downgradeTok,
            brands: ["u-acme"],
            scopes: ["session", "management"],
          }),
          { mode: 0o600 },
        );
        await BrandAgentServer.reloadClientAcls();
        let resumeDowngradeAttach;
        attachSessionGate = new Promise(resolve => {
          resumeDowngradeAttach = resolve;
        });
        let notifyDowngradeAttachPaused;
        const downgradeAttachPaused = new Promise(resolve => {
          notifyDowngradeAttachPaused = resolve;
        });
        onAttachSessionPaused = notifyDowngradeAttachPaused;

        const pendingDowngradeAttach = downgradeConn._dispatchAuthenticated({
          method: "session.attach",
          params: { session_id: existingSess.session_id, session_token: existingSess.session_token },
        });
        await downgradeAttachPaused;

        fs.writeFileSync(
          downgradePath,
          JSON.stringify({
            client: "downgrade-sess",
            token: downgradeTok,
            brands: ["u-acme"],
            scopes: ["management"],
          }),
          { mode: 0o600 },
        );
        await BrandAgentServer.reloadClientAcls();
        resumeDowngradeAttach();

        await assert.rejects(
          () => pendingDowngradeAttach,
          err => err?.agentCode === "unauthorized_scope",
          "In-flight session.attach must reject when 'session' scope is removed leaving only 'management'",
        );
        assert.equal(downgradeConn.boundSessionIds.has(existingSess.session_id), false);
        const existingRec = activeSessionService.registry.getSession(existingSess.session_id);
        assert.equal(existingRec.connectionId, null, "Downgraded connection must be detached from existing session");
        existingRec.events.emit("tab_opened", {
          session_id: existingSess.session_id,
          brand_uuid: "u-acme",
          tab_id: "t-after-downgrade",
        });
        assert.equal(
          parseSentFrames(downgradeTransport).filter(f => f.method === "agent.event").length,
          0,
          "Zero events delivered after session.attach downgrade to management-only",
        );
        await activeSessionService.stopSession(existingSess.session_id, { keep_tabs: "none" });
        downgradeConn.close();
        fs.unlinkSync(mgmtOnlyPath);
        fs.unlinkSync(downgradePath);

        // --- 2. Exact-UUID precedence in audit UUID resolution (brand u-2 named 'u-1') ---
        const { conn: superConn } = spawnConn();
        await superConn._dispatchAuthenticated({ method: "auth", params: { token: BrandAgentServer.managementToken } });
        superConn._recordAudit(
          { method: "brand.update", params: { brand: "u-1" } },
          { outcome: "ok", ms: 4, result: { ok: true, brand: { uuid: "u-1", name: "Primary One" } } },
        );
        superConn._recordAudit(
          { method: "brand.update", params: { brand: "u-2" } },
          { outcome: "ok", ms: 5, result: { ok: true, brand: { uuid: "u-2", name: "u-1" } } },
        );
        superConn._recordAudit(
          { method: "brand.update", params: { brand: "u-acme" } },
          { outcome: "ok", ms: 6, result: { ok: true, brand: { uuid: "u-acme", name: "Acme Live" } } },
        );
        superConn._recordAudit(
          { method: "brand.update", params: { brand: "u-beta" } },
          { outcome: "ok", ms: 7, result: { ok: true, brand: { uuid: "u-beta", name: "Beta Live" } } },
        );
        superConn.close();

        const u1AuditTok = "c".repeat(64);
        const u1AuditPath = path.join(tokensDir, "audit-u1-exact.json");
        fs.writeFileSync(
          u1AuditPath,
          JSON.stringify({ client: "audit-u1-exact", token: u1AuditTok, brands: ["u-1"], scopes: ["management"] }),
          { mode: 0o600 },
        );
        await BrandAgentServer.reloadClientAcls();

        const { conn: u1ExactConn } = spawnConn();
        await u1ExactConn._dispatchAuthenticated({ method: "auth", params: { token: u1AuditTok } });
        const exactRes = await u1ExactConn._dispatchAuthenticated({ method: "audit.query", params: { limit: 50 } });
        assert.equal(exactRes.entries.length, 1, "Exact-UUID ACL ['u-1'] must return ONLY u-1 records");
        assert.equal(exactRes.entries[0].brand_uuid, "u-1");
        assert.equal(
          exactRes.entries.some(e => e.brand_uuid === "u-2"),
          false,
          "Brand u-2 named 'u-1' must NEVER leak into u-1 audit query",
        );
        const u2ExplicitRes = await u1ExactConn._dispatchAuthenticated({
          method: "audit.query",
          params: { brand: "u-2", limit: 50 },
        });
        assert.equal(u2ExplicitRes.entries.length, 0, "Explicit brand='u-2' query must return ZERO entries for u-1 ACL");
        u1ExactConn.close();
        fs.unlinkSync(u1AuditPath);

        // --- 3. Post-await live ACL revalidation on audit.query ---
        const auditRaceTok = "d".repeat(64);
        const auditRacePath = path.join(tokensDir, "audit-race.json");
        fs.writeFileSync(
          auditRacePath,
          JSON.stringify({
            client: "audit-race",
            token: auditRaceTok,
            brands: ["u-acme", "u-beta"],
            scopes: ["management"],
          }),
          { mode: 0o600 },
        );
        await BrandAgentServer.reloadClientAcls();

        const { conn: auditRaceConn } = spawnConn();
        await auditRaceConn._dispatchAuthenticated({ method: "auth", params: { token: auditRaceTok } });

        const origAuditQuery = BrandAgentAudit.query.bind(BrandAgentAudit);
        let pauseNextAuditQuery = false;
        let auditQueryGate = null;
        let notifyAuditQueryPaused = null;
        BrandAgentAudit.query = async queryOpts => {
          const out = await origAuditQuery(queryOpts);
          if (pauseNextAuditQuery) {
            pauseNextAuditQuery = false;
            const gate = auditQueryGate;
            notifyAuditQueryPaused?.();
            await gate;
          }
          return out;
        };

        try {
          let resumeAuditNarrow;
          auditQueryGate = new Promise(resolve => {
            resumeAuditNarrow = resolve;
          });
          let notifyNarrowPaused;
          const auditNarrowPaused = new Promise(resolve => {
            notifyNarrowPaused = resolve;
          });
          notifyAuditQueryPaused = notifyNarrowPaused;
          pauseNextAuditQuery = true;

          const pendingAudit = auditRaceConn._dispatchAuthenticated({
            method: "audit.query",
            params: { limit: 50 },
          });
          await auditNarrowPaused;

          // Narrow ACL from [u-acme, u-beta] to [u-beta] while BrandAgentAudit.query is paused.
          fs.writeFileSync(
            auditRacePath,
            JSON.stringify({
              client: "audit-race",
              token: auditRaceTok,
              brands: ["u-beta"],
              scopes: ["management"],
            }),
            { mode: 0o600 },
          );
          await BrandAgentServer.reloadClientAcls();
          resumeAuditNarrow();

          const narrowedAuditRes = await pendingAudit;
          assert.equal(narrowedAuditRes.entries.length, 1, "Only still-authorized Beta audit record may be returned");
          assert.equal(narrowedAuditRes.entries[0].brand_uuid, "u-beta");
          assert.equal(
            narrowedAuditRes.entries.some(e => e.brand_uuid === "u-acme"),
            false,
            "ZERO Acme audit records may be returned after mid-flight ACL narrowing",
          );

          // Also verify full revocation while audit.query is paused fails closed with invalid_token.
          let resumeAuditRevoke;
          auditQueryGate = new Promise(resolve => {
            resumeAuditRevoke = resolve;
          });
          let notifyRevokePaused;
          const auditRevokePaused = new Promise(resolve => {
            notifyRevokePaused = resolve;
          });
          notifyAuditQueryPaused = notifyRevokePaused;
          pauseNextAuditQuery = true;

          const pendingRevokedAudit = auditRaceConn._dispatchAuthenticated({
            method: "audit.query",
            params: { limit: 50 },
          });
          await auditRevokePaused;
          fs.unlinkSync(auditRacePath);
          await BrandAgentServer.reloadClientAcls();
          resumeAuditRevoke();

          await assert.rejects(
            () => pendingRevokedAudit,
            err => err?.agentCode === "invalid_token",
            "Revoking ACL during audit.query must fail closed with invalid_token",
          );
        } finally {
          BrandAgentAudit.query = origAuditQuery;
        }
        auditRaceConn.close();

        // --- 4. Per-phase live auth revalidation in BrandChromeImporter (paused listBookmarksForBrand) ---
        const bmImportTok = "e".repeat(64);
        const bmImportPath = path.join(tokensDir, "bm-importer.json");
        fs.writeFileSync(
          bmImportPath,
          JSON.stringify({ client: "bm-importer", token: bmImportTok, brands: ["u-acme"], scopes: ["management"] }),
          { mode: 0o600 },
        );
        await BrandAgentServer.reloadClientAcls();

        const { conn: bmImportConn } = spawnConn();
        await bmImportConn._dispatchAuthenticated({ method: "auth", params: { token: bmImportTok } });

        let resumeListBookmarks;
        listBookmarksGate = new Promise(resolve => {
          resumeListBookmarks = resolve;
        });
        let notifyListBookmarksPaused;
        const listBookmarksPaused = new Promise(resolve => {
          notifyListBookmarksPaused = resolve;
        });
        onListBookmarksPaused = notifyListBookmarksPaused;
        insertedBookmarks.length = 0;

        const pendingBmImport = bmImportConn._dispatchAuthenticated({
          method: "brand.update",
          params: {
            brand: "Acme Live",
            __test_bookmark_import: {
              source_path: chromeRoot,
              brand_name: "Acme Live",
              skip_trackers: true,
              import_bookmarks: true,
              import_history: false,
              import_logins: false,
            },
          },
        });
        await listBookmarksPaused;

        // Revoke Acme access by narrowing to Beta and reloading ACLs while listBookmarksForBrand is paused.
        fs.writeFileSync(
          bmImportPath,
          JSON.stringify({ client: "bm-importer", token: bmImportTok, brands: ["u-beta"], scopes: ["management"] }),
          { mode: 0o600 },
        );
        await BrandAgentServer.reloadClientAcls();
        resumeListBookmarks();

        await assert.rejects(
          () => pendingBmImport,
          err => err?.agentCode === "unauthorized_scope",
          "Revoking Acme access during listBookmarksForBrand must fail Chrome import closed",
        );
        assert.equal(
          insertedBookmarks.length,
          0,
          "Bookmark insertion must NEVER execute after Acme access is revoked mid-phase",
        );
        bmImportConn.close();
        fs.unlinkSync(bmImportPath);

        // --- 5. Live meta.clientAcl getter reflects narrowing AND returns deny-all sentinel on revocation ---
        const metaTok = "f".repeat(64);
        const metaPath = path.join(tokensDir, "meta-live.json");
        fs.writeFileSync(
          metaPath,
          JSON.stringify({
            client: "meta-live",
            token: metaTok,
            brands: ["u-acme", "u-beta"],
            scopes: ["session", "management"],
          }),
          { mode: 0o600 },
        );
        await BrandAgentServer.reloadClientAcls();

        const { conn: metaConn } = spawnConn();
        await metaConn._dispatchAuthenticated({ method: "auth", params: { token: metaTok } });

        let resumeMetaProbe;
        metaProbeGate = new Promise(resolve => {
          resumeMetaProbe = resolve;
        });
        let notifyMetaProbePaused;
        const metaProbePaused = new Promise(resolve => {
          notifyMetaProbePaused = resolve;
        });
        onMetaProbePaused = notifyMetaProbePaused;
        capturedDispatchMeta = null;

        const pendingMetaProbe = metaConn._dispatchAuthenticated({
          method: "brands.list",
          params: {},
        });
        await metaProbePaused;

        assert.ok(capturedDispatchMeta);
        assert.deepEqual([...capturedDispatchMeta.clientAcl.brands], ["u-acme", "u-beta"]);
        assert.deepEqual([...capturedDispatchMeta.clientAcl.scopes], ["session", "management"]);

        // Narrow ACL -> meta.clientAcl getter updates live.
        fs.writeFileSync(
          metaPath,
          JSON.stringify({
            client: "meta-live",
            token: metaTok,
            brands: ["u-beta"],
            scopes: ["read"],
          }),
          { mode: 0o600 },
        );
        await BrandAgentServer.reloadClientAcls();
        assert.deepEqual([...capturedDispatchMeta.clientAcl.brands], ["u-beta"]);
        assert.deepEqual([...capturedDispatchMeta.clientAcl.scopes], ["read"]);
        assert.equal(
          isBrandAllowedByAcl(capturedDispatchMeta.clientAcl, { uuid: "u-acme", name: "Acme Live", slug: "acme-live" }),
          false,
        );
        assert.equal(
          isBrandAllowedByAcl(capturedDispatchMeta.clientAcl, { uuid: "u-beta", name: "Beta Live", slug: "beta-live" }),
          true,
        );

        // Revoke token -> meta.clientAcl returns frozen deny-all sentinel (NEVER null!).
        fs.unlinkSync(metaPath);
        await BrandAgentServer.reloadClientAcls();
        assert.notEqual(capturedDispatchMeta.clientAcl, null, "Revoked meta.clientAcl must NEVER return null");
        assert.equal(Object.isFrozen(capturedDispatchMeta.clientAcl), true);
        assert.equal(capturedDispatchMeta.clientAcl.client, "meta-live");
        assert.deepEqual([...capturedDispatchMeta.clientAcl.brands], []);
        assert.deepEqual([...capturedDispatchMeta.clientAcl.scopes], []);
        assert.equal(
          isBrandAllowedByAcl(capturedDispatchMeta.clientAcl, { uuid: "u-beta", name: "Beta Live", slug: "beta-live" }),
          false,
          "Deny-all sentinel must deny every brand",
        );

        resumeMetaProbe();
        await pendingMetaProbe;
        metaConn.close();

        // --- 6. Pre-publish & pre-revoke live management authorization revalidation in BrandAgentAdmin ---
        const adminTok = "g".repeat(64);
        const adminTokPath = path.join(tokensDir, "admin-caller.json");
        fs.writeFileSync(
          adminTokPath,
          JSON.stringify({ client: "admin-caller", token: adminTok, brands: ["*"], scopes: ["management"] }),
          { mode: 0o600 },
        );
        await BrandAgentServer.reloadClientAcls();

        const { conn: adminTokConn } = spawnConn();
        await adminTokConn._dispatchAuthenticated({ method: "auth", params: { token: adminTok } });

        const origWriteUTF8 = globalThis.IOUtils.writeUTF8;
        const origReadJSON = globalThis.IOUtils.readJSON;
        let pauseTempTokenWrite = false;
        let tempWriteGate = null;
        let notifyTempWritePaused = null;
        let pauseRevokeRead = false;
        let revokeReadGate = null;
        let notifyRevokeReadPaused = null;

        globalThis.IOUtils.writeUTF8 = async (p, text) => {
          const out = await origWriteUTF8(p, text);
          if (pauseTempTokenWrite && path.basename(p).startsWith(".minted-star.json.")) {
            pauseTempTokenWrite = false;
            const gate = tempWriteGate;
            notifyTempWritePaused?.();
            await gate;
          }
          return out;
        };
        globalThis.IOUtils.readJSON = async p => {
          const out = await origReadJSON(p);
          if (pauseRevokeRead && path.basename(p) === "victim-beta.json") {
            pauseRevokeRead = false;
            const gate = revokeReadGate;
            notifyRevokeReadPaused?.();
            await gate;
          }
          return out;
        };

        try {
          // 6a. Pause temp token write while caller has ['*'], narrow caller to ['u-acme'], resume -> rejects + cleans temp file.
          let resumeTempWrite;
          tempWriteGate = new Promise(resolve => {
            resumeTempWrite = resolve;
          });
          let notifyTempPaused;
          const tempPaused = new Promise(resolve => {
            notifyTempPaused = resolve;
          });
          notifyTempWritePaused = notifyTempPaused;
          pauseTempTokenWrite = true;

          const pendingCreate = adminTokConn._dispatchAuthenticated({
            method: "brand.update",
            params: {
              brand: "u-acme",
              __test_token_create: {
                client: "minted-star",
                brands: ["*"],
                scopes: ["session"],
              },
            },
          });
          await tempPaused;

          fs.writeFileSync(
            adminTokPath,
            JSON.stringify({ client: "admin-caller", token: adminTok, brands: ["u-acme"], scopes: ["management"] }),
            { mode: 0o600 },
          );
          await BrandAgentServer.reloadClientAcls();
          resumeTempWrite();

          await assert.rejects(
            () => pendingCreate,
            err => err?.agentCode === "unauthorized_scope",
            "Narrowing caller ACL to ['u-acme'] during temp token write must abort createClientToken for ['*']",
          );
          assert.equal(
            fs.existsSync(path.join(tokensDir, "minted-star.json")),
            false,
            "Unauthorized token file must NEVER be published",
          );
          const leftoverTemps = fs.readdirSync(tokensDir).filter(name => name.startsWith(".minted-star.json."));
          assert.equal(leftoverTemps.length, 0, "Aborted temp token file must be deleted in finally");

          // 6b. Pause revokeClientToken before deletion while caller has ['*'], narrow caller to ['u-acme'], resume -> rejects + preserves file.
          const victimPath = path.join(tokensDir, "victim-beta.json");
          fs.writeFileSync(
            victimPath,
            JSON.stringify({ client: "victim-beta", token: "v".repeat(64), brands: ["u-beta"], scopes: ["session"] }),
            { mode: 0o600 },
          );
          fs.writeFileSync(
            adminTokPath,
            JSON.stringify({ client: "admin-caller", token: adminTok, brands: ["*"], scopes: ["management"] }),
            { mode: 0o600 },
          );
          await BrandAgentServer.reloadClientAcls();

          let resumeRevokeRead;
          revokeReadGate = new Promise(resolve => {
            resumeRevokeRead = resolve;
          });
          let notifyRevokePaused;
          const revokePaused = new Promise(resolve => {
            notifyRevokePaused = resolve;
          });
          notifyRevokeReadPaused = notifyRevokePaused;
          pauseRevokeRead = true;

          const pendingRevoke = adminTokConn._dispatchAuthenticated({
            method: "brand.update",
            params: {
              brand: "u-beta",
              __test_token_revoke: {
                client: "victim-beta",
              },
            },
          });
          await revokePaused;

          fs.writeFileSync(
            adminTokPath,
            JSON.stringify({ client: "admin-caller", token: adminTok, brands: ["u-acme"], scopes: ["management"] }),
            { mode: 0o600 },
          );
          await BrandAgentServer.reloadClientAcls();
          resumeRevokeRead();

          await assert.rejects(
            () => pendingRevoke,
            err => err?.agentCode === "unauthorized_scope",
            "Narrowing caller ACL to ['u-acme'] before deletion must abort revokeClientToken for victim-beta",
          );
          assert.equal(
            fs.existsSync(victimPath),
            true,
            "Target token file must remain intact when pre-revoke revalidation fails",
          );
          fs.unlinkSync(victimPath);
        } finally {
          globalThis.IOUtils.writeUTF8 = origWriteUTF8;
          globalThis.IOUtils.readJSON = origReadJSON;
        }
        adminTokConn.close();
        fs.unlinkSync(adminTokPath);

        await activeSessionService.shutdown();
        await BrandAgentAudit.shutdown();
        BrandAgentServer._listening = null;
      },
    );
  } finally {
    loader.dispose();
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("BrandAgentServer, BrandAgentAdmin & BrandChromeImporter: takeover downgrade deny-all meta.clientAcl, ambiguous legacy audit rejection, catalog-aware exact-UUID precedence, post-move token create rollback, and finally reloadClientAcls on partial revoke failure", async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "stratacat-final-p1-fixes-"));
  const profileDir = path.join(workDir, "profile");
  const stagingTempDir = path.join(workDir, "tmp");
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(stagingTempDir, { recursive: true, mode: 0o700 });

  const { chromeRoot } = createFakeChromeProfileDir(workDir);
  const envMap = new Map([["STRATACAT_ENABLE_AGENT", "1"], ["STRATACAT_AGENT_MANAGEMENT", "1"]]);
  const fsRuntime = createFsRuntime({ profileDir, tempDir: stagingTempDir });
  const { Services } = createMockServices({ envMap });
  const mockCodec = createMockChromeProfileCodec();

  const mockCatalog = createMockBrandCatalog([
    {
      uuid: "u-1",
      slug: "acme",
      name: "Acme",
      userContextId: 61,
      route: { type: "direct" },
      agentAllowed: true,
      allowedOrigins: ["*"],
      persistSessionCookies: true,
      maxSessions: 1,
    },
    {
      uuid: "u-2",
      slug: "collision-two",
      name: "u-1",
      userContextId: 62,
      route: { type: "direct" },
      agentAllowed: true,
      allowedOrigins: ["*"],
      persistSessionCookies: true,
      maxSessions: 2,
    },
    {
      uuid: "u-acme",
      slug: "acme-takeover",
      name: "Acme Takeover",
      userContextId: 63,
      route: { type: "direct" },
      agentAllowed: true,
      allowedOrigins: ["*"],
      persistSessionCookies: true,
      maxSessions: 1,
    },
  ]);

  const futureWebkit = (Math.floor(Date.now() / 1000) + 86400 + 11644473600) * 1_000_000;
  const enc = new TextEncoder();
  const mockSqlite = {
    async openConnection({ path: dbPath, readOnly }) {
      assert.equal(readOnly, true);
      const base = path.basename(dbPath);
      return {
        async execute(sql) {
          if (base === "Cookies" && /FROM meta/iu.test(sql)) {
            return [{ value: "24" }];
          }
          if (base === "Cookies") {
            return [
              {
                host_key: ".app.example.com",
                name: "sid",
                value: "",
                encrypted_value: enc.encode("v10HASH32_collision-cookie"),
                path: "/",
                expires_utc: futureWebkit,
                is_secure: 1,
                is_httponly: 1,
                samesite: 1,
                has_expires: 1,
              },
            ];
          }
          return [];
        },
        async close() {},
      };
    },
  };

  let activeSessionService = null;
  let activeAdmin = null;
  let activeImporter = null;
  let activeServer = null;
  let capturedSessionStartMeta = null;
  const stoppedSessionIds = [];

  const mockManager = {
    get _sessions() {
      return activeSessionService?.registry?.sessions ?? new Map();
    },
    init: async () => {},
    sessionForToken: tok => activeSessionService?.registry?.sessionForToken?.(tok) ?? null,
    isExpiredSessionToken: () => false,
    stopAllSessions: async () => activeSessionService?.stopAllSessions?.(),
    getSessionSummary: sid => activeSessionService?.registry?.getSession?.(sid) ?? null,
    bindConnectionToSession: (sid, connId, opts) =>
      activeSessionService?.bindConnectionToSession?.(sid, connId, opts),
    onConnectionClosed: connId => activeSessionService?.onConnectionClosed?.(connId),
    async stopSession(sid, opts) {
      stoppedSessionIds.push(sid);
      return activeSessionService.stopSession(sid, opts);
    },
    async dispatch(method, params, meta) {
      if (method === "session.start") {
        capturedSessionStartMeta = meta;
        return activeSessionService.startSession(params, meta);
      }
      if (method === "session.attach") {
        return activeSessionService.attachSession(params, meta);
      }
      if (method === "session.stop") {
        stoppedSessionIds.push(params.session_id);
        return activeSessionService.stopSession(params.session_id, params);
      }
      if (method === "brand.update" && params?.__test_import_chrome) {
        return activeAdmin.importChromeProfile(params.__test_import_chrome, {
          meta,
          ioUtils: fsRuntime.IOUtils,
          pathUtils: fsRuntime.PathUtils,
          sqlite: mockSqlite,
          services: Services,
          brandCatalog: mockCatalog,
          brandRouter: { isContextBlocked: () => false },
          chromeImporter: activeImporter,
          cookiePersistence: { async flush() {} },
          tokenResolver: () => ({ hasPassword: false, isLoggedIn: true }),
        });
      }
      if (method === "brand.update" && params?.__test_brand_update) {
        return activeAdmin.updateBrand(params.__test_brand_update, { meta });
      }
      if (method === "brand.update" && params?.__test_token_create) {
        return activeAdmin.createClientToken(params.__test_token_create, {
          meta,
          brandCatalog: mockCatalog,
          server: activeServer,
        });
      }
      if (method === "brand.update" && params?.__test_token_revoke) {
        return activeAdmin.revokeClientToken(params.__test_token_revoke, {
          meta,
          server: activeServer,
        });
      }
      return { ok: true };
    },
  };

  function makeCapturingTransport() {
    const writtenChunks = [];
    let closed = false;
    return {
      writtenChunks,
      get closed() {
        return closed;
      },
      openInputStream() {
        return {
          QueryInterface() {
            return this;
          },
          asyncWait() {},
          close() {},
        };
      },
      openOutputStream() {
        return {
          QueryInterface() {
            return this;
          },
          write(str) {
            writtenChunks.push(str);
            return str.length;
          },
          asyncWait() {},
          close() {},
        };
      },
      close() {
        closed = true;
      },
    };
  }

  let timerSeq = 0;
  const loader = createGeckoModuleLoader({
    mocks: {
      "resource://gre/modules/FileUtils.sys.mjs": { FileUtils: fsRuntime.FileUtils },
      "resource://gre/modules/Timer.sys.mjs": {
        setTimeout: () => ++timerSeq,
        clearTimeout() {},
      },
      "resource:///modules/brandbrowser/BrandCatalog.sys.mjs": { BrandCatalog: mockCatalog },
      "resource:///modules/brandbrowser/BrandRouter.sys.mjs": { BrandRouter: { isContextBlocked: () => false } },
      "resource:///modules/brandbrowser/BrandTunnelManager.sys.mjs": { BrandTunnelManager: {} },
      "resource:///modules/brandbrowser/BrandAgentFileBroker.sys.mjs": {
        BrandAgentFileBroker: {
          cancelChooserGrants() {},
          cleanupSession: async () => {},
        },
      },
      "resource:///modules/brandbrowser/BrandFileGuard.sys.mjs": {
        ensureBrandRoots: async uuid => ({
          uploadRoot: path.join(workDir, "uploads", uuid),
          downloadRoot: path.join(workDir, "downloads", uuid),
        }),
        ensureBrandDownloadRoot: async uuid => path.join(workDir, "downloads", uuid),
        resolveBrandDownloadRoot: uuid => path.join(workDir, "downloads", uuid),
        resolveBrandUploadRoot: uuid => path.join(workDir, "uploads", uuid),
      },
      "resource:///modules/brandbrowser/BrandAgentManager.sys.mjs": {
        BrandAgentManager: mockManager,
      },
      "resource:///modules/brandbrowser/core/ChromeProfileCodec.mjs": mockCodec,
    },
  });

  try {
    await withGlobals(
      {
        IOUtils: fsRuntime.IOUtils,
        PathUtils: fsRuntime.PathUtils,
        Services,
        ChromeUtils: {
          defineESModuleGetters() {},
          generateQI: () => () => {},
        },
        Cc: {
          "@mozilla.org/binaryinputstream;1": {
            createInstance: () => ({ setInputStream() {} }),
          },
          "@mozilla.org/security/hash;1": {
            createInstance() {
              const h = crypto.createHash("sha256");
              return {
                init() {},
                update(bytes) {
                  h.update(Buffer.from(bytes));
                },
                finish() {
                  return h.digest().toString("latin1");
                },
              };
            },
          },
        },
        Ci: {
          nsIAsyncInputStream: {},
          nsIAsyncOutputStream: {},
          nsIBinaryInputStream: {},
          nsICryptoHash: { SHA256: 4 },
          nsICookie: {
            SAMESITE_NONE: 0,
            SAMESITE_LAX: 1,
            SAMESITE_STRICT: 2,
            SCHEME_HTTP: 1,
            SCHEME_HTTPS: 2,
          },
        },
        Cr: {
          NS_OK: 0,
          NS_ERROR_ABORT: 0x80004004,
          NS_BINDING_ABORTED: 0x804b0002,
          NS_BASE_STREAM_CLOSED: 0x80470002,
          NS_BASE_STREAM_WOULD_BLOCK: 0x80470007,
        },
      },
      async () => {
        const { BrandAgentServer } = await loader.importModule(
          "overlay/browser/components/brandbrowser/BrandAgentServer.sys.mjs",
        );
        const { BrandAgentAudit } = await loader.importModule(
          "overlay/browser/components/brandbrowser/BrandAgentAudit.sys.mjs",
        );
        const { BrandAgentSessionService } = await loader.importModule(
          "overlay/browser/components/brandbrowser/agent/BrandAgentSessionService.sys.mjs",
        );
        const { BrandAgentAdmin } = await loader.importModule(
          "overlay/browser/components/brandbrowser/BrandAgentAdmin.sys.mjs",
        );
        const { BrandChromeImporter } = await loader.importModule(
          "overlay/browser/components/brandbrowser/BrandChromeImporter.sys.mjs",
        );

        activeServer = BrandAgentServer;
        activeAdmin = BrandAgentAdmin;
        activeImporter = BrandChromeImporter;
        BrandAgentAdmin._chromeImporter = BrandChromeImporter;
        BrandAgentAdmin._server = BrandAgentServer;

        activeSessionService = new BrandAgentSessionService({
          catalog: mockCatalog,
          setTimer: () => ++timerSeq,
          clearTimer() {},
          sharedTabsResolver: () => [],
        });
        activeSessionService.setInitialized(true);
        activeSessionService.persistSessionRegistry = async () => {};
        activeSessionService.policyEnforcer.publishContentPolicies = () => {};
        activeSessionService.artifactsService.initDownloadsObserver = async () => {};

        BrandAgentServer._catalog = mockCatalog;
        BrandAgentServer.managementToken = "m".repeat(64);
        await BrandAgentAudit.init(profileDir);

        const fakeSocket = {};
        BrandAgentServer._listening = fakeSocket;
        BrandAgentServer._clients.clear();
        const tokensDir = path.join(profileDir, "agent.tokens");
        fs.mkdirSync(tokensDir, { recursive: true, mode: 0o700 });

        const spawnConn = () => {
          const transport = makeCapturingTransport();
          BrandAgentServer.onSocketAccepted(fakeSocket, transport);
          const conn = Array.from(BrandAgentServer._clients).at(-1);
          return { conn, transport };
        };

        // --- P1 #1: Live meta.clientAcl returns deny-all on scope downgrade BEFORE forced takeover ---
        const incumbent = await activeSessionService.startSession({ brand: "u-acme" }, {});
        const incumbentRec = activeSessionService.registry.getSession(incumbent.session_id);
        assert.ok(incumbentRec, "Incumbent session must be registered on u-acme");

        const takeoverTok = "t".repeat(64);
        const takeoverPath = path.join(tokensDir, "takeover-downgrade.json");
        fs.writeFileSync(
          takeoverPath,
          JSON.stringify({
            client: "takeover-downgrade",
            token: takeoverTok,
            brands: ["u-acme"],
            scopes: ["session", "management"],
          }),
          { mode: 0o600 },
        );
        await BrandAgentServer.reloadClientAcls();

        const { conn: takeoverConn } = spawnConn();
        await takeoverConn._dispatchAuthenticated({ method: "auth", params: { token: takeoverTok } });

        const origEnsureRootsHard = activeSessionService._ensureRootsHard.bind(activeSessionService);
        let resumeEnsureRoots;
        const ensureRootsGate = new Promise(resolve => {
          resumeEnsureRoots = resolve;
        });
        let notifyEnsureRootsPaused;
        const ensureRootsPaused = new Promise(resolve => {
          notifyEnsureRootsPaused = resolve;
        });
        activeSessionService._ensureRootsHard = async brandRecord => {
          notifyEnsureRootsPaused();
          await ensureRootsGate;
          return origEnsureRootsHard(brandRecord);
        };

        stoppedSessionIds.length = 0;
        capturedSessionStartMeta = null;
        try {
          const pendingTakeover = takeoverConn._dispatchAuthenticated({
            method: "session.start",
            params: { brand: "u-acme", if_busy: "takeover", force: true },
          });
          await ensureRootsPaused;

          // Downgrade token from ['session', 'management'] to ['management'] BEFORE takeover branch.
          fs.writeFileSync(
            takeoverPath,
            JSON.stringify({
              client: "takeover-downgrade",
              token: takeoverTok,
              brands: ["u-acme"],
              scopes: ["management"],
            }),
            { mode: 0o600 },
          );
          await BrandAgentServer.reloadClientAcls();

          // Live meta.clientAcl getter MUST immediately return frozen deny-all sentinel.
          assert.ok(capturedSessionStartMeta);
          assert.equal(Object.isFrozen(capturedSessionStartMeta.clientAcl), true);
          assert.deepEqual([...capturedSessionStartMeta.clientAcl.brands], []);
          assert.deepEqual([...capturedSessionStartMeta.clientAcl.scopes], []);

          resumeEnsureRoots();
          await assert.rejects(
            () => pendingTakeover,
            err => err?.agentCode === "unauthorized_scope",
            "Downgraded management-only caller must be rejected before takeover",
          );
        } finally {
          activeSessionService._ensureRootsHard = origEnsureRootsHard;
        }

        assert.ok(
          activeSessionService.registry.getSession(incumbent.session_id),
          "Incumbent session must NOT be stopped when takeover caller loses session scope",
        );
        assert.equal(incumbentRec.status, "active", "Incumbent session must remain active");
        assert.equal(stoppedSessionIds.length, 0, "Zero sessions may be stopped during rejected takeover");
        await activeSessionService.stopSession(incumbent.session_id, { keep_tabs: "none" });
        takeoverConn.close();
        fs.unlinkSync(takeoverPath);

        // --- P1 #2: Ambiguous legacy audit alias (u-2 named 'u-1') excluded from ['u-1'] ACL ---
        const { conn: superConn } = spawnConn();
        await superConn._dispatchAuthenticated({ method: "auth", params: { token: BrandAgentServer.managementToken } });
        superConn._recordAudit(
          { method: "brand.update", params: { brand: "u-1" } },
          { outcome: "ok", ms: 4, result: { ok: true, brand: { uuid: "u-1", name: "Acme" } } },
        );
        // Seed ambiguous legacy record lacking brand_uuid with brand: 'u-1' (collides with u-2's display name).
        BrandAgentAudit.record({
          session: "",
          client: "legacy-ambiguous",
          brand: "u-1",
          tab: "",
          method: "brand.update",
          params: {},
          url: "",
          outcome: "ok",
          ms: 2,
        });
        // Seed unambiguous legacy record lacking brand_uuid with brand: 'Acme' (unique to u-1).
        BrandAgentAudit.record({
          session: "",
          client: "legacy-unique-u1",
          brand: "Acme",
          tab: "",
          method: "brand.update",
          params: {},
          url: "",
          outcome: "ok",
          ms: 3,
        });
        superConn.close();

        const u1AuditTok = "u".repeat(64);
        const u1AuditPath = path.join(tokensDir, "u1-legacy-audit.json");
        fs.writeFileSync(
          u1AuditPath,
          JSON.stringify({
            client: "u1-legacy-audit",
            token: u1AuditTok,
            brands: ["u-1"],
            scopes: ["management"],
          }),
          { mode: 0o600 },
        );
        await BrandAgentServer.reloadClientAcls();

        const { conn: u1AuditConn } = spawnConn();
        await u1AuditConn._dispatchAuthenticated({ method: "auth", params: { token: u1AuditTok } });

        const legacyUnfiltered = await u1AuditConn._dispatchAuthenticated({
          method: "audit.query",
          params: { limit: 50 },
        });
        assert.equal(
          legacyUnfiltered.entries.some(e => e.client === "legacy-ambiguous"),
          false,
          "Ambiguous legacy record { brand: 'u-1' } without brand_uuid must be excluded when u-2 is named 'u-1'",
        );
        assert.equal(
          legacyUnfiltered.entries.some(e => e.brand_uuid === "u-1"),
          true,
          "Canonical modern record with brand_uuid='u-1' must still be returned",
        );
        assert.equal(
          legacyUnfiltered.entries.some(e => e.client === "legacy-unique-u1"),
          true,
          "Unambiguous legacy record { brand: 'Acme' } must still be returned",
        );

        const legacyExplicit = await u1AuditConn._dispatchAuthenticated({
          method: "audit.query",
          params: { brand: "u-1", limit: 50 },
        });
        assert.equal(
          legacyExplicit.entries.some(e => e.client === "legacy-ambiguous"),
          false,
          "Explicit brand='u-1' query must also exclude ambiguous legacy record without brand_uuid",
        );
        u1AuditConn.close();
        fs.unlinkSync(u1AuditPath);

        // --- P1 #3: Catalog-aware exact-UUID precedence blocks importChromeProfile & live session auth on colliding u-2 ---
        const collisionTok = "c".repeat(64);
        const collisionPath = path.join(tokensDir, "u1-collision.json");
        fs.writeFileSync(
          collisionPath,
          JSON.stringify({
            client: "u1-collision",
            token: collisionTok,
            brands: ["u-1"],
            scopes: ["session", "management"],
          }),
          { mode: 0o600 },
        );
        await BrandAgentServer.reloadClientAcls();

        const { conn: collisionConn } = spawnConn();
        await collisionConn._dispatchAuthenticated({ method: "auth", params: { token: collisionTok } });

        // 3a. BrandAgentAdmin.importChromeProfile against u-2 (display name 'u-1') must reject with unauthorized_scope.
        await assert.rejects(
          () => collisionConn._dispatchAuthenticated({
            method: "brand.update",
            params: {
              brand: "u-2",
              __test_import_chrome: {
                source_path: chromeRoot,
                brand_name: "u-2",
                import_bookmarks: false,
                import_history: false,
                import_logins: false,
              },
            },
          }),
          err => err?.agentCode === "unauthorized_scope",
          "BrandAgentAdmin.importChromeProfile must reject colliding brand u-2 for ACL ['u-1']",
        );

        // Direct BrandChromeImporter.importChromeProfile must also reject colliding brand u-2 for ACL ['u-1'].
        await assert.rejects(
          () => BrandChromeImporter.importChromeProfile(
            {
              source_path: chromeRoot,
              brand_name: "u-2",
              import_bookmarks: false,
              import_history: false,
              import_logins: false,
            },
            {
              clientAcl: { client: "u1-collision", brands: ["u-1"], scopes: ["management"] },
              ioUtils: fsRuntime.IOUtils,
              pathUtils: fsRuntime.PathUtils,
              sqlite: mockSqlite,
              services: Services,
              brandCatalog: mockCatalog,
              brandRouter: { isContextBlocked: () => false },
              admin: BrandAgentAdmin,
              cookiePersistence: { async flush() {} },
              tokenResolver: () => ({ hasPassword: false, isLoggedIn: true }),
            },
          ),
          err => err?.agentCode === "unauthorized_scope",
          "Direct BrandChromeImporter.importChromeProfile must reject colliding brand u-2 for ACL ['u-1']",
        );

        // BrandAgentAdmin.updateBrand against u-2 must also reject with unauthorized_scope.
        await assert.rejects(
          () => collisionConn._dispatchAuthenticated({
            method: "brand.update",
            params: {
              brand: "u-2",
              __test_brand_update: {
                brand: "u-2",
                patch: { name: "Hijacked" },
              },
            },
          }),
          err => err?.agentCode === "unauthorized_scope",
          "BrandAgentAdmin.updateBrand must reject colliding brand u-2 for ACL ['u-1']",
        );

        // 3b. Live session auth (session.start, session.attach, _isSessionAuthorizedForAcl) against u-2 must reject.
        await assert.rejects(
          () => collisionConn._dispatchAuthenticated({
            method: "session.start",
            params: { brand: "u-2" },
          }),
          err => err?.agentCode === "unauthorized_scope",
          "session.start on colliding brand u-2 must reject with unauthorized_scope for ACL ['u-1']",
        );
        assert.equal(activeSessionService.registry.sessionsForBrand("u-2").length, 0);

        const u2Sess = await activeSessionService.startSession({ brand: "u-2" }, {});
        await assert.rejects(
          () => collisionConn._dispatchAuthenticated({
            method: "session.attach",
            params: { session_id: u2Sess.session_id, session_token: u2Sess.session_token },
          }),
          err => err?.agentCode === "unauthorized_scope",
          "session.attach on colliding brand u-2 must reject with unauthorized_scope for ACL ['u-1']",
        );
        assert.equal(
          collisionConn._isSessionAuthorizedForAcl(u2Sess.session_id, null, { allowInFlightBind: true }),
          false,
          "_isSessionAuthorizedForAcl must deny u-2 (named 'u-1') for ACL ['u-1']",
        );
        await activeSessionService.stopSession(u2Sess.session_id, { keep_tabs: "none" });
        collisionConn.close();
        fs.unlinkSync(collisionPath);

        // --- P1 #4: Post-move token create revalidation & safe rollback ---
        const postMoveTok = "p".repeat(64);
        const postMovePath = path.join(tokensDir, "post-move-admin.json");
        fs.writeFileSync(
          postMovePath,
          JSON.stringify({
            client: "post-move-admin",
            token: postMoveTok,
            brands: ["*"],
            scopes: ["management"],
          }),
          { mode: 0o600 },
        );
        await BrandAgentServer.reloadClientAcls();

        const { conn: postMoveConn } = spawnConn();
        await postMoveConn._dispatchAuthenticated({ method: "auth", params: { token: postMoveTok } });

        const targetRolledBackPath = path.join(tokensDir, "rolled-back-star.json");
        const origMove = globalThis.IOUtils.move;
        const origReloadAcls = BrandAgentServer.reloadClientAcls.bind(BrandAgentServer);
        let resumeAfterMove;
        const afterMoveGate = new Promise(resolve => {
          resumeAfterMove = resolve;
        });
        let notifyAfterMovePaused;
        const afterMovePaused = new Promise(resolve => {
          notifyAfterMovePaused = resolve;
        });
        let publishedSecretOnDisk = null;
        let reloadsAfterResume = 0;
        let countingReloads = false;

        globalThis.IOUtils.move = async (src, dest) => {
          const out = await origMove(src, dest);
          if (path.basename(dest) === "rolled-back-star.json") {
            publishedSecretOnDisk = JSON.parse(fs.readFileSync(dest, "utf8")).token;
            notifyAfterMovePaused();
            await afterMoveGate;
          }
          return out;
        };
        BrandAgentServer.reloadClientAcls = function (...args) {
          if (countingReloads) {
            reloadsAfterResume += 1;
          }
          return origReloadAcls(...args);
        };

        try {
          const pendingPostMoveCreate = postMoveConn._dispatchAuthenticated({
            method: "brand.update",
            params: {
              brand: "u-acme",
              __test_token_create: {
                client: "rolled-back-star",
                brands: ["*"],
                scopes: ["session"],
              },
            },
          });
          await afterMovePaused;

          assert.equal(fs.existsSync(targetRolledBackPath), true, "Token file should exist right after IOUtils.move");
          assert.ok(publishedSecretOnDisk && publishedSecretOnDisk.length >= 64);

          // Narrow caller from ['*'] management to ['u-acme'] management and reload ACLs.
          fs.writeFileSync(
            postMovePath,
            JSON.stringify({
              client: "post-move-admin",
              token: postMoveTok,
              brands: ["u-acme"],
              scopes: ["management"],
            }),
            { mode: 0o600 },
          );
          await origReloadAcls();
          countingReloads = true;
          resumeAfterMove();

          let returnedResult = null;
          await assert.rejects(
            async () => {
              returnedResult = await pendingPostMoveCreate;
            },
            err => err?.agentCode === "unauthorized_scope",
            "Post-move caller narrowing must reject createClientToken with unauthorized_scope",
          );
          assert.equal(returnedResult, null, "Minted token secret must NEVER be returned");
          assert.equal(
            fs.existsSync(targetRolledBackPath),
            false,
            "Published wildcard token file must be rolled back on post-move auth failure",
          );
          assert.equal(
            BrandAgentServer.matchClientAclTokenSync(publishedSecretOnDisk),
            null,
            "Rolled-back token secret must be evicted from in-memory ACLs",
          );
          assert.ok(reloadsAfterResume >= 2, "ACLs must be reloaded after rollback to evict the reverted token");
        } finally {
          globalThis.IOUtils.move = origMove;
          BrandAgentServer.reloadClientAcls = origReloadAcls;
        }
        postMoveConn.close();
        fs.unlinkSync(postMovePath);

        // --- P1 #5: finally-block reloadClientAcls on partial disk mutation failure in revokeClientToken ---
        const workerJsonTok = "j".repeat(64);
        const workerLegacyTok = "l".repeat(64);
        const workerJsonPath = path.join(tokensDir, "worker.json");
        const workerLegacyPath = path.join(tokensDir, "worker.token");
        fs.writeFileSync(
          workerJsonPath,
          JSON.stringify({
            client: "worker",
            token: workerJsonTok,
            brands: ["u-acme"],
            scopes: ["session"],
          }),
          { mode: 0o600 },
        );
        fs.writeFileSync(workerLegacyPath, workerLegacyTok + "\n", { mode: 0o600 });
        await BrandAgentServer.reloadClientAcls();

        assert.ok(BrandAgentServer.matchClientAclTokenSync(workerJsonTok), "worker.json token must be loaded");
        assert.ok(BrandAgentServer.matchClientAclTokenSync(workerLegacyTok), "worker.token legacy token must be loaded");

        const { conn: workerJsonConn } = spawnConn();
        await workerJsonConn._dispatchAuthenticated({ method: "auth", params: { token: workerJsonTok } });
        assert.equal(workerJsonConn.authenticated, true);
        assert.equal(workerJsonConn.closed, false);

        const origRemove = globalThis.IOUtils.remove;
        let removeCount = 0;
        let finallyReloadCount = 0;
        globalThis.IOUtils.remove = async (p, opts) => {
          removeCount += 1;
          if (removeCount === 2 && path.basename(p) === "worker.token") {
            throw new Error("EIO: simulated remove failure on worker.token");
          }
          return origRemove(p, opts);
        };
        BrandAgentServer.reloadClientAcls = function (...args) {
          finallyReloadCount += 1;
          return origReloadAcls(...args);
        };

        try {
          await assert.rejects(
            () => BrandAgentAdmin.revokeClientToken(
              { client: "worker" },
              {
                meta: { authScope: "management" },
                server: BrandAgentServer,
              },
            ),
            /EIO: simulated remove failure on worker\.token/u,
            "revokeClientToken must propagate the second IOUtils.remove failure",
          );
          assert.equal(finallyReloadCount, 1, "finally block MUST still call reloadClientAcls after partial deletion");
          assert.equal(fs.existsSync(workerJsonPath), false, "First credential worker.json was deleted");
          assert.equal(fs.existsSync(workerLegacyPath), true, "Second credential worker.token remained after simulated EIO");
          assert.equal(
            BrandAgentServer.matchClientAclTokenSync(workerJsonTok),
            null,
            "Deleted worker.json credential must be immediately evicted from memory",
          );
          assert.equal(
            workerJsonConn.closed,
            true,
            "Active connection authenticated with deleted worker.json must be immediately invalidated and closed",
          );
          assert.equal(workerJsonConn._aclRevoked, true);
          assert.equal(workerJsonConn.authenticated, false);
        } finally {
          globalThis.IOUtils.remove = origRemove;
          BrandAgentServer.reloadClientAcls = origReloadAcls;
        }
        fs.unlinkSync(workerLegacyPath);

        await activeSessionService.shutdown();
        await BrandAgentAudit.shutdown();
        BrandAgentServer._listening = null;
      },
    );
  } finally {
    loader.dispose();
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test("BrandAgentServer, BrandAgentAdmin & BrandChromeImporter: reversed-catalog takeover guard, per-client token lock, unconditional EIO rollback, canonical audit attribution with 4-pass precedence, and live management-enabled callback check", async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "stratacat-p1-security-guards-"));
  const profileDir = path.join(workDir, "profile");
  const stagingTempDir = path.join(workDir, "tmp");
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(stagingTempDir, { recursive: true, mode: 0o700 });

  const { chromeRoot } = createFakeChromeProfileDir(workDir);
  const envMap = new Map([["STRATACAT_ENABLE_AGENT", "1"], ["STRATACAT_AGENT_MANAGEMENT", "1"]]);
  const fsRuntime = createFsRuntime({ profileDir, tempDir: stagingTempDir });
  const { Services } = createMockServices({ envMap });
  const mockCodec = createMockChromeProfileCodec();

  // Place u-2 (named 'u-1') BEFORE u-1 (named 'Acme'), and u-aw-1 (named 'Acme Work')
  // BEFORE u-aw-2 (named 'acme-work') to exercise catalog-order and 4-pass precedence collisions.
  const mockCatalog = createMockBrandCatalog([
    {
      uuid: "u-2",
      slug: "collision-two",
      name: "u-1",
      userContextId: 72,
      route: { type: "direct" },
      agentAllowed: true,
      allowedOrigins: ["*"],
      persistSessionCookies: true,
      maxSessions: 1,
    },
    {
      uuid: "u-1",
      slug: "acme",
      name: "Acme",
      userContextId: 71,
      route: { type: "direct" },
      agentAllowed: true,
      allowedOrigins: ["*"],
      persistSessionCookies: true,
      maxSessions: 1,
    },
    {
      uuid: "u-aw-1",
      slug: "acme-work-one",
      name: "Acme Work",
      userContextId: 73,
      route: { type: "direct" },
      agentAllowed: true,
      allowedOrigins: ["*"],
      persistSessionCookies: true,
      maxSessions: 1,
    },
    {
      uuid: "u-aw-2",
      slug: "u-aw-2-slug",
      name: "acme-work",
      userContextId: 74,
      route: { type: "direct" },
      agentAllowed: true,
      allowedOrigins: ["*"],
      persistSessionCookies: true,
      maxSessions: 1,
    },
    {
      uuid: "u-acme",
      slug: "acme-main",
      name: "Acme Main",
      userContextId: 75,
      route: { type: "direct" },
      agentAllowed: true,
      allowedOrigins: ["*"],
      persistSessionCookies: true,
      maxSessions: 1,
    },
  ]);

  let activeSessionService = null;
  let activeAdmin = null;
  let activeServer = null;
  let sessionStartDispatches = 0;
  const stoppedSessionIds = [];

  const mockManager = {
    get _sessions() {
      return activeSessionService?.registry?.sessions ?? new Map();
    },
    init: async () => {},
    sessionForToken: tok => activeSessionService?.registry?.sessionForToken?.(tok) ?? null,
    isExpiredSessionToken: () => false,
    stopAllSessions: async () => activeSessionService?.stopAllSessions?.(),
    getSessionSummary: sid => activeSessionService?.registry?.getSession?.(sid) ?? null,
    bindConnectionToSession: (sid, connId, opts) =>
      activeSessionService?.bindConnectionToSession?.(sid, connId, opts),
    onConnectionClosed: connId => activeSessionService?.onConnectionClosed?.(connId),
    async stopSession(sid, opts) {
      stoppedSessionIds.push(sid);
      return activeSessionService.stopSession(sid, opts);
    },
    async dispatch(method, params, meta) {
      if (method === "session.start") {
        sessionStartDispatches += 1;
        return activeSessionService.startSession(params, meta);
      }
      if (method === "session.stop") {
        stoppedSessionIds.push(params.session_id);
        return activeSessionService.stopSession(params.session_id, params);
      }
      if (method === "brand.update" && params?.__test_token_create) {
        return activeAdmin.createClientToken(params.__test_token_create, {
          meta,
          brandCatalog: mockCatalog,
          server: activeServer,
        });
      }
      return { ok: true };
    },
  };

  function makeCapturingTransport() {
    const writtenChunks = [];
    let closed = false;
    return {
      writtenChunks,
      get closed() {
        return closed;
      },
      openInputStream() {
        return {
          QueryInterface() {
            return this;
          },
          asyncWait() {},
          close() {},
        };
      },
      openOutputStream() {
        return {
          QueryInterface() {
            return this;
          },
          write(str) {
            writtenChunks.push(str);
            return str.length;
          },
          asyncWait() {},
          close() {},
        };
      },
      close() {
        closed = true;
      },
    };
  }

  let timerSeq = 0;
  const loader = createGeckoModuleLoader({
    mocks: {
      "resource://gre/modules/FileUtils.sys.mjs": { FileUtils: fsRuntime.FileUtils },
      "resource://gre/modules/Timer.sys.mjs": {
        setTimeout: () => ++timerSeq,
        clearTimeout() {},
      },
      "resource:///modules/brandbrowser/BrandCatalog.sys.mjs": { BrandCatalog: mockCatalog },
      "resource:///modules/brandbrowser/BrandRouter.sys.mjs": { BrandRouter: { isContextBlocked: () => false } },
      "resource:///modules/brandbrowser/BrandTunnelManager.sys.mjs": { BrandTunnelManager: {} },
      "resource:///modules/brandbrowser/BrandAgentFileBroker.sys.mjs": {
        BrandAgentFileBroker: {
          cancelChooserGrants() {},
          cleanupSession: async () => {},
        },
      },
      "resource:///modules/brandbrowser/BrandFileGuard.sys.mjs": {
        ensureBrandRoots: async uuid => ({
          uploadRoot: path.join(workDir, "uploads", uuid),
          downloadRoot: path.join(workDir, "downloads", uuid),
        }),
        ensureBrandDownloadRoot: async uuid => path.join(workDir, "downloads", uuid),
        resolveBrandDownloadRoot: uuid => path.join(workDir, "downloads", uuid),
        resolveBrandUploadRoot: uuid => path.join(workDir, "uploads", uuid),
      },
      "resource:///modules/brandbrowser/BrandAgentManager.sys.mjs": {
        BrandAgentManager: mockManager,
      },
      "resource:///modules/brandbrowser/core/ChromeProfileCodec.mjs": mockCodec,
    },
  });

  try {
    await withGlobals(
      {
        IOUtils: fsRuntime.IOUtils,
        PathUtils: fsRuntime.PathUtils,
        Services,
        ChromeUtils: {
          defineESModuleGetters() {},
          generateQI: () => () => {},
        },
        Cc: {
          "@mozilla.org/binaryinputstream;1": {
            createInstance: () => ({ setInputStream() {} }),
          },
          "@mozilla.org/security/hash;1": {
            createInstance() {
              const h = crypto.createHash("sha256");
              return {
                init() {},
                update(bytes) {
                  h.update(Buffer.from(bytes));
                },
                finish() {
                  return h.digest().toString("latin1");
                },
              };
            },
          },
        },
        Ci: {
          nsIAsyncInputStream: {},
          nsIAsyncOutputStream: {},
          nsIBinaryInputStream: {},
          nsICryptoHash: { SHA256: 4 },
          nsICookie: {
            SAMESITE_NONE: 0,
            SAMESITE_LAX: 1,
            SAMESITE_STRICT: 2,
            SCHEME_HTTP: 1,
            SCHEME_HTTPS: 2,
          },
        },
        Cr: {
          NS_OK: 0,
          NS_ERROR_ABORT: 0x80004004,
          NS_BINDING_ABORTED: 0x804b0002,
          NS_BASE_STREAM_CLOSED: 0x80470002,
          NS_BASE_STREAM_WOULD_BLOCK: 0x80470007,
        },
      },
      async () => {
        const { BrandAgentServer } = await loader.importModule(
          "overlay/browser/components/brandbrowser/BrandAgentServer.sys.mjs",
        );
        const { BrandAgentAudit } = await loader.importModule(
          "overlay/browser/components/brandbrowser/BrandAgentAudit.sys.mjs",
        );
        const { BrandAgentSessionService } = await loader.importModule(
          "overlay/browser/components/brandbrowser/agent/BrandAgentSessionService.sys.mjs",
        );
        const { BrandAgentAdmin } = await loader.importModule(
          "overlay/browser/components/brandbrowser/BrandAgentAdmin.sys.mjs",
        );
        const { BrandChromeImporter } = await loader.importModule(
          "overlay/browser/components/brandbrowser/BrandChromeImporter.sys.mjs",
        );

        activeServer = BrandAgentServer;
        activeAdmin = BrandAgentAdmin;
        BrandAgentAdmin._chromeImporter = BrandChromeImporter;
        BrandAgentAdmin._server = BrandAgentServer;

        activeSessionService = new BrandAgentSessionService({
          catalog: mockCatalog,
          setTimer: () => ++timerSeq,
          clearTimer() {},
          sharedTabsResolver: () => [],
        });
        activeSessionService.setInitialized(true);
        activeSessionService.persistSessionRegistry = async () => {};
        activeSessionService.policyEnforcer.publishContentPolicies = () => {};
        activeSessionService.artifactsService.initDownloadsObserver = async () => {};

        BrandAgentServer._catalog = mockCatalog;
        BrandAgentServer.managementToken = "m".repeat(64);
        await BrandAgentAudit.init(profileDir);

        const fakeSocket = {};
        BrandAgentServer._listening = fakeSocket;
        BrandAgentServer._clients.clear();
        const tokensDir = path.join(profileDir, "agent.tokens");
        fs.mkdirSync(tokensDir, { recursive: true, mode: 0o700 });

        const spawnConn = () => {
          const transport = makeCapturingTransport();
          BrandAgentServer.onSocketAccepted(fakeSocket, transport);
          const conn = Array.from(BrandAgentServer._clients).at(-1);
          return { conn, transport };
        };

        // --- P1 #1: Reversed-catalog takeover guard ---
        // Catalog has u-2 (name 'u-1') BEFORE u-1 (name 'Acme').
        const u2Incumbent = await activeSessionService.startSession({ brand: "u-2" }, {});
        const u2IncumbentRec = activeSessionService.registry.getSession(u2Incumbent.session_id);
        assert.ok(u2IncumbentRec, "Incumbent session must be active on u-2");

        const u1OnlyTok = "1".repeat(64);
        const u1OnlyPath = path.join(tokensDir, "u1-only.json");
        fs.writeFileSync(
          u1OnlyPath,
          JSON.stringify({
            client: "u1-only",
            token: u1OnlyTok,
            brands: ["u-1"],
            scopes: ["session"],
          }),
          { mode: 0o600 },
        );
        await BrandAgentServer.reloadClientAcls();

        const { conn: u1Conn } = spawnConn();
        await u1Conn._dispatchAuthenticated({ method: "auth", params: { token: u1OnlyTok } });

        sessionStartDispatches = 0;
        stoppedSessionIds.length = 0;
        await assert.rejects(
          () => u1Conn._dispatchAuthenticated({
            method: "session.start",
            params: { brand: "u-1", if_busy: "takeover", force: true },
          }),
          err => err?.agentCode === "unauthorized_scope",
          "Reversed catalog order where u-2 (named 'u-1') precedes u-1 must fail closed before session.start dispatch",
        );
        await assert.rejects(
          () => u1Conn._dispatchAuthenticated({
            method: "session.start",
            params: { brand: "Acme", if_busy: "takeover", force: true },
          }),
          err => err?.agentCode === "unauthorized_scope",
          "Selector 'Acme' whose canonical UUID 'u-1' resolves to unauthorized u-2 in catalog order must also fail closed",
        );
        assert.equal(sessionStartDispatches, 0, "BrandAgentManager.dispatch('session.start') must never be invoked");
        assert.equal(stoppedSessionIds.length, 0, "Zero incumbent sessions may be stopped");
        assert.ok(
          activeSessionService.registry.getSession(u2Incumbent.session_id),
          "u-2 incumbent session must remain registered and undisturbed",
        );
        assert.equal(u2IncumbentRec.status, "active");

        await activeSessionService.stopSession(u2Incumbent.session_id, { keep_tabs: "none" });
        u1Conn.close();
        fs.unlinkSync(u1OnlyPath);

        // --- P1 #2: Per-client token mutation lock serializes concurrent rollback & valid write ---
        const writerATok = "a".repeat(64);
        const writerAPath = path.join(tokensDir, "writer-a-admin.json");
        fs.writeFileSync(
          writerAPath,
          JSON.stringify({
            client: "writer-a-admin",
            token: writerATok,
            brands: ["*"],
            scopes: ["management"],
          }),
          { mode: 0o600 },
        );
        await BrandAgentServer.reloadClientAcls();

        const { conn: writerAConn } = spawnConn();
        await writerAConn._dispatchAuthenticated({ method: "auth", params: { token: writerATok } });
        const { conn: writerBConn } = spawnConn();
        await writerBConn._dispatchAuthenticated({
          method: "auth",
          params: { token: BrandAgentServer.managementToken },
        });

        const workerTokenPath = path.join(tokensDir, "worker.json");
        const origMove = globalThis.IOUtils.move;
        const origRemove = globalThis.IOUtils.remove;
        const origWriteUTF8 = globalThis.IOUtils.writeUTF8;
        const origSetPermissions = globalThis.IOUtils.setPermissions;

        const timeline = [];
        let writerASecret = null;
        let moveCount = 0;
        let pausedWriterARollback = false;
        let resumeWriterARollback;
        const writerARollbackGate = new Promise(resolve => {
          resumeWriterARollback = resolve;
        });
        let notifyWriterARollbackPaused;
        const writerARollbackPaused = new Promise(resolve => {
          notifyWriterARollbackPaused = resolve;
        });

        globalThis.IOUtils.writeUTF8 = async (p, text) => {
          if (path.basename(p).startsWith(".worker.json.")) {
            const parsed = JSON.parse(text);
            if (parsed.brands.includes("u-acme")) {
              timeline.push("writerB:write");
            } else {
              timeline.push("writerA:write");
            }
          }
          return origWriteUTF8(p, text);
        };
        globalThis.IOUtils.move = async (src, dest) => {
          const out = await origMove(src, dest);
          if (path.basename(dest) === "worker.json") {
            moveCount += 1;
            if (moveCount === 1) {
              writerASecret = JSON.parse(fs.readFileSync(dest, "utf8")).token;
              timeline.push("writerA:move");
              // Narrow writer A immediately after move so post-publish auth fails and enters rollback.
              fs.writeFileSync(
                writerAPath,
                JSON.stringify({
                  client: "writer-a-admin",
                  token: writerATok,
                  brands: ["u-acme"],
                  scopes: ["management"],
                }),
                { mode: 0o600 },
              );
            } else {
              timeline.push("writerB:move");
            }
          }
          return out;
        };
        globalThis.IOUtils.remove = async (p, opts) => {
          if (!pausedWriterARollback && path.basename(p) === "worker.json") {
            pausedWriterARollback = true;
            timeline.push("writerA:rollback-remove-enter");
            notifyWriterARollbackPaused();
            await writerARollbackGate;
            const out = await origRemove(p, opts);
            timeline.push("writerA:rollback-remove-done");
            return out;
          }
          return origRemove(p, opts);
        };

        try {
          const pendingA = writerAConn._dispatchAuthenticated({
            method: "brand.update",
            params: {
              brand: "u-acme",
              __test_token_create: {
                client: "worker",
                brands: ["*"],
                scopes: ["session"],
              },
            },
          });
          await writerARollbackPaused;

          // While writer A is paused inside post-publish rollback, start authorized writer B for 'worker'.
          const pendingB = writerBConn._dispatchAuthenticated({
            method: "brand.update",
            params: {
              brand: "u-acme",
              __test_token_create: {
                client: "worker",
                brands: ["u-acme"],
                scopes: ["session"],
              },
            },
          });
          await new Promise(resolve => setTimeout(resolve, 15));
          assert.equal(
            timeline.includes("writerB:write"),
            false,
            "Writer B must block on the per-client lock until writer A completes rollback",
          );

          resumeWriterARollback();
          await assert.rejects(
            () => pendingA,
            err => err?.agentCode === "unauthorized_scope",
            "Writer A must fail closed with unauthorized_scope",
          );
          const resultB = await pendingB;
          assert.equal(resultB.ok, true);
          assert.equal(resultB.client, "worker");
          assert.deepEqual(resultB.brands, ["u-acme"]);
          assert.ok(resultB.token && resultB.token !== writerASecret);

          assert.ok(
            timeline.indexOf("writerA:rollback-remove-done") < timeline.indexOf("writerB:write"),
            `Writer B must start strictly after writer A finishes rollback (timeline: ${timeline.join(" -> ")})`,
          );
          assert.equal(fs.existsSync(workerTokenPath), true, "Writer B's valid worker.json must exist on disk");
          assert.equal(
            JSON.parse(fs.readFileSync(workerTokenPath, "utf8")).token,
            resultB.token,
            "Writer A must NEVER delete or overwrite writer B's credential",
          );
          assert.equal(
            BrandAgentServer.matchClientAclTokenSync(writerASecret),
            null,
            "Writer A's rolled-back secret must NOT be active in memory",
          );
          const activeWorkerAcl = BrandAgentServer.matchClientAclTokenSync(resultB.token);
          assert.ok(activeWorkerAcl, "Writer B's valid credential must be active in memory");
          assert.deepEqual([...activeWorkerAcl.brands], ["u-acme"]);
        } finally {
          globalThis.IOUtils.move = origMove;
          globalThis.IOUtils.remove = origRemove;
          globalThis.IOUtils.writeUTF8 = origWriteUTF8;
          globalThis.IOUtils.setPermissions = origSetPermissions;
        }
        writerAConn.close();
        if (fs.existsSync(workerTokenPath)) {
          fs.unlinkSync(workerTokenPath);
        }

        // --- P1 #3: Unconditional post-publish rollback on ANY error (including EIO in setPermissions) ---
        fs.writeFileSync(
          writerAPath,
          JSON.stringify({
            client: "writer-a-admin",
            token: writerATok,
            brands: ["*"],
            scopes: ["management"],
          }),
          { mode: 0o600 },
        );
        await BrandAgentServer.reloadClientAcls();

        const { conn: eioConn } = spawnConn();
        await eioConn._dispatchAuthenticated({ method: "auth", params: { token: writerATok } });

        const eioTokenPath = path.join(tokensDir, "eio-wildcard.json");
        let eioPublishedSecret = null;

        globalThis.IOUtils.move = async (src, dest) => {
          const out = await origMove(src, dest);
          if (path.basename(dest) === "eio-wildcard.json") {
            eioPublishedSecret = JSON.parse(fs.readFileSync(dest, "utf8")).token;
            // Narrow caller immediately after move AND inject EIO into post-publish setPermissions.
            fs.writeFileSync(
              writerAPath,
              JSON.stringify({
                client: "writer-a-admin",
                token: writerATok,
                brands: ["u-acme"],
                scopes: ["management"],
              }),
              { mode: 0o600 },
            );
            await BrandAgentServer.reloadClientAcls();
          }
          return out;
        };
        globalThis.IOUtils.setPermissions = async (p, mode) => {
          if (path.basename(p) === "eio-wildcard.json") {
            throw new Error("EIO: simulated post-publish setPermissions failure");
          }
          return origSetPermissions(p, mode);
        };

        try {
          await assert.rejects(
            () => eioConn._dispatchAuthenticated({
              method: "brand.update",
              params: {
                brand: "u-acme",
                __test_token_create: {
                  client: "eio-wildcard",
                  brands: ["*"],
                  scopes: ["session"],
                },
              },
            }),
            /EIO: simulated post-publish setPermissions failure/u,
            "createClientToken must propagate the post-publish EIO error",
          );
          assert.ok(eioPublishedSecret && eioPublishedSecret.length >= 64);
          assert.equal(
            fs.existsSync(eioTokenPath),
            false,
            "Post-publish EIO must still roll back the wildcard token file from disk",
          );
          assert.equal(
            BrandAgentServer.matchClientAclTokenSync(eioPublishedSecret),
            null,
            "reloadClientAcls() in finally must NOT retain the rolled-back wildcard credential",
          );
        } finally {
          globalThis.IOUtils.move = origMove;
          globalThis.IOUtils.setPermissions = origSetPermissions;
        }
        eioConn.close();
        fs.unlinkSync(writerAPath);

        // --- P1 #4: Audit attribution with canonical string result.brand UUID + 4-pass precedence ---
        // Catalog has u-aw-1 ('Acme Work') BEFORE u-aw-2 ('acme-work').
        writerBConn._recordAudit(
          { method: "brand.cookies.export", params: { brand: "acme-work" } },
          { outcome: "ok", ms: 4, result: { ok: true, brand: "u-aw-2", cookies: [] } },
        );
        writerBConn._recordAudit(
          { method: "brand.cookies.export", params: { brand: "acme-work" } },
          { outcome: "ok", ms: 5, result: { ok: true, cookies: [] } },
        );
        writerBConn._recordAudit(
          { method: "brand.cookies.export", params: { brand: "Acme Work" } },
          { outcome: "ok", ms: 3, result: { ok: true, brand: "u-aw-1", cookies: [] } },
        );

        const aw1AuditTok = "8".repeat(64);
        const aw2AuditTok = "9".repeat(64);
        const aw1AuditPath = path.join(tokensDir, "audit-aw1.json");
        const aw2AuditPath = path.join(tokensDir, "audit-aw2.json");
        fs.writeFileSync(
          aw1AuditPath,
          JSON.stringify({ client: "audit-aw1", token: aw1AuditTok, brands: ["u-aw-1"], scopes: ["management"] }),
          { mode: 0o600 },
        );
        fs.writeFileSync(
          aw2AuditPath,
          JSON.stringify({ client: "audit-aw2", token: aw2AuditTok, brands: ["u-aw-2"], scopes: ["management"] }),
          { mode: 0o600 },
        );
        await BrandAgentServer.reloadClientAcls();

        const { conn: aw1Conn } = spawnConn();
        await aw1Conn._dispatchAuthenticated({ method: "auth", params: { token: aw1AuditTok } });
        const { conn: aw2Conn } = spawnConn();
        await aw2Conn._dispatchAuthenticated({ method: "auth", params: { token: aw2AuditTok } });

        const aw1Entries = await aw1Conn._dispatchAuthenticated({
          method: "audit.query",
          params: { method: "brand.cookies.export", limit: 50 },
        });
        assert.equal(
          aw1Entries.entries.length,
          1,
          "u-aw-1 ACL must see ONLY u-aw-1's cookie export record",
        );
        assert.equal(aw1Entries.entries[0].brand_uuid, "u-aw-1");
        assert.equal(
          aw1Entries.entries.some(e => e.brand_uuid === "u-aw-2"),
          false,
          "u-aw-1 ACL must NEVER see u-aw-2's cookie export records",
        );

        const aw1ExplicitAw2 = await aw1Conn._dispatchAuthenticated({
          method: "audit.query",
          params: { brand: "acme-work", method: "brand.cookies.export", limit: 50 },
        });
        assert.equal(
          aw1ExplicitAw2.entries.length,
          0,
          "Explicit brand='acme-work' query must resolve to u-aw-2 via 4-pass precedence and return ZERO entries for u-aw-1 ACL",
        );

        const aw2Entries = await aw2Conn._dispatchAuthenticated({
          method: "audit.query",
          params: { method: "brand.cookies.export", limit: 50 },
        });
        assert.equal(
          aw2Entries.entries.length,
          2,
          "Both result.brand='u-aw-2' and 4-pass fallback selector 'acme-work' records must be attributed to u-aw-2",
        );
        for (const entry of aw2Entries.entries) {
          assert.equal(entry.brand_uuid, "u-aw-2");
        }
        aw1Conn.close();
        aw2Conn.close();
        fs.unlinkSync(aw1AuditPath);
        fs.unlinkSync(aw2AuditPath);

        // --- P1 #5: Live management-enabled check in mutation & import callbacks ---
        const mgmtDisabledPath = path.join(tokensDir, "mgmt-disabled-midflight.json");
        let mgmtPublishedSecret = null;
        let resumeAfterMgmtMove;
        const afterMgmtMoveGate = new Promise(resolve => {
          resumeAfterMgmtMove = resolve;
        });
        let notifyAfterMgmtMovePaused;
        const afterMgmtMovePaused = new Promise(resolve => {
          notifyAfterMgmtMovePaused = resolve;
        });

        globalThis.IOUtils.move = async (src, dest) => {
          const out = await origMove(src, dest);
          if (path.basename(dest) === "mgmt-disabled-midflight.json") {
            mgmtPublishedSecret = JSON.parse(fs.readFileSync(dest, "utf8")).token;
            notifyAfterMgmtMovePaused();
            await afterMgmtMoveGate;
          }
          return out;
        };

        try {
          const pendingMgmtCreate = writerBConn._dispatchAuthenticated({
            method: "brand.update",
            params: {
              brand: "u-acme",
              __test_token_create: {
                client: "mgmt-disabled-midflight",
                brands: ["*"],
                scopes: ["session"],
              },
            },
          });
          await afterMgmtMovePaused;
          assert.equal(fs.existsSync(mgmtDisabledPath), true, "Token file should exist immediately after IOUtils.move");
          assert.ok(mgmtPublishedSecret && mgmtPublishedSecret.length >= 64);

          // Disable management mode mid-flight and sync management token (clears managementToken).
          envMap.delete("STRATACAT_AGENT_MANAGEMENT");
          await BrandAgentServer._syncManagementToken();
          assert.equal(BrandAgentServer._managementEnabled(), false);
          assert.equal(BrandAgentServer.managementToken, "");

          resumeAfterMgmtMove();
          let returnedMgmtResult = null;
          await assert.rejects(
            async () => {
              returnedMgmtResult = await pendingMgmtCreate;
            },
            err => err?.agentCode === "unauthorized_scope",
            "Disabling management mode mid-flight must fail createClientToken with unauthorized_scope",
          );
          assert.equal(returnedMgmtResult, null, "Minted secret must NEVER be returned after management mode is disabled");
          assert.equal(
            fs.existsSync(mgmtDisabledPath),
            false,
            "Published token file must be rolled back when management mode is disabled mid-flight",
          );
          assert.equal(
            BrandAgentServer.matchClientAclTokenSync(mgmtPublishedSecret),
            null,
            "Rolled-back secret must NOT remain active in memory",
          );

          // Verify BrandChromeImporter also fails closed with unauthorized_scope when management is disabled.
          await assert.rejects(
            () => BrandChromeImporter.importChromeProfile(
              {
                source_path: chromeRoot,
                brand_name: "Acme Main",
                import_bookmarks: false,
                import_history: false,
                import_logins: false,
              },
              {
                meta: {
                  authScope: "management",
                  isManagementActive: () => false,
                  isAuthActive: () => false,
                },
                ioUtils: fsRuntime.IOUtils,
                pathUtils: fsRuntime.PathUtils,
                services: Services,
                brandCatalog: mockCatalog,
                brandRouter: { isContextBlocked: () => false },
                admin: BrandAgentAdmin,
                cookiePersistence: { async flush() {} },
                tokenResolver: () => ({ hasPassword: false, isLoggedIn: true }),
              },
            ),
            err => err?.agentCode === "unauthorized_scope",
            "BrandChromeImporter must fail closed with unauthorized_scope when management mode is disabled",
          );
        } finally {
          globalThis.IOUtils.move = origMove;
          envMap.set("STRATACAT_AGENT_MANAGEMENT", "1");
          BrandAgentServer.managementToken = "m".repeat(64);
        }

        writerBConn.close();
        await activeSessionService.shutdown();
        await BrandAgentAudit.shutdown();
        BrandAgentServer._listening = null;
      },
    );
  } finally {
    loader.dispose();
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});
