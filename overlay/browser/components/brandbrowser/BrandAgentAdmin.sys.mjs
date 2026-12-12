// Headless brand management CRUD, templates, cookie/storage export & import,
// and catalog backup/restore for Stratacat Agent v1.2 (Tier-3 management scope;
// #11, #14, #36, #49).

import { FileUtils } from "resource://gre/modules/FileUtils.sys.mjs";
import { BrandCatalog } from "resource:///modules/brandbrowser/BrandCatalog.sys.mjs";
import { BrandRouter } from "resource:///modules/brandbrowser/BrandRouter.sys.mjs";
import {
  isBrandAllowedByAcl,
} from "resource:///modules/brandbrowser/core/BrandAgentAuthLogic.mjs";
import {
  checkVpnProvenanceForImport,
  domainMatchesGlobs,
  formatNetscapeCookies,
  mergeBrandTemplate,
  normalizeCookieRecord,
  parseChromeJsonCookies,
  parseNetscapeCookies,
  sameSiteLabel,
  selectBackupsToPrune,
  validateTemplateName,
} from "resource:///modules/brandbrowser/core/BrandAgentAdminLogic.mjs";

const MAX_IMPORT_BYTES = 50 * 1024 * 1024; // 50 MiB safety cap
const SQLITE_HEADER_MAGIC = "SQLite format 3\0";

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

function assertGlobalManagementAcl(meta, actionName) {
  const acl = meta?.clientAcl;
  if (!acl) {
    return;
  }
  if (!Array.isArray(acl.brands) || !acl.brands.includes("*")) {
    throw adminError(
      "unauthorized_scope",
      `Brand-scoped client ${acl.client ?? "token"} is not permitted to invoke global management action ${actionName}`,
      { rpcCode: -32001 },
    );
  }
}

function assertBrandManagementAcl(meta, brand, actionName) {
  const acl = meta?.clientAcl;
  if (!acl) {
    return;
  }
  if (!isBrandAllowedByAcl(acl, brand)) {
    throw adminError(
      "unauthorized_scope",
      `Client ${acl.client ?? "token"} is not authorized to ${actionName} brand ${brand?.name ?? brand?.uuid ?? ""}`,
      { rpcCode: -32001 },
    );
  }
}

function isMissingFileError(ex) {
  const name = String(ex?.name ?? "");
  const msg = String(ex?.message ?? "");
  return (
    name === "NotFoundError" ||
    ex?.result === Cr?.NS_ERROR_FILE_NOT_FOUND ||
    ex?.code === "ENOENT" ||
    /NS_ERROR_FILE_NOT_FOUND|ENOENT|No such file/iu.test(msg)
  );
}

function assertNotSymlink(filePath, label = "file", { checkParents = true } = {}) {
  const clean = String(filePath ?? "").trim();
  if (!clean) {
    return;
  }
  const checkOne = (p, requiredExist) => {
    let f;
    try {
      f = new FileUtils.File(p);
    } catch (ex) {
      throw adminError("invalid_params", `Invalid ${label} path: ${p}`, { rpcCode: -32602 });
    }
    try {
      if (typeof f.exists === "function" && !f.exists()) {
        if (requiredExist) {
          throw adminError("not_found", `File not found: ${p}`);
        }
        // Still check isSymlink for dangling symlinks!
        if (typeof f.isSymlink === "function" && f.isSymlink()) {
          throw adminError("symlink_rejected", `Refusing dangling symlink ${label}: ${p}`);
        }
        return;
      }
      if (typeof f.isSymlink === "function" && f.isSymlink()) {
        throw adminError("symlink_rejected", `Refusing symlink ${label}: ${p}`);
      }
    } catch (ex) {
      if (ex?.agentCode) {
        throw ex;
      }
      if (!requiredExist && isMissingFileError(ex)) {
        return;
      }
      throw adminError("symlink_rejected", `Unable to verify ${label} path safety (${p}): ${ex?.message ?? ex}`);
    }
  };
  checkOne(clean, false);
  if (checkParents && typeof PathUtils?.parent === "function") {
    let cur = PathUtils.parent(clean);
    const seen = new Set([clean]);
    let depth = 0;
    while (cur && !seen.has(cur) && depth < 32) {
      seen.add(cur);
      depth++;
      // Stop before OS root symlinks like /var -> /private/var on macOS or /tmp -> /private/tmp
      if (cur === "/" || cur === "/tmp" || cur === "/var" || cur === "/run") {
        break;
      }
      checkOne(cur, false);
      cur = PathUtils.parent(cur);
    }
  }
}

async function atomicWritePrivateFile(targetPath, content) {
  const dest = String(targetPath ?? "").trim();
  if (!dest || dest.includes("\0")) {
    throw adminError("invalid_params", "Target file path is required", { rpcCode: -32602 });
  }
  assertNotSymlink(dest, "destination");
  const parent = PathUtils.parent(dest);
  if (parent) {
    await IOUtils.makeDirectory(parent, { ignoreExisting: true, permissions: 0o700 });
  }
  const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
  let tmpPath;
  if (typeof IOUtils.createUniqueFile === "function" && parent) {
    // Creates the temp file atomically with 0600 permissions before writing any secret bytes.
    tmpPath = await IOUtils.createUniqueFile(parent, `.${PathUtils.filename(dest)}.tmp`, 0o600);
    await IOUtils.write(tmpPath, bytes);
  } else {
    tmpPath = `${dest}.tmp-${randomSuffix()}`;
    await IOUtils.write(tmpPath, bytes);
    try {
      await IOUtils.setPermissions(tmpPath, 0o600);
    } catch {}
  }
  try {
    if (typeof IOUtils.move === "function") {
      await IOUtils.move(tmpPath, dest);
    } else {
      await IOUtils.write(dest, bytes);
      try {
        await IOUtils.remove?.(tmpPath, { ignoreAbsent: true });
      } catch {}
    }
    try {
      await IOUtils.setPermissions(dest, 0o600);
    } catch {}
  } catch (ex) {
    try {
      await IOUtils.remove?.(tmpPath, { ignoreAbsent: true });
    } catch {}
    throw ex;
  }
  return bytes.byteLength;
}

async function readSafeFileText(sourcePath) {
  const src = String(sourcePath ?? "").trim();
  if (!src || src.includes("\0")) {
    throw adminError("invalid_params", "Source file path is required", { rpcCode: -32602 });
  }
  assertNotSymlink(src, "source");
  let stat;
  try {
    stat = await IOUtils.stat(src);
  } catch {
    throw adminError("not_found", `File not found: ${src}`);
  }
  if (stat.type !== "regular") {
    throw adminError("invalid_params", `Source path must be a regular file: ${src}`, { rpcCode: -32602 });
  }
  if (stat.size > MAX_IMPORT_BYTES) {
    throw adminError("too_large", `Import file exceeds ${MAX_IMPORT_BYTES} byte limit`, { rpcCode: -32602 });
  }
  const bytes = await IOUtils.read(src, { maxBytes: MAX_IMPORT_BYTES });
  return new TextDecoder("utf-8").decode(bytes);
}

async function resolveBrandRef(identifier) {
  await BrandCatalog.init();
  const key = String(identifier ?? "").trim();
  if (!key) {
    throw adminError("brand_not_found", "Brand identifier is required");
  }
  const brands = await BrandCatalog.listBrands();
  const byUuid = brands.find(b => b.uuid === key);
  if (byUuid) {
    return byUuid;
  }
  const lower = key.toLowerCase();
  const byName = brands.find(b => String(b.name ?? "").toLowerCase() === lower);
  if (byName) {
    return byName;
  }
  throw adminError("brand_not_found", `Unknown brand: ${key}`);
}

function summarizeBrand(brand) {
  return {
    uuid: brand.uuid,
    name: brand.name,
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
      max_sessions: brand.maxSessions ?? 4,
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

function normalizeCookieExpirySeconds(rawExpiry) {
  const n = Number(rawExpiry);
  if (!Number.isFinite(n) || n <= 0) {
    return 0;
  }
  // Gecko 128+ stores nsICookie.expiry in milliseconds (~1.8e12); normalize to epoch seconds.
  return n > 1e11 ? Math.floor(n / 1000) : Math.floor(n);
}

function readCookiesForBrand(brand, domains = null) {
  const uci = Number(brand.userContextId);
  const iter = Services.cookies.getCookiesWithOriginAttributes(JSON.stringify({ userContextId: uci }));
  const cookies = [];
  for (const cookie of iter) {
    if (!domainMatchesGlobs(cookie.host, domains)) {
      continue;
    }
    cookies.push({
      host: cookie.host,
      path: cookie.path,
      name: cookie.name,
      value: cookie.value,
      isSecure: Boolean(cookie.isSecure),
      isHttpOnly: Boolean(cookie.isHttpOnly),
      isSession: Boolean(cookie.isSession),
      expiry: cookie.isSession ? 0 : normalizeCookieExpirySeconds(cookie.expiry),
      sameSite: sameSiteLabel(cookie.sameSite),
    });
  }
  return cookies;
}

function writeCookiesToBrand(brand, normalizedCookies, { overwrite = false } = {}) {
  const uci = Number(brand.userContextId);
  const existingKeys = new Set();
  if (!overwrite) {
    for (const c of Services.cookies.getCookiesWithOriginAttributes(JSON.stringify({ userContextId: uci }))) {
      existingKeys.add(`${c.host}\0${c.path}\0${c.name}`);
    }
  }
  const attrs = { userContextId: uci };
  let imported = 0;
  let skipped = 0;
  const domainSet = new Set();
  for (const c of normalizedCookies) {
    const key = `${c.host}\0${c.path}\0${c.name}`;
    if (!overwrite && existingKeys.has(key)) {
      skipped++;
      continue;
    }
    if (overwrite) {
      try {
        Services.cookies.remove(c.host, c.name, c.path, attrs);
      } catch {}
    }
    const expiryMs = c.isSession ? Date.now() + 24 * 3600 * 1000 : c.expiry * 1000;
    const sameSiteVal = typeof c.sameSite === "number" ? c.sameSite : 1;
    const schemeMap = c.isSecure ? 2 : 1; // SCHEME_HTTPS : SCHEME_HTTP
    if (typeof Services.cookies.add === "function") {
      Services.cookies.add(
        c.host,
        c.path,
        c.name,
        c.value,
        c.isSecure,
        c.isHttpOnly,
        c.isSession,
        expiryMs,
        attrs,
        sameSiteVal,
        schemeMap,
      );
    }
    imported++;
    domainSet.add(c.host);
  }
  return { imported, skipped, domains: [...domainSet].sort() };
}

function getStorageForOrigin(origin, userContextId) {
  const uri = Services.io.newURI(origin);
  const principal = Services.scriptSecurityManager.createContentPrincipal(uri, { userContextId });
  return Services.domStorageManager.createStorage(null, principal, principal, "");
}

function readLocalStorageForBrand(brand, origins = []) {
  const uci = Number(brand.userContextId);
  const out = {};
  for (const rawOrigin of origins ?? []) {
    let normalized;
    try {
      const u = new URL(String(rawOrigin));
      if (!["http:", "https:"].includes(u.protocol)) continue;
      normalized = u.origin;
    } catch {
      continue;
    }
    const entries = {};
    try {
      const storage = getStorageForOrigin(normalized, uci);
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

function writeLocalStorageToBrand(brand, storageByOrigin, { overwrite = false } = {}) {
  const uci = Number(brand.userContextId);
  let importedKeys = 0;
  let skippedKeys = 0;
  const originsWritten = [];
  for (const [rawOrigin, entries] of Object.entries(storageByOrigin ?? {})) {
    let normalized;
    try {
      const u = new URL(String(rawOrigin));
      if (!["http:", "https:"].includes(u.protocol)) continue;
      normalized = u.origin;
    } catch {
      continue;
    }
    if (!entries || typeof entries !== "object") continue;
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
  return { imported_keys: importedKeys, skipped_keys: skippedKeys, origins: originsWritten };
}

async function applyBrandExtras(brandUuid, spec, { notifyLiveSessions = null } = {}) {
  if (spec.agent && typeof spec.agent === "object") {
    const a = spec.agent;
    await BrandCatalog.setBrandAgentPolicy(brandUuid, {
      agentAllowed: a.enabled ?? a.agentAllowed,
      navigate_allow: a.navigate_allow ?? a.allowedOrigins,
      frame_allow: a.frame_allow ?? a.frameOrigins,
      allow_known_embeds: a.allow_known_embeds ?? a.allowKnownEmbeds,
      allow_session_origins: a.allow_session_origins ?? a.allowSessionOrigins,
      allow_eval: a.allow_eval ?? a.allowEval,
      max_sessions: a.max_sessions ?? a.maxSessions,
      default_ttl_s: a.default_ttl_s ?? a.defaultTtlS,
      persist_session_cookies: a.persist_session_cookies ?? a.persistSessionCookies ?? spec.privacy?.persist_session_cookies,
      locale: spec.locale,
    });
    if (typeof notifyLiveSessions === "function") {
      notifyLiveSessions(brandUuid);
    }
  } else if (spec.locale || spec.privacy?.persist_session_cookies !== undefined) {
    await BrandCatalog.setBrandAgentPolicy(brandUuid, {
      ...(spec.privacy?.persist_session_cookies !== undefined
        ? { persist_session_cookies: Boolean(spec.privacy.persist_session_cookies) }
        : {}),
      ...(spec.locale ? { locale: spec.locale } : {}),
    });
  }

  const privacyPatch = {};
  if (spec.privacy && typeof spec.privacy === "object") {
    const p = spec.privacy;
    for (const key of [
      "resistFingerprinting", "letterboxing", "spoofTimezoneUtc", "allowDynamicTheme",
      "firstPartyIsolation", "mockBeacon", "geoEnabled", "geoUseNetwork",
      "geoSpoofEnabled", "geoSpoofLatitude", "geoSpoofLongitude", "geoSpoofAccuracy",
      "screenWakeLock", "videoWakeLock",
    ]) {
      if (p[key] !== undefined) {
        privacyPatch[key] = p[key];
      }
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
    assertNotSymlink(filePath, "brand template");
    let stat;
    try {
      stat = await IOUtils.stat(filePath);
    } catch {
      throw adminError("template_not_found", `Brand template not found: ${clean}`);
    }
    if (stat.type !== "regular" || stat.size > 1024 * 1024) {
      throw adminError("template_not_found", `Invalid brand template file: ${clean}`);
    }
    const raw = new TextDecoder("utf-8").decode(await IOUtils.read(filePath, { maxBytes: 1024 * 1024 }));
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
    let spec = { ...params };
    if (params.template) {
      const tpl = await this.loadBrandTemplate(params.template);
      spec = mergeBrandTemplate(tpl, params);
    }
    const draft = {
      name: String(spec.name ?? "").trim(),
      ...(spec.color ? { accent: String(spec.color) } : {}),
      ...(spec.icon ? { icon: String(spec.icon) } : {}),
      ...(spec.network ? { route: spec.network } : {}),
    };
    if (!draft.name) {
      throw adminError("invalid_params", "brand.create requires a non-empty name", { rpcCode: -32602 });
    }
    const created = await BrandCatalog.createBrand(draft);
    await applyBrandExtras(created.uuid, spec, hooks);
    const refreshed = await BrandCatalog.getBrand(created.uuid) ?? created;
    return { ok: true, brand: summarizeBrand(refreshed) };
  },

  async updateBrand(params, hooks = {}) {
    const brand = await resolveBrandRef(params.brand);
    assertBrandManagementAcl(hooks.meta, brand, "update");
    const patch = params.patch ?? {};
    const draft = {};
    if (patch.name !== undefined) draft.name = String(patch.name).trim();
    if (patch.color !== undefined) draft.accent = String(patch.color);
    if (patch.icon !== undefined) draft.icon = String(patch.icon);
    if (patch.archived !== undefined) draft.archived = Boolean(patch.archived);
    if (patch.network !== undefined) draft.route = patch.network;
    if (Object.keys(draft).length > 0) {
      await BrandCatalog.updateBrand(brand.uuid, draft);
    }
    await applyBrandExtras(brand.uuid, patch, hooks);
    const refreshed = await BrandCatalog.getBrand(brand.uuid) ?? brand;
    return { ok: true, brand: summarizeBrand(refreshed) };
  },

  async cloneBrand(params, hooks = {}) {
    const source = await resolveBrandRef(params.from);
    assertBrandManagementAcl(hooks.meta, source, "clone");
    const cloneName = String(params.name ?? "").trim();
    if (!cloneName) {
      throw adminError("invalid_params", "brand.clone requires a non-empty name", { rpcCode: -32602 });
    }
    assertBrandManagementAcl(hooks.meta, { name: cloneName, uuid: "" }, "create cloned");
    if (params.copy_cookies) {
      // Pre-validate VPN provenance BEFORE creating a brand row so a failed
      // provenance check never leaves an orphaned brand in SQLite.
      const candidateTarget = {
        name: cloneName,
        uuid: "",
        route: source.route,
        vpnProvenance: source.vpnProvenance ?? null,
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
        const provCheck = checkVpnProvenanceForImport({
          targetBrand: created,
          sourceProvenance: brandProvenanceDescriptor(source),
          provenanceAck: params.provenance_ack,
          isContextBlocked: isBlocked,
        });
        if (!provCheck.ok) {
          throw adminError(provCheck.code, provCheck.reason, { agentData: provCheck.details });
        }
        const cookies = readCookiesForBrand(source).map(c => normalizeCookieRecord(c)).filter(Boolean);
        const written = writeCookiesToBrand(created, cookies, { overwrite: true });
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
    const brand = await resolveBrandRef(params.brand);
    assertBrandManagementAcl(hooks.meta, brand, "delete");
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
    const brand = await resolveBrandRef(params.brand);
    assertBrandManagementAcl(hooks.meta, brand, "export cookies for");
    const format = params.format ?? "json";
    const cookies = readCookiesForBrand(brand, params.domains ?? null);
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
    const bytes = await atomicWritePrivateFile(params.path, payload);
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
    const brand = await resolveBrandRef(params.brand);
    assertBrandManagementAcl(hooks.meta, brand, "import cookies into");
    const format = params.format ?? "json";
    const text = await readSafeFileText(params.path);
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

    const result = writeCookiesToBrand(brand, parsedCookies, { overwrite: Boolean(params.overwrite) });
    return {
      ok: true,
      brand: brand.uuid,
      format,
      ...result,
    };
  },

  async exportStorage(params, hooks = {}) {
    const brand = await resolveBrandRef(params.brand);
    assertBrandManagementAcl(hooks.meta, brand, "export storage for");
    const origins = Array.isArray(params.origins) ? params.origins : [];
    const localStorageData = readLocalStorageForBrand(brand, origins);
    const payload = JSON.stringify({
      schema_version: 1,
      exported_at: new Date().toISOString(),
      provenance: brandProvenanceDescriptor(brand),
      localStorage: localStorageData,
    }, null, 2) + "\n";
    const bytes = await atomicWritePrivateFile(params.path, payload);
    const keyCount = Object.values(localStorageData).reduce((sum, obj) => sum + Object.keys(obj).length, 0);
    return {
      ok: true,
      brand: brand.uuid,
      path: params.path,
      origins: Object.keys(localStorageData),
      key_count: keyCount,
      bytes,
    };
  },

  async importStorage(params, hooks = {}) {
    const brand = await resolveBrandRef(params.brand);
    assertBrandManagementAcl(hooks.meta, brand, "import storage into");
    const text = await readSafeFileText(params.path);
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (ex) {
      throw adminError("invalid_params", `Invalid storage JSON: ${ex.message}`, { rpcCode: -32602 });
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
    const storageMap = parsed?.localStorage ?? parsed?.storage?.localStorage ?? {};
    const result = writeLocalStorageToBrand(brand, storageMap, { overwrite: Boolean(params.overwrite) });
    return {
      ok: true,
      brand: brand.uuid,
      ...result,
    };
  },

  async exportBrand(params, hooks = {}) {
    const brand = await resolveBrandRef(params.brand);
    assertBrandManagementAcl(hooks.meta, brand, "export");
    const include = new Set(Array.isArray(params.include) && params.include.length ? params.include : ["config"]);
    const bundle = {
      schema_version: 1,
      exported_at: new Date().toISOString(),
      provenance: brandProvenanceDescriptor(brand),
      config: summarizeBrand(brand),
    };
    let cookieCount = 0;
    let storageOrigins = 0;
    if (include.has("cookies")) {
      const cookies = readCookiesForBrand(brand);
      bundle.cookies = cookies;
      cookieCount = cookies.length;
    }
    if (include.has("storage")) {
      const origins = Array.isArray(params.origins) && params.origins.length
        ? params.origins
        : (brand.allowedOrigins ?? []).filter(p => /^https?:\/\/[^*]+$/iu.test(p));
      bundle.localStorage = readLocalStorageForBrand(brand, origins);
      storageOrigins = Object.keys(bundle.localStorage).length;
    }
    const bytes = await atomicWritePrivateFile(params.path, JSON.stringify(bundle, null, 2) + "\n");
    return {
      ok: true,
      brand: brand.uuid,
      path: params.path,
      bytes,
      counts: { cookies: cookieCount, storage_origins: storageOrigins },
    };
  },

  async importBrand(params, hooks = {}) {
    assertGlobalManagementAcl(hooks.meta, "brand.import");
    const text = await readSafeFileText(params.path);
    let bundle;
    try {
      bundle = JSON.parse(text);
    } catch (ex) {
      throw adminError("invalid_params", `Invalid brand export archive: ${ex.message}`, { rpcCode: -32602 });
    }
    const cfg = bundle?.config;
    if (!cfg || typeof cfg !== "object") {
      throw adminError("invalid_params", "Brand archive is missing config section", { rpcCode: -32602 });
    }
    const name = String(params.rename ?? cfg.name ?? "").trim();
    const hasState = (Array.isArray(bundle.cookies) && bundle.cookies.length > 0) ||
      (bundle.localStorage && Object.keys(bundle.localStorage).length > 0);
    if (hasState) {
      // Pre-validate VPN provenance BEFORE creating a brand row so failed checks
      // never leave an orphaned brand in SQLite.
      const preCheck = checkVpnProvenanceForImport({
        targetBrand: { name, uuid: "", route: cfg.route ?? { type: "direct" }, vpnProvenance: null },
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
      color: cfg.color,
      icon: cfg.icon,
      network: cfg.route,
      agent: cfg.agent,
      locale: cfg.locale,
    }, hooks);
    const targetBrand = await BrandCatalog.getBrand(createdRes.brand.uuid);

    try {
      let importedCookies = 0;
      let importedStorageKeys = 0;
      if (hasState) {
        const isBlocked = Boolean(BrandRouter.isContextBlocked?.(targetBrand.userContextId));
        const provCheck = checkVpnProvenanceForImport({
          targetBrand,
          sourceProvenance: bundle.provenance ?? null,
          provenanceAck: params.provenance_ack,
          isContextBlocked: isBlocked,
        });
        if (!provCheck.ok) {
          throw adminError(provCheck.code, provCheck.reason, { agentData: provCheck.details });
        }
        if (Array.isArray(bundle.cookies) && bundle.cookies.length > 0) {
          const norm = parseChromeJsonCookies(bundle.cookies);
          importedCookies = writeCookiesToBrand(targetBrand, norm, { overwrite: true }).imported;
        }
        if (bundle.localStorage && typeof bundle.localStorage === "object") {
          importedStorageKeys = writeLocalStorageToBrand(targetBrand, bundle.localStorage, { overwrite: true }).imported_keys;
        }
      }
      return {
        ok: true,
        brand: createdRes.brand,
        imported_cookies: importedCookies,
        imported_storage_keys: importedStorageKeys,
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
      await IOUtils.makeDirectory(backupDir, { ignoreExisting: true, permissions: 0o700 });
      const dateStr = new Date().toISOString().slice(0, 10);
      targetPath = PathUtils.join(backupDir, `brands-${dateStr}.sqlite`);
    }
    assertNotSymlink(targetPath, "catalog backup");
    const parent = PathUtils.parent(targetPath);
    if (parent) {
      await IOUtils.makeDirectory(parent, { ignoreExisting: true, permissions: 0o700 });
    }
    // Stage VACUUM INTO inside a private 0700 directory so the temporary DB is
    // never briefly world-readable under a permissive umask before chmod 0600.
    const stageDir = parent
      ? PathUtils.join(parent, `.stratacat-backup-${randomSuffix()}`)
      : `${targetPath}.stage-${randomSuffix()}`;
    await IOUtils.makeDirectory(stageDir, { ignoreExisting: true, permissions: 0o700 });
    const tmpPath = PathUtils.join(stageDir, "brands.sqlite");
    try {
      await BrandCatalog.backupCatalog(tmpPath);
      try {
        await IOUtils.setPermissions(tmpPath, 0o600);
      } catch {}
      if (typeof IOUtils.move === "function") {
        await IOUtils.move(tmpPath, targetPath);
      } else {
        targetPath = tmpPath;
      }
      try {
        await IOUtils.setPermissions(targetPath, 0o600);
      } catch {}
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
    await IOUtils.makeDirectory(backupDir, { ignoreExisting: true, permissions: 0o700 });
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
    if (typeof hooks.stopAllSessions === "function") {
      await hooks.stopAllSessions("catalog-restore");
    }
    const safetyPath = PathUtils.join(PathUtils.profileDir, "brand-backups", `pre-restore-${Date.now()}.sqlite`);
    await this.backupCatalog({ path: safetyPath }, hooks).catch(() => {});
    if (typeof BrandCatalog.restoreCatalogFromFile === "function") {
      await BrandCatalog.restoreCatalogFromFile(src);
    } else {
      throw adminError("internal_error", "Catalog restore backend unavailable");
    }
    const brands = await BrandCatalog.listBrands();
    return {
      ok: true,
      restored_from: src,
      safety_backup: safetyPath,
      brands_count: brands.length,
    };
  },
};
