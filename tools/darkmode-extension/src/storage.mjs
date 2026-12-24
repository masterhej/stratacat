import { DEFAULT_DARK_CONFIG, normalizeDarkConfig, canonicalizeSiteKey } from "../../../overlay/browser/components/brandbrowser/core/BrandDarkModeSchema.mjs";

export const STORAGE_KEY = "stratacatDarkModeState";
export const EXT_DARK_MODES = Object.freeze(["dynamic", "filter", "off"]);
export const EXT_DEFAULT_DARK_CONFIG = Object.freeze({
  ...DEFAULT_DARK_CONFIG,
  mode: "dynamic",
});

const MAX_SITE_RULES = 2000;
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isUnsafeKey(key) {
  return typeof key !== "string" || UNSAFE_KEYS.has(key);
}

function coerceModeInput(raw) {
  if (!isPlainObject(raw)) {
    return undefined;
  }
  if (raw.mode === "native") {
    return { ...raw, mode: "dynamic" };
  }
  return raw;
}

export function isEligibleUrl(url) {
  if (typeof url !== "string" || !url.trim()) {
    return false;
  }
  try {
    const parsed = new URL(url.trim());
    if (parsed.protocol === "file:") {
      return true;
    }
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return Boolean(parsed.hostname);
    }
    return false;
  } catch {
    return false;
  }
}

export function normalizeExtensionConfig(raw, fallback = EXT_DEFAULT_DARK_CONFIG) {
  const coercedFallback = coerceModeInput(fallback) ?? EXT_DEFAULT_DARK_CONFIG;
  const safeFallback = normalizeDarkConfig(coercedFallback, EXT_DEFAULT_DARK_CONFIG);
  const coercedRaw = coerceModeInput(raw);
  const normalized = normalizeDarkConfig(coercedRaw, safeFallback);
  const mode = EXT_DARK_MODES.includes(normalized.mode) ? normalized.mode : "dynamic";
  return {
    mode,
    surface: normalized.surface,
    bgHex: normalized.bgHex,
    fgHex: normalized.fgHex,
    brightness: normalized.brightness,
    contrast: normalized.contrast,
    sepia: normalized.sepia,
    grayscale: normalized.grayscale,
    imageBrightness: normalized.imageBrightness,
    autoSkipDark: normalized.autoSkipDark,
  };
}

export function normalizeStorageState(raw) {
  const rawObj = isPlainObject(raw) ? raw : {};
  const globalDefault = normalizeExtensionConfig(
    Object.hasOwn(rawObj, "globalDefault") ? rawObj.globalDefault : undefined,
    EXT_DEFAULT_DARK_CONFIG,
  );
  const siteRules = {};
  const rawRules = Object.hasOwn(rawObj, "siteRules") ? rawObj.siteRules : undefined;
  if (isPlainObject(rawRules)) {
    let count = 0;
    for (const rawKey of Object.keys(rawRules)) {
      if (isUnsafeKey(rawKey)) {
        continue;
      }
      const siteKey = canonicalizeSiteKey(rawKey);
      if (!siteKey || isUnsafeKey(siteKey)) {
        continue;
      }
      const entry = rawRules[rawKey];
      if (!isPlainObject(entry)) {
        continue;
      }
      const alreadyPresent = Object.hasOwn(siteRules, siteKey);
      if (!alreadyPresent && count >= MAX_SITE_RULES) {
        continue;
      }
      if (!alreadyPresent) {
        count++;
      }
      siteRules[siteKey] = normalizeExtensionConfig(entry, globalDefault);
    }
  }
  return {
    version: 1,
    globalDefault,
    siteRules,
  };
}

export function resolveSiteState(state, url) {
  const normalized = normalizeStorageState(state);
  const globalDefault = normalized.globalDefault;
  const eligible = isEligibleUrl(url);
  if (!eligible) {
    return {
      eligible: false,
      siteKey: null,
      config: { ...globalDefault },
      globalDefault: { ...globalDefault },
      hasSiteRule: false,
      source: "ineligible",
    };
  }
  const siteKey = canonicalizeSiteKey(url);
  const hasSiteRule = Boolean(
    siteKey && !isUnsafeKey(siteKey) && Object.hasOwn(normalized.siteRules, siteKey),
  );
  const config = hasSiteRule
    ? normalizeExtensionConfig(normalized.siteRules[siteKey], globalDefault)
    : { ...globalDefault };
  return {
    eligible: true,
    siteKey,
    config,
    globalDefault: { ...globalDefault },
    hasSiteRule,
    source: hasSiteRule ? "site" : "global",
  };
}

export function computeToggleConfig(resolved, lastActiveMode = "dynamic") {
  const candidate = isPlainObject(resolved) && isPlainObject(resolved.config)
    ? resolved.config
    : resolved;
  const current = normalizeExtensionConfig(candidate, EXT_DEFAULT_DARK_CONFIG);
  const restoreMode = lastActiveMode === "filter" ? "filter" : "dynamic";
  const nextMode = current.mode === "off" ? restoreMode : "off";
  return normalizeExtensionConfig({ ...current, mode: nextMode }, current);
}

export function sanitizeImportPayload(raw) {
  if (!isPlainObject(raw)) {
    return { ok: false, state: null, error: "Import payload must be a JSON object." };
  }
  const hasVersion = Object.hasOwn(raw, "version");
  if (hasVersion && raw.version !== 1) {
    return { ok: false, state: null, error: "Unsupported settings version." };
  }
  const hasGlobal = Object.hasOwn(raw, "globalDefault");
  const hasSiteRules = Object.hasOwn(raw, "siteRules");
  if (!hasGlobal && !hasSiteRules) {
    return { ok: false, state: null, error: "Import payload must include globalDefault or siteRules." };
  }
  if (hasGlobal && !isPlainObject(raw.globalDefault)) {
    return { ok: false, state: null, error: "globalDefault must be an object." };
  }
  if (hasSiteRules && !isPlainObject(raw.siteRules)) {
    return { ok: false, state: null, error: "siteRules must be an object." };
  }
  const state = normalizeStorageState({
    version: 1,
    globalDefault: hasGlobal ? raw.globalDefault : undefined,
    siteRules: hasSiteRules ? raw.siteRules : undefined,
  });
  return { ok: true, state, error: null };
}

export function normalizeCssFetchUrl(rawUrl) {
  if (typeof rawUrl !== "string") {
    return null;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return null;
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }
  if (!parsed.hostname || parsed.username || parsed.password) {
    return null;
  }
  return parsed.href;
}
