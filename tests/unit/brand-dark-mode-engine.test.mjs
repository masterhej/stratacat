import test from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";

import {
  DARK_MODES,
  DARK_SURFACE_PRESETS,
  DEFAULT_DARK_CONFIG,
  normalizeHexColor,
  normalizeDarkConfig,
  canonicalizeSiteKey,
  resolveEffectiveDarkConfig,
  serializeStealthDarkConfig,
  isDarkModeActive,
} from "../../overlay/browser/components/brandbrowser/core/BrandDarkModeSchema.mjs";
import {
  parseCssColor,
  parseBareRgbTriplet,
  srgbToOklch,
  oklchToSrgb,
  relativeLuminance,
  contrastRatio,
  applyColorAdjustments,
  createColorMapper,
} from "../../overlay/browser/components/brandbrowser/core/BrandDarkColorMath.mjs";
import {
  buildPrepaintCurtainCss,
  buildBaseTokensCss,
  buildPresentationalAttrsCss,
  parseLegacyHtmlColor,
  collectInlineVarInfo,
  buildFilterModeCss,
  compileRulesetToIR,
  renderIRToCss,
  transformInlineStyleDeclarations,
} from "../../overlay/browser/components/brandbrowser/core/BrandDarkCssEngine.mjs";

const rgb = (r, g, b, a = 1) => ({ r, g, b, a });
const render = (css, config) => renderIRToCss(compileRulesetToIR(css), config);

function perceptual(hex) {
  const { r, g, b } = parseCssColor(hex);
  return srgbToOklch(r, g, b);
}

function close(actual, expected, tolerance = 0.001) {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} differs from ${expected}`);
}

test("dark config defaults, presets and persisted values normalize to the schema", () => {
  assert.deepEqual(DARK_MODES, ["off", "native", "dynamic", "filter"]);
  assert.deepEqual(DARK_SURFACE_PRESETS, {
    midnight: { bgHex: "#14171f", fgHex: "#e8edf5" },
    obsidian: { bgHex: "#181a1b", fgHex: "#e8e6e3" },
    amoled: { bgHex: "#000000", fgHex: "#e6e6e6" },
    slate: { bgHex: "#1e232b", fgHex: "#e2e8f0" },
    warm: { bgHex: "#1c1917", fgHex: "#e7e1d8" },
  });
  assert.deepEqual(DEFAULT_DARK_CONFIG, {
    mode: "off", surface: "midnight", bgHex: "#14171f", fgHex: "#e8edf5",
    brightness: 100, contrast: 100, sepia: 0, grayscale: 0, imageBrightness: 92, autoSkipDark: true,
  });
  for (const value of [DARK_MODES, DARK_SURFACE_PRESETS, DEFAULT_DARK_CONFIG, ...Object.values(DARK_SURFACE_PRESETS)]) {
    assert.ok(Object.isFrozen(value));
  }
  for (const [surface, colors] of Object.entries(DARK_SURFACE_PRESETS)) {
    assert.deepEqual(normalizeDarkConfig({ surface }), { ...DEFAULT_DARK_CONFIG, surface, ...colors });
  }
  assert.equal(normalizeHexColor(" #AbC ", null), "#aabbcc");
  assert.equal(normalizeHexColor("#FEDcBa"), "#fedcba");
  for (const value of [null, "blue", "#abcdef80", "#ab", "#xxaa00"]) {
    assert.equal(normalizeHexColor(value, "#123456"), "#123456");
  }
  assert.deepEqual(normalizeDarkConfig({
    mode: "dynamic", surface: "custom", bgHex: "#ABC", fgHex: "#A0B0C0",
    brightness: "200", contrast: 20, sepia: 33.6, grayscale: -3, imageBrightness: 200,
    autoSkipDark: false, stray: 1,
  }), {
    mode: "dynamic", surface: "custom", bgHex: "#aabbcc", fgHex: "#a0b0c0",
    brightness: 150, contrast: 50, sepia: 34, grayscale: 0, imageBrightness: 100, autoSkipDark: false,
  });
  assert.deepEqual(normalizeDarkConfig(
    { mode: "__proto__", surface: "toString", bgHex: "rgb(1 2 3)", brightness: true,
      contrast: "  ", sepia: Infinity, grayscale: "101", imageBrightness: 1, autoSkipDark: "false" },
    { mode: "native", surface: "warm", brightness: "61.3", contrast: 122, autoSkipDark: false },
  ), { ...DEFAULT_DARK_CONFIG, ...DARK_SURFACE_PRESETS.warm, mode: "native", surface: "warm",
    brightness: 61, contrast: 122, grayscale: 100, imageBrightness: 50, autoSkipDark: false });
  assert.deepEqual(normalizeDarkConfig(null, null), DEFAULT_DARK_CONFIG);
});

test("stealth configs serialize normalized paint parameters in wire order", () => {
  for (const mode of ["off", "native", "unknown", undefined]) {
    assert.equal(serializeStealthDarkConfig({ mode }), "");
  }
  assert.equal(serializeStealthDarkConfig({ mode: "dynamic", autoSkipDark: false }),
    "v1:1,0,14171f,e8edf5,100,100,0,0,92,1");
  assert.equal(serializeStealthDarkConfig({
    mode: "filter", bgHex: "#ABC", fgHex: "#0F0", brightness: 160, contrast: 40,
    sepia: 10.7, grayscale: -1, imageBrightness: 48,
  }, 0xffffffff), "v1:2,1,aabbcc,00ff00,150,50,11,0,50,4294967295");
});

test("site keys use canonical HTTP(S) hostnames and discard other schemes", () => {
  for (const [input, expected] of [
    ["  HTTPS://user:pass@WWW.Example.COM.:8443/path?q=a#b ", "www.example.com"],
    ["http://Bücher.Example/a", "xn--bcher-kva.example"],
    ["EXAMPLE.COM:8080/path", "example.com"],
    ["http://[2001:DB8::1]:8080/", "[2001:db8::1]"],
    ["127.0.0.1:5000", "127.0.0.1"],
    ["localhost", "localhost"],
    ["http://localhost:9876", "localhost"],
  ]) {
    assert.equal(canonicalizeSiteKey(input), expected);
  }
  for (const input of ["", null, "about:config", "chrome://browser/content", "moz-extension://abc",
    "data:text/html,hello", "blob:https://example.com/abc", "file:///tmp/example",
    "ftp://example.com", "javascript:42", "https://", "https://example.com:bad",
    "https://does not exist", "/path", "#fragment"]) {
    assert.equal(canonicalizeSiteKey(input), null, input);
  }
});

test("site, Brand and profile configs inherit fields and honor explicit off", () => {
  const profileDefault = { mode: "filter", brightness: 125, surface: "warm" };
  const brandDefault = { mode: "dynamic", surface: "slate", sepia: 20 };
  const siteRule = { mode: "off", contrast: 80, autoSkipDark: false };
  assert.deepEqual(resolveEffectiveDarkConfig(), {
    config: DEFAULT_DARK_CONFIG, source: "profile", hasSiteRule: false, hasBrandDefault: false,
  });
  assert.deepEqual(resolveEffectiveDarkConfig({ profileDefault, brandDefault: null, siteRule: null }), {
    config: normalizeDarkConfig(profileDefault), source: "profile", hasSiteRule: false, hasBrandDefault: false,
  });
  const brand = resolveEffectiveDarkConfig({ profileDefault, brandDefault });
  assert.equal(brand.source, "brand");
  assert.deepEqual(brand.config, {
    ...DEFAULT_DARK_CONFIG, ...DARK_SURFACE_PRESETS.slate,
    mode: "dynamic", surface: "slate", brightness: 125, sepia: 20,
  });
  assert.deepEqual(resolveEffectiveDarkConfig({ profileDefault, brandDefault, siteRule }), {
    config: { ...brand.config, ...siteRule }, source: "site", hasSiteRule: true, hasBrandDefault: true,
  });
  for (const mode of DARK_MODES) {
    assert.equal(isDarkModeActive({ mode }), mode !== "off");
  }
  for (const input of [undefined, null, false, "dynamic", {}, { brightness: 100 },
    { mode: undefined }, { mode: null }, { mode: "unknown" }, { mode: "DYNAMIC" }]) {
    assert.equal(isDarkModeActive(input), false);
  }
});

test("CSS colors parse across hex, named, RGB, HSL and OKLab syntaxes", () => {
  for (const [source, expected] of [
    [" #AbC ", rgb(170, 187, 204)],
    ["#aBc8", rgb(170, 187, 204, 136 / 255)],
    ["#102030", rgb(16, 32, 48)],
    ["#10203040", rgb(16, 32, 48, 64 / 255)],
    ["ReBeccAPurple", rgb(102, 51, 153)],
    ["aqua", rgb(0, 255, 255)],
    ["darkslategrey", rgb(47, 79, 79)],
    ["lightgoldenrodyellow", rgb(250, 250, 210)],
    ["transparent", rgb(0, 0, 0, 0)],
    ["rgb(255, 128, 0)", rgb(255, 128, 0)],
    ["rgba(255, 128, 0, .4)", rgb(255, 128, 0, 0.4)],
    ["rgba(100% 0% 0% / 25%)", rgb(255, 0, 0, 0.25)],
    ["RgB(1e2 200.5 999 / 5e-1)", rgb(100, 200.5, 255, 0.5)],
    ["rgb(none -3 0 / 120%)", rgb(0, 0, 0)],
    ["hsl(120, 100%, 50%)", rgb(0, 255, 0)],
    ["hsla(-120, 100%, 50%, 50%)", rgb(0, 0, 255, 0.5)],
    ["hsl(.5turn 100% 50% / .8)", rgb(0, 255, 255, 0.8)],
    ["hsl(200grad 100% 50% )", rgb(0, 255, 255)],
    ["oklch(62.796% .25768 29.234 / 30%)", rgb(255, 0, 0, 0.3)],
    ["oklab(.627955 .22486 .12585 / .25)", rgb(255, 0, 0, 0.25)],
    ["255, 255, 255", rgb(255, 255, 255)],
    ["255 255 255", rgb(255, 255, 255)],
  ]) {
    const parsed = parseCssColor(source);
    assert.ok(parsed, source);
    for (const key of ["r", "g", "b", "a"]) {
      close(parsed[key], expected[key], key === "a" ? 1e-6 : 0.1);
    }
  }
  for (const source of ["255, 255, 255", "255 255 255", " 255\t255\n255 "]) {
    assert.deepEqual(parseBareRgbTriplet(source), rgb(255, 255, 255));
  }
  for (const source of [null, "255, 1 2", "1 2 3 .5", "1% 2% 3%", "1e999 2 3", "1 2", "white"]) {
    assert.equal(parseBareRgbTriplet(source), null);
  }
  for (const source of [null, "none", "#aa", "#ggg", "inherit", "currentColor", "__proto__",
    "rgb(1, 2 3)", "rgba(1 2 3 /)", "rgb(1 2 3 / junk)", "rgb(1 2 3 / 1 / 1)",
    "hsl(120 100 50)", "oklch(50% 0.2 10px)", "oklab(0.5, 0, 0)", "light-dark(#fff, #000)"]) {
    assert.equal(parseCssColor(source), null, source);
  }
});

test("OKLCH transforms round trip sRGB and clip chroma at fixed hue and lightness", () => {
  const red = srgbToOklch(255, 0, 0);
  close(red.L, 0.62796);
  close(red.C, 0.25768);
  close(red.h, 29.234, 0.01);
  for (const hex of ["#fff", "#000", "#ff0000", "#00ff00", "#0000ff", "#5a1c7f", "#808080", "#14f4a0"]) {
    const source = parseCssColor(hex);
    const { L, C, h } = perceptual(hex);
    const roundTrip = oklchToSrgb(L, C, h);
    for (const channel of ["r", "g", "b"]) {
      close(roundTrip[channel], source[channel], 0.05);
    }
  }
  const clipped = oklchToSrgb(0.6, 1.2, 40);
  for (const channel of Object.values(clipped)) {
    assert.ok(channel >= 0 && channel <= 255);
  }
  const { L, C, h } = srgbToOklch(clipped.r, clipped.g, clipped.b);
  close(L, 0.6);
  close(h, 40, 0.01);
  assert.ok(C > 0.15 && C < 0.4);
});

test("luminance, contrast and color adjustments use sRGB and clamp sliders' output", () => {
  assert.equal(relativeLuminance(0, 0, 0), 0);
  assert.equal(relativeLuminance(255, 255, 255), 1);
  close(relativeLuminance(128, 128, 128), 0.2158605);
  assert.equal(contrastRatio(rgb(0, 0, 0), rgb(255, 255, 255)), 21);
  assert.equal(contrastRatio(rgb(128, 128, 128), rgb(128, 128, 128)), 1);
  close(contrastRatio(rgb(255, 255, 255), rgb(119, 119, 119)), 4.4781);
  assert.deepEqual(applyColorAdjustments(100, 150, 200), { r: 100, g: 150, b: 200 });
  assert.deepEqual(applyColorAdjustments(100, 150, 255, { brightness: 150 }), { r: 150, g: 225, b: 255 });
  assert.deepEqual(applyColorAdjustments(0, 128, 255, { contrast: 50 }), { r: 64, g: 128, b: 191 });
  assert.deepEqual(applyColorAdjustments(255, 0, 0, { grayscale: 100 }), { r: 54, g: 54, b: 54 });
  assert.deepEqual(applyColorAdjustments(255, 255, 255, { sepia: 100 }), { r: 255, g: 255, b: 239 });
});

test("the mapper preserves dark chrome and saturated CTAs and inverts light surfaces by elevation", () => {
  const mapper = createColorMapper();
  assert.equal(mapper.baseBgHex, "#14171f");
  assert.equal(mapper.baseFgHex, "#e8edf5");
  assert.equal(mapper.mapCssColorString("bg", "#fff"), mapper.baseBgHex);
  assert.equal(mapper.mapCssColorString("bg", "#1a2238"), "#1a2238");
  assert.equal(mapper.mapCssColorString("bg", "#202020"), "#202020");
  for (const cta of ["#c52331", "#ff0000", "#0044da", "#00883b"]) {
    const source = perceptual(cta);
    const mapped = perceptual(mapper.mapCssColorString("bg", cta));
    assert.ok(mapped.L >= 0.338 && mapped.L <= 0.542, cta);
    assert.ok(mapped.C > 0.10, cta);
    close(mapped.h, source.h, 1);
  }
  const levels = ["#ddd", "#eee", "#f7f7f7", "#fff"].map(color =>
    perceptual(mapper.mapCssColorString("bg", color)).L);
  assert.ok(levels.every((level, index) => index === 0 || level < levels[index - 1]));
  assert.equal(createColorMapper({ surface: "amoled" }).mapCssColorString("bg", "#fff"), "#000000");
  assert.equal(mapper.mapCssColorString("bg", "currentColor"), "currentColor");
  assert.equal(mapper.mapTriplet("bg", "255 255 255"), "20 23 31");
  assert.equal(mapper.mapTriplet("bg", "255,255,255"), "20, 23, 31");
  assert.equal(mapper.mapTriplet("bg", "var(--channels)"), "var(--channels)");
  assert.deepEqual(mapper.mapColor("bg", rgb(255, 255, 255, 0.65)), rgb(20, 23, 31, 0.65));
  assert.deepEqual(mapper.mapColor("bg", rgb(255, 255, 255, 0)), rgb(255, 255, 255, 0));
  assert.equal(mapper.mapCssColorString("bg", "#fff8"), `rgba(20, 23, 31, ${136 / 255})`);
});

test("text and neutral SVG ink achieve WCAG contrast after perceptual mapping and adjustments", () => {
  for (const config of [
    {},
    { brightness: 50, contrast: 50, sepia: 100, grayscale: 100 },
    { brightness: 150, contrast: 50, sepia: 65 },
    { bgHex: "#777", fgHex: "#555", surface: "custom" },
    { bgHex: "#fff", fgHex: "#fff", surface: "custom" },
  ]) {
    const mapper = createColorMapper(config);
    const bg = parseCssColor(mapper.baseBgHex);
    for (const ink of ["#000", "#222", "#333", "blue", "#003bb8", "#e8edf5", "royalblue"]) {
      const text = parseCssColor(mapper.mapCssColorString("text", ink));
      assert.ok(contrastRatio(text, bg) >= 4.5, JSON.stringify({ config, ink, text }));
    }
    for (const color of [mapper.baseFgHex, mapper.linkHex, mapper.mapCssColorString("svg", "#222")]) {
      assert.ok(contrastRatio(parseCssColor(color), bg) >= 4.5, color);
    }
  }
  const mapper = createColorMapper();
  assert.equal(mapper.mapCssColorString("text", "#eee"), "#eeeeee");
  assert.equal(mapper.mapCssColorString("svg", "#4169e1"), "#4169e1");
  assert.ok(perceptual(mapper.mapCssColorString("text", "blue")).L >= 0.748);
  for (const color of [mapper.borderHex, mapper.mapCssColorString("border", "#111"), mapper.mapCssColorString("border", "#fff")]) {
    const { L } = perceptual(color);
    assert.ok(L >= 0.278 && L <= 0.462, color);
  }
  assert.ok(perceptual(mapper.mapCssColorString("shadow", "#f7f7f7")).L <= 0.085);
});

const CYBERNEWS = `
  :root { --color-primary-white: #fff !important; --white-alias: var(--color-primary-white); --unused: #fff; }
  .page { background-color: var(--color-primary-white); padding: 10px; }
  .button { background-color: #c52331; color: var(--white-alias, white) !important; }
  .separator { border: 1px solid var(--color-primary-white); }
  .logo { fill: var(--color-primary-white); }
  @media (width < 600px) {
    :root { --color-primary-white: #eee !important; }
  }
`;

test("the Variable Role Graph splits Cybernews white across surfaces, text, borders and SVG", () => {
  const mapper = createColorMapper();
  const ir = compileRulesetToIR(CYBERNEWS);
  assert.equal(ir.overflow, false);
  const sharedGray = ir.colors.filter(({ rgba }) => rgba.r === 238 && rgba.g === 238 && rgba.b === 238);
  assert.equal(sharedGray.length, 4);
  assert.equal(new Set(sharedGray.map(({ rgba }) => rgba)).size, sharedGray.length);
  const css = renderIRToCss(ir);
  assert.match(css, /^@media not print \{/);
  assert.match(css, /--sc-bg--color-primary-white: #14171f !important;/);
  assert.match(css, /--sc-fg--color-primary-white: #ffffff !important;/);
  assert.ok(css.includes(`--sc-bd--color-primary-white: ${mapper.mapCssColorString("border", "#fff")} !important;`));
  assert.match(css, /--sc-svg--color-primary-white: #ffffff !important;/);
  assert.match(css, /--sc-fg--white-alias: var\(--sc-fg--color-primary-white, var\(--color-primary-white\)\)/);
  assert.match(css, /background-color: var\(--sc-bg--color-primary-white, var\(--color-primary-white\)\);/);
  assert.match(css, /color: var\(--sc-fg--white-alias, var\(--white-alias, #ffffff\)\) !important;/);
  assert.match(css, /border: 1px solid var\(--sc-bd--color-primary-white, var\(--color-primary-white\)\)/);
  assert.match(css, /fill: var\(--sc-svg--color-primary-white, var\(--color-primary-white\)\)/);
  assert.match(css, /@media \(width < 600px\) \{\n:root \{\n--sc-bg--color-primary-white: #[0-9a-f]{6} !important;/);
  assert.doesNotMatch(css, /padding:|--unused:|\n--color-primary-white:/);
});

test("variable aliases resolve through eight levels, preserve fallbacks and stop on cycles", () => {
  function chain(length) {
    const defs = Array.from({ length }, (_, i) => `--v${i}: ${i === length - 1 ? "white" : `var(--v${i + 1})`};`);
    return render(`:root { ${defs.join(" ")} } .box { background: var(--v0); }`);
  }
  assert.match(chain(8), /--sc-bg--v7: #14171f;/);
  assert.match(chain(8), /background: var\(--sc-bg--v0, var\(--v0\)\);/);
  assert.doesNotMatch(chain(9), /--sc-bg|\.box/);
  const css = render(`
    :root { --a: var(--b); --b: var(--a); --c: white; --alias: var(--C); }
    .cycle { background: var(--a, var(--absent, white)); }
    .fallback { background: var(--c, var(--unknown)); }
    .case { background: var(--alias); }
  `);
  assert.match(css, /background: var\(--a, var\(--absent, #14171f\)\);/);
  assert.match(css, /background: var\(--sc-bg--c, var\(--c, var\(--unknown\)\)\);/);
  assert.doesNotMatch(css, /--sc-bg--[ab]:|\.case/);
});

test("Tailwind-style RGB variables preserve separators, alpha, var fallbacks and priority", () => {
  const css = render(`
    :root { --tw-legacy: 255, 255, 255; --tw-space: 255 255 255 ! important; --opacity: .8; }
    .surface { background: rgb(var(--tw-space) / var(--opacity)); }
    .legacy { background-color: rgba(var(--tw-legacy, 255, 255, 255), .5) !important; }
    .fallback { background: rgb(var(--tw-missing, 255 255 255) / 80%); }
    .built-in { background-color: rgb(255 /* green */ 255 255 / var(--opacity, 1)); }
    .legacy-built-in { background-color: rgba(255, /* green */ 255, 255, var(--opacity)); }
    .ink { color: rgb(var(--tw-space)); }
  `);
  assert.match(css, /--sc-bg--tw-space: 20 23 31 !important;/);
  assert.match(css, /--sc-fg--tw-space: 255 255 255 !important;/);
  assert.match(css, /--sc-bg--tw-legacy: 20, 23, 31;/);
  assert.match(css, /rgb\(var\(--sc-bg--tw-space, var\(--tw-space\)\) \/ var\(--opacity\)\)/);
  assert.match(css, /rgba\(var\(--sc-bg--tw-legacy, var\(--tw-legacy, 20, 23, 31\)\), \.5\) !important/);
  assert.match(css, /rgb\(var\(--tw-missing, 20 23 31\) \/ 80%\)/);
  assert.match(css, /rgb\(20 23 31 \/ var\(--opacity, 1\)\)/);
  assert.match(css, /rgb\(20 23 31 \/ var\(--opacity\)\)/);
  assert.doesNotMatch(css, /--sc-bg--opacity/);
});

test("unitless shadow offsets stay intact when RGB consumers share their variable", () => {
  const css = render(`
    :root { --z: 0 0 0; --alias: var(--z); --offsets-only: 0 0 0; }
    .offsets { box-shadow: var(--offsets-only) #000, var(--missing, 0 0 0) #000; }
    .shared { box-shadow: var(--alias) #000, 0 0 0 rgb(var(--alias)); }
  `);
  assert.match(css, /--sc-shadow--z: 0 0 0;/);
  assert.match(css, /box-shadow: var\(--offsets-only\) #000000, var\(--missing, 0 0 0\) #000000;/);
  assert.match(css, /box-shadow: var\(--alias\) #000000, 0 0 0 rgb\(var\(--sc-shadow--alias, var\(--alias\)\)\);/);
  assert.doesNotMatch(css, /--sc-shadow--offsets-only/);

  const scoped = render(`
    :root { --z: 0 0 0; --alias: var(--z); }
    .offsets { box-shadow: var(--alias) #000; }
    .preset { --z: 0 0 0 white; box-shadow: var(--alias); }
    .rgb { box-shadow: 0 0 0 rgb(var(--alias)); }
  `);
  assert.match(scoped, /--sc-shadow--z: 0 0 0;/);
  assert.match(scoped, /--sc-shadow-rgb--z: 0 0 0;/);
  assert.match(scoped, /--sc-shadow--alias: var\(--sc-shadow--z, var\(--z\)\);/);
  assert.match(scoped, /--sc-shadow-rgb--alias: var\(--sc-shadow-rgb--z, var\(--z\)\);/);
  assert.match(scoped, /box-shadow: 0 0 0 rgb\(var\(--sc-shadow-rgb--alias, var\(--alias\)\)\);/);
});

test("light-dark in variable fallbacks skips the enclosing declaration", () => {
  const css = render(`
    :root { --surface: white; }
    .override { --surface: var(--theme, light-dark(white, black)); }
    .card {
      background: linear-gradient(white, var(--surface, var(--missing, light-dark(white, black))));
      border-color: var(--surface, contrast-color(light-dark(white, black)));
      color: rgb(0 0 0 / var(--alpha, light-dark(.5, .8)));
      outline-color: var(--surface);
    }
  `);
  assert.match(css, /\.override \{\n--sc-bd--surface: initial;/);
  assert.match(css, /outline-color: var\(--sc-bd--surface, var\(--surface\)\);/);
  assert.doesNotMatch(css, /background:|border-color:|color: rgb|light-dark/);
});

test("escaped custom property names can precede curly component values", () => {
  const css = render(String.raw`
    :root {
      --escaped\:name: { color: red; };
      --\31 name: { color: blue; };
      --surface: white;
    }
    .card { background: var(--surface); }
  `);
  assert.match(css, /--sc-bg--surface: #14171f;/);
  assert.match(css, /background: var\(--sc-bg--surface, var\(--surface\)\);/);
  assert.doesNotMatch(css, /escaped|name|color:/);
});

test("conditional group rules and CSS nesting preserve order and transform gradients", () => {
  const css = render(`
    @import url("outside.css");
    @layer theme {
      @media (min-width: 600px) {
        @supports (display: grid) {
          @container main (inline-size > 30rem) {
            @scope (.theme) to (.stop) {
              .card/**/.featured[data-brace="}"] {
                background: url("white;#fff.svg") center, linear-gradient(45deg, white, rgba(255, 255, 255, .5) 40%, transparent) !important;
                &:hover { background-image: repeating-radial-gradient(circle, #fff 0px 5px, #aaa 5px 10px); }
                color: #222;
                @media (hover) { & > a { color: blue; } }
                & > .image { background: url(/images/*literal*/white.svg) white /* red */ ! /* priority */ important; }
                outline-color: light-dark(#222, #eee);
                border: 1px solid currentColor;
              }
            }
          }
        }
      }
    }
    @font-face { src: url("red.ttf"); }
    @keyframes motion { from { color: red; translate: 0; } to { color: white; translate: 1px; } }
  `);
  assert.match(css, /@layer theme \{\n@media \(min-width: 600px\) \{\n@supports \(display: grid\) \{\n@container main \(inline-size > 30rem\) \{\n@scope \(\.theme\) to \(\.stop\) \{/);
  assert.ok(css.includes('.card/**/.featured[data-brace="}"] {'));
  assert.ok(css.includes('url("white;#fff.svg") center, linear-gradient(45deg, #14171f, rgba(20, 23, 31, 0.5) 40%, transparent) !important'));
  assert.match(css, /&:hover \{\nbackground-image: repeating-radial-gradient\(circle, #14171f 0px 5px, #[a-f0-9]{6} 5px 10px\);\n\}\ncolor:/);
  assert.match(css, /@media \(hover\) \{\n& > a \{\ncolor:/);
  assert.ok(css.includes("url(/images/*literal*/white.svg) #14171f /* red */ !important"));
  assert.doesNotMatch(css, /@import|@font-face|@keyframes|light-dark|currentColor|outline-color/);
  assert.doesNotMatch(render(".x { background: conic-gradient(white, light-dark(black, white)) }"), /gradient/);
});

test("plain rule records, CSSOM-shaped rules and declaration lists are accepted", () => {
  const rules = [
    { cssText: ":root { --site-bg: white; }" },
    { header: "  @supports (display: grid) \n", rules: [
      { selector: ".tile", declarations: [
        { property: "background", value: "var(--site-bg)" },
        ["text-decoration-color", "blue", "important"],
        { name: "display", value: "grid" },
      ], rules: [{ selectorText: "&:hover", style: { color: "black" } }] },
    ] },
    { header: "  @font-face ", declarations: { color: "red" } },
  ];
  const output = render({ cssRules: rules });
  assert.match(output, /--sc-bg--site-bg: #14171f;/);
  assert.match(output, /@supports \(display: grid\) \{\n\.tile \{\nbackground: var\(--sc-bg--site-bg/);
  assert.match(output, /text-decoration-color: #[0-9a-f]{6} !important;/);
  assert.match(output, /&:hover \{\ncolor: #e8edf5;/);
  assert.doesNotMatch(output, /display: grid;|@font-face/);
  assert.equal(render(".empty { display: block; }"), "@media not print {\n}\n");

  const preludeOutput = render([
    { type: "group", prelude: "@media screen", rules: [
      { selectorText: ":root", declarations: [{ property: "--color-primary-white", value: "#fff" }] },
    ] },
    { selectorText: "html", declarations: [{ property: "background", value: "var(--color-primary-white)" }] },
  ]);
  assert.match(preludeOutput, /@media screen \{\n:root \{\n--sc-bg--color-primary-white: #14171f;/);
  assert.match(preludeOutput, /html \{\nbackground: var\(--sc-bg--color-primary-white/);
});

test("Template IR counts substitutions even when colors are deduplicated and caps at 25,000", () => {
  const sheet = count => ".swatch { background: linear-gradient(" + "white,".repeat(count - 1) + "white); }";
  const atLimit = compileRulesetToIR(sheet(25_000));
  assert.equal(atLimit.overflow, false);
  assert.equal(atLimit.colors.length, 1);
  assert.equal((renderIRToCss(atLimit).match(/#14171f/g) ?? []).length, 25_000);
  const overflow = compileRulesetToIR(sheet(25_001));
  assert.deepEqual(overflow, { overflow: true });
  assert.equal(renderIRToCss(overflow), "");
});

test("prepaint, base tokens and filter CSS wrap for screen use and preserve subframe transparency", () => {
  const config = { mode: "filter", surface: "warm", brightness: 110, contrast: 135,
    sepia: 22, grayscale: 13, imageBrightness: 75 };
  const mapper = createColorMapper(config);
  const curtain = buildPrepaintCurtainCss(config);
  const base = buildBaseTokensCss(config);
  const childBase = buildBaseTokensCss(config, { isSubframe: true });
  const filter = buildFilterModeCss(config);
  const childFilter = buildFilterModeCss(config, { isSubframe: true });
  for (const css of [curtain, base, childBase, filter, childFilter]) {
    assert.match(css, /^@media not print \{/);
  }
  assert.ok(curtain.includes(`background-color: ${mapper.baseBgHex} !important`));
  assert.match(curtain, /color-scheme: dark !important/);
  assert.match(base, /:root \{ color-scheme: dark !important/);
  assert.match(base, /scrollbar-color: var\(--sc-dm-border\) var\(--sc-dm-bg\); background-color: var\(--sc-dm-bg\);/);
  assert.match(base, /--sc-dm-img-brightness: 0\.75/);
  assert.match(base, /filter: brightness\(var\(--sc-dm-img-brightness\)\)/);
  assert.doesNotMatch(childBase.match(/:root \{[^}]*}/)[0], /background-color:/);
  assert.match(filter, /:root \{[^}]*invert\(0\.94\) hue-rotate\(180deg\) brightness\(1\.1\) contrast\(1\.35\) sepia\(0\.22\) grayscale\(0\.13\)/);
  for (const css of [filter, childFilter]) {
    assert.match(css, /:where\(img, video, canvas[^}]*hue-rotate\(180deg\) invert\(0\.94\) brightness\(0\.75\) !important/);
  }
  assert.doesNotMatch(childFilter, /:root|background-color/);
});

test("inline transformations emit only color overrides at important priority, without mutations", () => {
  const values = Object.freeze({
    padding: "20px",
    color: "#000 !important",
    background: 'url("red.svg") no-repeat, linear-gradient(white, transparent)',
    "box-shadow": "0 1px 3px #aaa",
    filter: "blur(10px)",
    "border-color": "light-dark(#222, #ddd)",
    fill: "url(#icon) #333",
  });
  const properties = Object.keys(values);
  const style = Object.freeze({
    length: properties.length,
    item: index => properties[index],
    getPropertyValue: name => values[name].replace(" !important", ""),
    getPropertyPriority: name => name === "color" ? "important" : "",
  });
  const output = transformInlineStyleDeclarations(style);
  assert.equal(output, transformInlineStyleDeclarations(values));
  assert.match(output, /color: #e8edf5 !important;/);
  assert.ok(output.includes('background: url("red.svg") no-repeat, linear-gradient(#14171f, transparent) !important;'));
  assert.match(output, /box-shadow: 0 1px 3px #[a-f0-9]{6} !important;/);
  assert.match(output, /fill: url\(#icon\) #[a-f0-9]{6} !important;/);
  assert.doesNotMatch(output, /padding|blur\(|light-dark|!important !important/);
  assert.equal(values.color, "#000 !important");
  assert.equal(transformInlineStyleDeclarations("margin: 1px; outline-color: currentColor;"), "");
  assert.match(transformInlineStyleDeclarations("color: navy; opaque: var(--unknown);"), /^color: #[a-f0-9]{6} !important;/);
  assert.match(transformInlineStyleDeclarations("--local: white; background: var(--local)"),
    /--sc-bg--local: #14171f !important;\nbackground: var\(--sc-bg--local, var\(--local\)\) !important;/);
});

test("a 3,000-rule template re-emits live slider changes in under 5 ms with compile parity", t => {
  const sheet = CYBERNEWS + Array.from({ length: 3_000 }, (_, i) => {
    const ink = ((i * 15127) & 0xffffff).toString(16).padStart(6, "0");
    return `.tile-${i} { color: #${ink}; background: var(--color-primary-white); border: 1px solid #ddd; }`;
  }).join("\n");
  const ir = compileRulesetToIR(sheet);
  assert.equal(ir.overflow, false);
  assert.ok(ir.colors.length >= 3_000);
  const initial = renderIRToCss(ir);
  const next = { brightness: 95, contrast: 106, sepia: 9 };
  const updated = renderIRToCss(ir, next);
  assert.notEqual(updated, initial);
  assert.equal(updated, render(sheet, next));
  const otherSurface = { ...next, surface: "amoled" };
  assert.equal(renderIRToCss(ir, otherSurface), render(sheet, otherSurface));
  assert.equal(renderIRToCss(ir), initial);

  // Time complete stylesheet strings across distinct slider values after warmup.
  for (let i = 0; i < 8; i++) {
    Buffer.byteLength(renderIRToCss(ir, { ...next, brightness: 93 + i }));
  }
  const times = [];
  for (let i = 0; i < 9; i++) {
    const config = { ...next, brightness: 93 + i };
    const start = performance.now();
    const bytes = Buffer.byteLength(renderIRToCss(ir, config));
    times.push(performance.now() - start);
    assert.ok(bytes > 200_000);
  }
  const median = times.sort((a, b) => a - b)[Math.floor(times.length / 2)];
  t.diagnostic(`Median live-slider re-emit took ${median.toFixed(2)} ms`);
  assert.ok(median < 5, `median slider re-emit took ${median.toFixed(2)} ms`);
});

test("canonicalizeSiteKey fast path matches URL parsing and normalizeDarkConfig is idempotent", () => {
  const cases = [
    ["example.com", "example.com"],
    ["EXAMPLE.COM", "example.com"],
    ["Sub.Example.COM.", "sub.example.com"],
    ["example.com:8443", "example.com"],
    ["https://WWW.Example.ORG:443/path?x=1", "www.example.org"],
    ["192.168.1.5", "192.168.1.5"],
    ["192.168.1.5:8080", "192.168.1.5"],
    ["[::1]", "[::1]"],
    ["[::1]:8000", "[::1]"],
    ["http://[::1]:8000/test", "[::1]"],
    ["münchen.de", "xn--mnchen-3ya.de"],
    ["127.1", "127.0.0.1"],
    ["not a host", null],
    ["about:blank", null],
    ["file:///etc/hosts", null],
    ["", null],
    [null, null],
  ];
  for (const [input, expected] of cases) {
    assert.equal(canonicalizeSiteKey(input), expected, `canonicalizeSiteKey(${JSON.stringify(input)})`);
  }

  const normalized = normalizeDarkConfig({ mode: "dynamic", brightness: 94, contrast: 108, sepia: 5 });
  assert.deepEqual(normalizeDarkConfig(normalized), normalized);
  assert.deepEqual(normalizeDarkConfig(DEFAULT_DARK_CONFIG), DEFAULT_DARK_CONFIG);
  const edited = normalizeDarkConfig({ ...normalized, brightness: 90 });
  assert.notDeepEqual(edited, normalized);
  assert.equal(edited.brightness, 90);
});

test("legacy HTML presentational color attributes map at (0,0,0) author specificity", () => {
  assert.deepEqual(parseLegacyHtmlColor("#f6f6ef"), rgb(246, 246, 239));
  assert.deepEqual(parseLegacyHtmlColor("f6f6ef"), rgb(246, 246, 239));
  assert.deepEqual(parseLegacyHtmlColor("fff"), rgb(255, 255, 255));
  assert.equal(parseLegacyHtmlColor("transparent"), null);
  assert.equal(parseLegacyHtmlColor("not-a-color"), null);

  const attrs = new Map([
    ["bgcolor", new Set(["#f6f6ef", "ff6600"])],
    ["font-color", new Set(["#000000"])],
    ["hr-color", new Set(["#cccccc"])],
    ["body-text", new Set(["#111111"])],
    ["body-link", new Set(["#0000ee"])],
    ["bordercolor", new Set(["#dddddd"])],
  ]);
  const css = buildPresentationalAttrsCss(attrs, DEFAULT_DARK_CONFIG);
  assert.match(css, /:where\(\[bgcolor="#f6f6ef"\]\) \{ background-color: #161920; \}/);
  assert.match(css, /:where\(\[bgcolor="ff6600"\]\) \{ background-color: #b04400; \}/);
  assert.match(css, /:where\(font\[color="#000000"\]\) \{ color: #e8edf5; \}/);
  assert.match(css, /:where\(hr\[color="#cccccc"\]\) \{ background-color: #[0-9a-f]{6}; border-color: #[0-9a-f]{6}; \}/);
  assert.match(css, /:where\(body\[text="#111111"\]\) \{ color: #[0-9a-f]{6}; \}/);
  assert.match(css, /:where\(body\[link="#0000ee"\] :link\) \{ color: #[0-9a-f]{6}; \}/);
  assert.match(css, /:where\(\[bordercolor="#dddddd"\]\) \{ border-color: #[0-9a-f]{6}; \}/);
});

test("cross-scope CSS custom properties bridge document :root to shadow DOM and inline styles", () => {
  // 1) Shadow DOM referencing a custom property defined on document :root
  const shadowRules = ":host { background: var(--color-ui-modalbackground); color: var(--color-ui-fg); }";
  const initialShadowIr = compileRulesetToIR(shadowRules);
  assert.ok(initialShadowIr.unresolvedUses.some(u => u.name === "--color-ui-modalbackground" && u.role === "bg"));

  const docRules = ":root { --color-ui-modalbackground: #ffffff; --color-ui-fg: #111111; }";
  const docIr = compileRulesetToIR(docRules, { externalUses: initialShadowIr.unresolvedUses });
  const docCss = renderIRToCss(docIr, DEFAULT_DARK_CONFIG);
  assert.match(docCss, /--sc-bg--color-ui-modalbackground: #14171f;/);
  assert.match(docCss, /--sc-fg--color-ui-fg: #[0-9a-f]{6};/);

  const shadowIr = compileRulesetToIR(shadowRules, { inheritedVars: docIr.exportedVars });
  const shadowCss = renderIRToCss(shadowIr, DEFAULT_DARK_CONFIG);
  assert.match(shadowCss, /background: var\(--sc-bg--color-ui-modalbackground, var\(--color-ui-modalbackground\)\);/);
  assert.match(shadowCss, /color: var\(--sc-fg--color-ui-fg, var\(--color-ui-fg\)\);/);

  // 2) Inline style defining an alias var consumed by document CSS (GitHub pattern)
  const inlineMap = new Map([
    ["--author-font-color: var(--fgColor-default);", [
      { property: "--author-font-color", value: "var(--fgColor-default)", important: false },
    ]],
    ["color: var(--fgColor-default);", [
      { property: "color", value: "var(--fgColor-default)", important: false },
    ]],
  ]);
  const inlineInfo = collectInlineVarInfo(inlineMap);
  const ghDocCss = ":root { --fgColor-default: #1f2328; } .authorLink { color: var(--author-font-color); }";
  const ghDocIr = compileRulesetToIR(ghDocCss, {
    externalUses: inlineInfo.externalUses,
    externalDefs: inlineInfo.externalDefs,
  });
  const ghDocRendered = renderIRToCss(ghDocIr, DEFAULT_DARK_CONFIG);
  assert.match(ghDocRendered, /--sc-fg--fgColor-default: #[0-9a-f]{6};/);
  assert.match(ghDocRendered, /\.authorLink \{\ncolor: var\(--sc-fg--author-font-color, var\(--author-font-color\)\);/);

  const aliasInline = transformInlineStyleDeclarations(
    inlineMap.get("--author-font-color: var(--fgColor-default);"),
    DEFAULT_DARK_CONFIG,
    { inheritedVars: ghDocIr.exportedVars },
  );
  assert.match(aliasInline, /--sc-fg--author-font-color: var\(--sc-fg--fgColor-default, var\(--fgColor-default\)\) !important;/);

  const directInline = transformInlineStyleDeclarations(
    inlineMap.get("color: var(--fgColor-default);"),
    DEFAULT_DARK_CONFIG,
    { inheritedVars: ghDocIr.exportedVars },
  );
  assert.match(directInline, /color: var\(--sc-fg--fgColor-default, var\(--fgColor-default\)\) !important;/);
});
