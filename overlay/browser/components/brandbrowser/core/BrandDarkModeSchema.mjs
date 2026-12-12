export const STEALTH_UNDER_RFP_PREF = "stratacat.darkMode.stealthUnderRfp";

export const DARK_MODES = Object.freeze(["off", "native", "dynamic", "filter"]);

export const DARK_SURFACE_PRESETS = Object.freeze({
  midnight: Object.freeze({ bgHex: "#14171f", fgHex: "#e8edf5" }),
  obsidian: Object.freeze({ bgHex: "#181a1b", fgHex: "#e8e6e3" }),
  amoled: Object.freeze({ bgHex: "#000000", fgHex: "#e6e6e6" }),
  slate: Object.freeze({ bgHex: "#1e232b", fgHex: "#e2e8f0" }),
  warm: Object.freeze({ bgHex: "#1c1917", fgHex: "#e7e1d8" }),
});

export const DEFAULT_DARK_CONFIG = Object.freeze({
  mode: "off",
  surface: "midnight",
  ...DARK_SURFACE_PRESETS.midnight,
  brightness: 100,
  contrast: 100,
  sepia: 0,
  grayscale: 0,
  imageBrightness: 92,
  autoSkipDark: true,
});

const NORMALIZED_TAG = Symbol("normalizedDarkConfig");
const FAST_DOMAIN_HOST = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.[a-z][a-z0-9-]*$/;
const HEX6 = /^#[0-9a-f]{6}$/;
const HEX3 = /^#[0-9a-f]{3}$/;
const NUM_STR = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;

function markNormalized(config) {
  Object.defineProperty(config, NORMALIZED_TAG, { value: true });
  return config;
}

export function normalizeHexColor(raw, fallback) {
  if (typeof raw !== "string") {
    return fallback;
  }
  const hex = raw.trim().toLowerCase();
  if (HEX6.test(hex)) {
    return hex;
  }
  if (HEX3.test(hex)) {
    return "#" + hex[1] + hex[1] + hex[2] + hex[2] + hex[3] + hex[3];
  }
  return fallback;
}

function isSurface(value) {
  return typeof value === "string" &&
    (value === "custom" || Object.hasOwn(DARK_SURFACE_PRESETS, value));
}

function normalizeSlider(raw, min, max, fallback) {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) {
      return fallback;
    }
    const rounded = Math.round(raw);
    return rounded < min ? min : rounded > max ? max : rounded;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (NUM_STR.test(trimmed)) {
      const number = Number(trimmed);
      if (Number.isFinite(number)) {
        const rounded = Math.round(number);
        return rounded < min ? min : rounded > max ? max : rounded;
      }
    }
  }
  return fallback;
}

export function normalizeDarkConfig(raw, fallback = DEFAULT_DARK_CONFIG) {
  if (raw && fallback === DEFAULT_DARK_CONFIG && (raw === DEFAULT_DARK_CONFIG || raw[NORMALIZED_TAG] === true)) {
    return markNormalized({
      mode: raw.mode,
      surface: raw.surface,
      bgHex: raw.bgHex,
      fgHex: raw.fgHex,
      brightness: raw.brightness,
      contrast: raw.contrast,
      sepia: raw.sepia,
      grayscale: raw.grayscale,
      imageBrightness: raw.imageBrightness,
      autoSkipDark: raw.autoSkipDark,
    });
  }
  const fallbackSurface = isSurface(fallback?.surface) ? fallback.surface : DEFAULT_DARK_CONFIG.surface;
  const surface = isSurface(raw?.surface) ? raw.surface : fallbackSurface;
  const preset = DARK_SURFACE_PRESETS[surface] ?? DARK_SURFACE_PRESETS.midnight;
  const inheritColors = surface === fallbackSurface || surface === "custom";
  const fbBg = inheritColors ? normalizeHexColor(fallback?.bgHex, preset.bgHex) : preset.bgHex;
  const fbFg = inheritColors ? normalizeHexColor(fallback?.fgHex, preset.fgHex) : preset.fgHex;
  const config = {
    mode: DARK_MODES.includes(raw?.mode) ? raw.mode
      : DARK_MODES.includes(fallback?.mode) ? fallback.mode : DEFAULT_DARK_CONFIG.mode,
    surface,
    bgHex: normalizeHexColor(raw?.bgHex, fbBg),
    fgHex: normalizeHexColor(raw?.fgHex, fbFg),
    brightness: normalizeSlider(raw?.brightness, 50, 150, normalizeSlider(fallback?.brightness, 50, 150, 100)),
    contrast: normalizeSlider(raw?.contrast, 50, 150, normalizeSlider(fallback?.contrast, 50, 150, 100)),
    sepia: normalizeSlider(raw?.sepia, 0, 100, normalizeSlider(fallback?.sepia, 0, 100, 0)),
    grayscale: normalizeSlider(raw?.grayscale, 0, 100, normalizeSlider(fallback?.grayscale, 0, 100, 0)),
    imageBrightness: normalizeSlider(raw?.imageBrightness, 50, 100, normalizeSlider(fallback?.imageBrightness, 50, 100, 92)),
    autoSkipDark: typeof raw?.autoSkipDark === "boolean" ? raw.autoSkipDark
      : typeof fallback?.autoSkipDark === "boolean" ? fallback.autoSkipDark : DEFAULT_DARK_CONFIG.autoSkipDark,
  };
  return markNormalized(config);
}

export function serializeStealthDarkConfig(config, revision = 1) {
  if (config?.mode !== "dynamic" && config?.mode !== "filter") {
    return "";
  }
  const normalized = config[NORMALIZED_TAG] === true ? config : normalizeDarkConfig(config);
  return "v1:" + [
    normalized.mode === "dynamic" ? 1 : 2, Number(normalized.autoSkipDark),
    normalized.bgHex.slice(1), normalized.fgHex.slice(1),
    normalized.brightness, normalized.contrast, normalized.sepia, normalized.grayscale,
    normalized.imageBrightness, revision >>> 0,
  ].join(",");
}

export function canonicalizeSiteKey(input) {
  if (typeof input !== "string") {
    return null;
  }
  const len = input.length;
  if (len === 0) {
    return null;
  }
  if (len <= 253 && FAST_DOMAIN_HOST.test(input) && !input.includes("--")) {
    return input;
  }
  const address0 = input.trim();
  if (!address0) {
    return null;
  }
  if (address0.length <= 253 && FAST_DOMAIN_HOST.test(address0) && !address0.includes("--")) {
    return address0;
  }
  let address = address0;
  if (!/^https?:\/\//i.test(address)) {
    const barePort = /^(?:[^:/?#@]+\.[^:/?#@]*|localhost):\d+(?:[/?#]|$)/i;
    if ((/^[a-z][a-z\d+.-]*:/i.test(address) && !barePort.test(address)) ||
        /^[/?#\\]/.test(address)) {
      return null;
    }
    address = "https://" + address;
  }
  try {
    return new URL(address).hostname.toLowerCase().replace(/\.$/, "") || null;
  } catch {
    return null;
  }
}

export function resolveEffectiveDarkConfig({ profileDefault, brandDefault, siteRule } = {}) {
  const hasBrandDefault = brandDefault != null;
  const hasSiteRule = siteRule != null;
  if (!hasBrandDefault && !hasSiteRule && profileDefault &&
      (profileDefault === DEFAULT_DARK_CONFIG || profileDefault[NORMALIZED_TAG] === true)) {
    return {
      config: normalizeDarkConfig(profileDefault),
      source: "profile",
      hasSiteRule: false,
      hasBrandDefault: false,
    };
  }
  let config = normalizeDarkConfig(profileDefault);
  if (hasBrandDefault) {
    config = normalizeDarkConfig(brandDefault, config);
  }
  if (hasSiteRule) {
    config = normalizeDarkConfig(siteRule, config);
  }
  return {
    config,
    source: hasSiteRule ? "site" : hasBrandDefault ? "brand" : "profile",
    hasSiteRule,
    hasBrandDefault,
  };
}

export function isDarkModeActive(config) {
  const mode = config && typeof config === "object" ? config.mode : undefined;
  return DARK_MODES.includes(mode) && mode !== "off";
}
