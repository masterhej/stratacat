import { normalizeRefererOrigin } from "./BrandEndpointPolicy.mjs";

export const MIN_USER_CONTEXT_ID = 6;
export const MAX_USER_CONTEXT_ID = 0x7ffffffe;
export const RESERVED_USER_CONTEXT_IDS = Object.freeze([0, 1, 2, 3, 4, 5]);

// The array index is the wire value consumed by BrandOverridesReader.
export const REFERER_MODES = Object.freeze([
  "inherit", "default", "strict-trim", "same-origin", "strip", "spoof-target-origin", "custom-origin",
]);

export const DEFAULT_BRAND_PRIVACY = Object.freeze({
  resistFingerprinting: false,
  letterboxing: false,
  spoofTimezoneUtc: true,
  allowDynamicTheme: true,
  strictFirstPartyIsolation: false,
  mockBeaconApi: false,
  geoEnabled: false,
  geoUseNetwork: false,
  screenWakeLock: false,
  videoWakeLock: true,
  vpnEnforced: false,
  blockWebRtc: false,
  blockPrivateNetwork: false,
  geoSpoofEnabled: false,
  geoSpoofLatitude: null,
  geoSpoofLongitude: null,
  geoSpoofAccuracy: 100,
  letterboxingMode: "auto",
  refererMode: "inherit",
  refererCustomOrigin: "",
});

export const BRAND_PRIVACY_DEFAULTS = DEFAULT_BRAND_PRIVACY;

const DECIMAL = String.raw`(?:\d+(?:\.\d*)?|\.\d+)`;
const GEO_NUMBER = String.raw`[+-]?${DECIMAL}(?:e[+-]?\d+)?`;
const GEO_NUMERIC_VALUE = new RegExp(`^${GEO_NUMBER}$`, "i");

function finiteGeoNumber(value) {
  if (typeof value === "string" && GEO_NUMERIC_VALUE.test(value.trim())) {
    value = Number(value);
  }
  return Number.isFinite(value) ? value : null;
}

function normalizeGeoCoordinate(value, limit) {
  const number = finiteGeoNumber(value);
  if (number === null || Math.abs(number) > limit) {
    return null;
  }
  return number === 0 ? 0 : number;
}

export function normalizeBrandPrivacy(input) {
  const source = input && typeof input === "object" ? input : {};
  const settings = {};
  for (const [key, fallback] of Object.entries(DEFAULT_BRAND_PRIVACY)) {
    if (typeof fallback === "boolean") {
      settings[key] = Boolean(source[key] === undefined ? fallback : source[key]);
    }
  }
  settings.geoSpoofLatitude = normalizeGeoCoordinate(source.geoSpoofLatitude, 90);
  settings.geoSpoofLongitude = normalizeGeoCoordinate(source.geoSpoofLongitude, 180);
  const accuracy = finiteGeoNumber(source.geoSpoofAccuracy);
  settings.geoSpoofAccuracy = accuracy > 0
    ? Math.min(100000, Math.max(1, accuracy))
    : DEFAULT_BRAND_PRIVACY.geoSpoofAccuracy;
  settings.letterboxingMode = source.letterboxingMode;
  if (!["auto", "on", "off"].includes(settings.letterboxingMode)) {
    settings.letterboxingMode = source.letterboxing === false ? "off" :
      source.letterboxing === true ? "on" : "auto";
  }
  settings.letterboxing = Boolean(settings.resistFingerprinting && settings.letterboxingMode !== "off");
  settings.refererMode = REFERER_MODES.includes(source.refererMode) ? source.refererMode : "inherit";
  settings.refererCustomOrigin = "";
  if (settings.refererMode === "custom-origin" && source.refererCustomOrigin) {
    try {
      settings.refererCustomOrigin = normalizeRefererOrigin(source.refererCustomOrigin);
    } catch {
      // An invalid stored custom origin suppresses the header in Gecko.
    }
  }
  return settings;
}

export function hasValidGeoSpoof(settings) {
  return Boolean(settings && settings.geoSpoofEnabled === true &&
    typeof settings.geoSpoofLatitude === "number" &&
    Number.isFinite(settings.geoSpoofLatitude) &&
    settings.geoSpoofLatitude >= -90 && settings.geoSpoofLatitude <= 90 &&
    typeof settings.geoSpoofLongitude === "number" &&
    Number.isFinite(settings.geoSpoofLongitude) &&
    settings.geoSpoofLongitude >= -180 && settings.geoSpoofLongitude <= 180);
}

const GEO_SEPARATOR = String.raw`(?:\s*[,;]\s*|\s+)`;
const GEO_DECIMAL_PAIR = new RegExp(`^(${GEO_NUMBER})${GEO_SEPARATOR}(${GEO_NUMBER})$`, "i");
const GEO_LABELED_VALUE = String.raw`(lat|latitude|lon|lng|long|longitude)\s*[:=]\s*(${GEO_NUMBER})`;
const GEO_LABELED_PAIR = new RegExp(`^${GEO_LABELED_VALUE}${GEO_SEPARATOR}${GEO_LABELED_VALUE}$`, "i");
const GEO_ANGLE = String.raw`(${GEO_NUMBER})(?:\s*[°ºd](?:\s*(${DECIMAL})\s*['‘’′m](?:\s*(${DECIMAL})\s*["“”″s])?)?)?`;
const GEO_ANGLE_PARTS = new RegExp(`^${GEO_ANGLE}$`, "i");
const GEO_CARDINAL_VALUE = String.raw`(?:[NSEW]\s*${GEO_ANGLE}|${GEO_ANGLE}\s*[NSEW])`;
const GEO_CARDINAL_PAIR = new RegExp(
  String.raw`^(?<first>${GEO_CARDINAL_VALUE})\s*[,;]?\s*(?<second>${GEO_CARDINAL_VALUE})$`, "i",
);

function geoCoordinatePair(lat, lon) {
  const latitude = normalizeGeoCoordinate(lat, 90);
  const longitude = normalizeGeoCoordinate(lon, 180);
  return latitude === null || longitude === null ? null : { latitude, longitude };
}

function parseCardinalAngle(value) {
  const prefix = /^[NSEW]/i.test(value);
  const hemisphere = (prefix ? value[0] : value.at(-1)).toUpperCase();
  const angle = (prefix ? value.slice(1) : value.slice(0, -1)).trim();
  const [, degrees, minutes, seconds] = GEO_ANGLE_PARTS.exec(angle);
  const isLatitude = hemisphere === "N" || hemisphere === "S";
  const negative = hemisphere === "S" || hemisphere === "W";
  const magnitude = Math.abs(Number(degrees));
  const m = Number(minutes ?? 0);
  const s = Number(seconds ?? 0);
  const limit = isLatitude ? 90 : 180;
  if ((!negative && degrees.startsWith("-")) ||
      (minutes !== undefined && !Number.isInteger(magnitude)) ||
      (seconds !== undefined && !Number.isInteger(m)) ||
      m >= 60 || s >= 60 || magnitude > limit ||
      (magnitude === limit && (m > 0 || s > 0))) {
    return null;
  }
  const coordinate = magnitude + (m + s / 60) / 60;
  return { isLatitude, coordinate: negative ? -coordinate : coordinate };
}

const GEO_URI = new RegExp(
  String.raw`^geo:(${GEO_NUMBER}),(${GEO_NUMBER})(?:,${GEO_NUMBER})?(?:;[^?\s]+)?(?:\?\S*)?$`, "i",
);
const MAP_HOST = /^(?:(?:(?:www|maps)\.)?google\.(?:com|[a-z]{2}|(?:co|com)\.[a-z]{2})|(?:www\.)?openstreetmap\.org|(?:www\.)?bing\.com|maps\.apple\.com)$/i;
const MAP_PIN = new RegExp(`!3d(${GEO_NUMBER})!4d(${GEO_NUMBER})(?=[!/]|$)`, "i");
const MAP_VIEWPORT = new RegExp(
  String.raw`/@(${GEO_NUMBER}),(${GEO_NUMBER})(?:,${DECIMAL}[zm])?(?=/|$)`, "i",
);
const MAP_OSM_HASH = new RegExp(String.raw`^#map=${DECIMAL}/(${GEO_NUMBER})/(${GEO_NUMBER})(?:&|$)`, "i");
const MAP_BING_CENTER = new RegExp(`^(${GEO_NUMBER})~(${GEO_NUMBER})$`, "i");

function parseMapCoordinates(value) {
  let address = value;
  // Coordinate-bearing URL components can also be pasted on their own.
  if (/^(?:q|ll|query|cp|mlat|mlon)=/.test(value)) {
    address = `?${value}`;
  } else if (!/^(?:(?:https?:)?\/\/|[?#]|\/@|\/?!3d)/i.test(value)) {
    address = `https://${value}`;
  }
  try {
    const url = new URL(address, "https://maps.google.com");
    if (!MAP_HOST.test(url.hostname)) {
      return null;
    }

    const { pathname, searchParams, hash } = url;
    const path = decodeURIComponent(pathname);
    const pin = MAP_PIN.exec(path) ?? MAP_PIN.exec(searchParams.get("data") ?? "");
    if (pin) {
      return geoCoordinatePair(pin[1], pin[2]);
    }
    if (searchParams.has("mlat") && searchParams.has("mlon")) {
      return geoCoordinatePair(searchParams.get("mlat"), searchParams.get("mlon"));
    }
    for (const key of ["query", "q", "ll", "cp"]) {
      const target = searchParams.get(key)?.trim();
      const pair = (key === "cp" ? MAP_BING_CENTER : GEO_DECIMAL_PAIR).exec(target ?? "");
      if (pair) {
        return geoCoordinatePair(pair[1], pair[2]);
      }
    }
    const center = MAP_OSM_HASH.exec(decodeURIComponent(hash)) ?? MAP_VIEWPORT.exec(path);
    return center ? geoCoordinatePair(center[1], center[2]) : null;
  } catch {
    return null;
  }
}

export function parseGeoCoordinates(raw) {
  if (typeof raw !== "string") {
    return null;
  }
  let value = raw.trim().replaceAll("−", "-");
  if ((value.startsWith("(") && value.endsWith(")")) ||
      (value.startsWith("[") && value.endsWith("]"))) {
    value = value.slice(1, -1).trim();
  }

  const pair = GEO_DECIMAL_PAIR.exec(value) ?? GEO_URI.exec(value);
  if (pair) {
    return geoCoordinatePair(pair[1], pair[2]);
  }

  const labeled = GEO_LABELED_PAIR.exec(value);
  if (labeled) {
    const firstIsLat = /^lat/i.test(labeled[1]);
    const secondIsLat = /^lat/i.test(labeled[3]);
    return firstIsLat !== secondIsLat
      ? geoCoordinatePair(firstIsLat ? labeled[2] : labeled[4], firstIsLat ? labeled[4] : labeled[2])
      : null;
  }

  const cardinal = GEO_CARDINAL_PAIR.exec(value);
  if (cardinal) {
    const first = parseCardinalAngle(cardinal.groups.first);
    const second = parseCardinalAngle(cardinal.groups.second);
    if (!first || !second || first.isLatitude === second.isLatitude) {
      return null;
    }
    return first.isLatitude
      ? geoCoordinatePair(first.coordinate, second.coordinate)
      : geoCoordinatePair(second.coordinate, first.coordinate);
  }

  return parseMapCoordinates(value);
}

// Consent is checked when the catalog commits the route. Never honor a
// caller-supplied vpnEnforced override independently of that decision.
export function computeEffectiveBrandPrivacy(privacy, route, provenance) {
  const settings = normalizeBrandPrivacy(privacy);
  if (route?.type && route.type !== "direct") {
    return {
      ...settings,
      vpnEnforced: !(route.failClosed === false && provenance?.unprotectedMode === "kill_switch_disabled"),
      blockWebRtc: true,
      blockPrivateNetwork: true,
      // Spoofed coordinates remain available with the real providers disabled.
      geoEnabled: false,
      geoUseNetwork: false,
    };
  }
  return { ...settings, vpnEnforced: false };
}

// Sorting before insertion keeps even non-array-index uint32 keys in numeric
// order. Normalizing each value also fixes its field order independently of
// SQLite row order.
export function serializeBrandPrivacyOverrides(entries) {
  const normalized = new Map();
  for (const entry of entries) {
    const { userContextId, settings } = entry ?? {};
    if (typeof userContextId !== "number" && typeof userContextId !== "string") {
      continue;
    }
    const id = Number(userContextId);
    if (Number.isInteger(id) && id > 0 && id <= 0xffffffff) {
      const wire = normalizeBrandPrivacy(settings);
      delete wire.letterboxingMode;
      wire.refererMode = REFERER_MODES.indexOf(wire.refererMode);
      normalized.set(id, wire);
    }
  }
  const overrides = {};
  for (const id of [...normalized.keys()].sort((a, b) => a - b)) {
    overrides[String(id)] = normalized.get(id);
  }
  return JSON.stringify(overrides);
}

export const CATALOG_DDL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS "groups" (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS routes (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL CHECK (type IN ('direct', 'socks5', 'http', 'wireguard', 'openvpn')),
  label TEXT NOT NULL DEFAULT '',
  config_json TEXT NOT NULL DEFAULT '{}',
  mandatory INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS brands (
  id TEXT PRIMARY KEY,
  user_context_id INTEGER NOT NULL UNIQUE CHECK (user_context_id >= 6 AND user_context_id < 2147483647),
  group_id TEXT REFERENCES "groups"(id) ON DELETE SET NULL,
  route_id TEXT REFERENCES routes(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL CHECK (state IN ('creating', 'active', 'inactive', 'archived', 'deleting', 'deleted', 'error')),
  base_path TEXT,
  upload_root TEXT,
  download_root TEXT,
  last_dir TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_active_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS brand_vpn_provenance (
  brand_id TEXT PRIMARY KEY REFERENCES brands(id) ON DELETE CASCADE,
  vpn_bound_since INTEGER NOT NULL,
  first_route_type TEXT NOT NULL,
  last_vpn_route_type TEXT NOT NULL,
  policy_revision INTEGER NOT NULL DEFAULT 1,
  unprotected_mode TEXT NOT NULL DEFAULT 'none'
    CHECK (unprotected_mode IN ('none', 'direct_kept_data', 'kill_switch_disabled')),
  unprotected_ack_at INTEGER,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS brand_privacy (
  brand_uuid TEXT PRIMARY KEY REFERENCES brands(id) ON DELETE CASCADE,
  settings_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS brand_dark_defaults (
  brand_id TEXT PRIMARY KEY REFERENCES brands(id) ON DELETE CASCADE,
  config_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS brand_dark_sites (
  brand_id TEXT NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  site_key TEXT NOT NULL,
  mode TEXT NOT NULL,
  config_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (brand_id, site_key)
);

CREATE INDEX IF NOT EXISTS brand_dark_sites_brand_idx
  ON brand_dark_sites (brand_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS brand_bookmark_roots (
  brand_id TEXT PRIMARY KEY REFERENCES brands(id) ON DELETE CASCADE,
  folder_guid TEXT NOT NULL UNIQUE,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS brand_items (
  id TEXT PRIMARY KEY,
  brand_id TEXT NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  item_type TEXT NOT NULL,
  item_id TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (brand_id, item_type, item_id)
);

CREATE TABLE IF NOT EXISTS brand_agent_policy (
  brand_id TEXT PRIMARY KEY REFERENCES brands(id) ON DELETE CASCADE,
  agent_allowed INTEGER NOT NULL DEFAULT 0,
  allowed_origins_json TEXT NOT NULL DEFAULT '[]',
  policy_json TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS windows (
  id TEXT PRIMARY KEY,
  active_brand_id TEXT REFERENCES brands(id) ON DELETE SET NULL,
  selected_tab_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS window_brand (
  window_id TEXT NOT NULL REFERENCES windows(id) ON DELETE CASCADE,
  brand_id TEXT NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  last_active_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (window_id, brand_id)
);

CREATE TABLE IF NOT EXISTS tabs (
  id TEXT PRIMARY KEY,
  window_id TEXT NOT NULL REFERENCES windows(id) ON DELETE CASCADE,
  brand_id TEXT REFERENCES brands(id) ON DELETE SET NULL,
  user_context_id INTEGER,
  url TEXT,
  title TEXT,
  selected INTEGER NOT NULL DEFAULT 0,
  pinned INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'active',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_active_at INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS tabs_brand_last_active_idx ON tabs (brand_id, last_active_at);
CREATE INDEX IF NOT EXISTS tabs_window_idx ON tabs (window_id);

CREATE TABLE IF NOT EXISTS tombstones (
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  user_context_id INTEGER,
  deleted_at INTEGER NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (entity_type, entity_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS tombstones_user_context_id_idx
  ON tombstones (user_context_id)
  WHERE user_context_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS operations (
  seq INTEGER PRIMARY KEY,
  operation_id TEXT NOT NULL UNIQUE,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  op TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  applied_at INTEGER,
  checksum TEXT
);
`;

const VISITS_DDL = `
CREATE TABLE IF NOT EXISTS visits (
  id INTEGER PRIMARY KEY,
  brand_id TEXT NOT NULL,
  user_context_id INTEGER NOT NULL,
  url_hash TEXT NOT NULL,
  sanitized_url TEXT NOT NULL,
  title TEXT,
  transition_type TEXT,
  restorable INTEGER NOT NULL DEFAULT 1,
  visited_at INTEGER NOT NULL
);
`;

export const ACTIVITY_MIGRATION_0_TO_1 = `
ALTER TABLE visits RENAME TO visits_v0;
${VISITS_DDL}
INSERT INTO visits (id, brand_id, user_context_id, url_hash, sanitized_url,
                    title, transition_type, restorable, visited_at)
  SELECT rowid, brand_id, user_context_id, url_hash, sanitized_url,
         title, transition_type, restorable, visited_at
  FROM visits_v0;
DROP TABLE visits_v0;
`;

export const ACTIVITY_DDL = `
${VISITS_DDL}
CREATE INDEX IF NOT EXISTS visits_brand_time_idx ON visits (brand_id, visited_at);
CREATE INDEX IF NOT EXISTS visits_url_hash_idx ON visits (url_hash);

CREATE TABLE IF NOT EXISTS downloads (
  id TEXT PRIMARY KEY,
  brand_id TEXT NOT NULL,
  user_context_id INTEGER NOT NULL,
  url_hash TEXT NOT NULL,
  sanitized_url TEXT NOT NULL,
  target_path TEXT NOT NULL,
  state TEXT NOT NULL,
  bytes_received INTEGER NOT NULL DEFAULT 0,
  total_bytes INTEGER NOT NULL DEFAULT -1,
  started_at INTEGER NOT NULL,
  ended_at INTEGER
);

CREATE INDEX IF NOT EXISTS downloads_brand_time_idx ON downloads (brand_id, started_at);
CREATE INDEX IF NOT EXISTS downloads_state_idx ON downloads (state);
`;

export const BRAND_STATES = Object.freeze({
  CREATING: "creating",
  ACTIVE: "active",
  INACTIVE: "inactive",
  ARCHIVED: "archived",
  DELETING: "deleting",
  DELETED: "deleted",
  ERROR: "error",
});

export const BRAND_TRANSITIONS = Object.freeze({
  creating: Object.freeze(["active", "deleting", "error"]),
  active: Object.freeze(["inactive", "archived", "deleting", "error"]),
  inactive: Object.freeze(["active", "archived", "deleting", "error"]),
  archived: Object.freeze(["inactive", "deleting"]),
  deleting: Object.freeze(["deleted", "error"]),
  deleted: Object.freeze([]),
  error: Object.freeze(["active", "inactive", "deleting"]),
});

export function validateBrandTransition(fromState, toState, options = {}) {
  if (typeof fromState !== "string" || typeof toState !== "string") {
    return false;
  }
  const from = fromState.trim().toLowerCase();
  const to = toState.trim().toLowerCase();
  if (!Object.hasOwn(BRAND_TRANSITIONS, from) || !Object.hasOwn(BRAND_TRANSITIONS, to)) {
    return false;
  }
  if (from === to) {
    return options.allowNoop === true;
  }
  return BRAND_TRANSITIONS[from].includes(to);
}

export function assertBrandTransition(fromState, toState, options = {}) {
  if (!validateBrandTransition(fromState, toState, options)) {
    throw new RangeError(`Invalid brand state transition: ${String(fromState)} -> ${String(toState)}`);
  }
  return true;
}

function integerFromValue(value) {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) ? value : null;
  }
  if (typeof value === "bigint") {
    return value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)
      ? Number(value)
      : null;
  }
  if (typeof value === "string" && /^[+-]?\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

function idValueFromEntry(entry) {
  if (entry && typeof entry === "object") {
    return integerFromValue(
      entry.userContextId ??
        entry.user_context_id ??
        entry.contextualIdentityUserContextId ??
        entry.id,
    );
  }
  return integerFromValue(entry);
}

function appendIds(target, input) {
  if (input == null) {
    return;
  }
  if (input instanceof Set || input instanceof Map) {
    for (const value of input instanceof Map ? input.keys() : input.values()) {
      const parsed = idValueFromEntry(value);
      if (parsed !== null) {
        target.add(parsed);
      }
    }
    return;
  }
  if (typeof input !== "string" && (Array.isArray(input) || typeof input[Symbol.iterator] === "function")) {
    for (const value of input) {
      const parsed = idValueFromEntry(value);
      if (parsed !== null) {
        target.add(parsed);
      }
    }
    return;
  }
  const parsed = idValueFromEntry(input);
  if (parsed !== null) {
    target.add(parsed);
  }
}

function normalizeAllocateArguments(activeOrOptions, tombstonedIds, options) {
  if (
    activeOrOptions &&
    typeof activeOrOptions === "object" &&
    !Array.isArray(activeOrOptions) &&
    !(activeOrOptions instanceof Set) &&
    !(activeOrOptions instanceof Map) &&
    (
      Object.hasOwn(activeOrOptions, "activeIds") ||
      Object.hasOwn(activeOrOptions, "activeUserContextIds") ||
      Object.hasOwn(activeOrOptions, "tombstonedIds") ||
      Object.hasOwn(activeOrOptions, "tombstonedUserContextIds") ||
      Object.hasOwn(activeOrOptions, "reservedIds") ||
      Object.hasOwn(activeOrOptions, "startAt") ||
      Object.hasOwn(activeOrOptions, "maxId")
    )
  ) {
    return {
      activeIds: activeOrOptions.activeIds ?? activeOrOptions.activeUserContextIds ?? [],
      tombstonedIds:
        activeOrOptions.tombstonedIds ?? activeOrOptions.tombstonedUserContextIds ?? [],
      options: activeOrOptions,
    };
  }
  return {
    activeIds: activeOrOptions ?? [],
    tombstonedIds: tombstonedIds ?? [],
    options: options ?? {},
  };
}

export function allocateNextUserContextId(activeOrOptions = [], tombstonedIds = [], options = {}) {
  const normalized = normalizeAllocateArguments(activeOrOptions, tombstonedIds, options);
  const opts = normalized.options ?? {};
  const used = new Set(RESERVED_USER_CONTEXT_IDS);
  appendIds(used, normalized.activeIds);
  appendIds(used, normalized.tombstonedIds);
  appendIds(used, opts.reservedIds ?? []);

  const requestedStart = integerFromValue(opts.startAt) ?? MIN_USER_CONTEXT_ID;
  const requestedMax = integerFromValue(opts.maxId) ?? MAX_USER_CONTEXT_ID;
  const startAt = Math.max(MIN_USER_CONTEXT_ID, requestedStart);
  const maxId = Math.min(MAX_USER_CONTEXT_ID, requestedMax);

  for (let candidate = startAt; candidate <= maxId; candidate += 1) {
    if (!used.has(candidate)) {
      return candidate;
    }
  }
  throw new RangeError("No allocatable userContextId remains below 0x7fffffff");
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function objectId(row) {
  if (!row || typeof row !== "object") {
    return null;
  }
  const value = row.id ?? row.entityId ?? row.entity_id;
  if (value == null || value === "") {
    return null;
  }
  return String(value);
}

function brandUserContextId(row) {
  if (!row || typeof row !== "object") {
    return null;
  }
  return integerFromValue(row.userContextId ?? row.user_context_id);
}

function entityTypeOf(row, fallback = "brand") {
  const explicit = row?.entityType ?? row?.entity_type;
  if (explicit != null) {
    return String(explicit).toLowerCase();
  }
  const type = row?.type;
  if (
    type != null &&
    ["brand", "brand_item", "item", "tab", "window", "group", "route", "tombstone"].includes(String(type).toLowerCase())
  ) {
    return String(type).toLowerCase();
  }
  return fallback;
}

function tombstoneIdOf(row) {
  return objectId(row);
}

function pushUnique(array, value) {
  if (!array.includes(value)) {
    array.push(value);
  }
}

function makeIssue(code, message, details = {}) {
  return { code, message, ...details };
}

function scanDuplicateIds(rows, label, duplicateIds, errors) {
  const seen = new Set();
  for (const row of rows) {
    const id = objectId(row);
    if (id === null) {
      continue;
    }
    if (seen.has(id)) {
      pushUnique(duplicateIds[label], id);
      errors.push(
        makeIssue("duplicate-id", `Duplicate ${label} id ${id}`, {
          entityType: label,
          entityId: id,
        }),
      );
    } else {
      seen.add(id);
    }
  }
}

function normalizeTombstone(row) {
  if (!row || typeof row !== "object") {
    return null;
  }
  const entityId = tombstoneIdOf(row);
  const userContextId = brandUserContextId(row);
  if (entityId === null && userContextId === null) {
    return null;
  }
  return {
    entityType: entityTypeOf(row),
    entityId,
    userContextId,
    raw: row,
  };
}

function normalizeJournalEntries(journal) {
  const entries = Array.isArray(journal)
    ? journal
    : asArray(journal?.operations ?? journal?.entries ?? journal?.operationsJournal);
  return entries
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => {
      const aSeq = integerFromValue(a.entry?.seq ?? a.entry?.sequence);
      const bSeq = integerFromValue(b.entry?.seq ?? b.entry?.sequence);
      if (aSeq !== null && bSeq !== null && aSeq !== bSeq) {
        return aSeq - bSeq;
      }
      if (aSeq !== null && bSeq === null) {
        return -1;
      }
      if (aSeq === null && bSeq !== null) {
        return 1;
      }
      return a.index - b.index;
    })
    .map(({ entry }) => entry);
}

function normalizeOperation(entry) {
  if (!entry || typeof entry !== "object") {
    return null;
  }
  const operation = String(entry.op ?? entry.operation ?? entry.action ?? "").trim().toLowerCase();
  const entityType = entityTypeOf(entry);
  const entityId = objectId(entry);
  let payload = {};
  const serializedPayload = entry.payloadJson ?? entry.payload_json;
  if (entry.payload && typeof entry.payload === "object") {
    payload = entry.payload;
  } else if (entry.brand && typeof entry.brand === "object") {
    payload = entry.brand;
  } else if (serializedPayload && typeof serializedPayload === "object") {
    payload = serializedPayload;
  } else if (typeof serializedPayload === "string" && serializedPayload.trim() !== "") {
    try {
      const parsed = JSON.parse(serializedPayload);
      payload = parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      payload = {};
    }
  }
  return { entry, operation, entityType, entityId, payload };
}

function mergeBrand(existing, payload) {
  return { ...existing, ...payload, id: objectId(payload) ?? objectId(existing) };
}

function rowFromOperation(operation) {
  const row = { ...operation.payload };
  if (operation.entityId !== null && row.id == null) {
    row.id = operation.entityId;
  }
  return row;
}

export function reconcileCatalogAndJournal(catalog = {}, journal = []) {
  const errors = [];
  const warnings = [];
  const duplicateIds = {
    brands: [],
    brandItems: [],
    windows: [],
    tabs: [],
    userContextIds: [],
  };
  const tombstoneResurrections = [];
  const rejectedOperations = [];
  const acceptedOperations = [];

  const tombstonedEntityKeys = new Set();
  const tombstonedUserContextIds = new Set();
  const noteTombstone = (row) => {
    const tombstone = normalizeTombstone(row);
    if (!tombstone) {
      return;
    }
    if (tombstone.entityId !== null) {
      tombstonedEntityKeys.add(`${tombstone.entityType}:${tombstone.entityId}`);
    }
    if (tombstone.entityType === "brand" && tombstone.userContextId !== null) {
      tombstonedUserContextIds.add(tombstone.userContextId);
    }
  };

  for (const row of asArray(catalog.tombstones)) {
    noteTombstone(row);
  }

  const isBrandTombstoned = (rowOrId, userContextId = null) => {
    const id = typeof rowOrId === "object" && rowOrId !== null ? objectId(rowOrId) : rowOrId == null ? null : String(rowOrId);
    const uci =
      typeof rowOrId === "object" && rowOrId !== null
        ? brandUserContextId(rowOrId)
        : integerFromValue(userContextId);
    return (
      (id !== null && tombstonedEntityKeys.has(`brand:${id}`)) ||
      (uci !== null && tombstonedUserContextIds.has(uci))
    );
  };

  const brandsById = new Map();
  const survivingUserContextIds = new Map();

  const claimUserContextId = (brand, source) => {
    const uci = brandUserContextId(brand);
    if (uci === null) {
      return true;
    }
    const id = objectId(brand);
    if (survivingUserContextIds.has(uci) && survivingUserContextIds.get(uci) !== id) {
      pushUnique(duplicateIds.userContextIds, String(uci));
      errors.push(
        makeIssue("duplicate-id", `Duplicate brand userContextId ${uci}`, {
          entityType: "userContextIds",
          entityId: String(uci),
          source,
        }),
      );
      return false;
    }
    survivingUserContextIds.set(uci, id);
    return true;
  };

  for (const brand of asArray(catalog.brands)) {
    const id = objectId(brand);
    if (id === null) {
      errors.push(makeIssue("missing-id", "Catalog brand is missing an id", { entityType: "brands" }));
      continue;
    }
    if (brandsById.has(id)) {
      pushUnique(duplicateIds.brands, id);
      errors.push(
        makeIssue("duplicate-id", `Duplicate brands id ${id}`, {
          entityType: "brands",
          entityId: id,
        }),
      );
      continue;
    }
    if (isBrandTombstoned(brand)) {
      tombstoneResurrections.push(id);
      errors.push(
        makeIssue("tombstone-resurrection", `Tombstoned brand ${id} is present in the catalog`, {
          entityType: "brands",
          entityId: id,
        }),
      );
      continue;
    }
    if (!claimUserContextId(brand, "catalog")) {
      continue;
    }
    brandsById.set(id, { ...brand, id });
  }

  scanDuplicateIds(asArray(catalog.brandItems ?? catalog.brand_items), "brandItems", duplicateIds, errors);
  scanDuplicateIds(asArray(catalog.windows), "windows", duplicateIds, errors);
  scanDuplicateIds(asArray(catalog.tabs), "tabs", duplicateIds, errors);

  const rejectOperation = (operation, code, message) => {
    rejectedOperations.push({ operation: operation.entry, code, reason: message });
    errors.push(
      makeIssue(code, message, {
        entityType: operation.entityType,
        entityId: operation.entityId,
      }),
    );
  };

  for (const entry of normalizeJournalEntries(journal)) {
    const operation = normalizeOperation(entry);
    if (!operation || operation.operation === "") {
      warnings.push(makeIssue("malformed-operation", "Ignoring malformed journal operation"));
      continue;
    }
    if (operation.entityType !== "brand") {
      acceptedOperations.push(entry);
      continue;
    }

    const row = rowFromOperation(operation);
    const id = operation.entityId ?? objectId(row);
    const isCreate = ["create", "insert", "add", "create_brand", "create-brand"].includes(operation.operation);
    const isUpdate = ["update", "patch", "put", "upsert"].includes(operation.operation);
    const isDelete = ["delete", "remove", "destroy", "tombstone", "delete_brand", "delete-brand"].includes(operation.operation);
    const isRestore = ["restore", "resurrect", "undelete", "restore_brand", "restore-brand"].includes(operation.operation);

    if (isDelete) {
      if (id !== null) {
        const existing = brandsById.get(id);
        const existingUci = brandUserContextId(existing);
        if (existing) {
          if (existingUci !== null && survivingUserContextIds.get(existingUci) === id) {
            survivingUserContextIds.delete(existingUci);
          }
          brandsById.delete(id);
        }
        noteTombstone({
          entityType: "brand",
          entityId: id,
          userContextId: existingUci ?? brandUserContextId(row),
        });
      }
      acceptedOperations.push(entry);
      continue;
    }

    if (!isCreate && !isUpdate && !isRestore) {
      acceptedOperations.push(entry);
      continue;
    }

    if (id === null) {
      rejectOperation(operation, "missing-id", `Brand operation ${operation.operation} is missing an id`);
      continue;
    }

    const candidate = { ...row, id };
    if (isBrandTombstoned(candidate)) {
      tombstoneResurrections.push(id);
      rejectOperation(
        operation,
        "tombstone-resurrection",
        `Rejected attempt to resurrect tombstoned brand ${id}`,
      );
      continue;
    }

    if (isCreate && brandsById.has(id)) {
      pushUnique(duplicateIds.brands, id);
      rejectOperation(operation, "duplicate-id", `Rejected create for duplicate brand id ${id}`);
      continue;
    }

    const candidateUci = brandUserContextId(candidate);
    if (
      candidateUci !== null &&
      survivingUserContextIds.has(candidateUci) &&
      survivingUserContextIds.get(candidateUci) !== id
    ) {
      pushUnique(duplicateIds.userContextIds, String(candidateUci));
      rejectOperation(
        operation,
        "duplicate-id",
        `Rejected brand ${id} because userContextId ${candidateUci} is already allocated`,
      );
      continue;
    }

    if (brandsById.has(id)) {
      const existingUci = brandUserContextId(brandsById.get(id));
      const merged = mergeBrand(brandsById.get(id), candidate);
      const mergedUci = brandUserContextId(merged);
      if (existingUci !== null && existingUci !== mergedUci) {
        survivingUserContextIds.delete(existingUci);
      }
      if (mergedUci !== null) {
        survivingUserContextIds.set(mergedUci, id);
      }
      brandsById.set(id, merged);
    } else {
      if (isUpdate && operation.operation !== "upsert") {
        warnings.push(
          makeIssue("update-missing-brand", `Update for absent brand ${id} was not applied`, {
            entityType: "brands",
            entityId: id,
          }),
        );
        continue;
      }
      if (candidateUci !== null) {
        survivingUserContextIds.set(candidateUci, id);
      }
      brandsById.set(id, candidate);
    }
    acceptedOperations.push(entry);
  }

  const survivingBrands = Array.from(brandsById.values()).sort((a, b) => {
    const aId = objectId(a) ?? "";
    const bId = objectId(b) ?? "";
    return aId < bId ? -1 : aId > bId ? 1 : 0;
  });

  const orphanTabs = asArray(catalog.tabs).filter((tab) => {
    const brandId = tab?.brandId ?? tab?.brand_id;
    return brandId != null && !brandsById.has(String(brandId));
  });
  const orphanBrandItems = asArray(catalog.brandItems ?? catalog.brand_items).filter((item) => {
    const brandId = item?.brandId ?? item?.brand_id;
    return brandId != null && !brandsById.has(String(brandId));
  });
  if (orphanTabs.length > 0 || orphanBrandItems.length > 0) {
    warnings.push(
      makeIssue("orphaned-records", "Catalog contains tabs or brand items whose brands do not survive", {
        orphanTabCount: orphanTabs.length,
        orphanBrandItemCount: orphanBrandItems.length,
      }),
    );
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    duplicateIds,
    tombstoneResurrections,
    survivingBrands,
    brands: survivingBrands,
    brandIds: survivingBrands.map((brand) => brand.id),
    operations: acceptedOperations,
    acceptedOperations,
    rejectedOperations,
    orphanedRecords: {
      tabs: orphanTabs,
      brandItems: orphanBrandItems,
    },
  };
}
