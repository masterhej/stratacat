import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  UI_MODES,
  UI_SLIDERS,
  SURFACE_LABELS,
  createDarkModeEditor,
  createDebouncedSaver,
  formatSiteStatus,
  filterSiteRules,
  exportSettingsJson,
} from "../src/ui_shared.mjs";

const PRESETS = Object.freeze({
  midnight: Object.freeze({ bgHex: "#14171f", fgHex: "#e8edf5" }),
  obsidian: Object.freeze({ bgHex: "#181a1b", fgHex: "#e8e6e3" }),
  amoled: Object.freeze({ bgHex: "#000000", fgHex: "#e6e6e6" }),
  slate: Object.freeze({ bgHex: "#1e232b", fgHex: "#e2e8f0" }),
  warm: Object.freeze({ bgHex: "#1c1917", fgHex: "#e7e1d8" }),
});

const CONFIG = Object.freeze({
  mode: "dynamic",
  surface: "midnight",
  bgHex: "#14171f",
  fgHex: "#e8edf5",
  brightness: 100,
  contrast: 104,
  sepia: 7,
  grayscale: 3,
  imageBrightness: 92,
  autoSkipDark: true,
});

class MockStyle {
  constructor() {
    this.values = new Map();
  }

  setProperty(key, value) {
    this.values.set(key, String(value));
  }

  getPropertyValue(key) {
    return this.values.get(key) || "";
  }
}

class MockElement {
  constructor(tagName, ownerDocument) {
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = ownerDocument;
    this.parentNode = null;
    this.children = [];
    this.attributes = Object.create(null);
    this.dataset = Object.create(null);
    this.listeners = Object.create(null);
    this.style = new MockStyle();
    this.className = "";
    this.id = "";
    this.type = "";
    this.name = "";
    this.value = "";
    this.checked = false;
    this.disabled = false;
    this.hidden = false;
    this.textContent = "";
    this.files = [];
  }

  get firstChild() {
    return this.children[0] || null;
  }

  get valueAsNumber() {
    const value = Number(this.value);
    return Number.isFinite(value) ? value : NaN;
  }

  append(...nodes) {
    for (const node of nodes) {
      node.parentNode = this;
      this.children.push(node);
    }
  }

  removeChild(node) {
    const index = this.children.indexOf(node);
    if (index !== -1) {
      this.children.splice(index, 1);
      node.parentNode = null;
    }
    return node;
  }

  remove() {
    if (this.parentNode) {
      this.parentNode.removeChild(this);
    }
  }

  click() {
    this.dispatch("click");
  }

  setAttribute(name, value) {
    const text = String(value);
    this.attributes[name] = text;
    if (name.startsWith("data-")) {
      const key = name.slice(5).replace(/-([a-z])/g, (match, letter) => letter.toUpperCase());
      this.dataset[key] = text;
    }
  }

  getAttribute(name) {
    return Object.hasOwn(this.attributes, name) ? this.attributes[name] : null;
  }

  removeAttribute(name) {
    delete this.attributes[name];
  }

  addEventListener(type, listener) {
    if (!this.listeners[type]) {
      this.listeners[type] = [];
    }
    this.listeners[type].push(listener);
  }

  removeEventListener(type, listener) {
    if (!this.listeners[type]) {
      return;
    }
    this.listeners[type] = this.listeners[type].filter(item => item !== listener);
  }

  dispatch(type) {
    const event = { type, target: this };
    for (const listener of (this.listeners[type] || []).slice()) {
      listener.call(this, event);
    }
  }
}

class MockEventTarget {
  constructor() {
    this.listeners = Object.create(null);
  }

  addEventListener(type, listener) {
    if (!this.listeners[type]) {
      this.listeners[type] = [];
    }
    this.listeners[type].push(listener);
  }

  removeEventListener(type, listener) {
    if (!this.listeners[type]) {
      return;
    }
    this.listeners[type] = this.listeners[type].filter(item => item !== listener);
  }

  dispatch(type) {
    const event = { type, target: this };
    for (const listener of (this.listeners[type] || []).slice()) {
      listener.call(this, event);
    }
  }
}

class MockDocument {
  constructor(defaultView = null) {
    this.ownerDocument = this;
    this.elements = new Map();
    this.body = this.createElement("body");
    this.documentElement = this.createElement("html");
    this.defaultView = defaultView;
  }

  createElement(tagName) {
    return new MockElement(tagName, this);
  }

  createElementNS(namespace, tagName) {
    return new MockElement(tagName, this);
  }

  register(id, tagName = "div") {
    const node = this.createElement(tagName);
    node.id = id;
    this.elements.set(id, node);
    return node;
  }

  getElementById(id) {
    return this.elements.get(id) || null;
  }
}

function descendants(root) {
  const result = [];
  const visit = node => {
    result.push(node);
    for (const child of node.children) {
      visit(child);
    }
  };
  visit(root);
  return result;
}

function byAttribute(root, name) {
  return descendants(root).filter(node => node.getAttribute(name) !== null);
}

function buildEditor() {
  const doc = new MockDocument();
  const root = doc.createElement("div");
  root.id = "test-editor";
  const updates = [];
  const render = createDarkModeEditor(root, PRESETS, (patch, live) => {
    updates.push({ patch, live });
  });
  return { doc, root, render, updates };
}

test("shared UI constants expose the expected frozen metadata", () => {
  assert.deepEqual(UI_MODES, ["dynamic", "filter", "off"]);
  assert.ok(Object.isFrozen(UI_MODES));
  assert.equal(UI_SLIDERS.brightness.min, 50);
  assert.equal(UI_SLIDERS.brightness.max, 150);
  assert.equal(UI_SLIDERS.contrast.min, 50);
  assert.equal(UI_SLIDERS.contrast.max, 150);
  assert.equal(UI_SLIDERS.sepia.min, 0);
  assert.equal(UI_SLIDERS.sepia.max, 100);
  assert.equal(UI_SLIDERS.grayscale.min, 0);
  assert.equal(UI_SLIDERS.grayscale.max, 100);
  assert.equal(UI_SLIDERS.imageBrightness.min, 50);
  assert.equal(UI_SLIDERS.imageBrightness.max, 100);
  assert.deepEqual(SURFACE_LABELS, {
    midnight: "Midnight",
    obsidian: "Obsidian",
    amoled: "AMOLED",
    slate: "Slate",
    warm: "Warm",
  });
});

test("dark mode editor builds Stratacat controls without native mode", () => {
  const { root, updates } = buildEditor();
  const groups = root.children.filter(node => node.className === "brand-darkmode-options");
  assert.equal(groups.length, 3);
  assert.deepEqual(groups.map(node => node.getAttribute("data-field")), ["mode", "surface", "colors"]);

  const modeButtons = byAttribute(root, "data-mode");
  assert.deepEqual(modeButtons.map(node => node.getAttribute("data-mode")), ["dynamic", "filter", "off"]);
  assert.deepEqual(modeButtons.map(node => node.textContent), ["Dynamic", "Filter", "Off"]);
  assert.equal(modeButtons.some(node => node.getAttribute("data-mode") === "native"), false);

  const swatches = byAttribute(root, "data-surface");
  assert.equal(swatches.length, 5);
  assert.deepEqual(swatches.map(node => node.textContent), ["Midnight", "Obsidian", "AMOLED", "Slate", "Warm"]);
  assert.equal(swatches[0].style.getPropertyValue("--swatch-bg"), "#14171f");
  assert.equal(swatches[0].style.getPropertyValue("--swatch-fg"), "#e8edf5");

  const colorInputs = descendants(root).filter(node => node.type === "color");
  assert.deepEqual(colorInputs.map(node => node.name), ["bgHex", "fgHex"]);

  const sliders = descendants(root).filter(node => node.type === "range");
  assert.deepEqual(sliders.map(node => node.name), [
    "brightness",
    "contrast",
    "sepia",
    "grayscale",
    "imageBrightness",
  ]);
  assert.deepEqual(sliders.map(node => [node.min, node.max]), [
    ["50", "150"],
    ["50", "150"],
    ["0", "100"],
    ["0", "100"],
    ["50", "100"],
  ]);

  const skip = descendants(root).find(node => node.name === "autoSkipDark");
  assert.equal(skip.type, "checkbox");

  modeButtons[0].dispatch("click");
  assert.deepEqual(updates[0], { patch: { mode: "dynamic" }, live: undefined });

  swatches[2].dispatch("click");
  assert.deepEqual(updates[1], {
    patch: { surface: "amoled", bgHex: "#000000", fgHex: "#e6e6e6" },
    live: undefined,
  });

  colorInputs[0].value = "#101010";
  colorInputs[0].dispatch("input");
  assert.deepEqual(updates[2], {
    patch: { surface: "custom", bgHex: "#101010" },
    live: true,
  });
  colorInputs[0].dispatch("change");
  assert.deepEqual(updates[3], {
    patch: { surface: "custom", bgHex: "#101010" },
    live: false,
  });

  sliders[0].value = "121";
  sliders[0].dispatch("input");
  assert.deepEqual(updates[4], { patch: { brightness: 121 }, live: true });
  sliders[0].dispatch("change");
  assert.deepEqual(updates[5], { patch: { brightness: 121 }, live: false });

  skip.checked = true;
  skip.dispatch("change");
  assert.deepEqual(updates[6], { patch: { autoSkipDark: true }, live: undefined });
});

test("editor render synchronizes control state and disabled state", () => {
  const { root, render } = buildEditor();
  const config = {
    ...CONFIG,
    mode: "filter",
    surface: "slate",
    brightness: 120,
    contrast: 90,
    sepia: 15,
    grayscale: 5,
    imageBrightness: 80,
    autoSkipDark: false,
  };
  render(config, { disabled: true });

  const modeButtons = byAttribute(root, "data-mode");
  assert.deepEqual(modeButtons.map(node => node.getAttribute("aria-pressed")), ["false", "true", "false"]);
  const swatches = byAttribute(root, "data-surface");
  assert.deepEqual(swatches.map(node => node.getAttribute("aria-pressed")), ["false", "false", "false", "true", "false"]);

  const colorInputs = descendants(root).filter(node => node.type === "color");
  assert.deepEqual(colorInputs.map(node => node.value), ["#14171f", "#e8edf5"]);
  const sliders = descendants(root).filter(node => node.type === "range");
  assert.deepEqual(sliders.map(node => node.value), ["120", "90", "15", "5", "80"]);
  const readouts = descendants(root).filter(node => node.className === "brand-darkmode-readout");
  assert.deepEqual(readouts.map(node => node.textContent), ["120%", "90%", "15%", "5%", "80%"]);

  const skip = descendants(root).find(node => node.name === "autoSkipDark");
  assert.equal(skip.checked, false);
  const controls = descendants(root).filter(node => node.tagName === "BUTTON" || node.tagName === "INPUT");
  assert.ok(controls.length > 0);
  assert.ok(controls.every(node => node.disabled === true));
  assert.ok(controls.every(node => node.getAttribute("aria-disabled") === "true"));

  render({ ...config, mode: "off", autoSkipDark: true }, { disabled: false });
  assert.deepEqual(modeButtons.map(node => node.getAttribute("aria-pressed")), ["false", "false", "true"]);
  assert.equal(skip.checked, true);
  assert.ok(controls.every(node => node.disabled === false));

  render({ brightness: null, contrast: "", sepia: undefined, grayscale: 25, imageBrightness: 0 }, { disabled: false });
  assert.deepEqual(sliders.map(node => node.value), ["120", "90", "15", "25", "0"]);
  assert.deepEqual(readouts.map(node => node.textContent), ["120%", "90%", "15%", "25%", "0%"]);
});

test("debounced saver previews only live drags, coalesces saves, and flushes once", () => {
  const events = [];
  const timers = new Map();
  let nextTimer = 0;
  const saver = createDebouncedSaver({
    delayMs: 200,
    onPreview: value => events.push(["preview", value]),
    onSave: value => events.push(["save", value]),
    setTimer(callback, delay) {
      const id = ++nextTimer;
      timers.set(id, { callback, delay });
      return id;
    },
    clearTimer(id) {
      timers.delete(id);
    },
  });

  saver({ brightness: 110 }, true);
  saver({ brightness: 120 }, true);
  assert.deepEqual(events, [
    ["preview", { brightness: 110 }],
    ["preview", { brightness: 120 }],
  ]);
  assert.equal(saver.pending, true);
  assert.equal(timers.size, 1);
  assert.equal(Array.from(timers.values())[0].delay, 200);

  const timer = Array.from(timers.entries())[0];
  timers.delete(timer[0]);
  timer[1].callback();
  assert.deepEqual(events[2], ["save", { brightness: 120 }]);
  assert.equal(saver.pending, false);

  saver({ contrast: 95 }, true);
  assert.equal(timers.size, 1);
  saver.flush();
  assert.deepEqual(events[3], ["preview", { contrast: 95 }]);
  assert.deepEqual(events[4], ["save", { contrast: 95 }]);
  assert.equal(timers.size, 0);

  saver({ sepia: 8 }, false);
  assert.deepEqual(events[5], ["save", { sepia: 8 }]);
  saver({ mode: "filter" });
  assert.deepEqual(events[6], ["save", { mode: "filter" }]);
  saver.flush();
  assert.equal(events.length, 7);
});

test("site status formatting covers unsupported, skipped, fallback, source, local file, and off states", () => {
  assert.deepEqual(formatSiteStatus({ eligible: false }), {
    text: "Unsupported page",
    tone: "inactive",
  });
  assert.deepEqual(formatSiteStatus({ eligible: true, config: CONFIG, autoSkipped: true }), {
    text: "Auto-skipped (already dark)",
    tone: "notice",
  });
  assert.deepEqual(formatSiteStatus({ eligible: true, config: CONFIG, overflowFallback: true }), {
    text: "Active (Filter fallback)",
    tone: "warning",
  });
  assert.deepEqual(formatSiteStatus({ eligible: true, config: CONFIG, source: "site" }), {
    text: "Active (Site rule)",
    tone: "active",
  });
  assert.deepEqual(formatSiteStatus({ eligible: true, config: CONFIG, source: "global" }), {
    text: "Active (Global)",
    tone: "active",
  });
  assert.deepEqual(formatSiteStatus({ eligible: true, siteKey: "", config: CONFIG, source: "global" }), {
    text: "Active (Global, local file)",
    tone: "active",
  });
  assert.deepEqual(formatSiteStatus({ eligible: true, siteKey: "", config: { ...CONFIG, mode: "off" }, source: "global" }), {
    text: "Off (Global, local file)",
    tone: "inactive",
  });
  assert.deepEqual(formatSiteStatus({ eligible: true, config: { ...CONFIG, mode: "off" }, source: "site" }), {
    text: "Off",
    tone: "inactive",
  });
});

test("site rule filtering is case-insensitive and lexicographically sorted", () => {
  const rules = {
    "zeta.example.com": { mode: "off" },
    "alpha.example.com": { mode: "dynamic" },
    "News.example.org": { mode: "filter" },
  };
  assert.deepEqual(filterSiteRules(rules, "EXAMPLE"), [
    ["alpha.example.com", { mode: "dynamic" }],
    ["News.example.org", { mode: "filter" }],
    ["zeta.example.com", { mode: "off" }],
  ]);
  assert.deepEqual(filterSiteRules(rules, "news"), [
    ["News.example.org", { mode: "filter" }],
  ]);
  assert.equal(filterSiteRules(rules, "missing").length, 0);
});

test("settings export is deterministic, pretty printed, and schema ordered", () => {
  const output = exportSettingsJson({
    globalDefault: {
      autoSkipDark: true,
      imageBrightness: 92,
      grayscale: 0,
      sepia: 0,
      contrast: 100,
      brightness: 100,
      fgHex: "#e8edf5",
      bgHex: "#14171f",
      surface: "midnight",
      mode: "dynamic",
      extra: "removed",
    },
    siteRules: {
      "z.example.com": { mode: "off", surface: "warm", fgHex: "#e7e1d8", bgHex: "#1c1917" },
      "a.example.com": { mode: "filter", surface: "slate", fgHex: "#e2e8f0", bgHex: "#1e232b" },
    },
  });
  const expected = JSON.stringify({
    version: 1,
    globalDefault: {
      mode: "dynamic",
      surface: "midnight",
      bgHex: "#14171f",
      fgHex: "#e8edf5",
      brightness: 100,
      contrast: 100,
      sepia: 0,
      grayscale: 0,
      imageBrightness: 92,
      autoSkipDark: true,
    },
    siteRules: {
      "a.example.com": {
        mode: "filter",
        surface: "slate",
        bgHex: "#1e232b",
        fgHex: "#e2e8f0",
      },
      "z.example.com": {
        mode: "off",
        surface: "warm",
        bgHex: "#1c1917",
        fgHex: "#e7e1d8",
      },
    },
  }, null, 2);
  assert.equal(output, expected);
  assert.equal(output.includes("extra"), false);
  assert.ok(output.indexOf("a.example.com") < output.indexOf("z.example.com"));
});

const extensionRoot = fileURLToPath(new URL("../", import.meta.url));

async function collectFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...await collectFiles(fullPath));
    } else if (entry.isFile()) {
      files.push(fullPath);
    }
  }
  return files;
}

function assertSvgWellFormed(source, fileName) {
  assert.match(source, /^\s*<svg(?:\s|>)/, fileName + " must start with an svg element");
  assert.match(source, /<\/svg>\s*$/, fileName + " must end with an svg close tag");
  const stack = [];
  const tagPattern = /<\s*(\/)?\s*([A-Za-z_][\w:.-]*)((?:"[^"]*"|'[^']*'|[^<>"'])*)>/g;
  for (const match of source.matchAll(tagPattern)) {
    const raw = match[0];
    const closing = Boolean(match[1]);
    const name = match[2];
    const selfClosing = /\/\s*>$/.test(raw);
    if (closing) {
      assert.equal(stack.pop(), name, fileName + " has mismatched XML tags");
    } else if (!selfClosing) {
      stack.push(name);
    }
  }
  assert.deepEqual(stack, [], fileName + " has unclosed XML tags");
}

test("packaging audit rejects unsafe constructs, em dashes, local paths, and inline scripts", async () => {
  const files = (await collectFiles(extensionRoot)).sort();
  assert.ok(files.length >= 12);
  assert.equal(files.some(file => file.includes("node_modules")), false);
  assert.equal(files.some(file => path.basename(file) === "package.json"), false);

  const tokens = [
    "in" + "nerHTML",
    "out" + "erHTML",
    "document" + ".write",
  ];
  const forbiddenPatterns = [
    new RegExp("\\be" + "val\\s*\\("),
    new RegExp("\\b(?:new\\s+)?Fun" + "ction\\s*\\("),
  ];
  assert.equal(forbiddenPatterns[0].test("evaluate(x)"), false);
  assert.equal(forbiddenPatterns[0].test("e" + "val(x)"), true);
  assert.equal(forbiddenPatterns[1].test("function sample() {}"), false);
  assert.equal(forbiddenPatterns[1].test("Fun" + "ction('return 1')"), true);
  assert.equal(forbiddenPatterns[1].test("new Fun" + "ction('return 1')"), true);
  const homePrefix = "/" + "home/";
  const usersPrefix = "/" + "Users/";

  for (const file of files) {
    const source = await readFile(file, "utf8");
    for (const token of tokens) {
      assert.equal(source.includes(token), false, path.basename(file) + " contains a forbidden construct");
    }
    for (const pattern of forbiddenPatterns) {
      assert.equal(pattern.test(source), false, path.basename(file) + " contains a forbidden call");
    }
    assert.equal(source.includes("\u2014"), false, path.basename(file) + " contains a Unicode em dash");
    assert.equal(source.includes(homePrefix), false, path.basename(file) + " contains a local home path");
    assert.equal(source.includes(usersPrefix), false, path.basename(file) + " contains a local user path");
  }

  for (const [fileName, scriptName] of [["popup.html", "popup.js"], ["options.html", "options.js"]]) {
    const html = await readFile(path.join(extensionRoot, "src", fileName), "utf8");
    const scriptTags = html.match(/<script\b[^>]*>[\s\S]*?<\/script>/gi) || [];
    assert.equal(scriptTags.length, 3, fileName + " must load exactly three classic scripts");
    for (const tag of scriptTags) {
      assert.match(tag, /<script\b[^>]*\bsrc\s*=\s*"[^"]+"[^>]*>/i, fileName + " has a script without src");
      const body = tag.replace(/^<script\b[^>]*>/i, "").replace(/<\/script>$/i, "");
      assert.equal(body.trim(), "", fileName + " has inline script content");
    }
    const sources = scriptTags.map(tag => tag.match(/\bsrc\s*=\s*"([^"]+)"/i)[1]);
    assert.deepEqual(sources, ["../lib/dark-core.js", "ui_shared.js", scriptName]);
  }
});

test("svg icons are well formed and use the required sizes", async () => {
  const iconsDirectory = path.join(extensionRoot, "icons");
  const iconFiles = (await readdir(iconsDirectory)).filter(name => name.endsWith(".svg")).sort();
  assert.deepEqual(iconFiles, ["icon.svg", "toolbar-moon.svg", "toolbar-sun.svg"]);
  for (const fileName of iconFiles) {
    const source = await readFile(path.join(iconsDirectory, fileName), "utf8");
    assertSvgWellFormed(source, fileName);
    if (fileName === "icon.svg") {
      assert.match(source, /width="96"/);
      assert.match(source, /height="96"/);
      assert.ok(source.includes("#14171f"));
      assert.ok(source.includes("#7c5cff"));
    } else {
      assert.match(source, /width="16"/);
      assert.match(source, /height="16"/);
    }
  }
  const sun = await readFile(path.join(iconsDirectory, "toolbar-sun.svg"), "utf8");
  const moon = await readFile(path.join(iconsDirectory, "toolbar-moon.svg"), "utf8");
  assert.ok(sun.includes("M8 1.5V3.1M8 12.9V14.5"));
  assert.ok(sun.includes("#d97706"));
  assert.ok(moon.includes("M13.5 9.5A5.45 5.45"));
  assert.ok(moon.includes("#8b73ff"));
});

test("popup and options styling keeps the sharp Stratacat studio shell", async () => {
  const popupCss = await readFile(path.join(extensionRoot, "src", "popup.css"), "utf8");
  const optionsCss = await readFile(path.join(extensionRoot, "src", "options.css"), "utf8");
  for (const css of [popupCss, optionsCss]) {
    assert.match(css, /--accent:\s*#7c5cff/);
    assert.match(css, /--error:\s*#b3261e/);
    assert.match(css, /--error:\s*#ff8f88/);
    assert.match(css, /color-scheme:\s*dark light/);
    assert.match(css, /border-radius:\s*0px/);
    assert.match(css, /::-moz-color-swatch[\s\S]*border-radius:\s*0px/);
    assert.match(css, /::-moz-range-track[\s\S]*border-radius:\s*0px/);
    assert.match(css, /::-moz-range-thumb[\s\S]*border-radius:\s*0px/);
    assert.match(css, /::-moz-range-progress[\s\S]*border-radius:\s*0px/);
    assert.match(css, /@media \(prefers-color-scheme: dark\)/);
  }
  assert.match(popupCss, /color:\s*var\(--error\)/);
  assert.match(popupCss, /width:\s*310px/);
});

const SHARED_UI = {
  UI_MODES,
  UI_SLIDERS,
  SURFACE_LABELS,
  createDarkModeEditor,
  createDebouncedSaver,
  formatSiteStatus,
  filterSiteRules,
  exportSettingsJson,
};

function createFakeTimers() {
  const timers = new Map();
  let nextId = 0;
  return {
    timers,
    setTimer(callback, delay) {
      const id = ++nextId;
      timers.set(id, { callback, delay });
      return id;
    },
    clearTimer(id) {
      timers.delete(id);
    },
    runAll() {
      const entries = Array.from(timers.entries());
      timers.clear();
      for (const [, entry] of entries) {
        entry.callback();
      }
    },
  };
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks() {
  await new Promise(resolve => setImmediate(resolve));
}

async function loadControllers() {
  if (typeof globalThis.initPopup !== "function") {
    await import("../src/popup.js");
  }
  if (typeof globalThis.initOptions !== "function") {
    await import("../src/options.js");
  }
  return {
    initPopup: globalThis.initPopup,
    initOptions: globalThis.initOptions,
  };
}

function buildPopupFixture(handler) {
  const hostWindow = new MockEventTarget();
  const doc = new MockDocument(hostWindow);
  const nodes = {
    scopeSite: doc.register("scope-site", "button"),
    scopeGlobal: doc.register("scope-global", "button"),
    hostname: doc.register("popup-hostname", "strong"),
    status: doc.register("popup-status", "span"),
    enabled: doc.register("site-enabled", "input"),
    editor: doc.register("popup-editor", "div"),
    message: doc.register("popup-message", "p"),
    reset: doc.register("reset-site", "button"),
    openOptions: doc.register("open-options", "button"),
  };
  const timers = createFakeTimers();
  const messages = [];
  const browserApi = {
    runtime: {
      sendMessage(message) {
        messages.push(message);
        return Promise.resolve().then(() => handler(message, messages));
      },
      openOptionsPage() {
        messages.push({ type: "OPEN_OPTIONS_PAGE" });
        return Promise.resolve();
      },
    },
  };
  return { hostWindow, doc, nodes, timers, messages, browserApi };
}

function buildOptionsFixture(handler) {
  const hostWindow = new MockEventTarget();
  const doc = new MockDocument(hostWindow);
  const nodes = {
    editor: doc.register("global-editor", "div"),
    globalStatus: doc.register("global-status", "p"),
    search: doc.register("rule-search", "input"),
    rulesBody: doc.register("site-rules-body", "tbody"),
    rulesEmpty: doc.register("rules-empty", "p"),
    rulesStatus: doc.register("rules-status", "p"),
    exportButton: doc.register("export-json", "button"),
    importFile: doc.register("import-file", "input"),
    importText: doc.register("import-text", "textarea"),
    importButton: doc.register("import-json", "button"),
    backupStatus: doc.register("backup-status", "p"),
  };
  const timers = createFakeTimers();
  const messages = [];
  const browserApi = {
    runtime: {
      sendMessage(message) {
        messages.push(message);
        return Promise.resolve().then(() => handler(message, messages));
      },
    },
  };
  return { hostWindow, doc, nodes, timers, messages, browserApi };
}

test("initPopup keeps state.ready false and editors disabled when initial refresh fails", async () => {
  const { initPopup } = await loadControllers();
  const fixture = buildPopupFixture(message => {
    if (message.type === "GET_TAB_STATE") {
      throw new Error("Background unavailable");
    }
    return { ok: true };
  });

  const controller = initPopup({
    doc: fixture.doc,
    browserApi: fixture.browserApi,
    ui: SHARED_UI,
    presets: PRESETS,
    hostWindow: fixture.hostWindow,
    setTimer: fixture.timers.setTimer,
    clearTimer: fixture.timers.clearTimer,
  });
  await controller.ready;

  assert.equal(controller.getState().ready, false);
  assert.equal(fixture.nodes.enabled.disabled, true);
  assert.equal(fixture.nodes.reset.disabled, true);
  assert.equal(fixture.nodes.message.textContent, "Background unavailable");
  assert.equal(fixture.nodes.message.getAttribute("data-tone"), "error");

  const editorControls = descendants(fixture.nodes.editor).filter(node => node.tagName === "BUTTON" || node.tagName === "INPUT");
  assert.ok(editorControls.length > 0);
  assert.ok(editorControls.every(node => node.disabled === true));

  byAttribute(fixture.nodes.editor, "data-mode")[1].dispatch("click");
  fixture.nodes.scopeGlobal.dispatch("click");
  assert.ok(editorControls.every(node => node.disabled === true));
  byAttribute(fixture.nodes.editor, "data-mode")[1].dispatch("click");
  await flushMicrotasks();
  assert.deepEqual(fixture.messages.map(m => m.type), ["GET_TAB_STATE"]);
  controller.destroy();
});

test("initPopup reflects site draft, skips preview on non-live clicks, and clears failed drafts", async () => {
  const { initPopup } = await loadControllers();
  const siteSaveDeferred = createDeferred();
  const globalSaveDeferred = createDeferred();
  const tabState = {
    ok: true,
    tabId: 12,
    eligible: true,
    siteKey: "example.com",
    url: "https://example.com/",
    config: { ...CONFIG },
    globalDefault: { ...CONFIG },
    hasSiteRule: false,
    source: "global",
    autoSkipped: false,
    overflowFallback: false,
    presets: PRESETS,
  };

  const fixture = buildPopupFixture(message => {
    if (message.type === "GET_TAB_STATE") {
      return tabState;
    }
    if (message.type === "PREVIEW_SITE") {
      return { ok: true, config: message.config };
    }
    if (message.type === "SET_SITE_CONFIG") {
      return siteSaveDeferred.promise;
    }
    if (message.type === "SET_GLOBAL_DEFAULT") {
      return globalSaveDeferred.promise;
    }
    return { ok: true };
  });

  const controller = initPopup({
    doc: fixture.doc,
    browserApi: fixture.browserApi,
    ui: SHARED_UI,
    presets: PRESETS,
    hostWindow: fixture.hostWindow,
    setTimer: fixture.timers.setTimer,
    clearTimer: fixture.timers.clearTimer,
  });
  await controller.ready;

  assert.equal(fixture.nodes.enabled.checked, true);
  assert.equal(fixture.nodes.reset.disabled, true);
  assert.equal(fixture.nodes.status.textContent, "Active (Global)");

  const brightnessSlider = descendants(fixture.nodes.editor).find(node => node.name === "brightness");
  brightnessSlider.value = "125";
  brightnessSlider.dispatch("input");
  await flushMicrotasks();

  assert.equal(fixture.messages.some(m => m.type === "PREVIEW_SITE"), true);
  assert.equal(fixture.messages.some(m => m.type === "SET_SITE_CONFIG"), false);
  assert.equal(fixture.nodes.reset.disabled, false);
  assert.equal(fixture.nodes.status.textContent, "Active (Site rule)");

  const previewsBeforeClick = fixture.messages.filter(m => m.type === "PREVIEW_SITE").length;
  byAttribute(fixture.nodes.editor, "data-mode")[2].dispatch("click");
  await flushMicrotasks();

  assert.equal(fixture.messages.filter(m => m.type === "PREVIEW_SITE").length, previewsBeforeClick);
  assert.equal(fixture.messages.filter(m => m.type === "SET_SITE_CONFIG").length, 1);
  assert.equal(fixture.nodes.enabled.checked, false);
  assert.equal(fixture.nodes.status.textContent, "Off");

  siteSaveDeferred.reject(new Error("Site save failed"));
  await flushMicrotasks();

  assert.equal(controller.getState().drafts.site, null);
  assert.equal(fixture.nodes.enabled.checked, true);
  assert.equal(fixture.nodes.status.textContent, "Active (Global)");
  assert.equal(fixture.nodes.reset.disabled, true);
  assert.equal(fixture.nodes.message.textContent, "Site save failed");

  fixture.nodes.scopeGlobal.dispatch("click");
  byAttribute(fixture.nodes.editor, "data-mode")[2].dispatch("click");
  await flushMicrotasks();
  assert.equal(controller.getState().drafts.global.mode, "off");

  globalSaveDeferred.reject(new Error("Global save failed"));
  await flushMicrotasks();
  assert.equal(controller.getState().drafts.global, null);
  assert.equal(byAttribute(fixture.nodes.editor, "data-mode")[0].getAttribute("aria-pressed"), "true");
  assert.equal(byAttribute(fixture.nodes.editor, "data-mode")[2].getAttribute("aria-pressed"), "false");
  assert.equal(fixture.nodes.message.textContent, "Global save failed");
  controller.destroy();
});

test("initPopup syncs state.config from full storage SET_GLOBAL_DEFAULT response without tab config", async () => {
  const { initPopup } = await loadControllers();
  const filterCfg = { ...CONFIG, mode: "filter" };
  const fixture = buildPopupFixture(message => {
    if (message.type === "GET_TAB_STATE") {
      return {
        ok: true,
        tabId: 3,
        eligible: true,
        siteKey: "example.com",
        url: "https://example.com/",
        config: { ...CONFIG },
        globalDefault: { ...CONFIG },
        hasSiteRule: false,
        source: "global",
        presets: PRESETS,
      };
    }
    if (message.type === "SET_GLOBAL_DEFAULT") {
      return {
        ok: true,
        globalDefault: filterCfg,
        state: { version: 1, globalDefault: filterCfg, siteRules: {} },
      };
    }
    return { ok: true };
  });

  const controller = initPopup({
    doc: fixture.doc,
    browserApi: fixture.browserApi,
    ui: SHARED_UI,
    presets: PRESETS,
    hostWindow: fixture.hostWindow,
    setTimer: fixture.timers.setTimer,
    clearTimer: fixture.timers.clearTimer,
  });
  await controller.ready;

  fixture.nodes.scopeGlobal.dispatch("click");
  byAttribute(fixture.nodes.editor, "data-mode")[1].dispatch("click");
  await flushMicrotasks();

  const snapshot = controller.getState();
  assert.equal(snapshot.globalDefault.mode, "filter");
  assert.equal(snapshot.config.mode, "filter");
  assert.equal(snapshot.eligible, true);
  assert.equal(snapshot.siteKey, "example.com");

  fixture.nodes.scopeSite.dispatch("click");
  assert.equal(byAttribute(fixture.nodes.editor, "data-mode")[1].getAttribute("aria-pressed"), "true");
  controller.destroy();
});

test("initPopup orders TOGGLE_SITE after flush, preserves global drafts on reset, and flushes on pagehide", async () => {
  const { initPopup } = await loadControllers();
  const events = [];
  const siteSaveDeferred = createDeferred();
  const globalSaveDeferred = createDeferred();
  let currentSiteRule = true;

  const fixture = buildPopupFixture(message => {
    events.push(message.type);
    if (message.type === "GET_TAB_STATE") {
      return {
        ok: true,
        tabId: 5,
        eligible: true,
        siteKey: "example.com",
        url: "https://example.com/",
        config: { ...CONFIG },
        globalDefault: { ...CONFIG },
        hasSiteRule: currentSiteRule,
        source: "site",
        presets: PRESETS,
      };
    }
    if (message.type === "PREVIEW_SITE") {
      return { ok: true, config: message.config };
    }
    if (message.type === "SET_SITE_CONFIG") {
      return siteSaveDeferred.promise;
    }
    if (message.type === "TOGGLE_SITE") {
      return {
        ok: true,
        state: {
          tabId: 5,
          eligible: true,
          siteKey: "example.com",
          config: { ...CONFIG, mode: "off" },
          globalDefault: { ...CONFIG },
          hasSiteRule: true,
          source: "site",
        },
      };
    }
    if (message.type === "SET_GLOBAL_DEFAULT") {
      return globalSaveDeferred.promise;
    }
    if (message.type === "RESET_SITE_CONFIG") {
      currentSiteRule = false;
      return {
        ok: true,
        state: {
          tabId: 5,
          eligible: true,
          siteKey: "example.com",
          config: { ...CONFIG, brightness: 130 },
          globalDefault: { ...CONFIG, brightness: 130 },
          hasSiteRule: false,
          source: "global",
        },
      };
    }
    return { ok: true };
  });

  const controller = initPopup({
    doc: fixture.doc,
    browserApi: fixture.browserApi,
    ui: SHARED_UI,
    presets: PRESETS,
    hostWindow: fixture.hostWindow,
    setTimer: fixture.timers.setTimer,
    clearTimer: fixture.timers.clearTimer,
  });
  await controller.ready;

  const brightnessSlider = descendants(fixture.nodes.editor).find(node => node.name === "brightness");
  brightnessSlider.value = "120";
  brightnessSlider.dispatch("input");
  fixture.nodes.enabled.dispatch("change");
  await flushMicrotasks();

  assert.equal(events.includes("SET_SITE_CONFIG"), true);
  assert.equal(events.includes("TOGGLE_SITE"), false);

  siteSaveDeferred.resolve({
    ok: true,
    state: {
      tabId: 5,
      eligible: true,
      siteKey: "example.com",
      config: { ...CONFIG, brightness: 120 },
      globalDefault: { ...CONFIG },
      hasSiteRule: true,
      source: "site",
    },
  });
  await flushMicrotasks();

  assert.ok(events.indexOf("SET_SITE_CONFIG") < events.indexOf("TOGGLE_SITE"));

  events.length = 0;
  fixture.nodes.scopeGlobal.dispatch("click");
  brightnessSlider.value = "130";
  brightnessSlider.dispatch("input");
  fixture.nodes.reset.dispatch("click");
  await flushMicrotasks();

  assert.equal(events.includes("SET_GLOBAL_DEFAULT"), true);
  assert.equal(events.includes("RESET_SITE_CONFIG"), false);
  assert.equal(controller.getState().drafts.global.brightness, 130);

  globalSaveDeferred.resolve({
    ok: true,
    globalDefault: { ...CONFIG, brightness: 130 },
  });
  await flushMicrotasks();

  assert.ok(events.indexOf("SET_GLOBAL_DEFAULT") < events.indexOf("RESET_SITE_CONFIG"));
  assert.equal(controller.getState().drafts.global, null);

  events.length = 0;
  fixture.nodes.scopeSite.dispatch("click");
  brightnessSlider.value = "140";
  brightnessSlider.dispatch("input");
  assert.equal(fixture.timers.timers.size, 1);
  fixture.hostWindow.dispatch("pagehide");
  await flushMicrotasks();

  assert.equal(fixture.timers.timers.size, 0);
  assert.equal(events.includes("SET_SITE_CONFIG"), true);
  controller.destroy();
});

test("initPopup cancels pending site save on reset without dropping global state", async () => {
  const { initPopup } = await loadControllers();
  const fixture = buildPopupFixture(message => {
    if (message.type === "GET_TAB_STATE") {
      return {
        ok: true,
        tabId: 6,
        eligible: true,
        siteKey: "example.com",
        url: "https://example.com/",
        config: { ...CONFIG },
        globalDefault: { ...CONFIG },
        hasSiteRule: true,
        source: "site",
        presets: PRESETS,
      };
    }
    if (message.type === "RESET_SITE_CONFIG") {
      return {
        ok: true,
        state: {
          tabId: 6,
          eligible: true,
          siteKey: "example.com",
          config: { ...CONFIG },
          globalDefault: { ...CONFIG },
          hasSiteRule: false,
          source: "global",
        },
      };
    }
    return { ok: true };
  });

  const controller = initPopup({
    doc: fixture.doc,
    browserApi: fixture.browserApi,
    ui: SHARED_UI,
    presets: PRESETS,
    hostWindow: fixture.hostWindow,
    setTimer: fixture.timers.setTimer,
    clearTimer: fixture.timers.clearTimer,
  });
  await controller.ready;

  const brightnessSlider = descendants(fixture.nodes.editor).find(node => node.name === "brightness");
  brightnessSlider.value = "142";
  brightnessSlider.dispatch("input");
  assert.equal(fixture.timers.timers.size, 1);

  fixture.nodes.reset.dispatch("click");
  fixture.timers.runAll();
  await flushMicrotasks();

  assert.equal(fixture.messages.some(m => m.type === "SET_SITE_CONFIG"), false);
  assert.equal(fixture.messages.some(m => m.type === "RESET_SITE_CONFIG"), true);
  assert.equal(controller.getState().drafts.site, null);
  controller.destroy();
});

test("initPopup disables site controls on file:// pages while keeping global editing active", async () => {
  const { initPopup } = await loadControllers();
  const filterCfg = { ...CONFIG, mode: "filter" };
  const fixture = buildPopupFixture(message => {
    if (message.type === "GET_TAB_STATE") {
      return {
        ok: true,
        tabId: 7,
        eligible: true,
        siteKey: "",
        url: "file:///tmp/index.html",
        config: { ...CONFIG },
        globalDefault: { ...CONFIG },
        hasSiteRule: false,
        source: "global",
        presets: PRESETS,
      };
    }
    if (message.type === "SET_GLOBAL_DEFAULT") {
      return { ok: true, globalDefault: filterCfg };
    }
    return { ok: true };
  });

  const controller = initPopup({
    doc: fixture.doc,
    browserApi: fixture.browserApi,
    ui: SHARED_UI,
    presets: PRESETS,
    hostWindow: fixture.hostWindow,
    setTimer: fixture.timers.setTimer,
    clearTimer: fixture.timers.clearTimer,
  });
  await controller.ready;

  assert.equal(fixture.nodes.hostname.textContent, "Local file");
  assert.equal(fixture.nodes.status.textContent, "Active (Global, local file)");
  assert.equal(fixture.nodes.enabled.disabled, true);
  assert.equal(fixture.nodes.reset.disabled, true);
  const editorControls = descendants(fixture.nodes.editor).filter(node => node.tagName === "BUTTON" || node.tagName === "INPUT");
  assert.ok(editorControls.every(node => node.disabled === true));

  byAttribute(fixture.nodes.editor, "data-mode")[1].dispatch("click");
  fixture.nodes.enabled.dispatch("change");
  await flushMicrotasks();
  assert.deepEqual(fixture.messages.map(m => m.type), ["GET_TAB_STATE"]);

  fixture.nodes.scopeGlobal.dispatch("click");
  assert.ok(editorControls.every(node => node.disabled === false));
  byAttribute(fixture.nodes.editor, "data-mode")[1].dispatch("click");
  await flushMicrotasks();

  assert.equal(fixture.messages.some(m => m.type === "SET_GLOBAL_DEFAULT"), true);
  assert.equal(controller.getState().config.mode, "filter");
  controller.destroy();
});

test("initOptions keeps state.ready false on failed initial load", async () => {
  const { initOptions } = await loadControllers();
  const fixture = buildOptionsFixture(message => {
    if (message.type === "GET_ALL_STATE") {
      throw new Error("Storage offline");
    }
    return { ok: true };
  });

  const controller = initOptions({
    doc: fixture.doc,
    browserApi: fixture.browserApi,
    ui: SHARED_UI,
    presets: PRESETS,
    hostWindow: fixture.hostWindow,
    setTimer: fixture.timers.setTimer,
    clearTimer: fixture.timers.clearTimer,
  });
  await controller.ready;

  assert.equal(controller.getState().ready, false);
  assert.equal(fixture.nodes.globalStatus.textContent, "Storage offline");
  assert.equal(fixture.nodes.globalStatus.getAttribute("data-tone"), "error");
  const editorControls = descendants(fixture.nodes.editor).filter(node => node.tagName === "BUTTON" || node.tagName === "INPUT");
  assert.ok(editorControls.length > 0);
  assert.ok(editorControls.every(node => node.disabled === true));

  byAttribute(fixture.nodes.editor, "data-mode")[1].dispatch("click");
  await flushMicrotasks();
  assert.deepEqual(fixture.messages.map(m => m.type), ["GET_ALL_STATE"]);
  controller.destroy();
});

test("initOptions accepts flat payloads, clears failed global draft, cancels pending save before import, and flushes on pagehide", async () => {
  const { initOptions } = await loadControllers();
  const failedSave = createDeferred();
  const importedState = {
    version: 1,
    globalDefault: { ...CONFIG, mode: "filter", brightness: 112 },
    siteRules: { "docs.example.org": { ...CONFIG, mode: "off" } },
  };

  const fixture = buildOptionsFixture(message => {
    if (message.type === "GET_ALL_STATE") {
      return {
        ok: true,
        version: 1,
        globalDefault: { ...CONFIG },
        siteRules: { "example.com": { ...CONFIG, mode: "off" } },
        presets: PRESETS,
      };
    }
    if (message.type === "SET_GLOBAL_DEFAULT") {
      if (message.config.mode === "filter") {
        return failedSave.promise;
      }
      return { ok: true, globalDefault: message.config };
    }
    if (message.type === "SET_SITE_RULE") {
      return { ok: true, siteRules: { [message.siteKey]: message.config } };
    }
    if (message.type === "DELETE_SITE_RULE") {
      return { ok: true, siteRules: {} };
    }
    if (message.type === "IMPORT_STATE") {
      return { ok: true, state: importedState };
    }
    return { ok: true };
  });

  const controller = initOptions({
    doc: fixture.doc,
    browserApi: fixture.browserApi,
    ui: SHARED_UI,
    presets: PRESETS,
    hostWindow: fixture.hostWindow,
    setTimer: fixture.timers.setTimer,
    clearTimer: fixture.timers.clearTimer,
  });
  await controller.ready;

  assert.equal(controller.getState().ready, true);
  assert.equal(fixture.nodes.rulesBody.children.length, 1);

  byAttribute(fixture.nodes.editor, "data-mode")[1].dispatch("click");
  await flushMicrotasks();
  assert.equal(byAttribute(fixture.nodes.editor, "data-mode")[1].getAttribute("aria-pressed"), "true");

  failedSave.reject(new Error("Write failed"));
  await flushMicrotasks();

  assert.equal(byAttribute(fixture.nodes.editor, "data-mode")[0].getAttribute("aria-pressed"), "true");
  assert.equal(byAttribute(fixture.nodes.editor, "data-mode")[1].getAttribute("aria-pressed"), "false");
  assert.equal(fixture.nodes.globalStatus.textContent, "Write failed");

  const quickDynamic = descendants(fixture.nodes.rulesBody).find(node => node.getAttribute("data-mode") === "dynamic");
  quickDynamic.dispatch("click");
  await flushMicrotasks();
  assert.equal(fixture.messages.some(m => m.type === "SET_SITE_RULE"), true);

  const removeButton = descendants(fixture.nodes.rulesBody).find(node => node.className === "remove-rule");
  removeButton.dispatch("click");
  await flushMicrotasks();
  assert.equal(fixture.nodes.rulesBody.children.length, 0);
  assert.equal(fixture.nodes.rulesEmpty.hidden, false);

  const brightnessSlider = descendants(fixture.nodes.editor).find(node => node.name === "brightness");
  brightnessSlider.value = "135";
  brightnessSlider.dispatch("input");
  assert.equal(fixture.timers.timers.size, 1);

  const saveCountBeforeImport = fixture.messages.filter(m => m.type === "SET_GLOBAL_DEFAULT").length;
  fixture.nodes.importText.value = JSON.stringify(importedState);
  fixture.nodes.importButton.dispatch("click");
  fixture.timers.runAll();
  await flushMicrotasks();

  assert.equal(fixture.timers.timers.size, 0);
  assert.equal(fixture.messages.filter(m => m.type === "SET_GLOBAL_DEFAULT").length, saveCountBeforeImport);
  assert.equal(fixture.messages.some(m => m.type === "IMPORT_STATE"), true);
  assert.equal(controller.getState().globalDefault.brightness, 112);
  assert.equal(fixture.nodes.rulesBody.children.length, 1);

  brightnessSlider.value = "128";
  brightnessSlider.dispatch("input");
  assert.equal(fixture.timers.timers.size, 1);
  fixture.hostWindow.dispatch("pagehide");
  await flushMicrotasks();

  assert.equal(fixture.timers.timers.size, 0);
  const lastSave = fixture.messages.filter(m => m.type === "SET_GLOBAL_DEFAULT").at(-1);
  assert.equal(lastSave.config.brightness, 128);
  controller.destroy();
});

test("initOptions clears canceled pending draft if IMPORT_STATE fails", async () => {
  const { initOptions } = await loadControllers();
  const fixture = buildOptionsFixture(message => {
    if (message.type === "GET_ALL_STATE") {
      return {
        ok: true,
        state: {
          version: 1,
          globalDefault: { ...CONFIG, brightness: 100 },
          siteRules: {},
        },
        presets: PRESETS,
      };
    }
    if (message.type === "IMPORT_STATE") {
      return { ok: false, error: "Invalid backup" };
    }
    return { ok: true };
  });

  const controller = initOptions({
    doc: fixture.doc,
    browserApi: fixture.browserApi,
    ui: SHARED_UI,
    presets: PRESETS,
    hostWindow: fixture.hostWindow,
    setTimer: fixture.timers.setTimer,
    clearTimer: fixture.timers.clearTimer,
  });
  await controller.ready;

  const brightnessSlider = descendants(fixture.nodes.editor).find(node => node.name === "brightness");
  brightnessSlider.value = "144";
  brightnessSlider.dispatch("input");
  assert.equal(brightnessSlider.value, "144");
  assert.equal(fixture.timers.timers.size, 1);

  fixture.nodes.importText.value = JSON.stringify({ version: 1, globalDefault: CONFIG, siteRules: {} });
  fixture.nodes.importButton.dispatch("click");
  fixture.timers.runAll();
  await flushMicrotasks();

  assert.equal(fixture.messages.some(m => m.type === "SET_GLOBAL_DEFAULT"), false);
  assert.equal(brightnessSlider.value, "100");
  assert.equal(fixture.nodes.backupStatus.textContent, "Invalid backup");
  controller.destroy();
});
