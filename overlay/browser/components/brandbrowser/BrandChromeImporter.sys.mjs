// Non-destructive Chrome/Chromium profile importer for Stratacat.
// Copies only required read-only profile artifacts into a mode-0700 ephemeral
// temporary directory, decodes them in-process via ChromeProfileCodec, and
// imports into a Stratacat brand without ever writing to or locking the source.

import { BrandCatalog } from "resource:///modules/brandbrowser/BrandCatalog.sys.mjs";
import { BrandRouter } from "resource:///modules/brandbrowser/BrandRouter.sys.mjs";
import {
  BrandAgentAdmin,
  writeIndexedDBToBrand,
  writeLocalStorageToBrand,
} from "resource:///modules/brandbrowser/BrandAgentAdmin.sys.mjs";
import {
  writeCookiesForContext,
} from "resource:///modules/brandbrowser/agent/BrandAgentCookiePersistence.sys.mjs";
import {
  assertNotSymlink,
  ensurePrivateDir0700,
} from "resource:///modules/brandbrowser/agent/BrandAgentStorageIO.sys.mjs";
import {
  checkVpnProvenanceForImport,
  normalizedBrandSlug,
} from "resource:///modules/brandbrowser/core/BrandAgentAdminLogic.mjs";
import {
  chromeOriginDirToOrigin,
  decodeChromeCookieRow,
  decryptChromeLinuxV10,
  deriveChromeLinuxV10Key,
  domainMatchesFilter,
  parseChromeBookmarksJson,
  parseChromeIndexedDB,
  parseChromeLocalStorage,
  webkitMicrosToUnixSeconds,
} from "resource:///modules/brandbrowser/core/ChromeProfileCodec.mjs";

const lazy = {};
if (typeof ChromeUtils !== "undefined" && typeof ChromeUtils.defineESModuleGetters === "function") {
  ChromeUtils.defineESModuleGetters(lazy, {
    Sqlite: "resource://gre/modules/Sqlite.sys.mjs",
    PlacesUtils: "resource://gre/modules/PlacesUtils.sys.mjs",
    BrandBookmarks: "resource:///modules/brandbrowser/BrandBookmarks.sys.mjs",
    BrandActivityStore: "resource:///modules/brandbrowser/BrandActivityStore.sys.mjs",
    BrandLoginScope: "resource:///modules/brandbrowser/BrandLoginScope.sys.mjs",
    BrandAgentManager: "resource:///modules/brandbrowser/BrandAgentManager.sys.mjs",
    BrandTunnelManager: "resource:///modules/brandbrowser/BrandTunnelManager.sys.mjs",
  });
}

const MAX_SINGLE_DB_BYTES = 64 * 1024 * 1024; // 64 MiB per DB / storage dir
const MAX_TOTAL_COPY_BYTES = 256 * 1024 * 1024; // 256 MiB total staging cap
const MAX_HISTORY_VISITS = 2000;
const MAX_DIR_DEPTH = 3;
const MAX_ANCESTOR_SYMLINK_DEPTH = 512;
const PROFILE_SUBDIR_RE = /^[a-zA-Z0-9][a-zA-Z0-9 ._()-]{0,127}$/u;
const ENCRYPTED_PW_PREFIX_RE = /^v\d\d/u;
const CONTROL_BYTE_RE = /[\x00-\x1f\x7f]/u;
const PRIMARY_PROFILE_MARKERS = Object.freeze([
  Object.freeze(["Network", "Cookies"]),
  Object.freeze(["Cookies"]),
  Object.freeze(["Local Storage"]),
  Object.freeze(["Preferences"]),
]);
const SECONDARY_PROFILE_MARKERS = Object.freeze([
  Object.freeze(["Bookmarks"]),
  Object.freeze(["History"]),
  Object.freeze(["Login Data"]),
]);

const fatalUtf8Decoder = new TextDecoder("utf-8", { fatal: true });

function adminError(code, message, details = {}) {
  const err = new Error(message);
  err.agentCode = code;
  Object.assign(err, details);
  return err;
}

function randomHex(byteCount = 8) {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
      const buf = new Uint8Array(byteCount);
      crypto.getRandomValues(buf);
      return Array.from(buf, b => b.toString(16).padStart(2, "0")).join("");
    }
  } catch {}
  return String(Date.now().toString(16)) + Math.random().toString(16).slice(2, 10);
}

function isAbsolutePath(rawPath, pathUtils) {
  const str = String(rawPath ?? "");
  if (!str || str.includes("\0")) {
    return false;
  }
  if (typeof pathUtils?.isAbsolute === "function") {
    try {
      return Boolean(pathUtils.isAbsolute(str));
    } catch {
      return false;
    }
  }
  return str.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(str);
}

function normalizeStringArray(value, fallback = []) {
  if (!Array.isArray(value)) {
    return [...fallback];
  }
  return value.map(item => String(item ?? "").trim()).filter(Boolean);
}

function normalizeHostname(raw) {
  return String(raw ?? "").trim().replace(/^\.+/u, "").toLowerCase();
}

function hostnameFromUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl ?? ""));
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return {
      href: parsed.href,
      origin: parsed.origin,
      host: normalizeHostname(parsed.hostname),
    };
  } catch {
    return null;
  }
}

function readSqlColumn(row, name) {
  if (!row) {
    return undefined;
  }
  if (typeof row.getResultByName === "function") {
    try {
      return row.getResultByName(name);
    } catch {
      return undefined;
    }
  }
  return row[name];
}

function toUint8Array(value) {
  if (value == null) {
    return null;
  }
  if (value instanceof Uint8Array) {
    return value;
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (Array.isArray(value)) {
    return new Uint8Array(value);
  }
  return null;
}

function buildFilterOptions(includeDomains, excludeDomains, skipTrackers) {
  return {
    include: includeDomains,
    exclude: excludeDomains,
    includeDomains,
    excludeDomains,
    include_domains: includeDomains,
    exclude_domains: excludeDomains,
    skipTrackers: Boolean(skipTrackers),
    skip_trackers: Boolean(skipTrackers),
  };
}

function matchesDomain(host, filterOpts) {
  const clean = normalizeHostname(host);
  if (!clean) {
    return false;
  }
  return Boolean(domainMatchesFilter(clean, filterOpts));
}

async function safeStat(ioUtils, filePath) {
  try {
    return await ioUtils.stat(filePath);
  } catch {
    return null;
  }
}

function isDarwinSystemSymlinkRoot(p) {
  try {
    if (typeof Services !== "undefined" && Services?.appinfo?.OS === "Darwin") {
      return p === "/tmp" || p === "/var";
    }
  } catch {}
  return false;
}

function parentPathOf(filePath, pathUtils) {
  if (typeof pathUtils?.parent === "function") {
    try {
      return pathUtils.parent(filePath);
    } catch {}
  }
  const str = String(filePath ?? "");
  if (!str || str === "/") {
    return "";
  }
  const trimmed = str.length > 1 ? str.replace(/[\\/]+$/u, "") : str;
  const idx = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (idx < 0) {
    return "";
  }
  if (idx === 0) {
    return "/";
  }
  return trimmed.slice(0, idx);
}

async function assertPathNotSymlink(filePath, label, { assertNotSymlinkFn, ioUtils, checkParents = true }) {
  if (typeof assertNotSymlinkFn === "function") {
    assertNotSymlinkFn(filePath, label, { checkParents });
  }
  const st = await safeStat(ioUtils, filePath);
  if (st && (st.type === "symlink" || st.isSymlink === true)) {
    throw adminError("symlink_rejected", `Refusing symlink ${label}: ${filePath}`);
  }
  return st;
}

async function assertFullAncestorChainNotSymlink(targetPath, label, { assertNotSymlinkFn, ioUtils, pathUtils }) {
  const seen = new Set();
  const ancestors = [];
  let cur = String(targetPath ?? "").trim();
  let steps = 0;

  while (cur && !seen.has(cur)) {
    seen.add(cur);
    ancestors.push(cur);
    const parent = parentPathOf(cur, pathUtils);
    if (!parent || parent === cur) {
      break;
    }
    steps += 1;
    if (steps > MAX_ANCESTOR_SYMLINK_DEPTH) {
      throw adminError(
        "symlink_rejected",
        `Refusing ${label}: ancestor path depth exceeds safety limit (${MAX_ANCESTOR_SYMLINK_DEPTH})`,
      );
    }
    cur = parent;
  }

  let leafStat = null;
  for (let i = ancestors.length - 1; i >= 0; i--) {
    const componentPath = ancestors[i];
    const isTarget = i === 0;
    const isFsRoot = componentPath === "/" || /^[A-Za-z]:[\\/]?$/u.test(componentPath);
    if (!isTarget && (isFsRoot || isDarwinSystemSymlinkRoot(componentPath))) {
      continue;
    }
    const st = await assertPathNotSymlink(
      componentPath,
      isTarget ? label : `${label} ancestor`,
      {
        assertNotSymlinkFn,
        ioUtils,
        checkParents: false,
      },
    );
    if (isTarget) {
      leafStat = st;
    }
  }
  return leafStat;
}

export async function assertNoSymlinkPath(rootPath, relSegments = [], io = {}) {
  const ioUtils = io.ioUtils ?? (typeof io.stat === "function" ? io : (typeof IOUtils !== "undefined" ? IOUtils : null));
  const pathUtils = io.pathUtils ?? (typeof PathUtils !== "undefined" ? PathUtils : null);
  const assertNotSymlinkFn = io.assertNotSymlinkFn ?? assertNotSymlink;
  const label = io.label ?? "Chrome profile path";

  const rootStat = await assertFullAncestorChainNotSymlink(rootPath, label, {
    assertNotSymlinkFn,
    ioUtils,
    pathUtils,
  });

  const segments = Array.isArray(relSegments) ? relSegments : [relSegments];
  if (!segments.length) {
    return { exists: rootStat !== null, path: rootPath, stat: rootStat };
  }
  if (!rootStat) {
    return { exists: false, path: rootPath, stat: null };
  }

  let current = rootPath;
  let lastStat = rootStat;
  for (const rawSeg of segments) {
    const seg = String(rawSeg ?? "").trim();
    if (!seg) {
      continue;
    }
    if (seg === "." || seg === ".." || seg.includes("/") || seg.includes("\\") || seg.includes("\0")) {
      throw adminError("invalid_params", `Invalid relative segment in Chrome profile path: ${seg}`, {
        rpcCode: -32602,
      });
    }
    current = pathUtils.join(current, seg);
    lastStat = await assertPathNotSymlink(current, `${label} (${seg})`, {
      assertNotSymlinkFn,
      ioUtils,
      checkParents: false,
    });
    if (!lastStat) {
      return { exists: false, path: current, stat: null };
    }
  }
  return { exists: true, path: current, stat: lastStat };
}

async function hasChromeMarkers(dirPath, markerSegmentLists, ctx) {
  for (const relSegments of markerSegmentLists) {
    const check = await assertNoSymlinkPath(dirPath, relSegments, {
      ...ctx,
      label: "Chrome profile marker",
    });
    if (check.exists) {
      return true;
    }
  }
  return false;
}

async function resolveEffectiveProfileDir(sourcePath, profileSubdir, ctx) {
  const { pathUtils } = ctx;
  const rootCheck = await assertNoSymlinkPath(sourcePath, [], {
    ...ctx,
    label: "Chrome source directory",
  });
  if (!rootCheck.exists || !rootCheck.stat) {
    throw adminError("not_found", `Chrome source directory not found: ${sourcePath}`);
  }
  if (rootCheck.stat.type !== "directory") {
    throw adminError("invalid_params", `Chrome source_path must be a directory: ${sourcePath}`, {
      rpcCode: -32602,
    });
  }

  const sub = String(profileSubdir ?? "Default").trim() || "Default";
  if (!PROFILE_SUBDIR_RE.test(sub) || sub.includes("..") || sub.includes("/") || sub.includes("\\")) {
    throw adminError("invalid_params", `Invalid profile_subdir: ${sub}`, { rpcCode: -32602 });
  }

  const candidateSub = pathUtils.join(sourcePath, sub);
  const subCheck = await assertNoSymlinkPath(sourcePath, [sub], {
    ...ctx,
    label: "Chrome profile subdirectory",
  });
  const subIsDir = Boolean(subCheck.exists && subCheck.stat?.type === "directory");

  // Pass 1: primary profile markers only (Default/subdir first, then source_path root).
  if (subIsDir && await hasChromeMarkers(candidateSub, PRIMARY_PROFILE_MARKERS, ctx)) {
    return candidateSub;
  }
  if (await hasChromeMarkers(sourcePath, PRIMARY_PROFILE_MARKERS, ctx)) {
    return sourcePath;
  }

  // Pass 2: secondary profile markers only if neither candidate had a primary marker.
  if (subIsDir && await hasChromeMarkers(candidateSub, SECONDARY_PROFILE_MARKERS, ctx)) {
    return candidateSub;
  }
  if (await hasChromeMarkers(sourcePath, SECONDARY_PROFILE_MARKERS, ctx)) {
    return sourcePath;
  }

  throw adminError(
    "not_found",
    `No Chrome profile artifacts (Cookies, Local Storage, Preferences, Bookmarks, History, Login Data) found in ${sourcePath} or ${candidateSub}`,
  );
}

async function copyRegularFile(rootDir, relSegments, destPath, budget, {
  ioUtils,
  pathUtils,
  assertNotSymlinkFn,
  maxFileBytes = MAX_SINGLE_DB_BYTES,
  warnings,
  label = "",
}) {
  const displayLabel = label || (Array.isArray(relSegments) ? relSegments.join("/") : String(relSegments));
  const check = await assertNoSymlinkPath(rootDir, relSegments, {
    ioUtils,
    pathUtils,
    assertNotSymlinkFn,
    label: displayLabel,
  });
  if (!check.exists || !check.stat || check.stat.type !== "regular") {
    return false;
  }
  const srcPath = check.path;
  const size = Math.max(0, Number(check.stat.size) || 0);
  if (size > maxFileBytes) {
    warnings.push(`Skipped oversized Chrome file (${size} bytes > ${maxFileBytes}): ${displayLabel}`);
    return false;
  }
  if (budget.bytes + size > budget.maxTotalBytes) {
    warnings.push(`Skipped Chrome file due to total staging cap (${budget.maxTotalBytes} bytes): ${displayLabel}`);
    return false;
  }
  if (typeof ioUtils.copy === "function") {
    await ioUtils.copy(srcPath, destPath);
  } else {
    const data = await ioUtils.read(srcPath, { maxBytes: maxFileBytes });
    await ioUtils.write(destPath, data, { mode: "overwrite" });
  }
  budget.bytes += size;
  return true;
}

async function copySqliteGroup(rootDir, relSegments, destBase, budget, ctx) {
  const leaf = relSegments[relSegments.length - 1];
  const parentSegs = relSegments.slice(0, -1);
  const copied = await copyRegularFile(rootDir, relSegments, destBase, budget, {
    ...ctx,
    label: leaf,
  });
  if (!copied) {
    return null;
  }
  for (const suffix of ["-wal", "-shm"]) {
    try {
      await copyRegularFile(rootDir, [...parentSegs, `${leaf}${suffix}`], `${destBase}${suffix}`, budget, {
        ...ctx,
        label: `${leaf}${suffix}`,
      });
    } catch (ex) {
      if (ex?.agentCode === "symlink_rejected") {
        throw ex;
      }
    }
  }
  return destBase;
}

async function copyDirectoryBounded(
  rootDir,
  relSegments,
  destDir,
  budget,
  ctx,
  depth = 0,
  dirBudget = { bytes: 0, maxBytes: MAX_SINGLE_DB_BYTES },
) {
  const { ioUtils, pathUtils, ensurePrivateDir0700Fn, warnings } = ctx;
  if (depth > MAX_DIR_DEPTH) {
    return [];
  }
  const dirCheck = await assertNoSymlinkPath(rootDir, relSegments, {
    ...ctx,
    label: `Chrome storage directory (${relSegments.join("/")})`,
  });
  if (!dirCheck.exists || !dirCheck.stat || dirCheck.stat.type !== "directory") {
    return [];
  }
  const srcDir = dirCheck.path;
  await ensurePrivateDir0700Fn(destDir);
  let children;
  try {
    children = await ioUtils.getChildren(srcDir);
  } catch {
    return [];
  }
  const copiedFiles = [];
  for (const childPath of (children ?? []).slice().sort()) {
    const leaf = pathUtils.filename(childPath);
    if (!leaf || leaf === "LOCK") {
      continue;
    }
    const childRelSegments = [...relSegments, leaf];
    const childCheck = await assertNoSymlinkPath(rootDir, childRelSegments, {
      ...ctx,
      label: `Chrome storage entry (${leaf})`,
    });
    if (!childCheck.exists || !childCheck.stat) {
      continue;
    }
    const targetPath = pathUtils.join(destDir, leaf);
    if (childCheck.stat.type === "directory") {
      const nested = await copyDirectoryBounded(
        rootDir,
        childRelSegments,
        targetPath,
        budget,
        ctx,
        depth + 1,
        dirBudget,
      );
      copiedFiles.push(...nested);
      continue;
    }
    if (childCheck.stat.type !== "regular") {
      continue;
    }
    const size = Math.max(0, Number(childCheck.stat.size) || 0);
    if (dirBudget.bytes + size > dirBudget.maxBytes) {
      warnings.push(`Skipped storage file exceeding ${dirBudget.maxBytes} byte DB cap: ${leaf}`);
      continue;
    }
    const ok = await copyRegularFile(rootDir, childRelSegments, targetPath, budget, {
      ...ctx,
      maxFileBytes: dirBudget.maxBytes - dirBudget.bytes,
      label: leaf,
    });
    if (ok) {
      dirBudget.bytes += size;
      copiedFiles.push({ name: leaf, path: targetPath });
    }
  }
  return copiedFiles;
}

async function readLevelDbFiles(copiedFiles, ioUtils) {
  const ordered = copiedFiles
    .filter(item => /\.(?:ldb|sst|log)$/iu.test(item.name))
    .sort((a, b) => {
      const aLog = a.name.toLowerCase().endsWith(".log") ? 1 : 0;
      const bLog = b.name.toLowerCase().endsWith(".log") ? 1 : 0;
      if (aLog !== bLog) return aLog - bLog;
      return a.name.localeCompare(b.name);
    });
  const out = [];
  for (const item of ordered) {
    try {
      const raw = await ioUtils.read(item.path);
      const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
      out.push({ name: item.name, bytes, data: bytes });
    } catch {}
  }
  return out;
}

async function openSqliteReadOnly(sqlite, dbPath) {
  if (!sqlite || typeof sqlite.openConnection !== "function") {
    throw adminError("storage_unavailable", "Sqlite backend is unavailable for Chrome profile import");
  }
  return sqlite.openConnection({ path: dbPath, readOnly: true });
}

async function readChromeCookies(cookiesDbPath, { sqlite, v10Key, filterOpts, nowMs, warnings, persistSessionCookies = true }) {
  const result = {
    cookies: [],
    skipped: 0,
    expired: 0,
    failedDecrypt: 0,
    domains: new Set(),
  };
  let conn = null;
  try {
    conn = await openSqliteReadOnly(sqlite, cookiesDbPath);
    let dbVersion = 0;
    try {
      const metaRows = await conn.execute("SELECT value FROM meta WHERE key = 'version'");
      const rawVer = readSqlColumn(metaRows?.[0], "value");
      dbVersion = Number(rawVer) || 0;
    } catch {}

    let rows;
    try {
      rows = await conn.execute(
        `SELECT host_key, name, value, encrypted_value, path, expires_utc,
                is_secure, is_httponly, samesite, has_expires, is_persistent,
                creation_utc, last_access_utc, source_scheme
         FROM cookies`,
      );
    } catch {
      rows = await conn.execute(
        `SELECT host_key, name, value, encrypted_value, path, expires_utc,
                is_secure, is_httponly, samesite, has_expires
         FROM cookies`,
      );
    }

    const nowSec = Math.floor(nowMs / 1000);
    for (const row of rows ?? []) {
      const rowObj = {
        host_key: readSqlColumn(row, "host_key"),
        name: readSqlColumn(row, "name"),
        value: readSqlColumn(row, "value"),
        encrypted_value: readSqlColumn(row, "encrypted_value"),
        path: readSqlColumn(row, "path"),
        expires_utc: readSqlColumn(row, "expires_utc"),
        is_secure: readSqlColumn(row, "is_secure"),
        is_httponly: readSqlColumn(row, "is_httponly"),
        samesite: readSqlColumn(row, "samesite"),
        has_expires: readSqlColumn(row, "has_expires"),
        is_persistent: readSqlColumn(row, "is_persistent"),
        creation_utc: readSqlColumn(row, "creation_utc"),
        last_access_utc: readSqlColumn(row, "last_access_utc"),
        source_scheme: readSqlColumn(row, "source_scheme"),
      };

      const rawHost = normalizeHostname(rowObj.host_key);
      if (!matchesDomain(rawHost, filterOpts)) {
        result.skipped += 1;
        continue;
      }

      let decoded;
      try {
        decoded = await decodeChromeCookieRow(rowObj, {
          key: v10Key,
          v10Key,
          dbVersion,
          nowMs,
          nowSec,
          nowSeconds: nowSec,
          persistSessionCookies: Boolean(persistSessionCookies),
        });
      } catch {
        result.failedDecrypt += 1;
        continue;
      }

      if (!decoded) {
        result.skipped += 1;
        continue;
      }

      if (decoded.ok === false) {
        const reason = String(decoded.reason ?? decoded.error ?? "").toLowerCase();
        if (reason.includes("expir")) {
          result.expired += 1;
        } else if (reason.includes("decrypt") || reason.includes("key") || reason.includes("v11")) {
          result.failedDecrypt += 1;
        } else {
          result.skipped += 1;
        }
        continue;
      }

      const cookie = decoded.cookie ?? decoded;
      if (cookie.failedDecrypt || cookie.failed_decrypt) {
        result.failedDecrypt += 1;
        continue;
      }
      if (cookie.expired) {
        result.expired += 1;
        continue;
      }
      const isSession = cookie.isSession != null
        ? Boolean(cookie.isSession)
        : cookie.session != null
          ? Boolean(cookie.session)
          : false;
      const rawExpiry = Number(cookie.expiry ?? cookie.expires ?? cookie.expirationDate ?? 0);
      const expiry = rawExpiry > 1e11 ? Math.floor(rawExpiry / 1000) : Math.floor(rawExpiry);
      if (!isSession && expiry > 0 && expiry <= nowSec) {
        result.expired += 1;
        continue;
      }
      const cookieHost = cookie.host ?? cookie.domain;
      if (!cookieHost || !cookie.name) {
        result.skipped += 1;
        continue;
      }
      result.cookies.push(cookie);
      result.domains.add(normalizeHostname(cookieHost));
    }
  } catch (ex) {
    warnings.push(`Unable to read Chrome Cookies database: ${ex?.message ?? ex}`);
  } finally {
    if (conn) {
      try {
        await conn.close();
      } catch {}
    }
  }
  return result;
}

async function readChromeHistory(historyDbPath, { sqlite, filterOpts, warnings }) {
  const visits = [];
  let skipped = 0;
  const domains = new Set();
  const seen = new Set();
  let conn = null;
  try {
    conn = await openSqliteReadOnly(sqlite, historyDbPath);
    const historyParams = {
      httpPrefix: "http://%",
      httpsPrefix: "https://%",
      limit: MAX_HISTORY_VISITS,
    };
    let rows;
    try {
      rows = await conn.execute(
        `SELECT u.url AS url, u.title AS title, COALESCE(v.visit_time, u.last_visit_time) AS visit_time
         FROM urls u
         LEFT JOIN visits v ON v.url = u.id
         WHERE u.url LIKE :httpPrefix OR u.url LIKE :httpsPrefix
         ORDER BY visit_time DESC
         LIMIT :limit`,
        historyParams,
      );
    } catch {
      rows = await conn.execute(
        `SELECT url, title, last_visit_time AS visit_time
         FROM urls
         WHERE url LIKE :httpPrefix OR url LIKE :httpsPrefix
         ORDER BY last_visit_time DESC
         LIMIT :limit`,
        historyParams,
      );
    }
    for (const row of rows ?? []) {
      if (visits.length >= MAX_HISTORY_VISITS) {
        break;
      }
      const rawUrl = String(readSqlColumn(row, "url") ?? "").trim();
      const parsed = hostnameFromUrl(rawUrl);
      if (!parsed || !matchesDomain(parsed.host, filterOpts)) {
        skipped += 1;
        continue;
      }
      const rawTime = Number(readSqlColumn(row, "visit_time") ?? 0);
      const unixSec = rawTime > 0 ? Number(webkitMicrosToUnixSeconds(rawTime)) : 0;
      const timeMs = Number.isFinite(unixSec) && unixSec > 0 ? Math.floor(unixSec * 1000) : Date.now();
      const dedupKey = `${parsed.href}\0${Math.floor(timeMs / 1000)}`;
      if (seen.has(dedupKey)) {
        skipped += 1;
        continue;
      }
      seen.add(dedupKey);
      visits.push({
        url: parsed.href,
        title: String(readSqlColumn(row, "title") ?? ""),
        time: timeMs,
      });
      domains.add(parsed.host);
    }
  } catch (ex) {
    warnings.push(`Unable to read Chrome History database: ${ex?.message ?? ex}`);
  } finally {
    if (conn) {
      try {
        await conn.close();
      } catch {}
    }
  }
  return { visits, skipped, domains };
}

async function readChromeLogins(loginsDbPath, { sqlite, v10Key, filterOpts, warnings }) {
  const logins = [];
  let skipped = 0;
  let failedV10Decrypt = 0;
  let unsupportedEncoding = 0;
  const domains = new Set();
  let conn = null;
  try {
    conn = await openSqliteReadOnly(sqlite, loginsDbPath);
    const rows = await conn.execute(
      `SELECT origin_url, action_url, username_value, password_value, blacklisted_by_user
       FROM logins`,
    );
    for (const row of rows ?? []) {
      if (Number(readSqlColumn(row, "blacklisted_by_user") ?? 0) !== 0) {
        skipped += 1;
        continue;
      }
      const rawOriginUrl = String(readSqlColumn(row, "origin_url") ?? "").trim();
      const parsed = hostnameFromUrl(rawOriginUrl);
      if (!parsed || !matchesDomain(parsed.host, filterOpts)) {
        skipped += 1;
        continue;
      }
      const username = String(readSqlColumn(row, "username_value") ?? "");
      const rawPassword = readSqlColumn(row, "password_value");
      let password = "";
      if (typeof rawPassword === "string") {
        if (CONTROL_BYTE_RE.test(rawPassword)) {
          unsupportedEncoding += 1;
          skipped += 1;
          continue;
        }
        password = rawPassword;
      } else {
        const pwBytes = toUint8Array(rawPassword);
        if (pwBytes && pwBytes.byteLength > 0) {
          const prefix = pwBytes.byteLength >= 3
            ? String.fromCharCode(pwBytes[0], pwBytes[1], pwBytes[2])
            : "";
          if (prefix === "v10") {
            try {
              const decrypted = await decryptChromeLinuxV10(pwBytes, { key: v10Key });
              let plain = "";
              if (typeof decrypted === "string") {
                plain = decrypted;
              } else if (decrypted instanceof Uint8Array) {
                plain = fatalUtf8Decoder.decode(decrypted);
              } else if (decrypted && decrypted.ok === true && typeof decrypted.value === "string") {
                plain = decrypted.value;
              } else if (decrypted && typeof decrypted.plaintext === "string") {
                plain = decrypted.plaintext;
              }
              if (!plain || CONTROL_BYTE_RE.test(plain)) {
                failedV10Decrypt += 1;
                skipped += 1;
                continue;
              }
              password = plain;
            } catch {
              failedV10Decrypt += 1;
              skipped += 1;
              continue;
            }
          } else if (ENCRYPTED_PW_PREFIX_RE.test(prefix)) {
            unsupportedEncoding += 1;
            skipped += 1;
            continue;
          } else {
            let decodedPlain;
            try {
              decodedPlain = fatalUtf8Decoder.decode(pwBytes);
            } catch {
              unsupportedEncoding += 1;
              skipped += 1;
              continue;
            }
            if (CONTROL_BYTE_RE.test(decodedPlain)) {
              unsupportedEncoding += 1;
              skipped += 1;
              continue;
            }
            password = decodedPlain;
          }
        }
      }
      if (!password) {
        skipped += 1;
        continue;
      }
      let formActionOrigin = "";
      const rawAction = String(readSqlColumn(row, "action_url") ?? "").trim();
      if (rawAction) {
        const actionParsed = hostnameFromUrl(rawAction);
        if (actionParsed) {
          formActionOrigin = actionParsed.origin;
        }
      }
      logins.push({
        origin: parsed.origin,
        formActionOrigin,
        username,
        password,
        host: parsed.host,
      });
      domains.add(parsed.host);
    }
    if (unsupportedEncoding > 0) {
      warnings.push(
        `unsupported_password_encoding: skipped ${unsupportedEncoding} Chrome login(s) that could not be decrypted or had unsupported binary/non-UTF-8 encoding`,
      );
    }
    if (failedV10Decrypt > 0) {
      warnings.push(`Skipped ${failedV10Decrypt} Chrome login(s) that could not be decrypted with the Linux v10 key`);
    }
  } catch (ex) {
    warnings.push(`Unable to read Chrome Login Data database: ${ex?.message ?? ex}`);
  } finally {
    if (conn) {
      try {
        await conn.close();
      } catch {}
    }
  }
  return { logins, skipped, domains };
}

function isVaultUnlocked(hooks) {
  try {
    let token = null;
    if (typeof hooks.tokenResolver === "function") {
      token = hooks.tokenResolver();
    } else if (typeof Cc !== "undefined" && typeof Ci !== "undefined" && Ci.nsIPKCS11Token) {
      token = Cc["@mozilla.org/security/internalkeytoken;1"].createInstance(Ci.nsIPKCS11Token);
    }
    if (!token) {
      return true;
    }
    if (!token.hasPassword) {
      return true;
    }
    return Boolean(token.isLoggedIn);
  } catch {
    return false;
  }
}

function buildLoginInfo(entry, brandUuid, hooks) {
  if (typeof hooks.loginInfoFactory === "function") {
    return hooks.loginInfoFactory({ ...entry, brandUuid });
  }
  if (typeof Cc !== "undefined" && typeof Ci !== "undefined" && Ci.nsILoginInfo) {
    const login = Cc["@mozilla.org/login-manager/loginInfo;1"].createInstance(Ci.nsILoginInfo);
    login.init(entry.origin, entry.formActionOrigin ?? "", null, entry.username ?? "", entry.password, "", "");
    if (Ci.nsILoginMetaInfo && typeof login.QueryInterface === "function") {
      login.QueryInterface(Ci.nsILoginMetaInfo).stratacatBrandUuid = brandUuid;
    } else {
      login.stratacatBrandUuid = brandUuid;
    }
    return login;
  }
  return {
    origin: entry.origin,
    formActionOrigin: entry.formActionOrigin ?? "",
    httpRealm: null,
    username: entry.username ?? "",
    password: entry.password,
    usernameField: "",
    passwordField: "",
    stratacatBrandUuid: brandUuid,
  };
}

function findBrandInCatalogList(brands, brandName) {
  const key = String(brandName ?? "").trim();
  if (!key) {
    return null;
  }
  const lower = key.toLowerCase();
  return (
    brands.find(b => String(b?.uuid ?? "").trim().toLowerCase() === lower) ??
    brands.find(b => String(b?.name ?? "").trim().toLowerCase() === lower) ??
    brands.find(b => String(b?.slug ?? "").trim().toLowerCase() === lower) ??
    brands.find(b => {
      const derived = normalizedBrandSlug(b?.name);
      return Boolean(derived && derived === lower);
    }) ??
    null
  );
}

function resolveBrandSlug(brand, fallbackName) {
  const rawSlug = typeof brand?.slug === "string" ? brand.slug.trim() : "";
  if (rawSlug && rawSlug.toLowerCase() !== String(brand?.uuid ?? "").toLowerCase()) {
    return rawSlug;
  }
  return normalizedBrandSlug(brand?.name ?? fallbackName) || brand?.uuid || "";
}

function isBrandContextBlocked(brand, { brandRouter, tunnelManager, isContextBlockedFn }) {
  const uci = brand?.userContextId;
  if (typeof isContextBlockedFn === "function" && isContextBlockedFn(uci, brand)) {
    return true;
  }
  if (brandRouter?.isContextBlocked?.(uci)) {
    return true;
  }
  if (tunnelManager?.isContextBlocked?.(uci)) {
    return true;
  }
  if (tunnelManager?.getBlockDetails?.(uci)?.blocked) {
    return true;
  }
  if (brand?.uuid && tunnelManager?.getTunnelStatus?.(brand.uuid) === "blocked") {
    return true;
  }
  return false;
}

function resolveVerifiedLoginScope(brandLoginScope, targetBrand) {
  if (!brandLoginScope || !targetBrand?.uuid) {
    return null;
  }
  const uci = Number(targetBrand.userContextId);
  if (!Number.isInteger(uci) || uci <= 0) {
    return null;
  }
  let scope = null;
  try {
    if (typeof brandLoginScope.scopeForUserContext === "function") {
      scope = brandLoginScope.scopeForUserContext(uci);
    } else if (typeof brandLoginScope.scopeForBrowsingContext === "function") {
      const syntheticBc = {
        usePrivateBrowsing: false,
        originAttributes: { userContextId: uci },
      };
      syntheticBc.top = syntheticBc;
      scope = brandLoginScope.scopeForBrowsingContext(syntheticBc);
    }
  } catch {
    return null;
  }
  if (!scope || typeof scope !== "object" || scope.brandUuid !== targetBrand.uuid) {
    return null;
  }
  return scope;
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

function isBrandPermittedByLiveAcl(acl, brand, allBrands = []) {
  return isBrandAllowedByAclWithCatalog(acl, brand, allBrands);
}

const FATAL_IMPORT_GUARD_CODES = new Set([
  "invalid_token",
  "unauthorized_scope",
  "vpn_blocked",
  "vpn_provenance_mismatch",
  "brand_not_found",
]);

function assertLiveImportAuthorization(
  hooks,
  { targetBrand = null, requireGlobal = false, stage = "import", allBrands = null } = {},
) {
  const meta = hooks?.meta ?? null;
  const isManagementActiveFn =
    typeof hooks?.isManagementActive === "function"
      ? hooks.isManagementActive
      : typeof meta?.isManagementActive === "function"
        ? meta.isManagementActive
        : null;
  if (isManagementActiveFn && !isManagementActiveFn()) {
    throw adminError(
      "unauthorized_scope",
      `Management mode is disabled or no longer active during Chrome profile ${stage}`,
      { rpcCode: -32001 },
    );
  }
  const isAuthActiveFn =
    typeof hooks?.isAuthActive === "function"
      ? hooks.isAuthActive
      : typeof meta?.isAuthActive === "function"
        ? meta.isAuthActive
        : null;
  if (isAuthActiveFn && !isAuthActiveFn()) {
    throw adminError(
      "invalid_token",
      `Client authentication token was revoked or closed during Chrome profile ${stage}`,
      { rpcCode: -32001 },
    );
  }
  const getClientAclFn =
    typeof hooks?.getClientAcl === "function"
      ? hooks.getClientAcl
      : typeof meta?.getClientAcl === "function"
        ? meta.getClientAcl
        : null;
  const hadClientAcl = Boolean(
    meta?.authScope === "client_acl" ||
    meta?.clientAcl ||
    hooks?.clientAcl,
  );
  const liveAcl = getClientAclFn
    ? getClientAclFn()
    : (hooks?.clientAcl ?? meta?.clientAcl ?? null);
  if (hadClientAcl && !liveAcl) {
    throw adminError(
      "invalid_token",
      `Client ACL token was revoked or rotated during Chrome profile ${stage}`,
      { rpcCode: -32001 },
    );
  }
  if (!liveAcl) {
    return;
  }
  const scopes = Array.isArray(liveAcl.scopes) ? liveAcl.scopes : [];
  if (!scopes.includes("management")) {
    throw adminError(
      "unauthorized_scope",
      `Client ${liveAcl.client ?? "token"} no longer holds management scope for Chrome profile ${stage}`,
      { rpcCode: -32001 },
    );
  }
  if (requireGlobal) {
    if (!isStandaloneWildcardAcl(liveAcl)) {
      throw adminError(
        "unauthorized_scope",
        `Brand-scoped client ${liveAcl.client ?? "token"} is not authorized to create a new brand during Chrome profile ${stage}`,
        { rpcCode: -32001 },
      );
    }
    return;
  }
  if (targetBrand && !isBrandPermittedByLiveAcl(liveAcl, targetBrand, allBrands ?? [])) {
    throw adminError(
      "unauthorized_scope",
      `Client ${liveAcl.client ?? "token"} is no longer authorized to import Chrome profile into brand ${targetBrand.name ?? targetBrand.uuid}`,
      { rpcCode: -32001 },
    );
  }
}

export const BrandChromeImporter = {
  async importChromeProfile(params = {}, hooks = {}) {
    const ioUtils = hooks.ioUtils ?? (typeof IOUtils !== "undefined" ? IOUtils : null);
    const pathUtils = hooks.pathUtils ?? (typeof PathUtils !== "undefined" ? PathUtils : null);
    const sqlite = hooks.sqlite ?? lazy.Sqlite ?? null;
    const services = hooks.services ?? (typeof Services !== "undefined" ? Services : null);
    const placesUtils = hooks.placesUtils ?? lazy.PlacesUtils ?? null;
    const brandBookmarks = hooks.brandBookmarks ?? lazy.BrandBookmarks ?? null;
    const brandActivityStore = hooks.brandActivityStore ?? lazy.BrandActivityStore ?? null;
    const brandCatalog = hooks.brandCatalog ?? BrandCatalog;
    const brandRouter = hooks.brandRouter ?? BrandRouter;
    const tunnelManager = hooks.tunnelManager ?? lazy.BrandTunnelManager ?? null;
    const isContextBlockedFn = typeof hooks.isContextBlocked === "function" ? hooks.isContextBlocked : null;
    const brandLoginScope = hooks.brandLoginScope ?? lazy.BrandLoginScope ?? null;
    const admin = hooks.admin ?? BrandAgentAdmin;
    const writeCookies = hooks.writeCookies ?? writeCookiesForContext;
    const writeLocalStorage = hooks.writeLocalStorage ?? writeLocalStorageToBrand;
    const writeIndexedDB = hooks.writeIndexedDB ?? writeIndexedDBToBrand;
    const assertNotSymlinkFn = hooks.assertNotSymlinkFn ?? assertNotSymlink;
    const ensurePrivateDir0700Fn = hooks.ensurePrivateDir0700Fn ?? ensurePrivateDir0700;
    const nowFn = typeof hooks.now === "function" ? hooks.now : () => Date.now();

    if (!ioUtils || !pathUtils) {
      throw adminError("internal_error", "IOUtils/PathUtils are unavailable in this runtime");
    }

    const sourcePath = String(params?.source_path ?? "").trim();
    const brandName = String(params?.brand_name ?? "").trim();
    const profileSubdir = params?.profile_subdir ?? "Default";
    const includeDomains = normalizeStringArray(params?.include_domains, []);
    const excludeDomains = normalizeStringArray(params?.exclude_domains, []);
    const skipTrackers = Boolean(params?.skip_trackers);
    const overwrite = Boolean(params?.overwrite);
    const enableAgent = params?.enable_agent !== false;
    const persistSessionCookies = params?.persist_session_cookies !== false;
    const hasExplicitNavigateAllow = Boolean(
      params &&
      typeof params === "object" &&
      Object.hasOwn(params, "navigate_allow") &&
      params.navigate_allow !== undefined,
    );
    const navigateAllow = hasExplicitNavigateAllow
      ? normalizeStringArray(params.navigate_allow, [])
      : ["*"];
    const expectedBrandUuid =
      typeof hooks.expectedBrandUuid === "string" && hooks.expectedBrandUuid.trim()
        ? hooks.expectedBrandUuid.trim()
        : null;
    const importBookmarks = params?.import_bookmarks !== false;
    const importHistory = params?.import_history !== false;
    const importLogins = params?.import_logins !== false;
    const importStorage = params?.import_storage !== false;
    const dryRun = Boolean(params?.dry_run);

    if (!sourcePath || !isAbsolutePath(sourcePath, pathUtils)) {
      throw adminError("invalid_params", "brand.import_chrome requires an absolute source_path", {
        rpcCode: -32602,
      });
    }
    if (!brandName) {
      throw adminError("invalid_params", "brand.import_chrome requires a non-empty brand_name", {
        rpcCode: -32602,
      });
    }

    // Re-check live auth before touching or staging source profile files.
    assertLiveImportAuthorization(hooks, { stage: "pre-staging" });

    const warnings = [];
    const filterOpts = buildFilterOptions(includeDomains, excludeDomains, skipTrackers);
    const ctx = {
      ioUtils,
      pathUtils,
      assertNotSymlinkFn,
      ensurePrivateDir0700Fn,
      warnings,
    };

    const effectiveDir = await resolveEffectiveProfileDir(sourcePath, profileSubdir, ctx);
    const tempBase = pathUtils.tempDir;
    if (!tempBase) {
      throw adminError("internal_error", "PathUtils.tempDir is unavailable");
    }
    const tempDir = pathUtils.join(tempBase, `stratacat-chrome-import-${randomHex(8)}`);
    await ensurePrivateDir0700Fn(tempDir);

    const budget = { bytes: 0, maxTotalBytes: MAX_TOTAL_COPY_BYTES };
    const allDomains = new Set();

    let cookiesSummary = { imported: 0, skipped: 0, expired: 0, failed_decrypt: 0, domains: [] };
    let localStorageSummary = { origins: 0, keys: 0, skipped_domains: 0, skipped_entries: 0 };
    let indexedDBSummary = { origins: 0, databases: 0, records: 0, skipped_records: 0, skipped_domains: 0 };
    let bookmarksSummary = { imported: 0, skipped: 0 };
    let historySummary = { imported: 0, skipped: 0 };
    let loginsSummary = { imported: 0, skipped: 0 };

    let targetBrand = null;
    let brandCreated = false;

    try {
      const nowMs = nowFn();

      // 1. Copy required source files non-destructively into tempDir.
      const networkCookiesCheck = await assertNoSymlinkPath(effectiveDir, ["Network", "Cookies"], {
        ...ctx,
        label: "Chrome Cookies",
      });
      const copiedCookiesPath = networkCookiesCheck.exists
        ? await copySqliteGroup(
          effectiveDir,
          ["Network", "Cookies"],
          pathUtils.join(tempDir, "Cookies"),
          budget,
          ctx,
        )
        : await copySqliteGroup(
          effectiveDir,
          ["Cookies"],
          pathUtils.join(tempDir, "Cookies"),
          budget,
          ctx,
        );

      let copiedBookmarksPath = null;
      if (importBookmarks) {
        const bmDest = pathUtils.join(tempDir, "Bookmarks");
        if (await copyRegularFile(effectiveDir, ["Bookmarks"], bmDest, budget, { ...ctx, label: "Bookmarks" })) {
          copiedBookmarksPath = bmDest;
        }
      }

      let copiedHistoryPath = null;
      if (importHistory) {
        copiedHistoryPath = await copySqliteGroup(
          effectiveDir,
          ["History"],
          pathUtils.join(tempDir, "History"),
          budget,
          ctx,
        );
      }

      let copiedLoginsPath = null;
      if (importLogins) {
        copiedLoginsPath = await copySqliteGroup(
          effectiveDir,
          ["Login Data"],
          pathUtils.join(tempDir, "Login Data"),
          budget,
          ctx,
        );
      }

      let copiedLsFiles = [];
      const copiedIdbOrigins = [];
      if (importStorage) {
        const lsCheck = await assertNoSymlinkPath(effectiveDir, ["Local Storage", "leveldb"], {
          ...ctx,
          label: "Chrome Local Storage",
        });
        if (lsCheck.exists && lsCheck.stat?.type === "directory") {
          copiedLsFiles = await copyDirectoryBounded(
            effectiveDir,
            ["Local Storage", "leveldb"],
            pathUtils.join(tempDir, "localstorage_leveldb"),
            budget,
            ctx,
          );
        }

        const idbCheck = await assertNoSymlinkPath(effectiveDir, ["IndexedDB"], {
          ...ctx,
          label: "Chrome IndexedDB",
        });
        if (idbCheck.exists && idbCheck.stat?.type === "directory") {
          let idbChildren = [];
          try {
            idbChildren = await ioUtils.getChildren(idbCheck.path);
          } catch {}
          for (const childDir of (idbChildren ?? []).slice().sort()) {
            const leaf = pathUtils.filename(childDir);
            if (!leaf || !leaf.endsWith(".indexeddb.leveldb")) {
              continue;
            }
            const origin = chromeOriginDirToOrigin(leaf);
            const parsedOrigin = hostnameFromUrl(origin);
            if (!parsedOrigin) {
              indexedDBSummary.skipped_domains += 1;
              continue;
            }
            if (!matchesDomain(parsedOrigin.host, filterOpts)) {
              indexedDBSummary.skipped_domains += 1;
              continue;
            }
            const destOriginDir = pathUtils.join(tempDir, "indexeddb", leaf);
            const files = await copyDirectoryBounded(effectiveDir, ["IndexedDB", leaf], destOriginDir, budget, ctx);
            if (files.length > 0) {
              copiedIdbOrigins.push({ origin: parsedOrigin.origin, host: parsedOrigin.host, files });
            }
          }
        }
      }

      // 2. Derive Linux v10 key lazily only if we have Cookies or Login Data.
      let v10Key = null;
      if (copiedCookiesPath || copiedLoginsPath) {
        v10Key = hooks.v10Key ?? await deriveChromeLinuxV10Key();
      }

      // 3. Decode copied artifacts in memory.
      let decodedCookies = [];
      if (copiedCookiesPath) {
        const cRes = await readChromeCookies(copiedCookiesPath, {
          sqlite,
          v10Key,
          filterOpts,
          nowMs,
          warnings,
          persistSessionCookies,
        });
        decodedCookies = cRes.cookies;
        cookiesSummary.skipped += cRes.skipped;
        cookiesSummary.expired += cRes.expired;
        cookiesSummary.failed_decrypt += cRes.failedDecrypt;
        for (const d of cRes.domains) {
          allDomains.add(d);
        }
      }

      const filteredLocalStorage = {};
      if (importStorage && copiedLsFiles.length > 0) {
        try {
          const levelDbInputs = await readLevelDbFiles(copiedLsFiles, ioUtils);
          const parsedLs = await parseChromeLocalStorage(levelDbInputs);
          const rawMap = parsedLs?.localStorage ?? parsedLs?.entries ?? parsedLs?.origins ?? parsedLs ?? {};
          const lsSkipped = parsedLs?.stats?.skipped_entries ?? parsedLs?.skipped_entries;
          if (typeof lsSkipped === "number") {
            localStorageSummary.skipped_entries += lsSkipped;
          }
          if (Array.isArray(parsedLs?.warnings)) {
            warnings.push(...parsedLs.warnings);
          }
          for (const [rawOrigin, entries] of Object.entries(rawMap)) {
            const parsedOrigin = hostnameFromUrl(rawOrigin);
            if (!parsedOrigin || !entries || typeof entries !== "object" || Array.isArray(entries)) {
              localStorageSummary.skipped_domains += 1;
              continue;
            }
            if (!matchesDomain(parsedOrigin.host, filterOpts)) {
              localStorageSummary.skipped_domains += 1;
              continue;
            }
            const keyCount = Object.keys(entries).length;
            if (!keyCount) {
              continue;
            }
            filteredLocalStorage[parsedOrigin.origin] = entries;
            allDomains.add(parsedOrigin.host);
          }
        } catch (ex) {
          warnings.push(`Unable to parse Chrome localStorage: ${ex?.message ?? ex}`);
        }
      }

      const filteredIndexedDB = {};
      if (importStorage && copiedIdbOrigins.length > 0) {
        for (const item of copiedIdbOrigins) {
          try {
            const levelDbInputs = await readLevelDbFiles(item.files, ioUtils);
            const parsedIdb = await parseChromeIndexedDB([{ origin: item.origin, files: levelDbInputs }], filterOpts);
            const idbByOrigin = parsedIdb?.indexedDB && typeof parsedIdb.indexedDB === "object"
              ? parsedIdb.indexedDB[item.origin]
              : null;
            const dbList = Array.isArray(idbByOrigin)
              ? idbByOrigin
              : Array.isArray(parsedIdb)
                ? parsedIdb
                : (Array.isArray(parsedIdb?.databases) ? parsedIdb.databases : []);
            const idbSkipped = parsedIdb?.stats?.skipped_records ?? parsedIdb?.skipped_records;
            if (typeof idbSkipped === "number") {
              indexedDBSummary.skipped_records += idbSkipped;
            }
            if (Array.isArray(parsedIdb?.warnings)) {
              warnings.push(...parsedIdb.warnings);
            }
            if (dbList.length > 0) {
              filteredIndexedDB[item.origin] = dbList;
              allDomains.add(item.host);
            }
          } catch (ex) {
            warnings.push(`Unable to parse Chrome IndexedDB for ${item.origin}: ${ex?.message ?? ex}`);
          }
        }
      }

      const decodedBookmarks = [];
      if (copiedBookmarksPath) {
        try {
          const rawJsonText = await ioUtils.readUTF8(copiedBookmarksPath);
          const parsedBm = parseChromeBookmarksJson(rawJsonText);
          const items = Array.isArray(parsedBm)
            ? parsedBm
            : (Array.isArray(parsedBm?.bookmarks) ? parsedBm.bookmarks : []);
          for (const bm of items) {
            const parsedUrl = hostnameFromUrl(bm?.url);
            if (!parsedUrl || !matchesDomain(parsedUrl.host, filterOpts)) {
              bookmarksSummary.skipped += 1;
              continue;
            }
            decodedBookmarks.push({
              url: parsedUrl.href,
              title: String(bm?.title ?? "").trim() || parsedUrl.href,
              host: parsedUrl.host,
            });
            allDomains.add(parsedUrl.host);
          }
        } catch (ex) {
          warnings.push(`Unable to parse Chrome Bookmarks: ${ex?.message ?? ex}`);
        }
      }

      let decodedHistory = [];
      if (copiedHistoryPath) {
        const hRes = await readChromeHistory(copiedHistoryPath, { sqlite, filterOpts, warnings });
        decodedHistory = hRes.visits;
        historySummary.skipped += hRes.skipped;
        for (const d of hRes.domains) {
          allDomains.add(d);
        }
      }

      let decodedLogins = [];
      if (copiedLoginsPath) {
        const lRes = await readChromeLogins(copiedLoginsPath, { sqlite, v10Key, filterOpts, warnings });
        decodedLogins = lRes.logins;
        loginsSummary.skipped += lRes.skipped;
        for (const d of lRes.domains) {
          allDomains.add(d);
        }
      }

      // 4. Resolve target brand (read-only during dry_run; create/update otherwise).
      let existingBrand = null;
      if (typeof brandCatalog.init === "function") {
        await brandCatalog.init();
      }
      const catalogBrands =
        typeof brandCatalog.listBrands === "function"
          ? ((await brandCatalog.listBrands()) ?? [])
          : (brandCatalog.getCachedBrands?.() ?? []);
      if (expectedBrandUuid) {
        existingBrand = await brandCatalog.getBrand(expectedBrandUuid);
        if (!existingBrand || existingBrand.uuid !== expectedBrandUuid) {
          throw adminError(
            "brand_not_found",
            `Bound target brand ${expectedBrandUuid} no longer exists or changed identity during staging`,
          );
        }
      } else {
        existingBrand = findBrandInCatalogList(catalogBrands, brandName);
      }
      assertLiveImportAuthorization(hooks, {
        targetBrand: existingBrand,
        requireGlobal: !existingBrand,
        stage: "pre-commit",
        allBrands: catalogBrands,
      });
      const importingCookiesOrStorage =
        decodedCookies.length > 0 ||
        Object.keys(filteredLocalStorage).length > 0 ||
        Object.keys(filteredIndexedDB).length > 0;
      if (dryRun) {
        targetBrand = existingBrand;
        cookiesSummary.imported = decodedCookies.length;
        cookiesSummary.domains = [...new Set(decodedCookies.map(c => normalizeHostname(c.host ?? c.domain)))].sort();

        const lsOrigins = Object.keys(filteredLocalStorage);
        localStorageSummary.origins = lsOrigins.length;
        localStorageSummary.keys = lsOrigins.reduce((sum, origin) => sum + Object.keys(filteredLocalStorage[origin]).length, 0);

        const idbOrigins = Object.keys(filteredIndexedDB);
        indexedDBSummary.origins = idbOrigins.length;
        for (const dbList of Object.values(filteredIndexedDB)) {
          indexedDBSummary.databases += dbList.length;
          for (const dbSpec of dbList) {
            for (const storeSpec of dbSpec?.stores ?? []) {
              indexedDBSummary.records += (storeSpec?.records ?? []).length;
            }
          }
        }
        bookmarksSummary.imported = decodedBookmarks.length;
        historySummary.imported = decodedHistory.length;
        loginsSummary.imported = decodedLogins.length;
      } else {
        const assertMutationAuthorized = async ({
          stage,
          requireGlobal = false,
          checkVpnProvenance = false,
          boundUuid = expectedBrandUuid ?? targetBrand?.uuid ?? null,
        } = {}) => {
          if (requireGlobal) {
            assertLiveImportAuthorization(hooks, {
              targetBrand: null,
              requireGlobal: true,
              stage,
            });
            return null;
          }
          if (!boundUuid) {
            throw adminError("brand_not_found", `Target brand ${brandName} is missing a canonical UUID`);
          }
          const latestBrand = await brandCatalog.getBrand(boundUuid);
          if (!latestBrand || latestBrand.uuid !== boundUuid) {
            throw adminError(
              "brand_not_found",
              `Target brand ${boundUuid} no longer exists or changed identity before ${stage}`,
            );
          }
          const latestCatalogBrands =
            typeof brandCatalog.listBrands === "function"
              ? ((await brandCatalog.listBrands()) ?? [])
              : (brandCatalog.getCachedBrands?.() ?? []);
          assertLiveImportAuthorization(hooks, {
            targetBrand: latestBrand,
            stage,
            allBrands: latestCatalogBrands,
          });
          const isBlocked = isBrandContextBlocked(latestBrand, {
            brandRouter,
            tunnelManager,
            isContextBlockedFn,
          });
          if (isBlocked || checkVpnProvenance) {
            const provCheck = checkVpnProvenanceForImport({
              targetBrand: latestBrand,
              sourceProvenance: null,
              provenanceAck: params?.provenance_ack ?? null,
              isContextBlocked: isBlocked,
            });
            if (!provCheck.ok) {
              throw adminError(provCheck.code, provCheck.reason, { agentData: provCheck.details });
            }
          }
          targetBrand = latestBrand;
          return latestBrand;
        };

        if (existingBrand) {
          const freshExisting = await assertMutationAuthorized({
            stage: "brand-update",
            boundUuid: existingBrand.uuid,
            checkVpnProvenance: importingCookiesOrStorage,
          });
          brandCreated = false;
          const patch = {};
          const agentPatch = {};
          if (enableAgent && freshExisting.agentAllowed !== true) {
            agentPatch.enabled = true;
          }
          if (hasExplicitNavigateAllow) {
            agentPatch.navigate_allow = navigateAllow;
          }
          if (persistSessionCookies && freshExisting.persistSessionCookies !== true) {
            agentPatch.persist_session_cookies = true;
            patch.privacy = { persist_session_cookies: true };
          }
          if (Object.keys(agentPatch).length > 0) {
            patch.agent = agentPatch;
          }
          if (Object.keys(patch).length > 0) {
            await admin.updateBrand({ brand: freshExisting.uuid, patch }, hooks);
          }
        } else {
          await assertMutationAuthorized({
            stage: "brand-create",
            requireGlobal: true,
          });
          const createdRes = await admin.createBrand({
            name: brandName,
            agent: {
              enabled: enableAgent,
              navigate_allow: navigateAllow,
              persist_session_cookies: persistSessionCookies,
            },
            privacy: {
              persist_session_cookies: persistSessionCookies,
            },
          }, hooks);
          brandCreated = true;
          targetBrand = (await brandCatalog.getBrand(createdRes.brand.uuid)) ?? {
            uuid: createdRes.brand.uuid,
            name: createdRes.brand.name,
            slug: createdRes.brand.slug,
            userContextId: createdRes.brand.user_context_id,
          };
        }

        // Re-fetch by canonical UUID immediately before any state write and re-run ACL,
        // kill-switch, and VPN provenance checks to close post-update TOCTOU windows.
        await assertMutationAuthorized({
          stage: "post-update",
          checkVpnProvenance: importingCookiesOrStorage,
        });

        // 5a. Write cookies and immediately flush session cookie persistence.
        if (decodedCookies.length > 0) {
          await assertMutationAuthorized({
            stage: "cookies-write",
            checkVpnProvenance: true,
          });
          const writeRes = writeCookies(targetBrand.userContextId, decodedCookies, {
            overwrite,
            persistSessionCookies,
            now: nowMs,
            ...(hooks.cookieManager ? { cookieManager: hooks.cookieManager } : {}),
          });
          cookiesSummary.imported = writeRes.imported;
          cookiesSummary.skipped += writeRes.skipped;
          cookiesSummary.domains = Array.isArray(writeRes.domains)
            ? [...new Set(writeRes.domains.map(normalizeHostname))].sort()
            : [];
          if (typeof hooks.cookiePersistence?.flush === "function") {
            await hooks.cookiePersistence.flush(targetBrand.uuid);
          } else if (typeof hooks.cookiePersistence?.flushBrandSessionCookies === "function") {
            await hooks.cookiePersistence.flushBrandSessionCookies(targetBrand.uuid);
          } else if (typeof lazy.BrandAgentManager?._flushBrandSessionCookies === "function") {
            await lazy.BrandAgentManager._flushBrandSessionCookies(targetBrand.uuid);
          }
        }

        // 5b. Write localStorage.
        if (Object.keys(filteredLocalStorage).length > 0) {
          await assertMutationAuthorized({
            stage: "localStorage-write",
            checkVpnProvenance: true,
          });
          try {
            const lsRes = writeLocalStorage(targetBrand, filteredLocalStorage, { overwrite });
            localStorageSummary.origins = (lsRes.origins ?? []).length;
            localStorageSummary.keys = Number(lsRes.imported_keys) || 0;
            localStorageSummary.skipped_entries += Number(lsRes.skipped_keys) || 0;
          } catch (ex) {
            if (FATAL_IMPORT_GUARD_CODES.has(ex?.agentCode)) {
              throw ex;
            }
            warnings.push(`Failed writing localStorage to brand: ${ex?.message ?? ex}`);
          }
        }

        // 5c. Write IndexedDB.
        if (Object.keys(filteredIndexedDB).length > 0) {
          await assertMutationAuthorized({
            stage: "indexedDB-write",
            checkVpnProvenance: true,
          });
          try {
            const idbRes = await writeIndexedDB(targetBrand, filteredIndexedDB, { overwrite });
            indexedDBSummary.origins = (idbRes.origins ?? []).length;
            indexedDBSummary.databases = Number(idbRes.imported_databases) || 0;
            indexedDBSummary.records = Number(idbRes.imported_records) || 0;
            indexedDBSummary.skipped_records += Number(idbRes.skipped_records) || 0;
          } catch (ex) {
            if (FATAL_IMPORT_GUARD_CODES.has(ex?.agentCode)) {
              throw ex;
            }
            warnings.push(`Failed writing IndexedDB to brand: ${ex?.message ?? ex}`);
          }
        }

        // 5d. Write bookmarks (deduped against existing URLs in brand folder).
        if (decodedBookmarks.length > 0) {
          if (brandBookmarks && placesUtils?.bookmarks?.insert && typeof brandBookmarks.ensureBrandFolder === "function") {
            await assertMutationAuthorized({ stage: "bookmarks-folder" });
            try {
              const parentGuid = await brandBookmarks.ensureBrandFolder(targetBrand.uuid);
              const existingUrls = new Set();
              if (typeof brandBookmarks.listBookmarksForBrand === "function") {
                try {
                  const current = await brandBookmarks.listBookmarksForBrand(targetBrand.uuid);
                  for (const item of current ?? []) {
                    if (item?.url) {
                      existingUrls.add(String(item.url));
                    }
                  }
                } catch {}
              }
              await assertMutationAuthorized({ stage: "bookmarks-insert" });
              for (const bm of decodedBookmarks) {
                if (existingUrls.has(bm.url)) {
                  bookmarksSummary.skipped += 1;
                  continue;
                }
                await assertMutationAuthorized({ stage: "bookmarks-insert" });
                try {
                  await placesUtils.bookmarks.insert({
                    parentGuid,
                    url: bm.url,
                    title: bm.title,
                  });
                  existingUrls.add(bm.url);
                  bookmarksSummary.imported += 1;
                } catch (insertErr) {
                  if (FATAL_IMPORT_GUARD_CODES.has(insertErr?.agentCode)) {
                    throw insertErr;
                  }
                  bookmarksSummary.skipped += 1;
                }
              }
            } catch (ex) {
              if (FATAL_IMPORT_GUARD_CODES.has(ex?.agentCode)) {
                throw ex;
              }
              warnings.push(`Failed importing bookmarks: ${ex?.message ?? ex}`);
              bookmarksSummary.skipped += decodedBookmarks.length;
            }
          } else {
            warnings.push("Bookmarks backend unavailable; skipped Chrome bookmarks import");
            bookmarksSummary.skipped += decodedBookmarks.length;
          }
        }

        // 5e. Write history (capped at MAX_HISTORY_VISITS).
        if (decodedHistory.length > 0) {
          if (brandActivityStore && typeof brandActivityStore.recordCommittedNavigation === "function") {
            await assertMutationAuthorized({ stage: "history-write" });
            for (const visit of decodedHistory) {
              await assertMutationAuthorized({ stage: "history-write" });
              try {
                const recorded = await brandActivityStore.recordCommittedNavigation({
                  userContextId: targetBrand.userContextId,
                  url: visit.url,
                  title: visit.title,
                  time: visit.time,
                });
                if (recorded) {
                  historySummary.imported += 1;
                } else {
                  historySummary.skipped += 1;
                }
              } catch (histErr) {
                if (FATAL_IMPORT_GUARD_CODES.has(histErr?.agentCode)) {
                  throw histErr;
                }
                historySummary.skipped += 1;
              }
            }
          } else {
            warnings.push("BrandActivityStore unavailable; skipped Chrome history import");
            historySummary.skipped += decodedHistory.length;
          }
        }

        // 5f. Write decrypted logins into brand password scope when vault is unlocked.
        if (decodedLogins.length > 0) {
          const loginsApi = services?.logins;
          if (!loginsApi || typeof loginsApi.addLoginAsync !== "function") {
            warnings.push("Password manager service unavailable; skipped Chrome logins import");
            loginsSummary.skipped += decodedLogins.length;
          } else if (!isVaultUnlocked(hooks)) {
            warnings.push(`Primary Password vault is locked; skipped importing ${decodedLogins.length} Chrome login(s)`);
            loginsSummary.skipped += decodedLogins.length;
          } else {
            await assertMutationAuthorized({ stage: "logins-write" });
            const verifiedScope = resolveVerifiedLoginScope(brandLoginScope, targetBrand);
            if (!verifiedScope) {
              warnings.push(
                `BrandLoginScope could not verify scope for brand ${targetBrand?.uuid ?? brandName}; skipped importing ${decodedLogins.length} Chrome login(s)`,
              );
              loginsSummary.skipped += decodedLogins.length;
            } else {
              const scopedBrandUuid = verifiedScope.brandUuid;
              for (let i = 0; i < decodedLogins.length; i++) {
                await assertMutationAuthorized({ stage: "logins-write" });
                const entry = decodedLogins[i];
                try {
                  const loginInfo = buildLoginInfo(entry, scopedBrandUuid, hooks);
                  await loginsApi.addLoginAsync(loginInfo);
                  loginsSummary.imported += 1;
                } catch (ex) {
                  if (FATAL_IMPORT_GUARD_CODES.has(ex?.agentCode)) {
                    throw ex;
                  }
                  const msg = String(ex?.message ?? ex);
                  if (/primary password|token is locked|NS_ERROR_NOT_AVAILABLE/iu.test(msg)) {
                    warnings.push("Primary Password vault became locked during login import");
                    loginsSummary.skipped += decodedLogins.length - i;
                    break;
                  }
                  loginsSummary.skipped += 1;
                }
              }
            }
          }
        }
      }
    } finally {
      try {
        await ioUtils.remove(tempDir, { recursive: true, ignoreAbsent: true });
      } catch (cleanupErr) {
        console.error?.("BrandChromeImporter: failed to remove temporary staging directory", tempDir, cleanupErr);
        warnings.push(`temp_cleanup_failed: unable to remove temporary staging directory: ${cleanupErr?.message ?? cleanupErr}`);
      }
    }

    return {
      ok: true,
      dry_run: dryRun,
      brand: {
        uuid: targetBrand?.uuid ?? null,
        slug: resolveBrandSlug(targetBrand, brandName),
        name: targetBrand?.name ?? brandName,
        created: brandCreated,
      },
      source_dir: effectiveDir,
      cookies: cookiesSummary,
      localStorage: localStorageSummary,
      indexedDB: indexedDBSummary,
      bookmarks: bookmarksSummary,
      history: historySummary,
      logins: loginsSummary,
      domains: Array.from(allDomains).sort(),
      warnings,
    };
  },
};
