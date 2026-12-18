// Headless brand management CRUD, templates, cookie/storage export & import,
// and catalog backup/restore for Stratacat Agent v1.2 (Tier-3 management scope;
// #11, #14, #36, #49).

import { BrandCatalog } from "resource:///modules/brandbrowser/BrandCatalog.sys.mjs";
import { validatePolicyOriginFields } from "resource:///modules/brandbrowser/core/BrandAgentProtocol.mjs";
import { BrandRouter } from "resource:///modules/brandbrowser/BrandRouter.sys.mjs";
import {
  assertNotSymlink,
  ensurePrivateDir0700,
  readSafeFileText,
  writePrivateFileAtomic,
} from "resource:///modules/brandbrowser/agent/BrandAgentStorageIO.sys.mjs";
import {
  readCookiesForContext,
  writeCookiesForContext,
} from "resource:///modules/brandbrowser/agent/BrandAgentCookiePersistence.sys.mjs";
import {
  VALID_CLIENT_SCOPES,
  parseClientAclDocument,
} from "resource:///modules/brandbrowser/core/BrandAgentAuthLogic.mjs";
import {
  checkVpnProvenanceForImport,
  compileBrandNetworkSpec,
  decodeStructuredValue,
  domainMatchesGlobs,
  encodeStructuredValue,
  formatNetscapeCookies,
  mergeBrandTemplate,
  normalizedBrandSlug,
  normalizeStorageKinds,
  parseChromeJsonCookies,
  parseNetscapeCookies,
  sameSiteLabel,
  sanitizeOriginForQuotaDir,
  selectBackupsToPrune,
  validateTemplateName,
} from "resource:///modules/brandbrowser/core/BrandAgentAdminLogic.mjs";

const lazy = {};
if (typeof ChromeUtils !== "undefined" && typeof ChromeUtils.defineESModuleGetters === "function") {
  ChromeUtils.defineESModuleGetters(lazy, {
    Sqlite: "resource://gre/modules/Sqlite.sys.mjs",
    BrandChromeImporter: "resource:///modules/brandbrowser/BrandChromeImporter.sys.mjs",
    BrandAgentServer: "resource:///modules/brandbrowser/BrandAgentServer.sys.mjs",
  });
}

const MAX_IMPORT_BYTES = 50 * 1024 * 1024; // 50 MiB safety cap
const SQLITE_HEADER_MAGIC = "SQLite format 3\0";
const CLIENT_TOKENS_DIRNAME = "agent.tokens";
const CLIENT_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/u;
const STORAGE_DIR_BUCKETS = Object.freeze(["default", "permanent", "temporary"]);
const STORAGE_DIR_TO_TYPE = Object.freeze({
  default: "default",
  permanent: "persistent",
  temporary: "temporary",
});
const textEncoder = new TextEncoder();

let _cachedIndexedDB = null;
const clientTokenLocks = new Map();

async function withClientTokenLock(clientKey, fn) {
  const key = String(clientKey ?? "").trim().toLowerCase();
  const prev = clientTokenLocks.get(key) ?? Promise.resolve();
  let release;
  const gate = new Promise(resolve => {
    release = resolve;
  });
  const tail = prev.catch(() => {}).then(() => gate);
  clientTokenLocks.set(key, tail);
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (clientTokenLocks.get(key) === tail) {
      clientTokenLocks.delete(key);
    }
  }
}

function adminError(code, message, details = {}) {
  const err = new Error(message);
  err.agentCode = code;
  Object.assign(err, details);
  return err;
}

function randomSuffix() {
  try {
    return Services.uuid.generateUUID().toString().replace(/[{}-]/gu, "").slice(0, 12);
  } catch {
    return String(Date.now()) + Math.random().toString(16).slice(2, 10);
  }
}

function resolveUserHomeDir() {
  try {
    const env = Cc["@mozilla.org/process/environment;1"].getService(Ci.nsIEnvironment);
    const home = env.get("HOME");
    if (home) {
      return home;
    }
  } catch {}
  try {
    return Services.dirsvc.get("Home", Ci.nsIFile).path;
  } catch {}
  return "";
}

function resolveTemplateDirectory() {
  try {
    const env = Cc["@mozilla.org/process/environment;1"].getService(Ci.nsIEnvironment);
    const xdg = env.get("XDG_CONFIG_HOME");
    if (xdg && xdg.startsWith("/")) {
      return PathUtils.join(xdg, "stratacat", "brand-templates");
    }
  } catch {}
  const home = resolveUserHomeDir();
  if (!home) {
    return "";
  }
  return PathUtils.join(home, ".config", "stratacat", "brand-templates");
}

function isStandaloneWildcardAcl(acl) {
  return Boolean(
    acl &&
    Array.isArray(acl.brands) &&
    acl.brands.length === 1 &&
    acl.brands[0] === "*",
  );
}

function isBrandAllowedByAclWithCatalog(acl, targetBrand, allBrands = []) {
  if (!acl) {
    return true;
  }
  if (isStandaloneWildcardAcl(acl)) {
    return true;
  }
  if (!targetBrand || typeof targetBrand !== "object") {
    return false;
  }
  const rawBrands = Array.isArray(acl.brands) ? acl.brands : [];
  const catalogList = Array.isArray(allBrands) ? allBrands : [];
  const targetUuid = String(targetBrand.uuid ?? "").trim().toLowerCase();
  const targetName = String(targetBrand.name ?? "").trim().toLowerCase();
  const targetSlug = String(targetBrand.slug ?? "").trim().toLowerCase();
  const targetDerivedSlug = targetName ? normalizedBrandSlug(targetBrand.name) : "";

  for (const rawAllowed of rawBrands) {
    const allowed = String(rawAllowed ?? "").trim();
    if (!allowed || allowed === "*") {
      continue;
    }
    const allowedLower = allowed.toLowerCase();
    const hasExactUuidOwner = catalogList.some(
      b => String(b?.uuid ?? "").trim().toLowerCase() === allowedLower,
    );
    if (hasExactUuidOwner) {
      if (targetUuid && targetUuid === allowedLower) {
        return true;
      }
      continue;
    }
    if (
      (targetUuid && targetUuid === allowedLower) ||
      (targetSlug && targetSlug === allowedLower) ||
      (targetName && targetName === allowedLower) ||
      (targetDerivedSlug && targetDerivedSlug === allowedLower)
    ) {
      return true;
    }
  }
  return false;
}

function resolveLiveManagementAcl(metaOrHooks, actionName) {
  const meta = metaOrHooks?.meta ?? metaOrHooks ?? null;
  const isManagementActiveFn =
    typeof metaOrHooks?.isManagementActive === "function"
      ? metaOrHooks.isManagementActive
      : typeof meta?.isManagementActive === "function"
        ? meta.isManagementActive
        : null;
  if (isManagementActiveFn && !isManagementActiveFn()) {
    throw adminError(
      "unauthorized_scope",
      `Management mode is disabled or no longer active before ${actionName}`,
      { rpcCode: -32001 },
    );
  }
  const isAuthActiveFn =
    typeof metaOrHooks?.isAuthActive === "function"
      ? metaOrHooks.isAuthActive
      : typeof meta?.isAuthActive === "function"
        ? meta.isAuthActive
        : null;
  if (isAuthActiveFn && !isAuthActiveFn()) {
    throw adminError(
      "invalid_token",
      `Client authentication token was revoked or closed before ${actionName}`,
      { rpcCode: -32001 },
    );
  }
  const getClientAclFn =
    typeof metaOrHooks?.getClientAcl === "function"
      ? metaOrHooks.getClientAcl
      : typeof meta?.getClientAcl === "function"
        ? meta.getClientAcl
        : null;
  const hadClientAcl = Boolean(
    meta?.authScope === "client_acl" ||
    meta?.clientAcl ||
    metaOrHooks?.clientAcl,
  );
  const acl = getClientAclFn
    ? getClientAclFn()
    : (metaOrHooks?.clientAcl ?? meta?.clientAcl ?? null);
  if (hadClientAcl && !acl) {
    throw adminError(
      "invalid_token",
      `Client ACL token was revoked or rotated before ${actionName}`,
      { rpcCode: -32001 },
    );
  }
  if (acl) {
    const scopes = Array.isArray(acl.scopes) ? acl.scopes : [];
    if (!scopes.includes("management")) {
      throw adminError(
        "unauthorized_scope",
        `Client ${acl.client ?? "token"} does not hold management scope for ${actionName}`,
        { rpcCode: -32001 },
      );
    }
  }
  return acl;
}

function assertGlobalManagementAcl(meta, actionName) {
  const acl = resolveLiveManagementAcl(meta, actionName);
  if (!acl) {
    return;
  }
  if (!isStandaloneWildcardAcl(acl)) {
    throw adminError(
      "unauthorized_scope",
      `Brand-scoped client ${acl.client ?? "token"} is not permitted to invoke global management action ${actionName}`,
      { rpcCode: -32001 },
    );
  }
}

function assertClientTokenMutationAuthorized(hooksOrMeta, targetBrands, actionName, catalogBrands = []) {
  const acl = resolveLiveManagementAcl(hooksOrMeta, actionName);
  if (!acl) {
    return;
  }
  if (!isStandaloneWildcardAcl(acl)) {
    throw adminError(
      "unauthorized_scope",
      `Brand-scoped client ${acl.client ?? "token"} is not permitted to invoke global management action ${actionName}`,
      { rpcCode: -32001 },
    );
  }
  for (const target of targetBrands ?? []) {
    const clean = String(target ?? "").trim();
    if (!clean) {
      continue;
    }
    if (clean === "*") {
      if (!isStandaloneWildcardAcl(acl)) {
        throw adminError(
          "unauthorized_scope",
          `Client ${acl.client ?? "token"} is not authorized for wildcard '*' in ${actionName}`,
          { rpcCode: -32001 },
        );
      }
      continue;
    }
    const cleanLower = clean.toLowerCase();
    const matchedBrand =
      catalogBrands.find(b => String(b?.uuid ?? "").trim().toLowerCase() === cleanLower) ??
      { uuid: clean, name: clean, slug: clean };
    if (!isBrandAllowedByAclWithCatalog(acl, matchedBrand, catalogBrands)) {
      throw adminError(
        "unauthorized_scope",
        `Client ${acl.client ?? "token"} is not authorized for brand ${clean} in ${actionName}`,
        { rpcCode: -32001 },
      );
    }
  }
}

function assertBrandManagementAcl(meta, brand, actionName, allBrands = null) {
  const acl = resolveLiveManagementAcl(meta, actionName);
  if (!acl) {
    return;
  }
  const catalogBrands = Array.isArray(allBrands)
    ? allBrands
    : (BrandCatalog?.getCachedBrands?.() ?? []);
  if (!isBrandAllowedByAclWithCatalog(acl, brand, catalogBrands)) {
    throw adminError(
      "unauthorized_scope",
      `Client ${acl.client ?? "token"} is not authorized to ${actionName} brand ${brand?.name ?? brand?.uuid ?? ""}`,
      { rpcCode: -32001 },
    );
  }
}

async function writePrivateText(targetPath, text, { maxBytes = null } = {}) {
  const bytes = textEncoder.encode(String(text ?? ""));
  if (maxBytes && bytes.byteLength > maxBytes) {
    throw adminError("too_large", `Export payload exceeds ${maxBytes} byte limit`);
  }
  await writePrivateFileAtomic(targetPath, bytes, { mode: 0o600, enforceParent0700: false });
  return bytes.byteLength;
}

function findBrandInList(brands, identifier) {
  const key = String(identifier ?? "").trim();
  if (!key) {
    return null;
  }
  const inputLower = key.toLowerCase();
  const byUuid = brands.find(b => String(b.uuid ?? "").trim().toLowerCase() === inputLower);
  if (byUuid) {
    return byUuid;
  }
  const byName = brands.find(b => String(b.name ?? "").trim().toLowerCase() === inputLower);
  if (byName) {
    return byName;
  }
  const byExplicitSlug = brands.find(b => {
    const slug = String(b.slug ?? "").trim().toLowerCase();
    return Boolean(slug && slug === inputLower);
  });
  if (byExplicitSlug) {
    return byExplicitSlug;
  }
  const byDerivedSlug = brands.find(b => {
    const derived = normalizedBrandSlug(b.name);
    return Boolean(derived && derived === inputLower);
  });
  return byDerivedSlug ?? null;
}

function isNotFoundError(err) {
  if (!err || typeof err !== "object") {
    return false;
  }
  if (err.name === "NotFoundError" || err.code === "ENOENT") {
    return true;
  }
  const nsNotFound =
    (typeof Cr !== "undefined" ? Cr?.NS_ERROR_FILE_NOT_FOUND : undefined) ??
    (typeof Components !== "undefined" ? Components?.results?.NS_ERROR_FILE_NOT_FOUND : undefined);
  return nsNotFound !== undefined && err.result === nsNotFound;
}

async function assertSafeClientTokensDir(tokensDir) {
  assertNotSymlink(tokensDir, "client tokens directory", { checkParents: true });
  let dirStat = null;
  try {
    dirStat = await IOUtils.stat(tokensDir);
  } catch (ex) {
    if (isNotFoundError(ex)) {
      return null;
    }
    throw ex;
  }
  if (dirStat && (dirStat.type === "symlink" || dirStat.isSymlink === true)) {
    throw adminError("symlink_rejected", `Refusing symlink client tokens directory: ${tokensDir}`);
  }
  if (dirStat && dirStat.type !== "directory") {
    throw adminError("invalid_params", `Client tokens path exists and is not a directory: ${tokensDir}`, {
      rpcCode: -32602,
    });
  }
  return dirStat;
}

async function assertSafeClientTokenFile(filePath) {
  assertNotSymlink(filePath, "client token file", { checkParents: false });
  try {
    const st = await IOUtils.stat(filePath);
    if (st && (st.type === "symlink" || st.isSymlink === true)) {
      throw adminError("symlink_rejected", `Refusing symlink client token file: ${filePath}`);
    }
    return st;
  } catch (ex) {
    if (ex?.agentCode === "symlink_rejected") {
      throw ex;
    }
    if (isNotFoundError(ex)) {
      return null;
    }
    throw ex;
  }
}

async function resolveBrandRefWithCatalog(identifier) {
  await BrandCatalog.init();
  const key = String(identifier ?? "").trim();
  if (!key) {
    throw adminError("brand_not_found", "Brand identifier is required");
  }
  const brands = (await BrandCatalog.listBrands()) ?? [];
  const matched = findBrandInList(brands, key);
  if (matched) {
    return { brand: matched, brands };
  }
  throw adminError("brand_not_found", `Unknown brand: ${key}`);
}

function summarizeBrand(brand) {
  const rawSlug = typeof brand.slug === "string" ? brand.slug.trim() : "";
  const explicitSlug = rawSlug && rawSlug.toLowerCase() !== String(brand.uuid ?? "").toLowerCase()
    ? rawSlug
    : "";
  const slug = explicitSlug || normalizedBrandSlug(brand.name) || brand.uuid;
  const maxSessions = brand.maxSessions ?? 4;
  const permissions = brand.agentPermissions && typeof brand.agentPermissions === "object"
    ? { ...brand.agentPermissions }
    : {};
  return {
    uuid: brand.uuid,
    name: brand.name,
    slug,
    color: brand.accent ?? brand.color ?? null,
    icon: brand.icon ?? null,
    user_context_id: brand.userContextId,
    archived: Boolean(brand.archived),
    route: brand.route ?? { type: "direct" },
    agent: {
      enabled: brand.agentAllowed === true,
      navigate_allow: Array.isArray(brand.allowedOrigins) ? [...brand.allowedOrigins] : [],
      frame_allow: Array.isArray(brand.frameOrigins) ? [...brand.frameOrigins] : [],
      allow_known_embeds: brand.allowKnownEmbeds !== false,
      allow_session_origins: brand.allowSessionOrigins === true,
      allow_eval: brand.allowEval === true,
      allow_sensitive_reads: brand.allowSensitiveReads === true,
      allow_profile_passwords: brand.allowProfilePasswords === true,
      input_profile: brand.inputProfile === "natural" ? "natural" : "instant",
      permissions,
      max_sessions: maxSessions,
      max_sessions_per_brand: maxSessions,
      default_ttl_s: brand.defaultTtlS ?? 600,
      persist_session_cookies: brand.persistSessionCookies === true,
    },
    locale: brand.localeDefaults ?? null,
  };
}

function brandProvenanceDescriptor(brand) {
  return {
    brandUuid: brand.uuid,
    routeType: String(brand.route?.type ?? "direct").toLowerCase(),
    vpnBoundSince: brand.vpnProvenance?.vpnBoundSince ?? null,
    hasVpnActivity: Boolean(
      brand.vpnProvenance?.vpnBoundSince ||
      brand.vpnProvenance?.hasVpnActivity,
    ),
    policyRevision: brand.vpnProvenance?.policyRevision ?? null,
  };
}

function exportableCookiesForBrand(brand, domains = null) {
  return readCookiesForContext(brand.userContextId)
    .filter(cookie => domainMatchesGlobs(cookie.host, domains))
    .map(cookie => ({
      host: cookie.host,
      path: cookie.path,
      name: cookie.name,
      value: cookie.value,
      isSecure: cookie.isSecure,
      isHttpOnly: cookie.isHttpOnly,
      isSession: cookie.isSession,
      expiry: cookie.isSession ? 0 : cookie.expiry,
      sameSite: sameSiteLabel(cookie.sameSite),
    }));
}

function normalizeHttpOrigin(rawOrigin) {
  try {
    const u = new URL(String(rawOrigin));
    if (!["http:", "https:"].includes(u.protocol)) {
      return null;
    }
    return u.origin;
  } catch {
    return null;
  }
}

function contentPrincipalForOrigin(origin, userContextId) {
  const uri = Services.io.newURI(origin);
  return Services.scriptSecurityManager.createContentPrincipal(uri, { userContextId });
}

function withParentLocalStorageAccess(fn) {
  // Firefox 153 LSNG's LocalStorageManager2::CreateStorage (LSObject::CreateForPrincipal)
  // leaves clientPrincipalInfo unset and fails when dom.storage.client_validation=true.
  // Toggle it only for the synchronous parent-process principal call and restore immediately.
  const prefs = Services?.prefs;
  const prefName = "dom.storage.client_validation";
  let toggled = false;
  let hadUserPref = false;
  let prevValue = true;
  if (
    prefs &&
    typeof prefs.getBoolPref === "function" &&
    typeof prefs.setBoolPref === "function" &&
    prefs.getBoolPref(prefName, false) === true
  ) {
    hadUserPref = typeof prefs.prefHasUserValue === "function" && prefs.prefHasUserValue(prefName);
    prevValue = true;
    prefs.setBoolPref(prefName, false);
    toggled = true;
  }
  try {
    return fn();
  } finally {
    if (toggled) {
      if (hadUserPref) {
        prefs.setBoolPref(prefName, prevValue);
      } else if (typeof prefs.clearUserPref === "function") {
        prefs.clearUserPref(prefName);
      } else {
        prefs.setBoolPref(prefName, prevValue);
      }
    }
  }
}

function getStorageForOrigin(origin, userContextId) {
  const principal = contentPrincipalForOrigin(origin, userContextId);
  return Services.domStorageManager.createStorage(null, principal, principal, "");
}

async function readLocalStorageForBrand(brand, origins = []) {
  const uci = Number(brand.userContextId);
  const out = {};
  const hasAsyncState = typeof Services?.domStorageManager?.getState === "function";
  for (const rawOrigin of origins ?? []) {
    const normalized = normalizeHttpOrigin(rawOrigin);
    if (!normalized) continue;
    const entries = {};
    if (hasAsyncState) {
      try {
        const principal = contentPrincipalForOrigin(normalized, uci);
        if (typeof Services.domStorageManager.preload === "function") {
          try {
            await Services.domStorageManager.preload(principal);
          } catch {}
        }
        const state = await Services.domStorageManager.getState(principal);
        if (state && typeof state === "object") {
          for (const [key, val] of Object.entries(state)) {
            entries[key] = String(val ?? "");
          }
        }
      } catch {}
      out[normalized] = entries;
      continue;
    }
    try {
      const storage = withParentLocalStorageAccess(() => getStorageForOrigin(normalized, uci));
      const len = Number(storage?.length) || 0;
      for (let i = 0; i < len; i++) {
        const key = storage.key(i);
        if (key != null) {
          entries[key] = storage.getItem(key) ?? "";
        }
      }
    } catch {}
    out[normalized] = entries;
  }
  return out;
}

export function writeLocalStorageToBrand(brand, storageByOrigin, { overwrite = false } = {}) {
  const uci = Number(brand.userContextId);
  let importedKeys = 0;
  let skippedKeys = 0;
  const originsWritten = [];
  withParentLocalStorageAccess(() => {
    for (const [rawOrigin, entries] of Object.entries(storageByOrigin ?? {})) {
      const normalized = normalizeHttpOrigin(rawOrigin);
      if (!normalized) continue;
      if (!entries || typeof entries !== "object" || Array.isArray(entries)) continue;
      const storage = getStorageForOrigin(normalized, uci);
      let wroteAny = false;
      for (const [k, v] of Object.entries(entries)) {
        if (!overwrite && storage.getItem(k) !== null) {
          skippedKeys++;
          continue;
        }
        storage.setItem(String(k), String(v ?? ""));
        importedKeys++;
        wroteAny = true;
      }
      if (wroteAny) {
        originsWritten.push(normalized);
      }
    }
  });
  return { imported_keys: importedKeys, skipped_keys: skippedKeys, origins: originsWritten };
}

function getIndexedDBFactory() {
  if (BrandAgentAdmin._indexedDBFactory !== undefined && BrandAgentAdmin._indexedDBFactory !== null) {
    return typeof BrandAgentAdmin._indexedDBFactory === "function"
      ? BrandAgentAdmin._indexedDBFactory()
      : BrandAgentAdmin._indexedDBFactory;
  }
  if (_cachedIndexedDB) {
    return _cachedIndexedDB;
  }
  if (
    typeof Cu !== "undefined" &&
    typeof Cu?.Sandbox === "function" &&
    typeof Services?.scriptSecurityManager?.getSystemPrincipal === "function"
  ) {
    const sandbox = Cu.Sandbox(
      Services.scriptSecurityManager.getSystemPrincipal(),
      { wantGlobalProperties: ["indexedDB"] },
    );
    if (sandbox?.indexedDB && typeof sandbox.indexedDB.openForPrincipal === "function") {
      _cachedIndexedDB = sandbox.indexedDB;
      return _cachedIndexedDB;
    }
  }
  return null;
}

function getSqliteModule() {
  return BrandAgentAdmin._sqlite ?? lazy.Sqlite ?? null;
}

function normalizeIdbStorageType(raw) {
  const s = String(raw ?? "default").trim().toLowerCase();
  if (s === "permanent" || s === "persistent") {
    return "persistent";
  }
  if (s === "temporary") {
    return "temporary";
  }
  return "default";
}

async function discoverIndexedDBDatabases(origin, userContextId, principal) {
  const profileDir = typeof PathUtils !== "undefined" ? PathUtils?.profileDir : "";
  if (!profileDir || typeof IOUtils?.getChildren !== "function") {
    return [];
  }
  const suffix = typeof principal?.originSuffix === "string"
    ? principal.originSuffix
    : (userContextId > 0 ? `^userContextId=${userContextId}` : "");
  const originDirLeaf = sanitizeOriginForQuotaDir(`${origin}${suffix}`);
  const sqlite = getSqliteModule();
  const seen = new Set();
  const databases = [];

  for (const bucketDir of STORAGE_DIR_BUCKETS) {
    const idbDir = PathUtils.join(profileDir, "storage", bucketDir, originDirLeaf, "idb");
    let children;
    try {
      children = await IOUtils.getChildren(idbDir);
    } catch {
      continue;
    }
    const sqliteFiles = (children ?? [])
      .filter(p => /\.sqlite$/iu.test(String(p)))
      .sort();
    if (!sqliteFiles.length) {
      continue;
    }
    if (!sqlite || typeof sqlite.openConnection !== "function") {
      throw adminError(
        "storage_unavailable",
        "Sqlite backend is unavailable for IndexedDB enumeration",
      );
    }
    const storageType = STORAGE_DIR_TO_TYPE[bucketDir] ?? "default";
    for (const sqlitePath of sqliteFiles) {
      assertNotSymlink(sqlitePath, "indexedDB database", { checkParents: false });
      let conn = null;
      try {
        conn = await sqlite.openConnection({ path: sqlitePath, readOnly: true });
        const rows = await conn.execute("SELECT name FROM database");
        for (const row of rows ?? []) {
          const dbName = typeof row?.getResultByName === "function"
            ? row.getResultByName("name")
            : row?.name;
          if (typeof dbName !== "string" || !dbName) {
            continue;
          }
          const dedupKey = `${storageType}\0${dbName}`;
          if (!seen.has(dedupKey)) {
            seen.add(dedupKey);
            databases.push({ name: dbName, storage: storageType });
          }
        }
      } catch (ex) {
        if (ex?.agentCode) {
          throw ex;
        }
        const msg = String(ex?.message ?? ex);
        if (/no such table/iu.test(msg)) {
          // Auxiliary non-IDB sqlite file without a `database` metadata table.
          continue;
        }
        throw adminError(
          "storage_unavailable",
          `Unable to read IndexedDB metadata from ${sqlitePath}: ${msg}`,
          { cause: ex },
        );
      } finally {
        if (conn) {
          try {
            await conn.close();
          } catch {}
        }
      }
    }
  }
  return databases;
}

function openIdbForPrincipal(
  idb,
  principal,
  dbName,
  versionOrOptions,
  { onUpgrade = null, abortOnUpgrade = false } = {},
) {
  return new Promise((resolve, reject) => {
    let req;
    let abortedUpgrade = false;
    let settled = false;
    try {
      req = versionOrOptions === undefined
        ? idb.openForPrincipal(principal, dbName)
        : idb.openForPrincipal(principal, dbName, versionOrOptions);
    } catch (ex) {
      settled = true;
      reject(ex);
      return;
    }
    req.onupgradeneeded = event => {
      if (settled || abortOnUpgrade) {
        abortedUpgrade = true;
        try {
          req.transaction?.abort();
        } catch {}
        return;
      }
      if (typeof onUpgrade === "function") {
        try {
          onUpgrade(req.result, req.transaction, event);
        } catch (ex) {
          settled = true;
          try {
            req.transaction?.abort();
          } catch {}
          reject(ex);
        }
      }
    };
    req.onblocked = () => {
      if (settled) {
        return;
      }
      settled = true;
      reject(
        adminError(
          "storage_unavailable",
          `IndexedDB database "${dbName}" is blocked by another open connection`,
        ),
      );
    };
    req.onerror = () => {
      if (settled) {
        return;
      }
      settled = true;
      if (abortedUpgrade) {
        resolve(null);
        return;
      }
      reject(req.error ?? new Error(`Failed to open IndexedDB database "${dbName}"`));
    };
    req.onsuccess = () => {
      if (settled) {
        try {
          req.result?.close?.();
        } catch {}
        return;
      }
      settled = true;
      resolve(req.result);
    };
  });
}

function readStoreRecords(store, budget) {
  return new Promise((resolve, reject) => {
    const records = [];
    let req;
    try {
      req = store.openCursor();
    } catch (ex) {
      reject(ex);
      return;
    }
    req.onerror = () => reject(req.error ?? new Error("IndexedDB cursor error"));
    req.onsuccess = () => {
      try {
        const cursor = req.result;
        if (!cursor) {
          resolve(records);
          return;
        }
        const entry = {
          key: encodeStructuredValue(cursor.primaryKey !== undefined ? cursor.primaryKey : cursor.key),
          value: encodeStructuredValue(cursor.value),
        };
        budget.bytes += textEncoder.encode(JSON.stringify(entry)).byteLength + 2;
        if (budget.bytes > budget.maxBytes) {
          reject(adminError("too_large", `IndexedDB export exceeds ${budget.maxBytes} byte limit`));
          return;
        }
        records.push(entry);
        cursor.continue();
      } catch (ex) {
        reject(ex);
      }
    };
  });
}

async function exportSingleIndexedDB(idb, principal, { name, storage = "default" }, budget) {
  const db = await openIdbForPrincipal(
    idb,
    principal,
    name,
    { storage },
    { abortOnUpgrade: true },
  );
  if (!db) {
    return null;
  }
  try {
    const storeNames = Array.from(db.objectStoreNames ?? []);
    const stores = [];
    for (const storeName of storeNames) {
      const tx = db.transaction([storeName], "readonly");
      const store = tx.objectStore(storeName);
      const indexNames = Array.from(store.indexNames ?? []);
      const indexes = indexNames.map(idxName => {
        const idx = store.index(idxName);
        return {
          name: idx.name,
          keyPath: Array.isArray(idx.keyPath) ? [...idx.keyPath] : (idx.keyPath ?? null),
          unique: Boolean(idx.unique),
          multiEntry: Boolean(idx.multiEntry),
        };
      });
      const records = await readStoreRecords(store, budget);
      stores.push({
        name: store.name,
        keyPath: Array.isArray(store.keyPath) ? [...store.keyPath] : (store.keyPath ?? null),
        autoIncrement: Boolean(store.autoIncrement),
        indexes,
        records,
      });
    }
    const dbSnapshot = {
      name: db.name ?? name,
      version: Number(db.version) || 1,
      storage,
      stores,
    };
    budget.bytes += textEncoder.encode(JSON.stringify({
      name: dbSnapshot.name,
      version: dbSnapshot.version,
      storage: dbSnapshot.storage,
      storeCount: stores.length,
    })).byteLength;
    if (budget.bytes > budget.maxBytes) {
      throw adminError("too_large", `IndexedDB export exceeds ${budget.maxBytes} byte limit`);
    }
    return dbSnapshot;
  } finally {
    try {
      db.close?.();
    } catch {}
  }
}

async function readIndexedDBForBrand(brand, origins = [], { maxBytes = MAX_IMPORT_BYTES } = {}) {
  const uci = Number(brand.userContextId);
  const out = {};
  const budget = { bytes: 0, maxBytes };
  for (const rawOrigin of origins ?? []) {
    const normalized = normalizeHttpOrigin(rawOrigin);
    if (!normalized) {
      continue;
    }
    const principal = contentPrincipalForOrigin(normalized, uci);
    const discovered = await discoverIndexedDBDatabases(normalized, uci, principal);
    if (!discovered.length) {
      out[normalized] = [];
      continue;
    }
    const idb = getIndexedDBFactory();
    if (!idb || typeof idb.openForPrincipal !== "function") {
      throw adminError("storage_unavailable", "IndexedDB backend is unavailable in this runtime");
    }
    const exportedDbs = [];
    for (const dbInfo of discovered) {
      const snapshot = await exportSingleIndexedDB(idb, principal, dbInfo, budget);
      if (snapshot) {
        exportedDbs.push(snapshot);
      }
    }
    out[normalized] = exportedDbs;
  }
  return out;
}

function extractSingleKeyPath(value, pathStr) {
  let cur = value;
  for (const seg of String(pathStr).split(".")) {
    if (cur == null || typeof cur !== "object") {
      return undefined;
    }
    cur = cur[seg];
  }
  return cur;
}

function extractKeyFromPath(value, keyPath) {
  if (keyPath == null) {
    return undefined;
  }
  if (Array.isArray(keyPath)) {
    const parts = keyPath.map(p => extractSingleKeyPath(value, p));
    return parts.some(p => p === undefined) ? undefined : parts;
  }
  return extractSingleKeyPath(value, keyPath);
}

function applyIndexedDBSchema(db, tx, stores) {
  const existingStoreNames = new Set(Array.from(db.objectStoreNames ?? []));
  for (const storeSpec of stores) {
    if (!storeSpec?.name) continue;
    let store;
    if (!existingStoreNames.has(storeSpec.name)) {
      const createOpts = {};
      if (storeSpec.keyPath !== undefined && storeSpec.keyPath !== null) {
        createOpts.keyPath = storeSpec.keyPath;
      }
      if (storeSpec.autoIncrement) {
        createOpts.autoIncrement = true;
      }
      store = db.createObjectStore(storeSpec.name, createOpts);
      existingStoreNames.add(storeSpec.name);
    } else {
      store = tx.objectStore(storeSpec.name);
    }
    const existingIndexes = new Set(Array.from(store.indexNames ?? []));
    for (const idxSpec of Array.isArray(storeSpec.indexes) ? storeSpec.indexes : []) {
      if (!idxSpec?.name || existingIndexes.has(idxSpec.name)) {
        continue;
      }
      store.createIndex(idxSpec.name, idxSpec.keyPath, {
        unique: Boolean(idxSpec.unique),
        multiEntry: Boolean(idxSpec.multiEntry),
      });
      existingIndexes.add(idxSpec.name);
    }
  }
}

function needsSchemaUpgrade(db, stores) {
  const existingStoreNames = new Set(Array.from(db.objectStoreNames ?? []));
  for (const storeSpec of stores) {
    if (!storeSpec?.name) continue;
    if (!existingStoreNames.has(storeSpec.name)) {
      return true;
    }
  }
  const requiredIndexStores = stores.filter(
    s => s?.name && existingStoreNames.has(s.name) && Array.isArray(s.indexes) && s.indexes.length > 0,
  );
  if (!requiredIndexStores.length) {
    return false;
  }
  try {
    const tx = db.transaction(requiredIndexStores.map(s => s.name), "readonly");
    for (const storeSpec of requiredIndexStores) {
      const store = tx.objectStore(storeSpec.name);
      const existingIndexes = new Set(Array.from(store.indexNames ?? []));
      for (const idxSpec of storeSpec.indexes) {
        if (idxSpec?.name && !existingIndexes.has(idxSpec.name)) {
          return true;
        }
      }
    }
  } catch {
    return false;
  }
  return false;
}

function writeStoreRecords(db, storeSpec, { overwrite = false } = {}) {
  const records = Array.isArray(storeSpec.records) ? storeSpec.records : [];
  if (!records.length) {
    return Promise.resolve({ imported: 0, skipped: 0 });
  }
  const decoded = records.map(rec => ({
    hasKey: rec != null && Object.hasOwn(rec, "key"),
    key: rec != null && Object.hasOwn(rec, "key") ? decodeStructuredValue(rec.key) : undefined,
    value: decodeStructuredValue(rec?.value),
  }));
  return new Promise((resolve, reject) => {
    let imported = 0;
    let skipped = 0;
    const tx = db.transaction([storeSpec.name], "readwrite");
    const store = tx.objectStore(storeSpec.name);
    const hasKeyPath = store.keyPath !== null && store.keyPath !== undefined;

    tx.oncomplete = () => resolve({ imported, skipped });
    tx.onerror = () => reject(tx.error ?? new Error(`IndexedDB write failed for store "${storeSpec.name}"`));
    tx.onabort = () => reject(tx.error ?? new Error(`IndexedDB transaction aborted for store "${storeSpec.name}"`));

    const abortAndReject = ex => {
      try {
        tx.abort();
      } catch {}
      reject(ex);
    };

    try {
      for (const item of decoded) {
        if (overwrite) {
          const putReq = hasKeyPath
            ? store.put(item.value)
            : (item.hasKey && item.key !== undefined ? store.put(item.value, item.key) : store.put(item.value));
          putReq.onsuccess = () => {
            imported += 1;
          };
        } else {
          const lookupKey = item.hasKey && item.key !== undefined
            ? item.key
            : (hasKeyPath ? extractKeyFromPath(item.value, store.keyPath) : undefined);
          const doAdd = () => {
            const addReq = hasKeyPath
              ? store.add(item.value)
              : (item.hasKey && item.key !== undefined ? store.add(item.value, item.key) : store.add(item.value));
            addReq.onsuccess = () => {
              imported += 1;
            };
            addReq.onerror = event => {
              if (addReq.error?.name === "ConstraintError") {
                event?.preventDefault?.();
                event?.stopPropagation?.();
                skipped += 1;
              }
            };
          };
          if (lookupKey !== undefined && typeof store.getKey === "function") {
            const checkReq = store.getKey(lookupKey);
            checkReq.onsuccess = () => {
              if (checkReq.result !== undefined) {
                skipped += 1;
                return;
              }
              try {
                doAdd();
              } catch (ex) {
                abortAndReject(ex);
              }
            };
          } else {
            doAdd();
          }
        }
      }
    } catch (ex) {
      abortAndReject(ex);
    }
  });
}

async function importSingleIndexedDB(idb, principal, dbSpec, { overwrite = false } = {}) {
  const dbName = String(dbSpec.name ?? "").trim();
  const targetVersion = Number.isInteger(Number(dbSpec.version)) && Number(dbSpec.version) >= 1
    ? Number(dbSpec.version)
    : 1;
  const storage = normalizeIdbStorageType(dbSpec.storage);
  const stores = Array.isArray(dbSpec.stores) ? dbSpec.stores : [];
  const openArg = version => (storage === "default" ? version : { version, storage });

  let db = null;
  try {
    try {
      db = await openIdbForPrincipal(idb, principal, dbName, openArg(targetVersion), {
        onUpgrade: (upgradeDb, tx) => applyIndexedDBSchema(upgradeDb, tx, stores),
      });
    } catch (ex) {
      if (ex?.name === "VersionError") {
        db = await openIdbForPrincipal(
          idb,
          principal,
          dbName,
          storage === "default" ? undefined : { storage },
        );
      } else {
        throw ex;
      }
    }

    if (needsSchemaUpgrade(db, stores)) {
      const nextVersion = Math.max(Number(db.version) || 1, targetVersion) + 1;
      try {
        db.close?.();
      } catch {}
      db = null;
      db = await openIdbForPrincipal(idb, principal, dbName, openArg(nextVersion), {
        onUpgrade: (upgradeDb, tx) => applyIndexedDBSchema(upgradeDb, tx, stores),
      });
    }

    let imported = 0;
    let skipped = 0;
    for (const storeSpec of stores) {
      if (!storeSpec?.name) continue;
      const res = await writeStoreRecords(db, storeSpec, { overwrite });
      imported += res.imported;
      skipped += res.skipped;
    }
    return { imported, skipped };
  } finally {
    if (db) {
      try {
        db.close?.();
      } catch {}
    }
  }
}

export async function writeIndexedDBToBrand(brand, idbByOrigin, { overwrite = false } = {}) {
  const uci = Number(brand.userContextId);
  let importedDatabases = 0;
  let importedRecords = 0;
  let skippedRecords = 0;
  const originsWritten = [];

  for (const [rawOrigin, dbList] of Object.entries(idbByOrigin ?? {})) {
    const normalized = normalizeHttpOrigin(rawOrigin);
    if (!normalized || !Array.isArray(dbList) || !dbList.length) {
      continue;
    }
    const idb = getIndexedDBFactory();
    if (!idb || typeof idb.openForPrincipal !== "function") {
      throw adminError("storage_unavailable", "IndexedDB backend is unavailable in this runtime");
    }
    const principal = contentPrincipalForOrigin(normalized, uci);
    let wroteOrigin = false;
    for (const dbSpec of dbList) {
      if (!dbSpec || typeof dbSpec !== "object" || !String(dbSpec.name ?? "").trim()) {
        throw adminError(
          "invalid_params",
          "IndexedDB database specification requires a non-empty name",
          { rpcCode: -32602 },
        );
      }
      const res = await importSingleIndexedDB(idb, principal, dbSpec, { overwrite });
      importedDatabases += 1;
      importedRecords += res.imported;
      skippedRecords += res.skipped;
      wroteOrigin = true;
    }
    if (wroteOrigin) {
      originsWritten.push(normalized);
    }
  }
  return {
    imported_databases: importedDatabases,
    imported_records: importedRecords,
    skipped_records: skippedRecords,
    origins: originsWritten,
  };
}

function validateAgentPermissionsInput(raw) {
  if (raw === undefined) {
    return undefined;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw adminError(
      "invalid_params",
      "agent.permissions must be an object mapping permission names to 'allow' or 'deny'",
      { rpcCode: -32602 },
    );
  }
  const out = {};
  for (const [rawKey, rawVal] of Object.entries(raw)) {
    if (rawKey === "__proto__" || rawKey === "constructor" || rawKey === "prototype") {
      continue;
    }
    const k = String(rawKey ?? "").trim().toLowerCase();
    const v = String(rawVal ?? "").trim().toLowerCase();
    if (!k || k.length > 64 || (v !== "allow" && v !== "deny")) {
      throw adminError(
        "invalid_params",
        `Invalid agent.permissions entry "${rawKey}": expected 'allow' or 'deny'`,
        { rpcCode: -32602 },
      );
    }
    out[k] = v;
  }
  return out;
}

function validateAgentOrigins(agent) {
  const result = validatePolicyOriginFields(agent ?? {});
  if (!result.ok) {
    const { message, field, invalid } = result;
    throw adminError("invalid_params", message, { rpcCode: -32602, agentData: { field, invalid } });
  }
  return result.fields;
}

async function applyBrandExtras(brandUuid, spec, { notifyLiveSessions = null } = {}) {
  const rawPermissions = spec.agent?.permissions ?? spec.agent?.agentPermissions ?? spec.privacy?.permissions;
  const validatedPermissions = validateAgentPermissionsInput(rawPermissions);

  if (spec.agent && typeof spec.agent === "object") {
    const a = spec.agent;
    const origins = validateAgentOrigins(a);
    const maxSessions = a.max_sessions_per_brand ?? a.max_sessions ?? a.maxSessions;
    const allowSensitiveReads = a.allow_sensitive_reads ?? a.allowSensitiveReads;
    const allowProfilePasswords = a.allow_profile_passwords ?? a.allowProfilePasswords;
    const inputProfile = a.input_profile ?? a.inputProfile;
    await BrandCatalog.setBrandAgentPolicy(brandUuid, {
      agentAllowed: a.enabled ?? a.agentAllowed,
      navigate_allow: origins.navigate_allow ?? origins.allowedOrigins,
      frame_allow: origins.frame_allow ?? origins.frameOrigins,
      allow_known_embeds: a.allow_known_embeds ?? a.allowKnownEmbeds,
      allow_session_origins: a.allow_session_origins ?? a.allowSessionOrigins,
      allow_eval: a.allow_eval ?? a.allowEval,
      ...(allowSensitiveReads !== undefined
        ? {
            allow_sensitive_reads: Boolean(allowSensitiveReads),
            allowSensitiveReads: Boolean(allowSensitiveReads),
          }
        : {}),
      ...(allowProfilePasswords !== undefined
        ? {
            allow_profile_passwords: Boolean(allowProfilePasswords),
            allowProfilePasswords: Boolean(allowProfilePasswords),
          }
        : {}),
      ...(inputProfile !== undefined
        ? {
            input_profile: String(inputProfile),
            inputProfile: String(inputProfile),
          }
        : {}),
      ...(validatedPermissions !== undefined
        ? {
            permissions: validatedPermissions,
            agentPermissions: validatedPermissions,
          }
        : {}),
      ...(maxSessions !== undefined
        ? {
            max_sessions: maxSessions,
            max_sessions_per_brand: maxSessions,
            maxSessions,
          }
        : {}),
      default_ttl_s: a.default_ttl_s ?? a.defaultTtlS,
      persist_session_cookies:
        a.persist_session_cookies ?? a.persistSessionCookies ?? spec.privacy?.persist_session_cookies,
      locale: spec.locale,
    });
    if (typeof notifyLiveSessions === "function") {
      notifyLiveSessions(brandUuid);
    }
  } else if (
    spec.locale ||
    spec.privacy?.persist_session_cookies !== undefined ||
    validatedPermissions !== undefined
  ) {
    await BrandCatalog.setBrandAgentPolicy(brandUuid, {
      ...(spec.privacy?.persist_session_cookies !== undefined
        ? { persist_session_cookies: Boolean(spec.privacy.persist_session_cookies) }
        : {}),
      ...(validatedPermissions !== undefined
        ? {
            permissions: validatedPermissions,
            agentPermissions: validatedPermissions,
          }
        : {}),
      ...(spec.locale ? { locale: spec.locale } : {}),
    });
    if (validatedPermissions !== undefined && typeof notifyLiveSessions === "function") {
      notifyLiveSessions(brandUuid);
    }
  }

  const privacyPatch = {};
  if (spec.privacy && typeof spec.privacy === "object") {
    const p = spec.privacy;
    for (const key of [
      "resistFingerprinting", "letterboxing", "spoofTimezoneUtc", "allowDynamicTheme",
      "strictFirstPartyIsolation", "mockBeaconApi", "geoEnabled", "geoUseNetwork",
      "geoSpoofEnabled", "geoSpoofLatitude", "geoSpoofLongitude", "geoSpoofAccuracy",
      "screenWakeLock", "videoWakeLock",
    ]) {
      if (p[key] !== undefined) {
        privacyPatch[key] = p[key];
      }
    }
    if (p.firstPartyIsolation !== undefined && privacyPatch.strictFirstPartyIsolation === undefined) {
      privacyPatch.strictFirstPartyIsolation = p.firstPartyIsolation;
    }
    if (p.mockBeacon !== undefined && privacyPatch.mockBeaconApi === undefined) {
      privacyPatch.mockBeaconApi = p.mockBeacon;
    }
  }
  if (spec.locale?.geo && typeof spec.locale.geo === "object") {
    const lat = Number(spec.locale.geo.lat ?? spec.locale.geo.latitude);
    const lon = Number(spec.locale.geo.lon ?? spec.locale.geo.longitude);
    const acc = spec.locale.geo.accuracy != null ? Number(spec.locale.geo.accuracy) : 25;
    if (Number.isFinite(lat) && Number.isFinite(lon)) {
      privacyPatch.geoSpoofEnabled = true;
      privacyPatch.geoSpoofLatitude = lat;
      privacyPatch.geoSpoofLongitude = lon;
      privacyPatch.geoSpoofAccuracy = acc;
    }
  }
  if (Object.keys(privacyPatch).length > 0 && typeof BrandCatalog.setBrandPrivacy === "function") {
    await BrandCatalog.setBrandPrivacy(brandUuid, privacyPatch);
  }
  if (typeof BrandCatalog.checkpointCatalog === "function") {
    await BrandCatalog.checkpointCatalog();
  }
}

export const BrandAgentAdmin = {
  _indexedDBFactory: null,
  _sqlite: null,
  _chromeImporter: null,
  _server: null,
  _maxExportBytes: MAX_IMPORT_BYTES,

  async loadBrandTemplate(templateName) {
    const clean = validateTemplateName(templateName);
    if (!clean) {
      throw adminError("template_not_found", `Invalid template name: ${String(templateName ?? "")}`);
    }
    const dir = resolveTemplateDirectory();
    if (!dir) {
      throw adminError("template_not_found", "Brand template directory is unavailable");
    }
    const filePath = PathUtils.join(dir, `${clean}.json`);
    let raw;
    try {
      raw = await readSafeFileText(filePath, { maxBytes: 1024 * 1024 });
    } catch (ex) {
      if (ex?.agentCode === "symlink_rejected") {
        throw ex;
      }
      if (ex?.agentCode === "not_found") {
        throw adminError("template_not_found", `Brand template not found: ${clean}`);
      }
      throw adminError("template_not_found", `Invalid brand template file: ${clean}`);
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (ex) {
      throw adminError("invalid_params", `Malformed brand template JSON (${clean}): ${ex.message}`, { rpcCode: -32602 });
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw adminError("invalid_params", `Brand template ${clean} must be a JSON object`, { rpcCode: -32602 });
    }
    return parsed;
  },

  async createBrand(params, hooks = {}) {
    assertGlobalManagementAcl(hooks.meta, "brand.create");
    await BrandCatalog.init();
    const input = params && typeof params === "object" ? params : {};
    let spec = { ...input };
    if (input.template) {
      const tpl = await this.loadBrandTemplate(input.template);
      spec = mergeBrandTemplate(tpl, input);
    }
    const compiledRoute = spec.network !== undefined
      ? compileBrandNetworkSpec(spec.network)
      : undefined;
    // Reject invalid policy changes before creating a brand row in SQLite.
    validateAgentOrigins(spec.agent);
    validateAgentPermissionsInput(
      spec.agent?.permissions ?? spec.agent?.agentPermissions ?? spec.privacy?.permissions,
    );
    const draft = {
      name: String(spec.name ?? "").trim(),
      ...(spec.slug ? { slug: String(spec.slug).trim() } : {}),
      ...(spec.color ? { accent: String(spec.color) } : {}),
      ...(spec.icon ? { icon: String(spec.icon) } : {}),
      ...(compiledRoute !== undefined ? { route: compiledRoute } : {}),
    };
    if (!draft.name) {
      throw adminError("invalid_params", "brand.create requires a non-empty name", { rpcCode: -32602 });
    }
    const created = await BrandCatalog.createBrand(draft);
    try {
      await applyBrandExtras(created.uuid, spec, hooks);
    } catch (ex) {
      try {
        await BrandCatalog.deleteBrand(created.uuid);
      } catch {}
      throw ex;
    }
    const refreshed = await BrandCatalog.getBrand(created.uuid) ?? created;
    return { ok: true, brand: summarizeBrand(refreshed) };
  },

  async updateBrand(params, hooks = {}) {
    const { brand, brands } = await resolveBrandRefWithCatalog(params.brand);
    assertBrandManagementAcl(hooks.meta, brand, "update", brands);
    const patch = params.patch ?? {};
    // Reject invalid policy changes before writing any part of the patch.
    validateAgentOrigins(patch.agent);
    validateAgentPermissionsInput(
      patch.agent?.permissions ?? patch.agent?.agentPermissions ?? patch.privacy?.permissions,
    );
    const draft = {};
    if (patch.name !== undefined) {
      const trimmedName = String(patch.name).trim();
      if (!trimmedName) {
        throw adminError("invalid_params", "brand.update name must be non-empty", { rpcCode: -32602 });
      }
      draft.name = trimmedName;
    }
    if (patch.slug !== undefined) draft.slug = String(patch.slug).trim();
    if (patch.color !== undefined) draft.accent = String(patch.color);
    if (patch.icon !== undefined) draft.icon = String(patch.icon);
    if (patch.archived !== undefined) draft.archived = Boolean(patch.archived);
    if (patch.network !== undefined) draft.route = compileBrandNetworkSpec(patch.network);
    if (Object.keys(draft).length > 0) {
      const updateOptions = {};
      const ack = params.provenance_ack ?? patch.provenance_ack;
      if (ack && typeof ack === "object" && !Array.isArray(ack)) {
        const nextRoute = draft.route ?? brand.route;
        const nextRouted = Boolean(nextRoute && nextRoute.type && nextRoute.type !== "direct");
        updateOptions.vpnDowngradeConsent = {
          expectedRevision: Number(ack.expected_revision ?? ack.expectedRevision),
          confirmedBrandName: String(ack.brand ?? ack.confirmedBrandName ?? ""),
          action: String(ack.action ?? (nextRouted ? "disable_kill_switch" : "keep_data_expose_ip")),
        };
      }
      try {
        await BrandCatalog.updateBrand(brand.uuid, draft, updateOptions);
      } catch (ex) {
        if (ex?.name === "VpnProvenanceError" || ex?.code === "VPN_PROVENANCE_REQUIRED") {
          throw adminError("vpn_provenance_mismatch", ex.message, {
            agentData: {
              brand_uuid: ex.brandUuid ?? brand.uuid,
              policy_revision: ex.policyRevision ?? null,
              action: ex.action ?? null,
            },
          });
        }
        throw ex;
      }
    }
    await applyBrandExtras(brand.uuid, patch, hooks);
    const refreshed = await BrandCatalog.getBrand(brand.uuid) ?? brand;
    return { ok: true, brand: summarizeBrand(refreshed) };
  },

  async cloneBrand(params, hooks = {}) {
    const { brand: source, brands } = await resolveBrandRefWithCatalog(params.from);
    assertBrandManagementAcl(hooks.meta, source, "clone", brands);
    const cloneName = String(params.name ?? "").trim();
    if (!cloneName) {
      throw adminError("invalid_params", "brand.clone requires a non-empty name", { rpcCode: -32602 });
    }
    assertBrandManagementAcl(hooks.meta, { name: cloneName, uuid: "" }, "create cloned", brands);
    if (params.copy_cookies) {
      // Pre-validate VPN provenance BEFORE creating a brand row so a failed
      // provenance check never leaves an orphaned brand in SQLite. The clone is
      // a brand-new identity with no pre-existing policyRevision of its own.
      const candidateTarget = {
        name: cloneName,
        uuid: "",
        route: source.route,
        vpnProvenance: null,
      };
      const preCheck = checkVpnProvenanceForImport({
        targetBrand: candidateTarget,
        sourceProvenance: brandProvenanceDescriptor(source),
        provenanceAck: params.provenance_ack,
        isContextBlocked: false,
      });
      if (!preCheck.ok) {
        throw adminError(preCheck.code, preCheck.reason, { agentData: preCheck.details });
      }
    }
    const created = await BrandCatalog.createBrand({
      name: cloneName,
      accent: source.accent ?? source.color,
      icon: source.icon,
      route: source.route,
    });
    try {
      const sourcePolicy = await BrandCatalog.getBrandAgentPolicy(source.uuid);
      await BrandCatalog.setBrandAgentPolicy(created.uuid, {
        ...sourcePolicy,
        ...(source.localeDefaults ? { locale: source.localeDefaults } : {}),
      });
      if (source.privacy && typeof BrandCatalog.setBrandPrivacy === "function") {
        await BrandCatalog.setBrandPrivacy(created.uuid, source.privacy);
      }
      let copiedCookies = 0;
      if (params.copy_cookies) {
        const isBlocked = Boolean(BrandRouter.isContextBlocked?.(created.userContextId));
        if (isBlocked) {
          throw adminError(
            "vpn_blocked",
            "Target brand VPN kill switch is active; refusing to copy cookies into a blocked context",
            { agentData: { target_brand: created.name, target_uuid: created.uuid } },
          );
        }
        const cookies = readCookiesForContext(source.userContextId);
        const written = writeCookiesForContext(created.userContextId, cookies, { overwrite: true });
        copiedCookies = written.imported;
      }
      if (typeof BrandCatalog.checkpointCatalog === "function") {
        await BrandCatalog.checkpointCatalog();
      }
      const refreshed = await BrandCatalog.getBrand(created.uuid) ?? created;
      return { ok: true, brand: summarizeBrand(refreshed), copied_cookies: copiedCookies };
    } catch (ex) {
      try {
        await BrandCatalog.deleteBrand(created.uuid);
      } catch {}
      throw ex;
    }
  },

  async deleteBrand(params, hooks = {}) {
    const { brand, brands } = await resolveBrandRefWithCatalog(params.brand);
    assertBrandManagementAcl(hooks.meta, brand, "delete", brands);
    if (String(params.confirm ?? "") !== brand.name) {
      throw adminError("invalid_params", `brand.delete confirm must exactly match brand name "${brand.name}"`, { rpcCode: -32602 });
    }
    if (typeof hooks.stopBrandSessions === "function") {
      await hooks.stopBrandSessions(brand.uuid, "brand-deleted");
    }
    await BrandCatalog.deleteBrand(brand.uuid);
    return { ok: true, deleted_uuid: brand.uuid, deleted_name: brand.name };
  },

  async exportCookies(params, hooks = {}) {
    const { brand, brands } = await resolveBrandRefWithCatalog(params.brand);
    assertBrandManagementAcl(hooks.meta, brand, "export cookies for", brands);
    const format = params.format ?? "json";
    const cookies = exportableCookiesForBrand(brand, params.domains ?? null);
    let payload;
    if (format === "netscape") {
      payload = formatNetscapeCookies(cookies);
    } else {
      payload = JSON.stringify({
        schema_version: 1,
        exported_at: new Date().toISOString(),
        provenance: brandProvenanceDescriptor(brand),
        cookies,
      }, null, 2) + "\n";
    }
    const bytes = await writePrivateText(params.path, payload);
    // NEVER echo cookie values in RPC responses (#14, #56).
    return {
      ok: true,
      brand: brand.uuid,
      format,
      path: params.path,
      count: cookies.length,
      bytes,
    };
  },

  async importCookies(params, hooks = {}) {
    const { brand, brands } = await resolveBrandRefWithCatalog(params.brand);
    assertBrandManagementAcl(hooks.meta, brand, "import cookies into", brands);
    const format = params.format ?? "json";
    const text = await readSafeFileText(params.path, { maxBytes: MAX_IMPORT_BYTES });
    let sourceProvenance = null;
    let parsedCookies = [];
    const normOpts = { persistSessionCookies: Boolean(params.persist_session_cookies) };
    if (format === "netscape") {
      parsedCookies = parseNetscapeCookies(text, normOpts);
    } else {
      let json;
      try {
        json = JSON.parse(text);
      } catch (ex) {
        throw adminError("invalid_params", `Invalid cookie JSON: ${ex.message}`, { rpcCode: -32602 });
      }
      if (json && typeof json === "object" && !Array.isArray(json) && json.provenance) {
        sourceProvenance = json.provenance;
      }
      parsedCookies = parseChromeJsonCookies(json, normOpts);
    }

    const isBlocked = Boolean(BrandRouter.isContextBlocked?.(brand.userContextId));
    const provCheck = checkVpnProvenanceForImport({
      targetBrand: brand,
      sourceProvenance,
      provenanceAck: params.provenance_ack,
      isContextBlocked: isBlocked,
    });
    if (!provCheck.ok) {
      throw adminError(provCheck.code, provCheck.reason, { agentData: provCheck.details });
    }

    const result = writeCookiesForContext(brand.userContextId, parsedCookies, {
      overwrite: Boolean(params.overwrite),
      persistSessionCookies: Boolean(params.persist_session_cookies),
    });
    return {
      ok: true,
      brand: brand.uuid,
      format,
      ...result,
    };
  },

  async exportStorage(params, hooks = {}) {
    const { brand, brands } = await resolveBrandRefWithCatalog(params.brand);
    assertBrandManagementAcl(hooks.meta, brand, "export storage for", brands);
    const kinds = normalizeStorageKinds(params.kinds);
    const includeLocal = kinds.includes("localStorage");
    const includeIdb = kinds.includes("indexedDB");
    const origins = Array.isArray(params.origins) ? params.origins : [];

    const localStorageData = includeLocal ? await readLocalStorageForBrand(brand, origins) : undefined;
    const indexedDBData = includeIdb
      ? await readIndexedDBForBrand(brand, origins, { maxBytes: this._maxExportBytes ?? MAX_IMPORT_BYTES })
      : undefined;

    const payloadObj = {
      schema_version: 1,
      exported_at: new Date().toISOString(),
      provenance: brandProvenanceDescriptor(brand),
      kinds,
      ...(includeLocal ? { localStorage: localStorageData } : {}),
      ...(includeIdb ? { indexedDB: indexedDBData } : {}),
    };
    const bytes = await writePrivateText(
      params.path,
      JSON.stringify(payloadObj, null, 2) + "\n",
      { maxBytes: this._maxExportBytes ?? MAX_IMPORT_BYTES },
    );

    const keyCount = includeLocal
      ? Object.values(localStorageData).reduce((sum, obj) => sum + Object.keys(obj).length, 0)
      : 0;
    let dbCount = 0;
    let recordCount = 0;
    if (includeIdb) {
      for (const dbList of Object.values(indexedDBData)) {
        dbCount += dbList.length;
        for (const dbSpec of dbList) {
          for (const storeSpec of dbSpec.stores ?? []) {
            recordCount += (storeSpec.records ?? []).length;
          }
        }
      }
    }
    const exportedOrigins = [
      ...new Set([
        ...(includeLocal ? Object.keys(localStorageData) : []),
        ...(includeIdb ? Object.keys(indexedDBData) : []),
      ]),
    ];
    return {
      ok: true,
      brand: brand.uuid,
      path: params.path,
      kinds,
      origins: exportedOrigins,
      key_count: keyCount,
      database_count: dbCount,
      record_count: recordCount,
      entries: keyCount + recordCount,
      bytes,
    };
  },

  async importStorage(params, hooks = {}) {
    const { brand, brands } = await resolveBrandRefWithCatalog(params.brand);
    assertBrandManagementAcl(hooks.meta, brand, "import storage into", brands);
    const kinds = normalizeStorageKinds(params.kinds);
    const includeLocal = kinds.includes("localStorage");
    const includeIdb = kinds.includes("indexedDB");

    const text = await readSafeFileText(params.path, { maxBytes: MAX_IMPORT_BYTES });
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (ex) {
      throw adminError("invalid_params", `Invalid storage JSON: ${ex.message}`, { rpcCode: -32602 });
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw adminError("invalid_params", "Storage import payload must be a JSON object", { rpcCode: -32602 });
    }
    const isBlocked = Boolean(BrandRouter.isContextBlocked?.(brand.userContextId));
    const provCheck = checkVpnProvenanceForImport({
      targetBrand: brand,
      sourceProvenance: parsed?.provenance ?? null,
      provenanceAck: params.provenance_ack,
      isContextBlocked: isBlocked,
    });
    if (!provCheck.ok) {
      throw adminError(provCheck.code, provCheck.reason, { agentData: provCheck.details });
    }

    const overwrite = Boolean(params.overwrite);
    const localResult = includeLocal
      ? writeLocalStorageToBrand(brand, parsed?.localStorage ?? parsed?.storage?.localStorage ?? {}, { overwrite })
      : { imported_keys: 0, skipped_keys: 0, origins: [] };
    const idbResult = includeIdb
      ? await writeIndexedDBToBrand(brand, parsed?.indexedDB ?? parsed?.storage?.indexedDB ?? {}, { overwrite })
      : { imported_databases: 0, imported_records: 0, skipped_records: 0, origins: [] };

    const origins = [...new Set([...localResult.origins, ...idbResult.origins])];
    return {
      ok: true,
      brand: brand.uuid,
      kinds,
      imported_keys: localResult.imported_keys,
      skipped_keys: localResult.skipped_keys,
      imported_databases: idbResult.imported_databases,
      imported_records: idbResult.imported_records,
      skipped_records: idbResult.skipped_records,
      imported: localResult.imported_keys + idbResult.imported_records,
      databases: idbResult.imported_databases,
      origins,
    };
  },

  async exportBrand(params, hooks = {}) {
    const { brand, brands } = await resolveBrandRefWithCatalog(params.brand);
    assertBrandManagementAcl(hooks.meta, brand, "export", brands);
    const include = new Set(Array.isArray(params.include) && params.include.length ? params.include : ["config"]);
    const bundle = {
      schema_version: 1,
      exported_at: new Date().toISOString(),
      provenance: brandProvenanceDescriptor(brand),
      config: summarizeBrand(brand),
    };
    let cookieCount = 0;
    let storageOrigins = 0;
    let indexedDBDatabases = 0;
    let indexedDBRecords = 0;
    if (include.has("cookies")) {
      const cookies = exportableCookiesForBrand(brand);
      bundle.cookies = cookies;
      cookieCount = cookies.length;
    }
    if (include.has("storage")) {
      const kinds = normalizeStorageKinds(params.kinds);
      const origins = Array.isArray(params.origins) && params.origins.length
        ? params.origins
        : (brand.allowedOrigins ?? []).filter(p => /^https?:\/\/[^*]+$/iu.test(p));
      const originSet = new Set();
      if (kinds.includes("localStorage")) {
        bundle.localStorage = await readLocalStorageForBrand(brand, origins);
        for (const origin of Object.keys(bundle.localStorage)) {
          originSet.add(origin);
        }
      }
      if (kinds.includes("indexedDB")) {
        bundle.indexedDB = await readIndexedDBForBrand(brand, origins, {
          maxBytes: this._maxExportBytes ?? MAX_IMPORT_BYTES,
        });
        for (const [origin, dbList] of Object.entries(bundle.indexedDB)) {
          originSet.add(origin);
          indexedDBDatabases += dbList.length;
          for (const dbSpec of dbList) {
            for (const storeSpec of dbSpec.stores ?? []) {
              indexedDBRecords += (storeSpec.records ?? []).length;
            }
          }
        }
      }
      storageOrigins = originSet.size;
    }
    const bytes = await writePrivateText(
      params.path,
      JSON.stringify(bundle, null, 2) + "\n",
      { maxBytes: this._maxExportBytes ?? MAX_IMPORT_BYTES },
    );
    return {
      ok: true,
      brand: brand.uuid,
      path: params.path,
      bytes,
      counts: {
        cookies: cookieCount,
        storage_origins: storageOrigins,
        indexeddb_databases: indexedDBDatabases,
        indexeddb_records: indexedDBRecords,
      },
    };
  },

  async importBrand(params, hooks = {}) {
    assertGlobalManagementAcl(hooks.meta, "brand.import");
    const kinds = normalizeStorageKinds(params.kinds);
    const text = await readSafeFileText(params.path, { maxBytes: MAX_IMPORT_BYTES });
    let bundle;
    try {
      bundle = JSON.parse(text);
    } catch (ex) {
      throw adminError("invalid_params", `Invalid brand export archive: ${ex.message}`, { rpcCode: -32602 });
    }
    const cfg = bundle?.config;
    if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) {
      throw adminError("invalid_params", "Brand archive is missing config section", { rpcCode: -32602 });
    }
    const rawNetwork = cfg.route !== undefined ? cfg.route : cfg.network;
    const compiledRoute = rawNetwork !== undefined
      ? compileBrandNetworkSpec(rawNetwork)
      : { type: "direct" };

    const name = String(params.rename ?? cfg.name ?? "").trim();
    const hasCookies = Array.isArray(bundle.cookies) && bundle.cookies.length > 0;
    const hasLocalStorage = kinds.includes("localStorage") &&
      Boolean(bundle.localStorage && typeof bundle.localStorage === "object" && Object.keys(bundle.localStorage).length > 0);
    const hasIndexedDB = kinds.includes("indexedDB") &&
      Boolean(
        bundle.indexedDB &&
        typeof bundle.indexedDB === "object" &&
        Object.values(bundle.indexedDB).some(list => Array.isArray(list) && list.length > 0),
      );
    const hasState = hasCookies || hasLocalStorage || hasIndexedDB;

    if (hasState) {
      // Pre-validate VPN provenance BEFORE creating a brand row so failed checks
      // never leave an orphaned brand in SQLite.
      const preCheck = checkVpnProvenanceForImport({
        targetBrand: { name, uuid: "", route: compiledRoute, vpnProvenance: null },
        sourceProvenance: bundle.provenance ?? null,
        provenanceAck: params.provenance_ack,
        isContextBlocked: false,
      });
      if (!preCheck.ok) {
        throw adminError(preCheck.code, preCheck.reason, { agentData: preCheck.details });
      }
    }
    const createdRes = await this.createBrand({
      name,
      ...(!params.rename && cfg.slug ? { slug: cfg.slug } : {}),
      color: cfg.color,
      icon: cfg.icon,
      network: compiledRoute,
      agent: cfg.agent,
      locale: cfg.locale,
    }, hooks);
    const targetBrand = await BrandCatalog.getBrand(createdRes.brand.uuid);

    try {
      let importedCookies = 0;
      let importedStorageKeys = 0;
      let importedIdbDatabases = 0;
      let importedIdbRecords = 0;
      if (hasState) {
        const isBlocked = Boolean(BrandRouter.isContextBlocked?.(targetBrand.userContextId));
        if (isBlocked) {
          throw adminError(
            "vpn_blocked",
            "Target brand VPN kill switch is active; refusing to import state into a blocked context",
            { agentData: { target_brand: targetBrand.name, target_uuid: targetBrand.uuid } },
          );
        }
        if (hasCookies) {
          const norm = parseChromeJsonCookies(bundle.cookies);
          importedCookies = writeCookiesForContext(targetBrand.userContextId, norm, { overwrite: true }).imported;
        }
        if (hasLocalStorage) {
          importedStorageKeys = writeLocalStorageToBrand(targetBrand, bundle.localStorage, { overwrite: true }).imported_keys;
        }
        if (hasIndexedDB) {
          const idbRes = await writeIndexedDBToBrand(targetBrand, bundle.indexedDB, { overwrite: true });
          importedIdbDatabases = idbRes.imported_databases;
          importedIdbRecords = idbRes.imported_records;
        }
      }
      return {
        ok: true,
        brand: createdRes.brand,
        imported_cookies: importedCookies,
        imported_storage_keys: importedStorageKeys,
        imported_indexeddb_databases: importedIdbDatabases,
        imported_indexeddb_records: importedIdbRecords,
        imported_storage_entries: importedStorageKeys + importedIdbRecords,
      };
    } catch (ex) {
      try {
        await BrandCatalog.deleteBrand(createdRes.brand.uuid);
      } catch {}
      throw ex;
    }
  },

  async backupCatalog(params = {}, hooks = {}) {
    assertGlobalManagementAcl(hooks.meta, "catalog.backup");
    await BrandCatalog.init();
    let targetPath = params.path ? String(params.path).trim() : "";
    if (!targetPath) {
      const backupDir = PathUtils.join(PathUtils.profileDir, "brand-backups");
      await ensurePrivateDir0700(backupDir);
      const dateStr = new Date().toISOString().slice(0, 10);
      targetPath = PathUtils.join(backupDir, `brands-${dateStr}.sqlite`);
    }
    assertNotSymlink(targetPath, "catalog backup");
    const parent = PathUtils.parent(targetPath);
    if (parent) {
      let parentExists = false;
      try {
        const st = await IOUtils.stat(parent);
        parentExists = st?.type === "directory";
      } catch {}
      if (!parentExists) {
        await ensurePrivateDir0700(parent);
      }
    }
    // Stage VACUUM INTO inside a private 0700 directory so the temporary DB is
    // never briefly world-readable under a permissive umask before chmod 0600.
    const stageDir = parent
      ? PathUtils.join(parent, `.stratacat-backup-${randomSuffix()}`)
      : `${targetPath}.stage-${randomSuffix()}`;
    await ensurePrivateDir0700(stageDir);
    const tmpPath = PathUtils.join(stageDir, "brands.sqlite");
    try {
      await BrandCatalog.backupCatalog(tmpPath);
      const isWin = typeof Services !== "undefined" && Services?.appinfo?.OS === "WINNT";
      if (!isWin && typeof IOUtils.setPermissions === "function") {
        await IOUtils.setPermissions(tmpPath, 0o600);
      }
      if (typeof IOUtils.move === "function") {
        await IOUtils.move(tmpPath, targetPath);
      } else {
        targetPath = tmpPath;
      }
      if (!isWin && typeof IOUtils.setPermissions === "function") {
        await IOUtils.setPermissions(targetPath, 0o600);
        if (typeof IOUtils.stat === "function") {
          const st = await IOUtils.stat(targetPath);
          if (st?.permissions !== undefined && (Number(st.permissions) & 0o777) !== 0o600) {
            throw adminError("backup_failed", `Catalog backup permissions are not 0600 (${targetPath})`);
          }
        }
      }
    } catch (ex) {
      if (ex?.agentCode) {
        throw ex;
      }
      throw adminError("backup_failed", `Catalog backup failed: ${ex?.message ?? ex}`, { cause: ex });
    } finally {
      if (targetPath !== tmpPath) {
        try {
          await IOUtils.remove(stageDir, { ignoreAbsent: true, recursive: true });
        } catch {}
      }
    }
    let bytes = 0;
    try {
      bytes = Number((await IOUtils.stat(targetPath)).size) || 0;
    } catch {}
    return { ok: true, path: targetPath, bytes };
  },

  async rotateDailyCatalogBackup(maxKeep = 7) {
    await BrandCatalog.init();
    const backupDir = PathUtils.join(PathUtils.profileDir, "brand-backups");
    await ensurePrivateDir0700(backupDir);
    const today = new Date().toISOString().slice(0, 10);
    const todayPath = PathUtils.join(backupDir, `brands-${today}.sqlite`);
    let created = false;
    let exists = false;
    try {
      await IOUtils.stat(todayPath);
      exists = true;
    } catch {}
    if (!exists) {
      await this.backupCatalog({ path: todayPath });
      created = true;
    }
    const pruned = [];
    try {
      const children = await IOUtils.getChildren(backupDir);
      const names = children.map(p => PathUtils.filename(p));
      for (const stale of selectBackupsToPrune(names, maxKeep)) {
        const full = PathUtils.join(backupDir, stale);
        await IOUtils.remove(full, { ignoreAbsent: true });
        pruned.push(stale);
      }
    } catch {}
    return { ok: true, path: todayPath, created, pruned };
  },

  async restoreCatalog(params, hooks = {}) {
    assertGlobalManagementAcl(hooks.meta, "catalog.restore");
    const src = String(params.path ?? "").trim();
    if (!src || src.includes("\0")) {
      throw adminError("invalid_params", "catalog.restore requires path", { rpcCode: -32602 });
    }
    assertNotSymlink(src, "catalog backup");
    let stat;
    try {
      stat = await IOUtils.stat(src);
    } catch {
      throw adminError("not_found", `Catalog backup not found: ${src}`);
    }
    if (stat.type !== "regular" || stat.size < 100) {
      throw adminError("invalid_params", "Backup file is not a valid SQLite database", { rpcCode: -32602 });
    }
    const header = await IOUtils.read(src, { maxBytes: 16 });
    const magic = new TextDecoder("latin1").decode(header);
    if (magic !== SQLITE_HEADER_MAGIC) {
      throw adminError("invalid_params", "Backup file does not have a valid SQLite header", { rpcCode: -32602 });
    }
    // Pre-flight SQLite integrity & schema validation BEFORE stopping live
    // sessions or modifying the catalog.
    const sqlite = getSqliteModule();
    if (sqlite && typeof sqlite.openConnection === "function") {
      let probe = null;
      try {
        probe = await sqlite.openConnection({ path: src, readOnly: true });
        const check = await probe.execute("PRAGMA integrity_check");
        const integrity = typeof check?.[0]?.getResultByName === "function"
          ? check[0].getResultByName("integrity_check")
          : check?.[0]?.integrity_check;
        if (integrity !== "ok") {
          throw adminError("invalid_params", `Backup SQLite integrity_check failed: ${integrity ?? "unknown"}`, { rpcCode: -32602 });
        }
        const tables = await probe.execute(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='brands'",
        );
        if (!tables?.length) {
          throw adminError("invalid_params", "Backup SQLite database is missing required 'brands' table", { rpcCode: -32602 });
        }
      } catch (ex) {
        if (ex?.agentCode) {
          throw ex;
        }
        throw adminError("invalid_params", `Invalid SQLite catalog backup: ${ex?.message ?? ex}`, { rpcCode: -32602, cause: ex });
      } finally {
        if (probe) {
          try {
            await probe.close();
          } catch {}
        }
      }
    }
    // Fail closed (#36): pre-restore safety backup MUST succeed before stopping
    // sessions or modifying the live catalog.
    const safetyPath = PathUtils.join(
      PathUtils.profileDir,
      "brand-backups",
      `pre-restore-${Date.now()}.sqlite`,
    );
    try {
      await this.backupCatalog({ path: safetyPath }, hooks);
    } catch (ex) {
      throw adminError(
        "backup_failed",
        `Pre-restore safety backup failed; aborting catalog restore: ${ex?.message ?? ex}`,
        { cause: ex, safety_backup: safetyPath },
      );
    }
    if (typeof hooks.stopAllSessions === "function") {
      await hooks.stopAllSessions("catalog-restore");
    }
    if (typeof BrandCatalog.restoreCatalogFromFile === "function") {
      try {
        await BrandCatalog.restoreCatalogFromFile(src);
      } catch (ex) {
        if (ex?.agentCode) {
          throw ex;
        }
        const msg = String(ex?.message ?? ex);
        const code = /integrity_check|missing required|not a database|SQLite/iu.test(msg)
          ? "invalid_params"
          : "internal_error";
        throw adminError(code, msg, { cause: ex });
      }
    } else {
      throw adminError("internal_error", "Catalog restore backend unavailable");
    }
    const brands = await BrandCatalog.listBrands();
    return {
      ok: true,
      restored_from: src,
      safety_backup: safetyPath,
      pre_restore_backup: safetyPath,
      brands_count: brands.length,
    };
  },

  async importChromeProfile(params = {}, hooks = {}) {
    const brandName = String(params?.brand_name ?? "").trim();
    if (!brandName) {
      throw adminError("invalid_params", "brand.import_chrome requires a non-empty brand_name", {
        rpcCode: -32602,
      });
    }
    resolveLiveManagementAcl(hooks, "brand.import_chrome");
    const catalog = hooks.brandCatalog ?? BrandCatalog;
    if (typeof catalog.init === "function") {
      await catalog.init();
    }
    const brands = (await catalog.listBrands()) ?? [];
    const existing = findBrandInList(brands, brandName);
    if (existing) {
      assertBrandManagementAcl(
        hooks,
        { uuid: existing.uuid, name: existing.name, slug: existing.slug },
        "import Chrome profile into",
        brands,
      );
    } else {
      assertGlobalManagementAcl(hooks, "brand.import_chrome");
    }
    const importer = hooks.chromeImporter ?? this._chromeImporter ?? lazy.BrandChromeImporter;
    if (!importer || typeof importer.importChromeProfile !== "function") {
      throw adminError("internal_error", "BrandChromeImporter is unavailable");
    }
    const getClientAcl =
      typeof hooks.getClientAcl === "function"
        ? hooks.getClientAcl
        : typeof hooks.meta?.getClientAcl === "function"
          ? hooks.meta.getClientAcl
          : undefined;
    const isAuthActive =
      typeof hooks.isAuthActive === "function"
        ? hooks.isAuthActive
        : typeof hooks.meta?.isAuthActive === "function"
          ? hooks.meta.isAuthActive
          : undefined;
    const isManagementActive =
      typeof hooks.isManagementActive === "function"
        ? hooks.isManagementActive
        : typeof hooks.meta?.isManagementActive === "function"
          ? hooks.meta.isManagementActive
          : undefined;
    return importer.importChromeProfile(params, {
      ...hooks,
      ...(getClientAcl ? { getClientAcl } : {}),
      ...(isAuthActive ? { isAuthActive } : {}),
      ...(isManagementActive ? { isManagementActive } : {}),
      admin: hooks.admin ?? this,
      expectedBrandUuid: existing ? existing.uuid : null,
    });
  },

  async createClientToken(params = {}, hooks = {}) {
    assertGlobalManagementAcl(hooks, "client.token.create");
    const client = String(params?.client ?? "").trim();
    if (!CLIENT_NAME_RE.test(client) || client.includes("..") || client.includes("/") || client.includes("\\")) {
      throw adminError(
        "invalid_params",
        `Invalid client name "${client}": must match /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/ without ".." or path separators`,
        { rpcCode: -32602 },
      );
    }
    if (!Array.isArray(params?.brands) || params.brands.length === 0) {
      throw adminError(
        "invalid_params",
        "client.token.create requires a non-empty brands array",
        { rpcCode: -32602 },
      );
    }
    const cleanedBrands = [];
    for (const rawBrand of params.brands) {
      if (typeof rawBrand !== "string") {
        throw adminError(
          "invalid_params",
          "Every entry in client.token.create brands must be a non-empty string",
          { rpcCode: -32602 },
        );
      }
      const trimmed = rawBrand.trim();
      if (!trimmed) {
        throw adminError(
          "invalid_params",
          "Every entry in client.token.create brands must be a non-empty string",
          { rpcCode: -32602 },
        );
      }
      cleanedBrands.push(trimmed);
    }
    if (cleanedBrands.includes("*") && params.brands.length !== 1) {
      throw adminError(
        "invalid_params",
        "Wildcard '*' in client.token.create brands must stand alone",
        { rpcCode: -32602 },
      );
    }
    const uniqueInputBrands = [...new Set(cleanedBrands)];

    let scopes;
    if (params?.scopes === undefined) {
      scopes = ["session"];
    } else {
      if (!Array.isArray(params.scopes) || params.scopes.length === 0) {
        throw adminError(
          "invalid_params",
          "client.token.create scopes must be a non-empty array",
          { rpcCode: -32602 },
        );
      }
      scopes = [];
      for (const rawScope of params.scopes) {
        const cleanScope = String(rawScope ?? "").trim().toLowerCase();
        if (!VALID_CLIENT_SCOPES.includes(cleanScope)) {
          throw adminError(
            "invalid_params",
            `Invalid client scope "${String(rawScope ?? "")}": expected one of ${VALID_CLIENT_SCOPES.join(", ")}`,
            { rpcCode: -32602 },
          );
        }
        if (!scopes.includes(cleanScope)) {
          scopes.push(cleanScope);
        }
      }
    }

    return withClientTokenLock(client.toLowerCase(), async () => {
      assertGlobalManagementAcl(hooks, "client.token.create");
      let brands;
      let resolvedCatalogBrands = [];
      if (uniqueInputBrands.length === 1 && uniqueInputBrands[0] === "*") {
        brands = ["*"];
      } else {
        const catalog = hooks.brandCatalog ?? BrandCatalog;
        if (catalog && typeof catalog.listBrands === "function") {
          if (typeof catalog.init === "function") {
            await catalog.init();
          }
          const catalogBrands = (await catalog.listBrands()) ?? [];
          resolvedCatalogBrands = catalogBrands;
          const resolvedUuids = [];
          for (const ident of uniqueInputBrands) {
            const matched = findBrandInList(catalogBrands, ident);
            if (!matched?.uuid) {
              throw adminError("not_found", `Unknown brand identifier for client token: ${ident}`);
            }
            if (!resolvedUuids.includes(matched.uuid)) {
              resolvedUuids.push(matched.uuid);
            }
          }
          brands = resolvedUuids;
        } else {
          brands = uniqueInputBrands;
        }
      }

      const tokenBytes = new Uint8Array(32);
      crypto.getRandomValues(tokenBytes);
      const token = Array.from(tokenBytes, byte => byte.toString(16).padStart(2, "0")).join("");
      const createdAt = new Date().toISOString();

      const tokensDir = PathUtils.join(PathUtils.profileDir, CLIENT_TOKENS_DIRNAME);
      await assertSafeClientTokensDir(tokensDir);
      await ensurePrivateDir0700(tokensDir);
      await assertSafeClientTokensDir(tokensDir);
      const tokenFile = PathUtils.join(tokensDir, `${client}.json`);
      const legacyTokenFile = PathUtils.join(tokensDir, `${client}.token`);
      await assertSafeClientTokenFile(tokenFile);
      await assertSafeClientTokenFile(legacyTokenFile);

      const doc = {
        client,
        token,
        brands,
        scopes,
        created_at: createdAt,
      };
      const isWin = typeof Services !== "undefined" && Services?.appinfo?.OS === "WINNT";
      const server = hooks.server ?? this._server ?? lazy.BrandAgentServer;
      let diskMutated = false;
      let reloadedAfterLastMutation = false;
      let publishedTokenFile = false;

      const reloadAclsTracked = async () => {
        await server?.reloadClientAcls?.();
        reloadedAfterLastMutation = true;
      };

      const rollbackPublishedTokenIfUnchanged = async () => {
        if (!publishedTokenFile) {
          return;
        }
        publishedTokenFile = false;
        try {
          const st = await assertSafeClientTokenFile(tokenFile);
          if (!st || st.type !== "regular") {
            return;
          }
          const currentDoc = await IOUtils.readJSON(tokenFile);
          if (currentDoc && typeof currentDoc.token === "string" && currentDoc.token === token) {
            await IOUtils.remove(tokenFile, { ignoreAbsent: true });
            diskMutated = true;
            reloadedAfterLastMutation = false;
          }
        } catch (rollbackErr) {
          console.error("BrandAgentAdmin: failed to roll back unpublished client token", tokenFile, rollbackErr);
        }
      };

      try {
        const tmpPath = await IOUtils.createUniqueFile(tokensDir, `.${client}.json.`, 0o600);
        try {
          await IOUtils.writeUTF8(tmpPath, JSON.stringify(doc, null, 2) + "\n");
          if (!isWin && typeof IOUtils.setPermissions === "function") {
            await IOUtils.setPermissions(tmpPath, 0o600);
          }
          // Revalidate live caller authorization immediately before publishing the token file.
          assertClientTokenMutationAuthorized(hooks, brands, "client.token.create", resolvedCatalogBrands);
          await IOUtils.move(tmpPath, tokenFile);
          publishedTokenFile = true;
          diskMutated = true;
          reloadedAfterLastMutation = false;
          if (!isWin && typeof IOUtils.setPermissions === "function") {
            await IOUtils.setPermissions(tokenFile, 0o600);
          }
        } finally {
          await IOUtils.remove(tmpPath, { ignoreAbsent: true }).catch(() => {});
        }

        const legacyStat = await assertSafeClientTokenFile(legacyTokenFile);
        if (legacyStat) {
          assertClientTokenMutationAuthorized(hooks, brands, "client.token.create", resolvedCatalogBrands);
          await IOUtils.remove(legacyTokenFile, { ignoreAbsent: true });
          diskMutated = true;
          reloadedAfterLastMutation = false;
        }

        await reloadAclsTracked();

        // Revalidate live caller authorization after publish + reload and immediately
        // before returning the newly minted secret token.
        assertClientTokenMutationAuthorized(hooks, brands, "client.token.create", resolvedCatalogBrands);

        return {
          ok: true,
          client,
          brands,
          scopes,
          created_at: createdAt,
          token,
          token_file: tokenFile,
        };
      } catch (err) {
        if (publishedTokenFile) {
          await rollbackPublishedTokenIfUnchanged();
        }
        throw err;
      } finally {
        if (diskMutated && !reloadedAfterLastMutation) {
          try {
            await reloadAclsTracked();
          } catch (reloadErr) {
            console.error("BrandAgentAdmin: failed to reload client ACLs after token create mutation", reloadErr);
          }
        }
      }
    });
  },

  async listClientTokens(_params = {}, hooks = {}) {
    assertGlobalManagementAcl(hooks, "client.token.list");
    const tokensDir = PathUtils.join(PathUtils.profileDir, CLIENT_TOKENS_DIRNAME);
    const dirStat = await assertSafeClientTokensDir(tokensDir);
    if (!dirStat) {
      return { ok: true, tokens: [] };
    }
    let children;
    try {
      children = await IOUtils.getChildren(tokensDir);
    } catch {
      return { ok: true, tokens: [] };
    }

    const tokens = [];
    for (const filePath of (children ?? []).slice().sort()) {
      const isJson = filePath.endsWith(".json");
      const isToken = filePath.endsWith(".token");
      if (!isJson && !isToken) {
        continue;
      }
      try {
        const st = await assertSafeClientTokenFile(filePath);
        if (!st || st.type !== "regular" || st.size > 32768) {
          continue;
        }
        const fallbackName = PathUtils.filename(filePath).replace(/\.(?:json|token)$/u, "");
        let raw;
        if (isJson) {
          raw = await IOUtils.readJSON(filePath);
        } else {
          const text = (await IOUtils.readUTF8(filePath)).trim();
          if (!text) {
            continue;
          }
          raw = text.startsWith("{")
            ? JSON.parse(text)
            : { client: fallbackName, token: text, brands: ["*"], scopes: ["session"] };
        }
        const acl = parseClientAclDocument(raw, fallbackName);
        if (!acl) {
          continue;
        }
        // Never return raw token secrets in client.token.list responses.
        tokens.push({
          client: acl.client,
          brands: [...acl.brands],
          scopes: [...acl.scopes],
          created_at: typeof raw?.created_at === "string" ? raw.created_at : null,
        });
      } catch {
        continue;
      }
    }
    assertGlobalManagementAcl(hooks, "client.token.list");
    tokens.sort((a, b) => a.client.localeCompare(b.client));
    return { ok: true, tokens };
  },

  async revokeClientToken(params = {}, hooks = {}) {
    assertGlobalManagementAcl(hooks, "client.token.revoke");
    const client = String(params?.client ?? "").trim();
    if (!CLIENT_NAME_RE.test(client) || client.includes("..") || client.includes("/") || client.includes("\\")) {
      throw adminError(
        "invalid_params",
        `Invalid client name "${client}": must match /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/ without ".." or path separators`,
        { rpcCode: -32602 },
      );
    }
    return withClientTokenLock(client.toLowerCase(), async () => {
      assertGlobalManagementAcl(hooks, "client.token.revoke");
      const tokensDir = PathUtils.join(PathUtils.profileDir, CLIENT_TOKENS_DIRNAME);
      const dirStat = await assertSafeClientTokensDir(tokensDir);
      if (!dirStat) {
        throw adminError("not_found", `Client token not found: ${client}`);
      }
      const candidates = [
        PathUtils.join(tokensDir, `${client}.json`),
        PathUtils.join(tokensDir, `${client}.token`),
      ];
      const existingCandidates = [];
      for (const candidate of candidates) {
        const st = await assertSafeClientTokenFile(candidate);
        if (st) {
          existingCandidates.push(candidate);
        }
      }
      if (!existingCandidates.length) {
        throw adminError("not_found", `Client token not found: ${client}`);
      }
      const targetBrands = new Set();
      for (const candidate of existingCandidates) {
        try {
          let raw;
          if (candidate.endsWith(".json")) {
            raw = await IOUtils.readJSON(candidate);
          } else {
            const text = (await IOUtils.readUTF8(candidate)).trim();
            raw = text.startsWith("{")
              ? JSON.parse(text)
              : { client, token: text, brands: ["*"], scopes: ["session"] };
          }
          const parsed = parseClientAclDocument(raw, client);
          if (parsed?.brands?.length) {
            for (const b of parsed.brands) {
              targetBrands.add(b);
            }
          } else {
            targetBrands.add("*");
          }
        } catch {
          targetBrands.add("*");
        }
      }
      const revokeBrands = targetBrands.size ? Array.from(targetBrands) : ["*"];
      const server = hooks.server ?? this._server ?? lazy.BrandAgentServer;
      let diskMutated = false;
      let reloadedAfterLastMutation = false;
      try {
        for (const candidate of existingCandidates) {
          await assertSafeClientTokenFile(candidate);
          // Revalidate live caller authorization immediately before removing each token file.
          assertClientTokenMutationAuthorized(hooks, revokeBrands, "client.token.revoke");
          await IOUtils.remove(candidate, { ignoreAbsent: true });
          diskMutated = true;
          reloadedAfterLastMutation = false;
        }
        await server?.reloadClientAcls?.();
        reloadedAfterLastMutation = true;
        return { ok: true, client, revoked: true };
      } finally {
        if (diskMutated && !reloadedAfterLastMutation) {
          try {
            await server?.reloadClientAcls?.();
            reloadedAfterLastMutation = true;
          } catch (reloadErr) {
            console.error("BrandAgentAdmin: failed to reload client ACLs after token revoke mutation", reloadErr);
          }
        }
      }
    });
  },
};
