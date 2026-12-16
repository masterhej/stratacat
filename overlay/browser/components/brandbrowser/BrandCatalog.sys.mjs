import { Sqlite } from "resource://gre/modules/Sqlite.sys.mjs";
import { ensureBrandRoots } from "resource:///modules/brandbrowser/BrandFileGuard.sys.mjs";
const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  ContextualIdentityService:
    "resource://gre/modules/ContextualIdentityService.sys.mjs",
  BrandActivityStore:
    "resource:///modules/brandbrowser/BrandActivityStore.sys.mjs",
  BrandBookmarks: "resource:///modules/brandbrowser/BrandBookmarks.sys.mjs",
  BrandRouter: "resource:///modules/brandbrowser/BrandRouter.sys.mjs",
  BrandTunnelManager: "resource:///modules/brandbrowser/BrandTunnelManager.sys.mjs",
  BrandDeletionService:
    "resource:///modules/brandbrowser/BrandDeletionService.sys.mjs",
  BrandAgentManager:
    "resource:///modules/brandbrowser/BrandAgentManager.sys.mjs",
});
import {
  CATALOG_DDL,
  DEFAULT_BRAND_PRIVACY,
  computeEffectiveBrandPrivacy,
  hasValidGeoSpoof,
  normalizeBrandPrivacy,
  serializeBrandPrivacyOverrides,
  allocateNextUserContextId,
} from "resource:///modules/brandbrowser/core/BrandSchema.mjs";
import { normalizedBrandSlug } from "resource:///modules/brandbrowser/core/BrandAgentAdminLogic.mjs";
import { normalizeAllowedOrigins, validatePolicyOriginFields } from "resource:///modules/brandbrowser/core/BrandAgentProtocol.mjs";
import {
  canonicalizeSiteKey,
  normalizeDarkConfig,
} from "resource:///modules/brandbrowser/core/BrandDarkModeSchema.mjs";
import { isRoutedBrand, ROUTE_TYPES } from "resource:///modules/brandbrowser/core/BrandRoutePolicy.mjs";

const WIPED_CONTAINER = Symbol("wiped container");
export const DARK_RULES_CHANGED = "stratacat-dark-mode-rules-changed";

function execCached(db, sql, params) {
  return typeof db.executeCached === "function"
    ? db.executeCached(sql, params)
    : db.execute(sql, params);
}

function darkConfigFromRow(row) {
  return normalizeDarkConfig(JSON.parse(row.getResultByName("config_json")));
}

function darkSiteFromRow(row) {
  return {
    siteKey: row.getResultByName("site_key"),
    config: darkConfigFromRow(row),
    updatedAt: row.getResultByName("updated_at"),
  };
}

export class VpnProvenanceError extends Error {
  constructor(brandUuid, policyRevision, action) {
    super("Current VPN policy confirmation required for " + action);
    this.name = "VpnProvenanceError";
    this.code = "VPN_PROVENANCE_REQUIRED";
    this.brandUuid = brandUuid;
    this.policyRevision = policyRevision;
    this.action = action;
  }
}

const PRIVACY_PREF = "stratacat.privacy.overrides";
const PRIVACY_PARTS = "stratacat.privacy.overrideParts";
const PREF_IPC_LIMIT = 4096;
const MAX_PRIVACY_OVERRIDE_PARTS = 4096;

function privacyOverridePartCount(json) {
  const parts = Math.ceil(json.length / PREF_IPC_LIMIT);
  if (parts > MAX_PRIVACY_OVERRIDE_PARTS) {
    throw new Error(`Brand privacy overrides exceed the ${MAX_PRIVACY_OVERRIDE_PARTS}-part limit`);
  }
  return parts > 1 ? parts : 0;
}

// Navigator's WebIDL exposure gates are global. Remember a disabled gate
// while a Brand needs the interface, so native contexts retain their
// original request policy and the last opt-out restores the original pref.
function syncExposurePref(pref, setting, needed) {
  const prefs = Services.prefs;
  if (prefs.prefIsLocked(pref)) {
    return false;
  }
  const saved = `stratacat.privacy.disabledGate.${setting}`;
  const previous = prefs.getIntPref(saved, 0);
  if (needed && !prefs.getBoolPref(pref)) {
    if (!previous) {
      prefs.setIntPref(saved, prefs.prefHasUserValue(pref) ? 2 : 1);
    }
    prefs.setBoolPref(pref, true);
    return true;
  } else if (!needed && previous) {
    if (previous === 2) {
      prefs.setBoolPref(pref, false);
    } else {
      prefs.clearUserPref(pref);
    }
    prefs.clearUserPref(saved);
    return true;
  }
  return false;
}

const DATABASE_FILE = "brands.sqlite";
const CATALOG_SCHEMA_VERSION = 2;
const BRANDS_REFRESH_SQL = `SELECT b.*, r.position, r.presentation, routes.type AS route_type, routes.config_json,
  policy.agent_allowed, policy.allowed_origins_json, policy.policy_json,
  vpn.vpn_bound_since, vpn.first_route_type, vpn.last_vpn_route_type,
  vpn.policy_revision, vpn.unprotected_mode, vpn.unprotected_ack_at
FROM brands b LEFT JOIN brand_rail r ON r.brand_id=b.id
LEFT JOIN routes ON routes.id=b.route_id
LEFT JOIN brand_vpn_provenance vpn ON vpn.brand_id=b.id
LEFT JOIN brand_agent_policy policy ON policy.brand_id=b.id
ORDER BY r.position, b.created_at, b.id`;
// An unavailable catalog cannot distinguish a native container from one whose
// route is mandatory. Publish a small recovery index independent of SQLite.
const RECOVERY_PREF = "stratacat.catalog.recoveryContexts";
const AVATAR_DIRECTORY = "avatars";
const ROUTE_DIRECTORY = "routes";
const TUNNEL_CONFIG_EXTENSIONS = new Map([
  ["wireguard", ".conf"],
  ["openvpn", ".ovpn"],
]);
export const TUNNEL_CONFIG_LIMITS = Object.freeze({
  wireguard: 128 * 1024,
  openvpn: 1024 * 1024,
});
const BRAND_FILES_DIRECTORY = "brand-files";
const DEFAULT_BRAND_NAME = "Default Profile";
export const BRAND_COLOR_PALETTE = Object.freeze([
  "#7c5cff",
  "#00c2ff",
  "#ff3d9a",
  "#10c98f",
  "#ff8a1e",
  "#3b82f6",
  "#f43f5e",
  "#eab308",
]);
const CONTAINER_COLORS = [
  "blue",
  "turquoise",
  "green",
  "yellow",
  "orange",
  "red",
  "pink",
  "purple",
];
const CONTAINER_ICONS = new Set([
  "circle",
  "briefcase",
  "dollar",
  "fence",
  "gift",
  "vacation",
  "food",
  "fruit",
  "pet",
  "tree",
  "chill",
  "cart",
  "travel",
]);
function newBrandUuid() {
  return Services.uuid
    .generateUUID()
    .toString()
    .replace(/[{}]/g, "")
    .toLowerCase();
}

export function sha256Hex(bytes) {
  let hasher = Cc["@mozilla.org/security/hash;1"].createInstance(
    Ci.nsICryptoHash,
  );
  hasher.init(Ci.nsICryptoHash.SHA256);
  hasher.update(bytes, bytes.length);
  let binary = hasher.finish(false);
  return Array.from(binary, (char) =>
    char.charCodeAt(0).toString(16).padStart(2, "0"),
  ).join("");
}

const CONTAINER_COLOR_RGB = Object.freeze({
  blue: [55, 173, 255],
  turquoise: [0, 199, 154],
  green: [81, 205, 0],
  yellow: [255, 203, 0],
  orange: [255, 159, 0],
  red: [255, 97, 61],
  pink: [255, 75, 218],
  purple: [175, 81, 245],
});

function containerColorForBrand(name, accent) {
  if (CONTAINER_COLORS.includes(String(accent ?? "").toLowerCase())) {
    return String(accent).toLowerCase();
  }
  if (isHexAccent(accent)) {
    const r = Number.parseInt(accent.slice(1, 3), 16);
    const g = Number.parseInt(accent.slice(3, 5), 16);
    const b = Number.parseInt(accent.slice(5, 7), 16);
    let bestColor = "blue";
    let bestDist = Infinity;
    for (const [colorName, [cr, cg, cb]] of Object.entries(CONTAINER_COLOR_RGB)) {
      const dist = (r - cr) ** 2 + (g - cg) ** 2 + (b - cb) ** 2;
      if (dist < bestDist) {
        bestDist = dist;
        bestColor = colorName;
      }
    }
    return bestColor;
  }
  let source = String(name ?? DEFAULT_BRAND_NAME);
  let hash = 0;
  for (let index = 0; index < source.length; index++) {
    hash = (hash * 31 + source.charCodeAt(index)) >>> 0;
  }
  return CONTAINER_COLORS[hash % CONTAINER_COLORS.length];
}

function containerIconForBrand(icon) {
  let candidate = String(icon ?? "circle").toLowerCase();
  return CONTAINER_ICONS.has(candidate) ? candidate : "circle";
}

function isHexAccent(value) {
  return typeof value === "string" && /^#[\da-f]{6}$/i.test(value);
}

export function nextBrandPaletteAccent(brands) {
  const used = new Set(
    brands.map((brand) => {
      const accent = String(brand.accent ?? "").toLowerCase();
      return isHexAccent(accent) ? accent : BRAND_COLOR_PALETTE[0];
    }),
  );
  return (
    BRAND_COLOR_PALETTE.find((color) => !used.has(color)) ??
    BRAND_COLOR_PALETTE[brands.length % BRAND_COLOR_PALETTE.length]
  );
}

function numericUserContextId(value) {
  if (value && typeof value === "object") {
    value =
      value.userContextId ??
      value.user_context_id ??
      value.contextualIdentityUserContextId ??
      value.id;
  }
  const numeric = Number(value);
  return Number.isSafeInteger(numeric) && numeric > 0 && numeric < 0x7fffffff
    ? numeric
    : null;
}

function numericUserContextIds(values) {
  return [
    ...new Set(
      Array.from(values ?? [], numericUserContextId).filter(
        (value) => value !== null,
      ),
    ),
  ];
}

function dataUrlPngBytes(source) {
  const base64 = source.slice("data:image/png;base64,".length);
  return Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
}

async function readAvatarBytes(source) {
  if (typeof source === "string") {
    if (source.startsWith("data:image/png;base64,")) {
      return dataUrlPngBytes(source);
    }
    if (!source.trim()) {
      throw new Error("Avatar path is empty");
    }
    return IOUtils.read(source);
  }
  if (source instanceof Uint8Array) {
    return source;
  }
  if (source instanceof ArrayBuffer) {
    return new Uint8Array(source);
  }
  if (ArrayBuffer.isView(source)) {
    return new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
  }
  if (typeof source?.path === "string" && source.path) {
    return IOUtils.read(source.path);
  }
  throw new Error("Avatar must be a PNG data URL, byte buffer, nsIFile, or path");
}

function isStoredAvatarPath(value) {
  return (
    typeof value === "string" && /^avatars\/[a-f0-9]{64}\.png$/.test(value)
  );
}

function defaultUploadRoot(uuid) {
  return PathUtils.join(
    PathUtils.profileDir,
    BRAND_FILES_DIRECTORY,
    uuid,
    "upload_root",
  );
}

function defaultDownloadRoot(uuid) {
  return PathUtils.join(
    PathUtils.profileDir,
    BRAND_FILES_DIRECTORY,
    uuid,
    "download_root",
  );
}

function rebaseBrandFileRoot(root, brandId, rootType) {
  if (typeof root !== "string") {
    return root;
  }
  const match = /[/\\]brand-files[/\\]([^/\\]+)[/\\](upload_root|download_root)[/\\]?$/.exec(root);
  if (!match || match[1] !== brandId || match[2] !== rootType) {
    return root;
  }
  const profileDir = PathUtils.profileDir;
  const currentProfile = profileDir.replaceAll("\\", "/").replace(/\/$/, "");
  const oldProfile = root.slice(0, match.index).replaceAll("\\", "/");
  if (!/^(?:[a-z]:)?\//i.test(oldProfile) ||
      /(?:^|\/)\.{1,2}(?:\/|$)/.test(oldProfile) ||
      oldProfile === currentProfile || oldProfile.startsWith(currentProfile + "/")) {
    return root;
  }
  // Recognize launcher migrations, standard browser profiles and a profile
  // renamed in place. A brand-files suffix alone says nothing about ownership.
  if (oldProfile !== currentProfile + "-old" &&
      !/\/(?:brandbrowser|stratacat)\/(?:profile|(?:profiles\/)?[a-z0-9]{8}\.[^/]+)$/i.test(oldProfile) &&
      !/\/(?:\.?mozilla|application support)\/firefox\/(?:profiles\/[^/]+|[a-z0-9]{8}\.[^/]+)$/i.test(oldProfile)) {
    return root;
  }
  return PathUtils.join(profileDir, BRAND_FILES_DIRECTORY, brandId, rootType);
}

function validatedPolicyOrigins(policy) {
  const result = validatePolicyOriginFields(policy);
  if (!result.ok) {
    const { message, field, invalid } = result;
    throw Object.assign(new Error(message), {
      agentCode: "invalid_params",
      rpcCode: -32602,
      agentData: { field, invalid },
    });
  }
  const { allowedOrigins, navigate_allow, frameOrigins, frame_allow } = result.fields;
  return {
    allowedOrigins: allowedOrigins ?? navigate_allow,
    frameOrigins: frameOrigins ?? frame_allow,
  };
}

function parseAgentAllowedOrigins(value) {
  try {
    const parsed = JSON.parse(value ?? "[]");
    return normalizeAllowedOrigins(Array.isArray(parsed) ? parsed : []);
  } catch (ex) {
    return [];
  }
}

function normalizeAgentPermissions(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return Object.freeze({});
  }
  const out = {};
  for (const [key, val] of Object.entries(raw)) {
    const k = String(key ?? "").trim().toLowerCase();
    const v = String(val ?? "").trim().toLowerCase();
    if (k && k.length <= 64 && (v === "allow" || v === "deny")) {
      out[k] = v;
    }
  }
  return Object.freeze(out);
}

function normalizeExtraAgentPolicy(raw = {}) {
  const src = raw && typeof raw === "object" ? raw : {};
  const frameOrigins = [...(src.frameOrigins ?? [])];
  const allowKnownEmbeds = src.allowKnownEmbeds === undefined
    ? (src.allow_known_embeds === undefined ? true : src.allow_known_embeds === true)
    : src.allowKnownEmbeds === true;
  const allowSessionOrigins = src.allowSessionOrigins === true || src.allow_session_origins === true;
  const allowEval = src.allowEval === true || src.allow_eval === true;
  const allowSensitiveReads = src.allowSensitiveReads === true || src.allow_sensitive_reads === true;
  const allowProfilePasswords = src.allowProfilePasswords === true || src.allow_profile_passwords === true;
  const inputProfile = String(src.inputProfile ?? src.input_profile ?? "instant").toLowerCase() === "natural"
    ? "natural"
    : "instant";
  const agentPermissions = normalizeAgentPermissions(src.agentPermissions ?? src.permissions ?? null);
  const maxSessionsRaw = Number(src.maxSessions ?? src.max_sessions_per_brand ?? src.max_sessions ?? 4);
  const maxSessions = Number.isInteger(maxSessionsRaw) ? Math.min(8, Math.max(1, maxSessionsRaw)) : 4;
  const defaultTtlRaw = Number(src.defaultTtlS ?? src.default_ttl_s ?? 600);
  const defaultTtlS = Number.isInteger(defaultTtlRaw) ? Math.min(28800, Math.max(30, defaultTtlRaw)) : 600;
  const persistSessionCookies = src.persistSessionCookies === true || src.persist_session_cookies === true;
  const rawLocale = src.locale && typeof src.locale === "object" && !Array.isArray(src.locale) ? src.locale : null;
  const locale = rawLocale
    ? Object.freeze({
        ...(rawLocale.timezone ? { timezone: String(rawLocale.timezone) } : {}),
        ...(rawLocale.accept_language || rawLocale.acceptLanguage
          ? { accept_language: String(rawLocale.accept_language ?? rawLocale.acceptLanguage) }
          : {}),
        ...(rawLocale.geo && typeof rawLocale.geo === "object" ? { geo: Object.freeze({ ...rawLocale.geo }) } : {}),
      })
    : null;
  return Object.freeze({
    frameOrigins: Object.freeze(frameOrigins),
    allowKnownEmbeds,
    allowSessionOrigins,
    allowEval,
    allowSensitiveReads,
    allowProfilePasswords,
    inputProfile,
    agentPermissions,
    maxSessions,
    defaultTtlS,
    persistSessionCookies,
    locale,
  });
}

function parseExtraAgentPolicy(value) {
  try {
    const policy = JSON.parse(value ?? "{}");
    const frames = Array.isArray(policy.frameOrigins) ? policy.frameOrigins : policy.frame_allow;
    return normalizeExtraAgentPolicy({ ...policy, frameOrigins: normalizeAllowedOrigins(frames) });
  } catch {
    return normalizeExtraAgentPolicy({});
  }
}

async function writeAgentPolicy(db, uuid, agentAllowed, allowedOrigins, updatedAt, extraPolicy = null) {
  const policyObj = normalizeExtraAgentPolicy(extraPolicy ?? {});
  await db.execute(
    `INSERT INTO brand_agent_policy(brand_id,agent_allowed,allowed_origins_json,policy_json,updated_at)
     VALUES(:uuid,:allowed,:origins,:policyJson,:time)
     ON CONFLICT(brand_id) DO UPDATE SET agent_allowed=excluded.agent_allowed,
     allowed_origins_json=excluded.allowed_origins_json,
     policy_json=excluded.policy_json,updated_at=excluded.updated_at`,
    {
      uuid,
      allowed: Number(agentAllowed),
      origins: JSON.stringify(allowedOrigins),
      policyJson: JSON.stringify({
        frameOrigins: [...policyObj.frameOrigins],
        allowKnownEmbeds: policyObj.allowKnownEmbeds,
        allowSessionOrigins: policyObj.allowSessionOrigins,
        allowEval: policyObj.allowEval,
        allowSensitiveReads: policyObj.allowSensitiveReads,
        allowProfilePasswords: policyObj.allowProfilePasswords,
        inputProfile: policyObj.inputProfile,
        agentPermissions: { ...policyObj.agentPermissions },
        maxSessions: policyObj.maxSessions,
        defaultTtlS: policyObj.defaultTtlS,
        persistSessionCookies: policyObj.persistSessionCookies,
        ...(policyObj.locale ? { locale: policyObj.locale } : {}),
      }),
      time: updatedAt,
    },
  );
}

function rowBrand(row) {
  const field = (key) => row.getResultByName(key);
  let policyJsonRaw = "{}";
  try {
    policyJsonRaw = field("policy_json") ?? "{}";
  } catch {}
  const extraPolicy = parseExtraAgentPolicy(policyJsonRaw);
  return {
    ...JSON.parse(field("presentation") ?? "{}"),
    uuid: field("id"),
    name: field("name"),
    slug: field("slug"),
    userContextId: field("user_context_id"),
    group: field("group_id") ?? "",
    position: field("position") ?? 0,
    archived: field("state") === "archived",
    deletionState: field("state") === "deleting" ? "deleting" : null,
    uploadDir: field("upload_root"),
    downloadDir: field("download_root"),
    uploadLastDir: field("last_dir"),
    route: field("config_json") ? Object.freeze(JSON.parse(field("config_json"))) : null,
    vpnProvenance: field("vpn_bound_since") == null ? null : Object.freeze({
      vpnBoundSince: field("vpn_bound_since"),
      firstRouteType: field("first_route_type"),
      lastVpnRouteType: field("last_vpn_route_type"),
      policyRevision: field("policy_revision"),
      unprotectedMode: field("unprotected_mode"),
      unprotectedAckAt: field("unprotected_ack_at"),
    }),
    agentAllowed: !!Number(field("agent_allowed") ?? 0),
    allowedOrigins: parseAgentAllowedOrigins(field("allowed_origins_json")),
    frameOrigins: extraPolicy.frameOrigins,
    allowKnownEmbeds: extraPolicy.allowKnownEmbeds,
    allowSessionOrigins: extraPolicy.allowSessionOrigins,
    allowEval: extraPolicy.allowEval,
    allowSensitiveReads: extraPolicy.allowSensitiveReads,
    allowProfilePasswords: extraPolicy.allowProfilePasswords,
    inputProfile: extraPolicy.inputProfile,
    agentPermissions: extraPolicy.agentPermissions,
    maxSessions: extraPolicy.maxSessions,
    defaultTtlS: extraPolicy.defaultTtlS,
    persistSessionCookies: extraPolicy.persistSessionCookies,
    localeDefaults: extraPolicy.locale,
  };
}

async function ensureNewBrandRoots(uuid) {
  if (
    typeof ensureBrandRoots != "function" ||
    typeof IOUtils == "undefined" ||
    typeof IOUtils.makeDirectory != "function"
  ) {
    return;
  }
  await ensureBrandRoots(uuid);
}

async function storeBlob(directory, extension, bytes) {
  const hash = sha256Hex(bytes);
  const dir = PathUtils.join(PathUtils.profileDir, directory);
  await IOUtils.makeDirectory(dir, { permissions: 0o700 });
  const name = hash + extension;
  const path = PathUtils.join(dir, name);
  await IOUtils.write(path, bytes, {
    tmpPath: path + "." + newBrandUuid(),
    flush: true,
  });
  return { hash, path: directory + "/" + name };
}

async function persistRoute(route) {
  if (!route) {
    return null;
  }
  const { configFile, ...saved } = route;
  if (configFile) {
    const extension = TUNNEL_CONFIG_EXTENSIONS.get(route.type);
    if (!extension || !configFile.leafName.toLowerCase().endsWith(extension)) {
      throw new Error("Tunnel configuration type and extension must match");
    }
    const limit = TUNNEL_CONFIG_LIMITS[route.type];
    const path = configFile.path;
    if ((await IOUtils.stat(path)).size > limit) {
      throw new Error("Tunnel configuration exceeds the size limit");
    }
    // Bound the read in case the file grows or is replaced after stat.
    const bytes = await IOUtils.read(path, { maxBytes: limit + 1 });
    if (bytes.length > limit) {
      throw new Error("Tunnel configuration exceeds the size limit");
    }
    saved.configId = (await storeBlob(ROUTE_DIRECTORY, extension, bytes)).hash;
  }
  // Evaluate consent against exactly the representation that SQLite stores.
  return JSON.parse(JSON.stringify(saved));
}

function canonicalRouteKey(route) {
  const normalized = !route || route.type === "direct"
    ? { type: "direct" }
    : { ...route, failClosed: route.failClosed !== false };
  return JSON.stringify(normalized, (_key, value) => {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
    }
    return value;
  });
}

function routeBlobName(route) {
  const extension = TUNNEL_CONFIG_EXTENSIONS.get(route?.type);
  return extension && typeof route.configId === "string" && /^[a-f0-9]{64}$/.test(route.configId)
    ? route.configId + extension
    : null;
}

function mergeBrandPrivacy(current, patch) {
  const merged = { ...current };
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (value !== undefined) {
      merged[key] = value;
    }
  }
  // Legacy API callers can still explicitly toggle the boolean. A cached
  // effective boolean must never turn an unrelated edit into an opt-out.
  if (typeof patch?.letterboxing === "boolean" && patch.letterboxingMode === undefined) {
    merged.letterboxingMode = patch.letterboxing ? "on" : "off";
  }
  return Object.freeze(normalizeBrandPrivacy(merged));
}

export const BrandCatalog = {
  _db: null,
  _initPromise: null,
  _queue: Promise.resolve(),
  _brandCache: new Map(),
  _brandByContextId: new Map(),
  _hasPersistingSessionCookies: false,
  _privacyByBrand: new Map(),
  _darkSiteWipe: null,
  _darkSiteWipeEpochs: new Map(),
  _retiredContextIds: new Set(),
  _recovery: null,
  _listeners: new Set(),
  _statusProviders: new Set(),

  get databasePath() {
    return PathUtils.join(PathUtils.profileDir, DATABASE_FILE);
  },

  init() {
    return (this._initPromise ??= this._init());
  },

  _publishRecovery(retired, routed) {
    const sorted = ids => [...ids].sort((a, b) => a - b);
    const value = JSON.stringify({ retired: sorted(retired), routed: sorted(routed) });
    if (value !== Services.prefs.getStringPref(RECOVERY_PREF, "")) {
      Services.prefs.setStringPref(RECOVERY_PREF, value);
      Services.prefs.savePrefFile(null);
    }
    this._recovery = { retired, routed };
  },

  // Publish restrictions before the owning transaction can commit. A crash
  // can leave a stale denial, which the next successful catalog read repairs.
  _protectForRecovery(kind, id) {
    if (!this._recovery[kind].has(id)) {
      const recovery = {
        ...this._recovery,
        [kind]: new Set(this._recovery[kind]).add(id),
      };
      this._publishRecovery(recovery.retired, recovery.routed);
    }
  },

  canUseNativeRouteDuringRecovery(id) {
    return !!this._recovery &&
      !this._recovery.retired.has(id) && !this._recovery.routed.has(id);
  },

  // BrowserGlue begins SessionStartup synchronously. Load just the durable
  // deny-list before returning control to it, even on a slow profile disk.
  primeRetiredContexts() {
    // Gecko sanitizes dynamically named string prefs without a default in
    // content processes. Register these before the first content launch.
    const defaults = Services.prefs.getDefaultBranch("");
    defaults.setStringPref(PRIVACY_PREF, "{}");
    const parts = Math.abs(Services.prefs.getIntPref(PRIVACY_PARTS, 0));
    for (let i = 0; i < Math.min(parts, MAX_PRIVACY_OVERRIDE_PARTS); i++) {
      defaults.setStringPref(`${PRIVACY_PARTS}.${i}`, "");
    }
    let connection = null;
    try {
      const saved = Services.prefs.getStringPref(RECOVERY_PREF, "");
      if (saved) {
        const { retired, routed } = JSON.parse(saved);
        const validIds = ids => Array.isArray(ids) &&
          ids.every(id => numericUserContextId(id) === id);
        if (validIds(retired) && validIds(routed)) {
          this._recovery = { retired: new Set(retired), routed: new Set(routed) };
          for (const id of retired) {
            this._retiredContextIds.add(id);
          }
        }
      }
    } catch (error) {
      console.error("BrandCatalog: invalid recovery index", error);
    }
    try {
      const file = Services.dirsvc.get("ProfD", Ci.nsIFile);
      file.append(DATABASE_FILE);
      if (!file.exists()) {
        return;
      }
      connection = Services.storage.openUnsharedDatabase(file);
      if (!connection.tableExists("tombstones")) {
        return;
      }
      const query = connection.createStatement(
        "SELECT user_context_id FROM tombstones WHERE user_context_id IS NOT NULL",
      );
      try {
        while (query.executeStep()) {
          this._retiredContextIds.add(query.row.user_context_id);
        }
      } finally {
        query.finalize();
      }
    } catch (ex) {
      console.error(
        "BrandCatalog: unable to prime retired brand contexts",
        ex,
      );
    } finally {
      try {
        connection?.close();
      } catch (ex) {}
    }
  },

  async _init() {
    // ensureDataReady treats a missing or corrupt containers.json as permission
    // to purge all container origin data. Suppress only that catastrophic
    // side effect while the service loads; valid files still parse normally.
    this._prepareIdentityService();
    this._db = await Sqlite.openConnection({ path: this.databasePath });
    // Queue PRAGMAs and schema version check in one SQLite worker-thread batch.
    const [, , , , , [verRow]] = await Promise.all([
      this._db.execute("PRAGMA journal_mode=WAL"),
      this._db.execute("PRAGMA foreign_keys=ON"),
      this._db.execute("PRAGMA synchronous=FULL"),
      this._db.execute("PRAGMA wal_autocheckpoint=64"),
      this._db.execute("PRAGMA journal_size_limit=2097152"),
      this._db.execute("PRAGMA user_version"),
    ]);
    const schemaVersion = verRow?.getResultByName("user_version") ?? 0;
    const currentProfileDir = PathUtils.profileDir;
    let retired;
    let privacyRows;
    let prefetchedBrandRows = null;
    if (schemaVersion < CATALOG_SCHEMA_VERSION) {
      await this._db.executeTransaction(async () => {
        for (const sql of CATALOG_DDL.split(";")
          .map((s) => s.trim())
          .filter(Boolean)) {
          await this._db.execute(sql);
        }
        const policyCols = await this._db.execute("PRAGMA table_info(brand_agent_policy)");
        if (!policyCols.some(col => col.getResultByName("name") === "policy_json")) {
          await this._db.execute(
            "ALTER TABLE brand_agent_policy ADD COLUMN policy_json TEXT NOT NULL DEFAULT '{}'",
          );
        }
        await this._db.execute(
          `INSERT OR IGNORE INTO brand_privacy(brand_uuid,settings_json,updated_at)
           SELECT id,:json,updated_at FROM brands`,
          { json: JSON.stringify(DEFAULT_BRAND_PRIVACY) },
        );
        await this._db.execute(
          `INSERT INTO brand_vpn_provenance
            (brand_id,vpn_bound_since,first_route_type,last_vpn_route_type,unprotected_mode,updated_at)
           SELECT b.id,:now,r.type,r.type,
             CASE WHEN json_type(r.config_json,'$.failClosed')='false'
               THEN 'kill_switch_disabled' ELSE 'none' END,:now
           FROM brands b JOIN routes r ON r.id=b.route_id WHERE r.type!='direct'
           ON CONFLICT(brand_id) DO NOTHING`,
          { now: Date.now() },
        );
        await this._db.execute(`CREATE TABLE IF NOT EXISTS brand_rail (
          brand_id TEXT PRIMARY KEY REFERENCES brands(id) ON DELETE CASCADE,
          position INTEGER NOT NULL, presentation TEXT NOT NULL)`);
        await this._db.execute(`CREATE TABLE IF NOT EXISTS retirement_jobs (
          uuid TEXT PRIMARY KEY, state TEXT NOT NULL, snapshot TEXT NOT NULL,
          failed_flags INTEGER NOT NULL DEFAULT 0, last_error TEXT, attempts INTEGER NOT NULL DEFAULT 0)`);
        // Claims from the previous browser process are eligible for retry.
        await this._db.execute("UPDATE retirement_jobs SET state='pending' WHERE state='deleting'");
        await this._rebaseBrandFileRoots();
        await this._db.execute(
          "INSERT OR REPLACE INTO meta (key,value) VALUES ('last_profile_dir',:dir)",
          { dir: currentProfileDir },
        );
        await this._db.execute(`PRAGMA user_version = ${CATALOG_SCHEMA_VERSION}`);
      });
      [retired, privacyRows, prefetchedBrandRows] = await Promise.all([
        this._db.execute(
          "SELECT user_context_id FROM tombstones WHERE user_context_id IS NOT NULL",
        ),
        this._db.execute("SELECT brand_uuid, settings_json FROM brand_privacy"),
        this._db.execute(BRANDS_REFRESH_SQL),
      ]);
    } else {
      const [[staleJob], [profileRow], retiredRows, privacy, brandRows] =
        await Promise.all([
          this._db.execute(
            "SELECT 1 FROM retirement_jobs WHERE state='deleting' LIMIT 1",
          ),
          this._db.execute(
            "SELECT value FROM meta WHERE key='last_profile_dir'",
          ),
          this._db.execute(
            "SELECT user_context_id FROM tombstones WHERE user_context_id IS NOT NULL",
          ),
          this._db.execute("SELECT brand_uuid, settings_json FROM brand_privacy"),
          this._db.execute(BRANDS_REFRESH_SQL),
        ]);
      retired = retiredRows;
      privacyRows = privacy;
      const needsRebase = profileRow?.getResultByName("value") !== currentProfileDir;
      const privacyIds = new Set(privacy.map(row => row.getResultByName("brand_uuid")));
      const missingPrivacy = brandRows.some(row => !privacyIds.has(row.getResultByName("id")));
      const missingProvenance = brandRows.some(
        row =>
          row.getResultByName("vpn_bound_since") == null &&
          row.getResultByName("route_type") &&
          row.getResultByName("route_type") !== "direct",
      );
      if (staleJob || needsRebase || missingPrivacy || missingProvenance) {
        await this._db.executeTransaction(async () => {
          if (missingPrivacy) {
            await this._db.execute(
              `INSERT OR IGNORE INTO brand_privacy(brand_uuid,settings_json,updated_at)
               SELECT id,:json,updated_at FROM brands`,
              { json: JSON.stringify(DEFAULT_BRAND_PRIVACY) },
            );
          }
          if (missingProvenance) {
            await this._db.execute(
              `INSERT INTO brand_vpn_provenance
                (brand_id,vpn_bound_since,first_route_type,last_vpn_route_type,unprotected_mode,updated_at)
               SELECT b.id,:now,r.type,r.type,
                 CASE WHEN json_type(r.config_json,'$.failClosed')='false'
                   THEN 'kill_switch_disabled' ELSE 'none' END,:now
               FROM brands b JOIN routes r ON r.id=b.route_id WHERE r.type!='direct'
               ON CONFLICT(brand_id) DO NOTHING`,
              { now: Date.now() },
            );
          }
          if (staleJob) {
            await this._db.execute("UPDATE retirement_jobs SET state='pending' WHERE state='deleting'");
          }
          if (needsRebase) {
            await this._rebaseBrandFileRoots();
            await this._db.execute(
              "INSERT OR REPLACE INTO meta (key,value) VALUES ('last_profile_dir',:dir)",
              { dir: currentProfileDir },
            );
          }
        });
        if (missingPrivacy) {
          privacyRows = await this._db.execute("SELECT brand_uuid, settings_json FROM brand_privacy");
        }
        prefetchedBrandRows = needsRebase || missingProvenance ? null : brandRows;
      } else {
        prefetchedBrandRows = brandRows;
      }
    }
    this._retiredContextIds = new Set(numericUserContextIds(
      retired.map(row => row.getResultByName("user_context_id")),
    ));
    for (const row of privacyRows) {
      const uuid = row.getResultByName("brand_uuid");
      let settings = DEFAULT_BRAND_PRIVACY;
      try {
        const stored = JSON.parse(row.getResultByName("settings_json"));
        // 1.0 wrote false for the disabled checkbox even on untouched Brands.
        if (stored?.letterboxingMode === undefined && stored?.resistFingerprinting === false &&
            stored.letterboxing === false) {
          stored.letterboxingMode = "auto";
        }
        settings = normalizeBrandPrivacy(stored);
      } catch (error) {
        console.error(
          `BrandCatalog: ignoring malformed privacy settings for ${uuid}`,
          error,
        );
      }
      this._privacyByBrand.set(uuid, Object.freeze(settings));
    }
    if (prefetchedBrandRows) {
      this._applyRefreshRows(prefetchedBrandRows);
    } else {
      await this._refresh();
    }
    // Rebuild only catalog-owned identities using their original numeric IDs.
    for (const brand of this._brandCache.values()) {
      if (!this.isContextIdRetiredCached(brand.userContextId)) {
        this._ensureIdentity(brand);
      }
    }
    if (!this._brandCache.size) {
      const brand = await this._save({ name: DEFAULT_BRAND_NAME, pinned: true });
      await ensureNewBrandRoots(brand.uuid).catch((ex) =>
        console.error("BrandCatalog: unable to create brand file roots", ex),
      );
    } else {
      await this._flushIdentityService(lazy.ContextualIdentityService);
    }
  },

  async _rebaseBrandFileRoots() {
    const rows = await this._db.execute("SELECT id, upload_root, download_root FROM brands");
    for (const row of rows) {
      const id = row.getResultByName("id");
      const oldUpload = row.getResultByName("upload_root");
      const oldDownload = row.getResultByName("download_root");
      const upload = rebaseBrandFileRoot(oldUpload, id, "upload_root");
      const download = rebaseBrandFileRoot(oldDownload, id, "download_root");
      if (upload !== oldUpload || download !== oldDownload) {
        await this._db.execute(
          "UPDATE brands SET upload_root=:upload, download_root=:download WHERE id=:id",
          { id, upload, download },
        );
      }
    }
  },

  _prepareIdentityService() {
    const service = lazy.ContextualIdentityService;
    if (service._dataReady) {
      return service;
    }
    const deleteContainerData = service.deleteContainerData;
    if (typeof deleteContainerData != "function") {
      service.ensureDataReady();
      return service;
    }
    service.deleteContainerData = () => {};
    try {
      service.ensureDataReady();
    } finally {
      service.deleteContainerData = deleteContainerData;
    }
    return service;
  },

  async _flushIdentityService(service) {
    if (typeof service.flushNow == "function") {
      await service.flushNow();
      return;
    }
    service._saver?.disarm?.();
    if (typeof service.save == "function") {
      await service.save();
    }
  },

  _ensureIdentity(brand) {
    const service = this._prepareIdentityService();
    const userContextId = Number(brand.userContextId);
    const name = brand.name;
    const icon = containerIconForBrand(brand.icon);
    const color = containerColorForBrand(brand.name, brand.accent);
    if (typeof service.ensureBrandIdentity == "function") {
      service.ensureBrandIdentity(userContextId, name, icon, color);
      return;
    }

    // Stock Firefox cannot create an identity with a caller-selected numeric
    // ID. Keep this fallback inside the catalog so recovery still works if the
    // small ContextualIdentityService patch is absent.
    const identities = Array.isArray(service._identities)
      ? service._identities
      : (service._identities = []);
    const existing = identities.find(
      (identity) => Number(identity.userContextId) === userContextId,
    );
    let created = false;
    if (existing) {
      Object.assign(existing, {
        public: true,
        name,
        icon,
        color,
      });
      delete existing.l10nId;
    } else {
      identities.push({ userContextId, public: true, name, icon, color });
      created = true;
    }
    service._lastUserContextId = Math.max(
      Number(service._lastUserContextId) || 0,
      userContextId,
    );
    service.saveSoon?.();
    try {
      const output = service.getIdentityObserverOutput(existing ?? identities.at(-1));
      Services.obs.notifyObservers(
        output,
        created ? "contextual-identity-created" : "contextual-identity-updated",
      );
    } catch (ex) {}
  },

  async _refresh() {
    const rows = await this._db.execute(BRANDS_REFRESH_SQL);
    this._applyRefreshRows(rows);
  },

  _applyRefreshRows(rows) {
    const brandCache = new Map();
    const brandByContextId = new Map();
    let hasPersisting = false;
    for (const row of rows) {
      const brand = rowBrand(row);
      brand.privacy = this._privacyByBrand.get(brand.uuid) ?? DEFAULT_BRAND_PRIVACY;
      const frozen = Object.freeze(brand);
      brandCache.set(frozen.uuid, frozen);
      const uci = Number(frozen.userContextId);
      if (Number.isSafeInteger(uci) && uci > 0) {
        brandByContextId.set(uci, frozen);
      }
      if (frozen.persistSessionCookies) {
        hasPersisting = true;
      }
    }
    this._brandCache = brandCache;
    this._brandByContextId = brandByContextId;
    this._hasPersistingSessionCookies = hasPersisting;
    this.syncPrivacyOverrides();
    this._publishRecovery(
      new Set(this._retiredContextIds),
      new Set(this.getCachedBrands()
        .filter(brand => brand.route && brand.route.type !== "direct")
        .map(brand => brand.userContextId)),
    );
  },

  // Serialize checks, external identity writes, transactions and cache publication.
  _run(operation) {
    const result = this._queue.then(() => this.init()).then(operation);
    this._queue = result.catch(() => {});
    return result;
  },

  getBrandDarkDefault(uuid) {
    return this._run(async () => {
      const [row] = await execCached(
        this._db,
        "SELECT config_json FROM brand_dark_defaults WHERE brand_id=:uuid",
        { uuid },
      );
      return row ? darkConfigFromRow(row) : null;
    });
  },

  setBrandDarkDefault(uuid, configOrNull) {
    return this._run(async () => {
      const brand = await this.assertBrandWritable(uuid);
      const config = configOrNull === null ? null : normalizeDarkConfig(configOrNull);
      if (config) {
        await this._db.execute(
          `INSERT INTO brand_dark_defaults(brand_id,config_json,updated_at) VALUES(:uuid,:json,:time)
           ON CONFLICT(brand_id) DO UPDATE SET config_json=excluded.config_json,updated_at=excluded.updated_at`,
          { uuid: brand.uuid, json: JSON.stringify(config), time: Date.now() },
        );
      } else {
        await this._db.execute("DELETE FROM brand_dark_defaults WHERE brand_id=:uuid", {
          uuid: brand.uuid,
        });
      }
      Services.obs.notifyObservers(null, DARK_RULES_CHANGED);
      return config;
    });
  },

  listBrandDarkSites(uuid) {
    return this._run(async () => {
      const rows = await execCached(
        this._db,
        `SELECT site_key,config_json,updated_at FROM brand_dark_sites
         WHERE brand_id=:uuid ORDER BY updated_at DESC,site_key`,
        { uuid },
      );
      return rows.map(darkSiteFromRow);
    });
  },

  getBrandDarkSite(uuid, siteKey) {
    return this._run(async () => {
      const [row] = await execCached(
        this._db,
        "SELECT config_json FROM brand_dark_sites WHERE brand_id=:uuid AND site_key=:siteKey",
        { uuid, siteKey: canonicalizeSiteKey(siteKey) },
      );
      return row ? darkConfigFromRow(row) : null;
    });
  },

  setBrandDarkSite(uuid, siteKey, config) {
    const cachedUuid = (this.getCachedBrand(uuid) ?? this.getCachedBrandByContextId(uuid))?.uuid ?? uuid;
    const wipeEpoch = this._darkSiteWipeEpochs.get(cachedUuid);
    return this._run(async () => {
      const brand = await this.assertBrandWritable(uuid);
      if (wipeEpoch !== this._darkSiteWipeEpochs.get(brand.uuid)) {
        throw new Error("Brand data was wiped before the site rule could be saved");
      }
      siteKey = canonicalizeSiteKey(siteKey);
      if (!siteKey) {
        throw new TypeError("Invalid dark-mode site");
      }
      config = normalizeDarkConfig(config);
      await this._db.execute(
        `INSERT INTO brand_dark_sites(brand_id,site_key,mode,config_json,updated_at)
         VALUES(:uuid,:siteKey,:mode,:json,:time)
         ON CONFLICT(brand_id,site_key) DO UPDATE SET
           mode=excluded.mode,config_json=excluded.config_json,updated_at=excluded.updated_at`,
        { uuid: brand.uuid, siteKey, mode: config.mode, json: JSON.stringify(config), time: Date.now() },
      );
      Services.obs.notifyObservers(null, DARK_RULES_CHANGED);
      return config;
    });
  },

  deleteBrandDarkSite(uuid, siteKey) {
    return this._run(async () => {
      const brand = await this.assertBrandWritable(uuid);
      await this._db.execute(
        "DELETE FROM brand_dark_sites WHERE brand_id=:uuid AND site_key=:siteKey",
        { uuid: brand.uuid, siteKey: canonicalizeSiteKey(siteKey) },
      );
      Services.obs.notifyObservers(null, DARK_RULES_CHANGED);
    });
  },

  clearBrandDarkSites(uuid, { retiring = false, wipeScope } = {}) {
    const inQueuedWipe = wipeScope && wipeScope === this._darkSiteWipe && wipeScope.uuid === uuid;
    const clear = async () => {
      const brand = await this.assertBrandWritable(uuid, { retiring });
      await this._db.execute("DELETE FROM brand_dark_sites WHERE brand_id=:uuid", {
        uuid: brand.uuid,
      });
      if (inQueuedWipe) {
        // Edits already queued for the old route must not restore wiped hosts.
        this._darkSiteWipeEpochs.set(brand.uuid, wipeScope);
      }
      Services.obs.notifyObservers(null, DARK_RULES_CHANGED, String(brand.userContextId));
    };
    // Route downgrade already holds the queue across the wipe and route save.
    if (inQueuedWipe) {
      return clear();
    }
    return this._run(clear);
  },

  getAllDarkRulesForSync() {
    return this._run(async () => {
      const brandDefaults = new Map();
      const siteRules = new Map();
      const rows = await this._db.execute(`
        SELECT b.user_context_id,d.config_json,NULL AS site_key
        FROM brand_dark_defaults d JOIN brands b ON b.id=d.brand_id
        WHERE b.state NOT IN ('deleting','deleted')
        UNION ALL
        SELECT b.user_context_id,s.config_json,s.site_key
        FROM brand_dark_sites s JOIN brands b ON b.id=s.brand_id
        WHERE b.state NOT IN ('deleting','deleted')`);
      for (const row of rows) {
        const userContextId = row.getResultByName("user_context_id");
        if (this.isContextIdRetiredCached(userContextId)) {
          continue;
        }
        const config = darkConfigFromRow(row);
        const siteKey = row.getResultByName("site_key");
        if (siteKey === null) {
          brandDefaults.set(userContextId, config);
        } else {
          if (!siteRules.has(userContextId)) {
            siteRules.set(userContextId, new Map());
          }
          siteRules.get(userContextId).set(siteKey, config);
        }
      }
      return { brandDefaults, siteRules };
    });
  },

  getCachedBrandPrivacy(uuid) {
    return this.getCachedBrand(uuid)
      ? this._privacyByBrand.get(uuid) ?? DEFAULT_BRAND_PRIVACY
      : null;
  },

  async getBrandPrivacy(uuid) {
    await this.init();
    return this.getCachedBrandPrivacy(uuid);
  },

  setBrandPrivacy(uuid, partialSettings) {
    return this._run(async () => {
      const brand = await this.assertBrandWritable(uuid);
      const settings = mergeBrandPrivacy(this.getCachedBrandPrivacy(brand.uuid), partialSettings);
      const entries = this._privacyOverrideEntries(brand.uuid, settings);
      const json = serializeBrandPrivacyOverrides(entries);
      privacyOverridePartCount(json);
      await this._db.execute(
        `INSERT INTO brand_privacy(brand_uuid,settings_json,updated_at) VALUES(:uuid,:json,:time)
         ON CONFLICT(brand_uuid) DO UPDATE SET settings_json=excluded.settings_json,updated_at=excluded.updated_at`,
        { uuid: brand.uuid, json: JSON.stringify(settings), time: Date.now() },
      );
      this._privacyByBrand.set(brand.uuid, settings);
      const updated = Object.freeze({ ...brand, privacy: settings });
      this._brandCache.set(brand.uuid, updated);
      const uci = Number(updated.userContextId);
      if (Number.isSafeInteger(uci) && uci > 0) {
        this._brandByContextId.set(uci, updated);
      }
      this.syncPrivacyOverrides(entries, json);
      Services.obs.notifyObservers(null, "brandbrowser-privacy-changed", brand.uuid);
      return settings;
    });
  },

  _privacyOverrideEntries(updatedUuid, updatedSettings) {
    return this.getCachedBrands().map(brand => {
      let basePrivacy = brand.uuid === updatedUuid ? updatedSettings : brand.privacy;
      const transientGeo = this._transientGeoOverrides?.get?.(brand.uuid);
      if (transientGeo) {
        basePrivacy = {
          ...(basePrivacy ?? {}),
          geoSpoofEnabled: true,
          geoSpoofLatitude: transientGeo.latitude,
          geoSpoofLongitude: transientGeo.longitude,
          geoSpoofAccuracy: transientGeo.accuracy ?? 25,
        };
      }
      return {
        userContextId: brand.userContextId,
        settings: computeEffectiveBrandPrivacy(basePrivacy, brand.route, brand.vpnProvenance),
      };
    });
  },

  setTransientGeoOverride(uuid, geo = null) {
    if (!this._transientGeoOverrides) {
      this._transientGeoOverrides = new Map();
    }
    if (geo && Number.isFinite(geo.latitude) && Number.isFinite(geo.longitude)) {
      this._transientGeoOverrides.set(String(uuid), {
        latitude: Number(geo.latitude),
        longitude: Number(geo.longitude),
        accuracy: Number(geo.accuracy ?? 25),
      });
    } else {
      this._transientGeoOverrides.delete(String(uuid));
    }
    this.syncPrivacyOverrides();
  },

  syncPrivacyOverrides(entries = this._privacyOverrideEntries(), json = serializeBrandPrivacyOverrides(entries)) {
    const parts = privacyOverridePartCount(json);
    const prefs = Services.prefs;
    const defaults = prefs.getDefaultBranch("");
    defaults.setStringPref(PRIVACY_PREF, "{}");
    const previous = prefs.getIntPref(PRIVACY_PARTS, 0);
    const jsonChanged = prefs.getStringPref(PRIVACY_PREF) !== json;
    let changed = jsonChanged;
    // libpref skips strings larger than 4 KiB when sending preferences to
    // children. Publish complete chunks before changing the signed count.
    for (let i = 0; i < parts; i++) {
      const key = `${PRIVACY_PARTS}.${i}`;
      defaults.setStringPref(key, "");
      const chunk = json.slice(i * PREF_IPC_LIMIT, (i + 1) * PREF_IPC_LIMIT);
      if (prefs.getStringPref(key) !== chunk) {
        prefs.setStringPref(key, chunk);
        changed = true;
      }
    }
    if (parts && (changed || parts !== Math.abs(previous))) {
      prefs.setIntPref(PRIVACY_PARTS, previous > 0 ? -parts : parts);
      changed = true;
    }
    if (jsonChanged) {
      prefs.setStringPref(PRIVACY_PREF, json);
    }
    if (!parts && previous) {
      prefs.clearUserPref(PRIVACY_PARTS);
      changed = true;
    }
    for (let i = parts; i < Math.min(Math.abs(previous), MAX_PRIVACY_OVERRIDE_PARTS); i++) {
      prefs.clearUserPref(`${PRIVACY_PARTS}.${i}`);
    }
    const geoChanged = syncExposurePref("geo.enabled", "geoEnabled",
      entries.some(({ settings }) => settings.geoEnabled || hasValidGeoSpoof(settings)));
    const wakeLockChanged = syncExposurePref("dom.screenwakelock.enabled", "screenWakeLock",
      entries.some(({ settings }) => settings.screenWakeLock));
    if (changed || geoChanged || wakeLockChanged) {
      prefs.savePrefFile(null);
    }
  },

  getCachedBrands() {
    return Array.from(this._brandCache.values());
  },
  getCachedBrand(uuid) {
    return this._brandCache.get(uuid) ?? null;
  },
  getCachedBrandByName(name) {
    const key = String(name ?? "").trim().toLowerCase();
    if (!key) {
      return null;
    }
    const brands = this.getCachedBrands();
    // Match the management API's precedence. UUID placeholders use a derived slug.
    return brands.find(brand => String(brand.name ?? "").toLowerCase() === key) ??
      brands.find(brand => String(brand.slug ?? "").trim().toLowerCase() === key) ??
      brands.find(brand => {
        const slug = String(brand.slug ?? "").trim().toLowerCase();
        const uuid = String(brand.uuid ?? "").toLowerCase();
        return (!slug || slug === uuid) && normalizedBrandSlug(String(brand.name ?? "")) === key;
      }) ?? null;
  },
  getCachedBrandByContextId(id) {
    return this._brandByContextId.get(Number(id)) ?? null;
  },
  hasPersistingSessionCookies() {
    return this._hasPersistingSessionCookies;
  },
  isContextIdRetiredCached(id) {
    return this._retiredContextIds.has(Number(id));
  },
  isDeletionPendingCached(id) {
    const brand = this.getCachedBrand(id) ?? this.getCachedBrandByContextId(id);
    return (
      !!brand?.deletionState ||
      this.isContextIdRetiredCached(brand?.userContextId ?? id)
    );
  },
  async assertBrandWritable(uuid, { retiring = false } = {}) {
    await this.init();
    const brand =
      this.getCachedBrand(uuid) ?? this.getCachedBrandByContextId(uuid);
    if (!brand || (this.isDeletionPendingCached(uuid) && !(retiring && brand.deletionState))) {
      throw new Error("Unknown or retired profile");
    }
    return brand;
  },
  async listBrands() {
    await this.init();
    return this.getCachedBrands().filter(
      (b) => !this.isDeletionPendingCached(b.uuid),
    );
  },
  async getBrand(uuid) {
    await this.init();
    return this.getCachedBrand(uuid);
  },
  async getByContextId(id) {
    await this.init();
    return this.getCachedBrandByContextId(id);
  },

  createBrand(draft) {
    return this.saveBrand(draft);
  },
  updateBrand(uuid, draft, options = {}) {
    return this.saveBrand(draft, uuid, options);
  },
  async saveBrand(draft, uuid = null, options = {}) {
    const brand = await this._run(() => this._save(draft, uuid, options));
    if (!uuid) {
      await ensureNewBrandRoots(brand.uuid).catch((ex) =>
        console.error("BrandCatalog: unable to create brand file roots", ex),
      );
      // The Brand transaction has committed. A Places failure is recoverable
      // on first use and must not prompt a retry that creates a second Brand.
      await lazy.BrandBookmarks.ensureBrandFolder(brand.uuid).catch(console.error);
    }
    this.notifyListeners("brands");
    return brand;
  },

  wipeBrandDataAndChangeRoute(uuid, nextRoute, { expectedRevision } = {}) {
    return this._run(async () => {
      const brand = this.getCachedBrand(uuid);
      const revision = brand?.vpnProvenance?.policyRevision;
      if (revision == null || revision !== expectedRevision) {
        throw new VpnProvenanceError(uuid, revision ?? null, "wipe_and_switch");
      }
      await this.assertBrandWritable(uuid);
      if (!ROUTE_TYPES.includes(nextRoute?.type)) {
        throw new Error("Invalid replacement route");
      }
      const route = await persistRoute(nextRoute);
      const { userContextId } = brand;
      lazy.BrandRouter.blockContext(userContextId, "vpn-wipe");
      const wipeScope = (this._darkSiteWipe = { uuid });
      try {
        await lazy.BrandTunnelManager.stopTunnel(uuid);
        await lazy.BrandDeletionService.wipeContainerData(brand, { wipeScope });
        return await this._save({ route }, uuid, WIPED_CONTAINER);
      } finally {
        this._darkSiteWipe = null;
        lazy.BrandRouter.unblockContext(userContextId, "vpn-wipe");
        // Resume the previously committed route if stopping or scrubbing failed.
        this.notifyListeners("brands");
      }
    });
  },

  async _save(draft, uuid = null, options = {}) {
    const old = uuid ? await this.assertBrandWritable(uuid) : null;
    const origins = validatedPolicyOrigins(draft);
    const brand = {
      ...old,
      ...draft,
      allowedOrigins: origins.allowedOrigins ?? old?.allowedOrigins ?? [],
      frameOrigins: origins.frameOrigins ?? old?.frameOrigins ?? [],
    };
    for (const key of ["accent", "agentAllowed"]) {
      if (old && draft[key] === undefined) {
        brand[key] = old[key];
      }
    }
    brand.uuid = old?.uuid ?? newBrandUuid();
    brand.name = String(brand.name ?? "").trim();
    if (!brand.name) {
      throw new Error("A profile needs a name");
    }
    const service = this._prepareIdentityService();
    const identities = numericUserContextIds([
      ...service.getPublicIdentities(),
      ...service.getPrivateUserContextIds(),
      ...this.getCachedBrands(),
    ]);
    brand.userContextId =
      old?.userContextId ??
      allocateNextUserContextId(identities, this._retiredContextIds);
    brand.route = await persistRoute(brand.route);
    const routed = isRoutedBrand(brand.route);
    const mandatory = routed && brand.route.failClosed !== false;
    const provenance = old?.vpnProvenance;
    const routeChanged = canonicalRouteKey(old?.route) !== canonicalRouteKey(brand.route);
    const wiped = options === WIPED_CONTAINER;
    const consent = options?.vpnDowngradeConsent;
    if (provenance && !mandatory && !wiped && (routeChanged || consent)) {
      const action = routed ? "disable_kill_switch" : "keep_data_expose_ip";
      if (consent?.expectedRevision !== provenance.policyRevision ||
          consent.confirmedBrandName !== old.name || consent.action !== action) {
        throw new VpnProvenanceError(old.uuid, provenance.policyRevision, action);
      }
    }
    brand.agentAllowed = brand.agentAllowed === true;
    if (brand.avatar != null && !isStoredAvatarPath(brand.avatar)) {
      brand.avatar = brand.avatar === "" ? null : await this.saveAvatar(brand.avatar);
    }
    const position =
      old?.position ??
      Math.max(-1, ...this.getCachedBrands().map((b) => b.position)) + 1;
    if (!old && !isHexAccent(brand.accent)) {
      brand.accent = nextBrandPaletteAccent(
        this.getCachedBrands().filter(
          (candidate) => !this.isDeletionPendingCached(candidate.uuid),
        ),
      );
    }
    const presentation = JSON.stringify({
      icon: brand.icon ?? "circle",
      accent: brand.accent,
      avatar: brand.avatar || null,
      socialTemplates: brand.socialTemplates ?? [],
      pinned: !!brand.pinned,
    });
    const db = this._db;
    const id = brand.uuid;
    const time = Date.now();
    let identityChanged = false;
    const previousPrivacy = old?.privacy ?? DEFAULT_BRAND_PRIVACY;
    const hasPrivacyDraft = !wiped && draft.privacy != null &&
      typeof draft.privacy === "object" && !Array.isArray(draft.privacy);
    let savedPrivacy = previousPrivacy;
    if (hasPrivacyDraft) {
      savedPrivacy = mergeBrandPrivacy(previousPrivacy, draft.privacy);
    }
    const privacyChanged = Object.keys(savedPrivacy).some(key => savedPrivacy[key] !== previousPrivacy[key]);
    const entries = this._privacyOverrideEntries().filter(entry => entry.userContextId !== brand.userContextId);
    entries.push({
      userContextId: brand.userContextId,
      settings: computeEffectiveBrandPrivacy(savedPrivacy, brand.route, provenance),
    });
    const overrides = serializeBrandPrivacyOverrides(entries);
    privacyOverridePartCount(overrides);
    if (routed) {
      this._protectForRecovery("routed", brand.userContextId);
    }
    try {
      // Persist tighter engine gates before SQLite can commit an upgrade.
      if (mandatory && (!isRoutedBrand(old?.route) || old.route.failClosed === false)) {
        this.syncPrivacyOverrides(entries, overrides);
      }
      await db.executeTransaction(async () => {
        if (brand.group) {
          await db.execute(
            'INSERT OR IGNORE INTO "groups"(id,name,created_at,updated_at) VALUES(:group,:group,:time,:time)',
            { group: brand.group, time },
          );
        }
        if (brand.route) {
          await db.execute(
            `INSERT INTO routes(id,type,config_json,mandatory,created_at,updated_at)
          VALUES(:id,:type,:json,:mandatory,:time,:time) ON CONFLICT(id) DO UPDATE SET
          type=excluded.type,config_json=excluded.config_json,mandatory=excluded.mandatory,updated_at=excluded.updated_at`,
            {
              id,
              type: brand.route.type,
              json: JSON.stringify(brand.route),
              mandatory: Number(brand.route.failClosed !== false),
              time,
            },
          );
        }
        const slug = typeof brand.slug === "string" && brand.slug.trim()
          ? brand.slug.trim()
          : (old?.slug || id);
        await db.execute(
          `INSERT INTO brands(id,name,slug,user_context_id,group_id,route_id,state,upload_root,download_root,last_dir,created_at,updated_at)
        VALUES(:id,:name,:slug,:context,:group,:route,:state,:upload,:download,:last,:time,:time)
        ON CONFLICT(id) DO UPDATE SET name=excluded.name,slug=excluded.slug,group_id=excluded.group_id,route_id=excluded.route_id,
        state=excluded.state,upload_root=excluded.upload_root,download_root=excluded.download_root,last_dir=excluded.last_dir,updated_at=excluded.updated_at`,
          {
            id,
            name: brand.name,
            slug,
            context: brand.userContextId,
            group: brand.group || null,
            route: brand.route ? id : null,
            state: brand.archived ? "archived" : "active",
            upload: brand.uploadDir || defaultUploadRoot(id),
            download: old && brand.downloadDir === null
              ? null
              : brand.downloadDir || defaultDownloadRoot(id),
            last: brand.uploadLastDir ?? null,
            time,
          },
        );
        if (wiped && !routed) {
          // Never reuse a confirmation revision if this same identity is later
          // bound again. Keep only the counter when discarding route history.
          await db.execute(
            "INSERT OR REPLACE INTO meta(key,value) VALUES('policyRevision:' || :id,:revision)",
            { id, revision: provenance.policyRevision },
          );
          await db.execute("DELETE FROM brand_vpn_provenance WHERE brand_id=:id", { id });
        } else if ((routed || provenance) && (routeChanged || wiped || (!mandatory && consent))) {
          const mode = mandatory ? "none" : routed ? "kill_switch_disabled" : "direct_kept_data";
          const type = routed ? brand.route.type : provenance.lastVpnRouteType;
          await db.execute(
            `INSERT INTO brand_vpn_provenance
              (brand_id,vpn_bound_since,first_route_type,last_vpn_route_type,
               unprotected_mode,unprotected_ack_at,updated_at,policy_revision)
             VALUES(:id,:time,:type,:type,:mode,:ack,:time,
               1+COALESCE((SELECT value FROM meta WHERE key='policyRevision:' || :id),0))
             ON CONFLICT(brand_id) DO UPDATE SET last_vpn_route_type=excluded.last_vpn_route_type,
               policy_revision=policy_revision+1, unprotected_mode=excluded.unprotected_mode,
               unprotected_ack_at=excluded.unprotected_ack_at, updated_at=excluded.updated_at`,
            { id, time, type, mode, ack: mandatory ? null : time },
          );
        }
        if (!old || hasPrivacyDraft) {
          await db.execute(
            `INSERT INTO brand_privacy(brand_uuid,settings_json,updated_at) VALUES(:id,:json,:time)
             ON CONFLICT(brand_uuid) DO UPDATE SET settings_json=excluded.settings_json,updated_at=excluded.updated_at`,
            { id, json: JSON.stringify(savedPrivacy), time },
          );
        }
        if (!brand.route) {
          await db.execute("DELETE FROM routes WHERE id=:id", { id });
        }
        await db.execute(
          "INSERT OR REPLACE INTO brand_rail VALUES(:id,:position,:presentation)",
          { id, position, presentation },
        );
        await writeAgentPolicy(db, id, brand.agentAllowed, brand.allowedOrigins, time, {
          frameOrigins: brand.frameOrigins,
          allowKnownEmbeds: brand.allowKnownEmbeds ?? old?.allowKnownEmbeds,
          allowSessionOrigins: brand.allowSessionOrigins ?? old?.allowSessionOrigins,
          allowEval: brand.allowEval ?? old?.allowEval,
          allowSensitiveReads: brand.allowSensitiveReads ?? old?.allowSensitiveReads,
          allowProfilePasswords: brand.allowProfilePasswords ?? old?.allowProfilePasswords,
          inputProfile: brand.inputProfile ?? old?.inputProfile,
          agentPermissions: brand.agentPermissions ?? old?.agentPermissions,
          maxSessions: brand.maxSessions ?? old?.maxSessions,
          defaultTtlS: brand.defaultTtlS ?? old?.defaultTtlS,
          persistSessionCookies: brand.persistSessionCookies ?? old?.persistSessionCookies,
          locale: brand.localeDefaults ?? old?.localeDefaults ?? null,
        });
        if (old && draft.socialTemplates !== undefined) {
          const retained = new Set((brand.socialTemplates ?? []).map(template => template.id));
          for (const template of old.socialTemplates ?? []) {
            if (!template.url || retained.has(template.id)) {
              continue;
            }
            await db.execute(
              `DELETE FROM brand_items WHERE brand_id=:id AND item_type='pin' AND item_id=:templateId
               AND (json_extract(payload_json,'$.templateId')=:templateId OR
                 (json_extract(payload_json,'$.id')=:templateId AND json_extract(payload_json,'$.url')=:url))`,
              { id, templateId: template.id, url: template.url },
            );
          }
        }
        for (const template of brand.socialTemplates ?? []) {
          if (
            template.url &&
            !old?.socialTemplates?.some(
              (t) => t.id === template.id && t.url === template.url,
            )
          ) {
            await this._putItem(
              id,
              {
                ...template,
                title: template.title ?? template.name ?? template.id,
                type: "pin",
                templateId: template.id,
              },
              template.id,
            );
          }
        }
        this._ensureIdentity(brand);
        identityChanged = true;
        await this._flushIdentityService(service);
      });
    } catch (error) {
      this.syncPrivacyOverrides();
      if (identityChanged) {
        if (old) {
          this._ensureIdentity(old);
        } else {
          service.remove(brand.userContextId);
        }
        await this._flushIdentityService(service);
      }
      throw error;
    }
    this._privacyByBrand.set(id, savedPrivacy);
    await this._refresh();
    if (old && privacyChanged) {
      Services.obs.notifyObservers(null, "brandbrowser-privacy-changed", id);
    }
    return this.getCachedBrand(id);
  },

  archiveBrand(uuid) {
    return this.updateBrand(uuid, { archived: true });
  },
  unarchiveBrand(uuid) {
    return this.updateBrand(uuid, { archived: false });
  },
  reorderBrand(uuid, options) {
    return this.moveBrand(uuid, options);
  },
  moveBrand(uuid, { beforeUuid, group, pinned } = {}) {
    return this._run(async () => {
      const brand = await this.assertBrandWritable(uuid);
      const order = this.getCachedBrands().map((b) => b.uuid);
      if (beforeUuid !== undefined && beforeUuid !== uuid) {
        order.splice(order.indexOf(uuid), 1);
        const index = beforeUuid ? order.indexOf(beforeUuid) : order.length;
        if (index < 0) {
          throw new Error("Unknown reorder target");
        }
        order.splice(index, 0, uuid);
      }
      await this._db.executeTransaction(async () => {
        if (group !== undefined) {
          if (group) {
            await this._db.execute(
              'INSERT OR IGNORE INTO "groups"(id,name,created_at,updated_at) VALUES(:group,:group,:time,:time)',
              { group, time: Date.now() },
            );
          }
          await this._db.execute(
            "UPDATE brands SET group_id=:group WHERE id=:uuid",
            { group: group || null, uuid },
          );
        }
        for (const [position, id] of order.entries()) {
          await this._db.execute(
            "UPDATE brand_rail SET position=:position WHERE brand_id=:id",
            { position, id },
          );
        }
        if (pinned !== undefined) {
          await this._db.execute(
            "UPDATE brand_rail SET presentation=json_set(presentation,'$.pinned',json(:pinned)) WHERE brand_id=:uuid",
            { uuid: brand.uuid, pinned: JSON.stringify(!!pinned) },
          );
        }
      });
      await this._refresh();
      this.notifyListeners("brands");
      return this.getCachedBrand(uuid);
    });
  },

  setBrandFileLocations(uuid, locations) {
    return this.updateBrand(uuid, locations);
  },

  getBrandAgentPolicy(uuid) {
    return this._run(async () => {
      const brand = await this.assertBrandWritable(uuid);
      return {
        agentAllowed: brand.agentAllowed === true,
        allowedOrigins: Array.isArray(brand.allowedOrigins)
          ? [...brand.allowedOrigins]
          : [],
        frameOrigins: Array.isArray(brand.frameOrigins)
          ? [...brand.frameOrigins]
          : [],
        allowKnownEmbeds: brand.allowKnownEmbeds !== false,
        allowSessionOrigins: brand.allowSessionOrigins === true,
        allowEval: brand.allowEval === true,
        allowSensitiveReads: brand.allowSensitiveReads === true,
        allowProfilePasswords: brand.allowProfilePasswords === true,
        inputProfile: brand.inputProfile === "natural" ? "natural" : "instant",
        agentPermissions: { ...(brand.agentPermissions ?? {}) },
        maxSessions: brand.maxSessions ?? 4,
        defaultTtlS: brand.defaultTtlS ?? 600,
        persistSessionCookies: brand.persistSessionCookies === true,
        locale: brand.localeDefaults ?? null,
      };
    });
  },

  setBrandAgentPolicy(uuid, policy = {}) {
    return this._run(async () => {
      const brand = await this.assertBrandWritable(uuid);
      const agentAllowed =
        policy.agentAllowed === undefined
          ? brand.agentAllowed === true
          : policy.agentAllowed === true;
      const origins = validatedPolicyOrigins(policy);
      const allowedOrigins = origins.allowedOrigins ?? brand.allowedOrigins ?? [];
      const extraPolicy = normalizeExtraAgentPolicy({
        frameOrigins: origins.frameOrigins ?? brand.frameOrigins,
        allowKnownEmbeds: policy.allowKnownEmbeds ?? policy.allow_known_embeds ?? brand.allowKnownEmbeds,
        allowSessionOrigins: policy.allowSessionOrigins ?? policy.allow_session_origins ?? brand.allowSessionOrigins,
        allowEval: policy.allowEval ?? policy.allow_eval ?? brand.allowEval,
        allowSensitiveReads: policy.allowSensitiveReads ?? policy.allow_sensitive_reads ?? brand.allowSensitiveReads,
        allowProfilePasswords: policy.allowProfilePasswords ?? policy.allow_profile_passwords ?? brand.allowProfilePasswords,
        inputProfile: policy.inputProfile ?? policy.input_profile ?? brand.inputProfile,
        agentPermissions: policy.agentPermissions ?? policy.permissions ?? brand.agentPermissions,
        maxSessions: policy.maxSessions ?? policy.max_sessions_per_brand ?? policy.max_sessions ?? brand.maxSessions,
        defaultTtlS: policy.defaultTtlS ?? policy.default_ttl_s ?? brand.defaultTtlS,
        persistSessionCookies: policy.persistSessionCookies ?? policy.persist_session_cookies ?? brand.persistSessionCookies,
        locale: policy.locale === undefined ? brand.localeDefaults : policy.locale,
      });
      await writeAgentPolicy(this._db, brand.uuid, agentAllowed, allowedOrigins, Date.now(), extraPolicy);
      try {
        await this._db.execute("PRAGMA wal_checkpoint(PASSIVE)");
      } catch {}
      await this._refresh();
      this.notifyListeners("brands");
      try {
        const auditMod = ChromeUtils?.importESModule?.(
          "resource:///modules/brandbrowser/BrandAgentAudit.sys.mjs",
        );
        auditMod?.BrandAgentAudit?.recordInternalEvent?.({
          event: "policy_updated",
          brand: brand.name,
          client: "catalog",
          outcome: "ok",
        });
      } catch {}
      return {
        agentAllowed,
        allowedOrigins,
        frameOrigins: [...extraPolicy.frameOrigins],
        allowKnownEmbeds: extraPolicy.allowKnownEmbeds,
        allowSessionOrigins: extraPolicy.allowSessionOrigins,
        allowEval: extraPolicy.allowEval,
        allowSensitiveReads: extraPolicy.allowSensitiveReads,
        allowProfilePasswords: extraPolicy.allowProfilePasswords,
        inputProfile: extraPolicy.inputProfile,
        agentPermissions: { ...extraPolicy.agentPermissions },
        maxSessions: extraPolicy.maxSessions,
        defaultTtlS: extraPolicy.defaultTtlS,
        persistSessionCookies: extraPolicy.persistSessionCookies,
        locale: extraPolicy.locale,
      };
    });
  },

  async saveAvatar(source) {
    const bytes = await readAvatarBytes(source);
    if (
      bytes.length < 8 ||
      ![137, 80, 78, 71, 13, 10, 26, 10].every((value, i) => bytes[i] === value)
    ) {
      throw new Error("Expected a PNG avatar");
    }
    return (await storeBlob(AVATAR_DIRECTORY, ".png", bytes)).path;
  },
  avatarURL(path) {
    if (!isStoredAvatarPath(path)) {
      return null;
    }
    return PathUtils.toFileURI(
      PathUtils.join(PathUtils.profileDir, ...path.split("/")),
    );
  },
  backupCatalog(path = null) {
    return this._run(async () => {
      path ??= PathUtils.join(
        PathUtils.profileDir,
        "brands-backup-" + newBrandUuid() + ".sqlite",
      );
      await this._db.execute("VACUUM INTO :path", { path });
      return path;
    });
  },
  checkpointCatalog() {
    return this._run(async () => {
      try {
        await this._db.execute("PRAGMA wal_checkpoint(PASSIVE)");
      } catch {}
      return true;
    });
  },
  restoreCatalogFromFile(sourcePath) {
    return this._run(async () => {
      // Validate candidate SQLite backup read-only before replacing live catalog.
      let probe = null;
      try {
        probe = await Sqlite.openConnection({ path: sourcePath, readOnly: true });
        const check = await probe.execute("PRAGMA integrity_check");
        const integrity = check?.[0]?.getResultByName("integrity_check");
        if (integrity !== "ok") {
          throw new Error(`Backup SQLite integrity_check failed: ${integrity ?? "unknown"}`);
        }
        const tables = await probe.execute(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='brands'",
        );
        if (!tables?.length) {
          throw new Error("Backup SQLite database is missing required 'brands' table");
        }
      } finally {
        if (probe) {
          try {
            await probe.close();
          } catch {}
        }
      }

      const dbPath = this.databasePath;
      if (this._db) {
        await this._db.close();
        this._db = null;
      }
      for (const suffix of ["-wal", "-shm"]) {
        try {
          await IOUtils.remove(dbPath + suffix, { ignoreAbsent: true });
        } catch {}
      }
      await IOUtils.copy(sourcePath, dbPath);
      this._privacyByBrand.clear();
      this._retiredContextIds = new Set();
      this._db = await Sqlite.openConnection({ path: dbPath, sharedMemoryCache: false });
      await this._db.execute("PRAGMA journal_mode=WAL");
      await this._db.execute("PRAGMA foreign_keys=ON");
      await this._db.execute("PRAGMA synchronous=FULL");
      await this._db.execute("PRAGMA wal_autocheckpoint=64");
      await this._db.execute("PRAGMA journal_size_limit=2097152");
      const retired = await this._db.execute(
        "SELECT user_context_id FROM tombstones WHERE user_context_id IS NOT NULL",
      );
      this._retiredContextIds = new Set(numericUserContextIds(
        retired.map(row => row.getResultByName("user_context_id")),
      ));
      for (const row of await this._db.execute("SELECT brand_uuid, settings_json FROM brand_privacy")) {
        const uuid = row.getResultByName("brand_uuid");
        try {
          const stored = JSON.parse(row.getResultByName("settings_json"));
          this._privacyByBrand.set(uuid, Object.freeze(normalizeBrandPrivacy(stored)));
        } catch {}
      }
      await this._refresh();
      for (const brand of this._brandCache.values()) {
        if (!this.isContextIdRetiredCached(brand.userContextId)) {
          this._ensureIdentity(brand);
        }
      }
      try {
        await this._flushIdentityService(lazy.ContextualIdentityService);
      } catch {}
      this.syncPrivacyOverrides();
      this.notifyListeners("brands");
      return true;
    });
  },

  async _putItem(brandUuid, item, key) {
    if (!item.url) {
      throw new Error("Profile item needs a URL");
    }
    const uuid = newBrandUuid();
    const type = item.type ?? "bookmark";
    const data = { ...item, brandUuid, type };
    await this._db.execute(
      `INSERT INTO brand_items(id,brand_id,item_type,item_id,payload_json,created_at,updated_at)
      VALUES(:uuid,:brandUuid,:type,:key,:json,:time,:time)
      ON CONFLICT(brand_id,item_type,item_id) DO UPDATE SET payload_json=excluded.payload_json,updated_at=excluded.updated_at`,
      {
        uuid,
        brandUuid,
        type,
        key: key ?? uuid,
        json: JSON.stringify(data),
        time: Date.now(),
      },
    );
    return { ...data, uuid: key ?? uuid };
  },
  saveItem(brandUuid, item, uuid = null) {
    return this._run(async () => {
      await this.assertBrandWritable(brandUuid);
      const saved = await this._putItem(brandUuid, item, uuid ?? item.uuid);
      this.notifyListeners("library");
      return saved;
    });
  },
  items(uuid, type) {
    return this.listItems(uuid, type);
  },
  listItems(uuid, type = null) {
    return this._run(async () => {
      const rows = await execCached(
        this._db,
        `SELECT item_id,payload_json FROM brand_items
        WHERE brand_id=:uuid AND (:type IS NULL OR item_type=:type) ORDER BY created_at,id`,
        { uuid, type },
      );
      return rows.map((r) => ({
        ...JSON.parse(r.getResultByName("payload_json")),
        uuid: r.getResultByName("item_id"),
      }));
    });
  },

  writeRetirementTombstone(brand, { reason = "operator-request" } = {}) {
    return this._run(async () => {
      const uuid = brand.uuid;
      // A queued edit may have changed the route since the caller read it.
      brand = this.getCachedBrand(uuid) ?? brand;
      this._protectForRecovery("retired", brand.userContextId);
      await this._db.executeTransaction(async () => {
        await this._db.execute(
          `INSERT OR IGNORE INTO tombstones
          (entity_type,entity_id,user_context_id,deleted_at,reason) VALUES('brand',:uuid,:id,:time,:reason)`,
          { uuid, id: brand.userContextId, time: Date.now(), reason },
        );
        await this._db.execute(
          "INSERT OR IGNORE INTO retirement_jobs(uuid,state,snapshot) VALUES(:uuid,'pending',:snapshot)",
          { uuid, snapshot: JSON.stringify(brand) },
        );
        await this._db.execute(
          "UPDATE brands SET state='deleting' WHERE id=:uuid",
          { uuid },
        );
      });
      this._retiredContextIds.add(brand.userContextId);
      Services.obs.notifyObservers(null, DARK_RULES_CHANGED, String(brand.userContextId));
      await this._refresh();
      this.notifyListeners("brands");
    });
  },
  listRetirementTombstones(states = null) {
    return this._run(async () => {
      const rows = await this._db.execute(
        "SELECT * FROM retirement_jobs ORDER BY rowid",
      );
      return rows
        .filter((r) => {
          const state = r.getResultByName("state");
          return !states || states.includes(state) ||
            (state === "pending" && states.includes("deleting"));
        })
        .map((r) => ({
          ...JSON.parse(r.getResultByName("snapshot")),
          // Keep the public tombstone state stable for unclaimed jobs.
          state: r.getResultByName("state") === "pending"
            ? "deleting"
            : r.getResultByName("state"),
          failedFlags: r.getResultByName("failed_flags"),
          attempts: r.getResultByName("attempts"),
          lastError: r.getResultByName("last_error"),
        }));
    });
  },
  async getRetirementTombstone(uuid) {
    return (
      (await this.listRetirementTombstones()).find(
        (job) => job.uuid === uuid,
      ) ?? null
    );
  },
  claimRetirementTombstone(uuid, { incrementAttempts = false } = {}) {
    return this._run(async () => {
      const [row] = await this._db.execute(
        `UPDATE retirement_jobs SET state='deleting', last_error=NULL, failed_flags=0,
         attempts=attempts+:attempt WHERE uuid=:uuid AND state IN ('pending','failed')
         RETURNING snapshot`,
        { uuid, attempt: Number(incrementAttempts) },
      );
      return row ? JSON.parse(row.getResultByName("snapshot")) : null;
    });
  },
  markRetirementTombstoneState(
    uuid,
    state,
    { lastError = null, failedFlags = 0, incrementAttempts = false } = {},
  ) {
    return this._run(() =>
      this._db.execute(
        `UPDATE retirement_jobs SET state=:state,last_error=:lastError,
      failed_flags=:failedFlags,attempts=attempts+:attempt WHERE uuid=:uuid AND state!='deleted'`,
        {
          uuid,
          state,
          lastError,
          failedFlags,
          attempt: Number(incrementAttempts),
        },
      ),
    );
  },
  finalizeBrandRemoval(uuid) {
    return this._run(async () => {
      const [job] = await this._db.execute(
        "SELECT snapshot FROM retirement_jobs WHERE uuid=:uuid AND state='deleting'",
        { uuid },
      );
      const brand = this.getCachedBrand(uuid);
      const snapshot = job ? JSON.parse(job.getResultByName("snapshot")) : null;
      const blob = routeBlobName(snapshot?.route) ?? routeBlobName(brand?.route);
      if (blob && !this.getCachedBrands().some(other =>
        other.uuid !== uuid && !this.isDeletionPendingCached(other.uuid) &&
        routeBlobName(other.route) === blob
      )) {
        // Route imports run on the same queue. A failed unlink leaves the
        // route and snapshot available to retry, even after a partial cleanup.
        await IOUtils.remove(PathUtils.join(PathUtils.profileDir, ROUTE_DIRECTORY, blob), {
          ignoreAbsent: true,
        });
      }
      await this._db.executeTransaction(async () => {
        await this._db.execute("DELETE FROM brands WHERE id=:uuid", { uuid });
        await this._db.execute("DELETE FROM meta WHERE key='policyRevision:' || :uuid", { uuid });
        await this._db.execute(
          "DELETE FROM routes WHERE id=:uuid AND NOT EXISTS (SELECT 1 FROM brands WHERE route_id=:uuid)",
          { uuid },
        );
        await this._db.execute(
          `UPDATE retirement_jobs SET state='deleted',last_error=NULL,failed_flags=0,
          snapshot=json_object('uuid',uuid,'userContextId',json_extract(snapshot,'$.userContextId')) WHERE uuid=:uuid`,
          { uuid },
        );
      });
      this._privacyByBrand.delete(uuid);
      this._darkSiteWipeEpochs.delete(uuid);
      const userContextId = brand?.userContextId ?? snapshot?.userContextId;
      if (userContextId) {
        Services.obs.notifyObservers(null, DARK_RULES_CHANGED, String(userContextId));
      }
      await this._refresh();
      this.notifyListeners("brands");
    });
  },
  async deleteBrand(uuid) {
    await this.init();
    return lazy.BrandDeletionService.deleteBrand(uuid);
  },

  getMeta(key) {
    return this._run(async () => {
      const [row] = await execCached(this._db, "SELECT value FROM meta WHERE key=:key", { key });
      return row?.getResultByName("value") ?? null;
    });
  },
  setMeta(key, value) {
    return this._run(() => this._db.execute(
      "INSERT OR REPLACE INTO meta (key,value) VALUES (:key,:value)", { key, value },
    ));
  },
  getBrandBookmarkRoot(uuid) {
    return this._run(async () => {
      const [row] = await execCached(
        this._db,
        "SELECT folder_guid FROM brand_bookmark_roots WHERE brand_id=:uuid", { uuid },
      );
      return row?.getResultByName("folder_guid") ?? null;
    });
  },
  getAllBrandBookmarkRoots() {
    return this._run(async () => {
      const rows = await execCached(
        this._db,
        "SELECT brand_id, folder_guid FROM brand_bookmark_roots",
      );
      const map = new Map();
      for (const row of rows) {
        const guid = row.getResultByName("folder_guid");
        if (guid) {
          map.set(row.getResultByName("brand_id"), guid);
        }
      }
      return map;
    });
  },
  setBrandBookmarkRoot(uuid, guid) {
    return this._run(async () => {
      await this.assertBrandWritable(uuid);
      await this._db.execute(
        `INSERT INTO brand_bookmark_roots (brand_id,folder_guid,updated_at)
         VALUES (:uuid,:guid,:time) ON CONFLICT(brand_id) DO UPDATE SET
         folder_guid=excluded.folder_guid, updated_at=excluded.updated_at`,
        { uuid, guid, time: Date.now() },
      );
    });
  },

  async getBrandLibrary(uuid) {
    await this.init();
    let brand = await this.getBrand(uuid);
    if (!brand) {
      throw new Error(`Unknown profile: ${uuid}`);
    }
    let [items, history, downloads, bookmarks] = await Promise.all([
      this.listItems(uuid),
      lazy.BrandActivityStore.searchHistory(uuid, "", 100),
      lazy.BrandActivityStore.listDownloads(uuid),
      lazy.BrandBookmarks.listBookmarksForBrand(uuid).catch(() => []),
    ]);
    const byURL = new Map();
    for (const item of [...items, ...bookmarks]) {
      if (item.type === "bookmark" && !byURL.has(item.url)) {
        byURL.set(item.url, item);
      }
    }
    return {
      pinnedApps: items.filter(
        (item) => item.type == "pin" || item.type == "pinnedApp",
      ),
      bookmarks: Array.from(byURL.values()),
      history,
      downloads,
      downloadDir: brand.downloadDir,
    };
  },

  async clearBrandHistory(uuid) {
    await this.init();
    await lazy.BrandActivityStore.clearBrandHistory(uuid);
  },

  registerStatusProvider(provider) {
    this._statusProviders.add(provider);
    return () => this._statusProviders.delete(provider);
  },

  getBrandStatus(uuid) {
    let status = {
      audio: false,
      capture: false,
      upload: false,
      vpn: null,
      agent: "idle",
      agentReason: "",
      agentTabCount: 0,
    };
    for (let provider of this._statusProviders) {
      try {
        let partial =
          typeof provider == "function"
            ? provider(uuid)
            : provider.getStatus(uuid);
        if (!partial) {
          continue;
        }
        status.audio ||= !!partial.audio;
        status.capture ||= !!partial.capture;
        status.upload ||= !!partial.upload;
        if (status.vpn == null && partial.vpn !== undefined) {
          status.vpn = partial.vpn;
        }
        if (partial.agent !== undefined) {
          status.agent = partial.agent;
        }
        if (partial.agentReason !== undefined) {
          status.agentReason = partial.agentReason;
        }
        if (partial.agentTabCount !== undefined) {
          status.agentTabCount = partial.agentTabCount;
        }
      } catch (ex) {
        console.error("BrandCatalog: brand status provider failed", ex);
      }
    }
    return status;
  },

  subscribe(listener) {
    this._listeners.add(listener);
    return () => this._listeners.delete(listener);
  },

  notifyListeners(topic) {
    for (let listener of Array.from(this._listeners)) {
      try {
        listener(topic);
      } catch (ex) {
        console.error(`BrandCatalog: listener failed for ${topic}`, ex);
      }
    }
  },

  async shutdown() {
    await this._queue;
    const db = this._db;
    this._db = null;
    this._initPromise = null;
    this._brandCache.clear();
    this._brandByContextId.clear();
    this._hasPersistingSessionCookies = false;
    this._privacyByBrand.clear();
    this._darkSiteWipeEpochs.clear();
    this._retiredContextIds.clear();
    this._recovery = null;
    try {
      await db?.execute("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch (error) {
      console.warn("BrandCatalog: shutdown checkpoint failed", error);
    } finally {
      await db?.close();
    }
  },
};

export const BrandBackendAdapter = {
  onBrandSwitched(window, brandUuid) {
    return lazy.BrandBookmarks.onBrandSwitched(window, brandUuid);
  },

  toggleTabAgentShare(tab) {
    return lazy.BrandAgentManager.toggleTabAgentShare(tab);
  },

  getTabAgentState(tab) {
    return lazy.BrandAgentManager.getTabAgentState(tab);
  },

  getTabAgentHolder(tab) {
    return lazy.BrandAgentManager.getTabAgentHolder?.(tab) ?? null;
  },

  listBrands() {
    // Keep the rail attachable while storage is unavailable. Mutations still
    // require a successfully opened catalog.
    return BrandCatalog.listBrands().catch(() => []);
  },

  saveBrand(draft, uuid, options) {
    return BrandCatalog.saveBrand(draft, uuid, options);
  },

  wipeBrandDataAndChangeRoute(uuid, nextRoute, options) {
    return BrandCatalog.wipeBrandDataAndChangeRoute(uuid, nextRoute, options);
  },

  getBlockDetails(userContextId) {
    return lazy.BrandTunnelManager.getBlockDetails(userContextId);
  },

  reconnectTunnel(uuid) {
    return lazy.BrandTunnelManager.reconnect(uuid);
  },

  moveBrand(uuid, options) {
    return BrandCatalog.moveBrand(uuid, options);
  },

  archiveBrand(uuid) {
    return BrandCatalog.archiveBrand(uuid);
  },

  deleteBrand(uuid) {
    return BrandCatalog.deleteBrand(uuid);
  },

  getBrandLibrary(uuid) {
    return BrandCatalog.getBrandLibrary(uuid);
  },

  clearBrandHistory(uuid) {
    return BrandCatalog.clearBrandHistory(uuid);
  },

  saveAvatar(source) {
    return BrandCatalog.saveAvatar(source);
  },

  getBrandStatus(uuid) {
    return BrandCatalog.getBrandStatus(uuid);
  },

  subscribe(listener) {
    return BrandCatalog.subscribe(listener);
  },

  avatarURL(path) {
    return BrandCatalog.avatarURL(path);
  },

  getBrandPrivacy(uuid) {
    return BrandCatalog.getBrandPrivacy(uuid);
  },

  setBrandPrivacy(uuid, partialSettings) {
    return BrandCatalog.setBrandPrivacy(uuid, partialSettings);
  },

  getBrandAgentPolicy(uuid) {
    return BrandCatalog.getBrandAgentPolicy(uuid);
  },

  setBrandAgentPolicy(uuid, policy) {
    return BrandCatalog.setBrandAgentPolicy(uuid, policy);
  },

  getAgentBrandSnapshot(uuid) {
    return lazy.BrandAgentManager.getAgentBrandSnapshot(uuid);
  },

  captureAgentWatchFrame(uuid, tabId = null) {
    return lazy.BrandAgentManager.captureAgentWatchFrame(uuid, tabId);
  },

  pauseBrandAgent(uuid) {
    return lazy.BrandAgentManager.pauseBrandAgent(uuid);
  },

  resumeBrandAgent(uuid) {
    return lazy.BrandAgentManager.resumeBrandAgent(uuid);
  },

  getAgentTabElement(tabId) {
    return lazy.BrandAgentManager.getTabElement?.(tabId) ?? null;
  },

  takeOverBrandAgent(uuid, tabId = null, window = null, options = undefined) {
    return lazy.BrandAgentManager.takeOverBrandAgent(uuid, tabId, window, options);
  },

  returnBrandAgentHandoff(uuidOrHandoffId, tabId = null, outcome = "returned") {
    return lazy.BrandAgentManager.returnBrandAgentHandoff(uuidOrHandoffId, tabId, outcome);
  },

  stopSessionById(sessionId, reason = "operator-stop") {
    return lazy.BrandAgentManager.stopSessionById(sessionId, reason);
  },

  getLiveOverview() {
    return lazy.BrandAgentManager.getLiveOverview();
  },

  stopBrandAgent(uuid) {
    return lazy.BrandAgentManager.stopBrandAgent(uuid);
  },
};
