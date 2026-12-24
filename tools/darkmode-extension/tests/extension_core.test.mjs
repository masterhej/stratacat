import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import zlib from "node:zlib";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_DARK_CONFIG,
  DARK_SURFACE_PRESETS,
} from "../../../overlay/browser/components/brandbrowser/core/BrandDarkModeSchema.mjs";
import {
  buildFilterModeCss,
  compileRulesetToIR,
  renderIRToCss,
} from "../../../overlay/browser/components/brandbrowser/core/BrandDarkCssEngine.mjs";
import {
  STORAGE_KEY,
  EXT_DARK_MODES,
  EXT_DEFAULT_DARK_CONFIG,
  isEligibleUrl,
  normalizeExtensionConfig,
  normalizeStorageState,
  resolveSiteState,
  computeToggleConfig,
  sanitizeImportPayload,
  normalizeCssFetchUrl,
} from "../src/storage.mjs";
import {
  buildDarkCoreBundle,
  crc32,
} from "../build.mjs";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const EXT_DIR = path.resolve(TEST_DIR, "..");
const BUILD_SCRIPT = path.join(EXT_DIR, "build.mjs");
const BACKGROUND_JS = path.join(EXT_DIR, "src", "background.js");
const CONTENT_JS = path.join(EXT_DIR, "src", "content.js");

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function createSandbox(extra = {}) {
  const sandbox = {
    URL,
    TextEncoder,
    TextDecoder,
    AbortController,
    setTimeout,
    clearTimeout,
    console,
    ...extra,
  };
  return vm.createContext(sandbox);
}

function loadCoreIntoSandbox(sandbox) {
  const bundle = buildDarkCoreBundle();
  vm.runInContext(bundle, sandbox, { filename: "lib/dark-core.js" });
  return sandbox.StratacatDarkCore;
}

function createEventRegistry() {
  const listeners = new Set();
  return {
    addListener(fn) {
      listeners.add(fn);
    },
    removeListener(fn) {
      listeners.delete(fn);
    },
    hasListener(fn) {
      return listeners.has(fn);
    },
    async emit(...args) {
      let last;
      for (const fn of Array.from(listeners)) {
        last = await fn(...args);
      }
      return last;
    },
  };
}

function createMockBrowser(initialTabs = [], initialStorage = undefined) {
  const tabs = new Map(initialTabs.map(tab => [tab.id, { ...tab }]));
  const storageData = initialStorage === undefined ? {} : { [STORAGE_KEY]: plain(initialStorage) };
  const calls = {
    storageSets: [],
    insertCSS: [],
    removeCSS: [],
    sendMessage: [],
    setIcon: [],
  };
  let failInsertCss = false;

  const api = {
    runtime: {
      onMessage: createEventRegistry(),
    },
    commands: {
      onCommand: createEventRegistry(),
    },
    storage: {
      local: {
        async get(key) {
          if (typeof key === "string") {
            return Object.hasOwn(storageData, key) ? { [key]: plain(storageData[key]) } : {};
          }
          return plain(storageData);
        },
        async set(obj) {
          calls.storageSets.push(plain(obj));
          await Promise.resolve();
          for (const [key, value] of Object.entries(obj)) {
            storageData[key] = plain(value);
          }
        },
      },
    },
    tabs: {
      onActivated: createEventRegistry(),
      onUpdated: createEventRegistry(),
      onRemoved: createEventRegistry(),
      async get(tabId) {
        const tab = tabs.get(tabId);
        if (!tab) {
          throw new Error(`No tab ${tabId}`);
        }
        return { ...tab };
      },
      async query(queryInfo = {}) {
        const result = [];
        for (const tab of tabs.values()) {
          if (queryInfo.active && !tab.active) continue;
          if (queryInfo.currentWindow && tab.currentWindow === false) continue;
          result.push({ ...tab });
        }
        return result;
      },
      async sendMessage(tabId, message) {
        calls.sendMessage.push({ tabId, message: plain(message) });
        return { ok: true };
      },
      async insertCSS(tabId, details) {
        calls.insertCSS.push({ tabId, details: plain(details) });
        if (failInsertCss) {
          throw new Error("insertCSS blocked");
        }
      },
      async removeCSS(tabId, details) {
        calls.removeCSS.push({ tabId, details: plain(details) });
      },
    },
    browserAction: {
      async setIcon(details) {
        calls.setIcon.push(plain(details));
      },
    },
  };

  return {
    api,
    tabs,
    storageData,
    calls,
    setFailInsertCss(value) {
      failInsertCss = value;
    },
  };
}

function makeMockResponse({
  ok = true,
  status = 200,
  url = "",
  contentType = "text/css; charset=utf-8",
  contentLength = undefined,
  bodyText = "",
  streamChunks = undefined,
} = {}) {
  const headersMap = new Map();
  if (contentType !== undefined) {
    headersMap.set("content-type", contentType);
  }
  if (contentLength !== undefined) {
    headersMap.set("content-length", String(contentLength));
  }
  const response = {
    ok,
    status,
    url,
    headers: {
      get(name) {
        return headersMap.get(String(name).toLowerCase()) ?? null;
      },
    },
    async text() {
      return bodyText;
    },
  };
  if (streamChunks) {
    let idx = 0;
    response.body = {
      getReader() {
        return {
          async read() {
            if (idx >= streamChunks.length) {
              return { done: true, value: undefined };
            }
            const value = streamChunks[idx++];
            return { done: false, value };
          },
          async cancel() {},
        };
      },
      async cancel() {},
    };
  }
  return response;
}

function createMockElement(tagName, doc, { attrs = {}, style = null, children = [], shadowRoot = null } = {}) {
  const attrMap = new Map(Object.entries(attrs).map(([k, v]) => [k.toLowerCase(), String(v)]));
  const el = {
    nodeType: 1,
    ELEMENT_NODE: 1,
    tagName: tagName.toUpperCase(),
    ownerDocument: doc,
    parentNode: null,
    parentElement: null,
    isConnected: true,
    children: [],
    style,
    shadowRoot,
    textContent: "",
    getAttribute(name) {
      return attrMap.get(String(name).toLowerCase()) ?? null;
    },
    setAttribute(name, value) {
      attrMap.set(String(name).toLowerCase(), String(value));
    },
    appendChild(child) {
      if (child.parentNode && child.parentNode !== el) {
        child.remove();
      }
      child.parentNode = el;
      child.parentElement = el;
      if (!el.children.includes(child)) {
        el.children.push(child);
      }
      return child;
    },
    remove() {
      if (el.parentNode) {
        el.parentNode.children = el.parentNode.children.filter(c => c !== el);
        el.parentNode = null;
        el.parentElement = null;
      }
    },
    matches(selector) {
      if (selector === "[style]") {
        return attrMap.has("style");
      }
      if (selector === "style, link[rel~='stylesheet' i]") {
        return el.tagName === "STYLE" ||
          (el.tagName === "LINK" && /\bstylesheet\b/i.test(attrMap.get("rel") || ""));
      }
      if (selector === "link") {
        return el.tagName === "LINK";
      }
      return false;
    },
    querySelectorAll(selector) {
      const results = [];
      function walk(node) {
        for (const child of node.children) {
          if (matchesSimple(child, selector)) {
            results.push(child);
          }
          walk(child);
        }
      }
      walk(el);
      return results;
    },
  };
  for (const child of children) {
    el.appendChild(child);
  }
  return el;
}

function matchesSimple(el, selector) {
  if (selector === "[style]") {
    return el.getAttribute("style") !== null;
  }
  if (selector.includes("[bgcolor]")) {
    const tag = el.tagName;
    return (
      el.getAttribute("bgcolor") !== null ||
      el.getAttribute("bordercolor") !== null ||
      ((tag === "FONT" || tag === "HR") && el.getAttribute("color") !== null) ||
      (tag === "BODY" && (
        el.getAttribute("text") !== null ||
        el.getAttribute("link") !== null ||
        el.getAttribute("vlink") !== null ||
        el.getAttribute("alink") !== null
      ))
    );
  }
  const layerMatch = /^style\[data-stratacat-dark-layer="([^"]+)"\]$/.exec(selector);
  if (layerMatch) {
    return el.tagName === "STYLE" && el.getAttribute("data-stratacat-dark-layer") === layerMatch[1];
  }
  if (/^meta\[name="color-scheme"\s+i\]$/i.test(selector)) {
    return el.tagName === "META" && (el.getAttribute("name") || "").toLowerCase() === "color-scheme";
  }
  return false;
}

function createMockDom({
  url = "https://example.com/",
  contentType = "text/html",
  readyState = "loading",
  styleSheets = [],
  metaColorScheme = null,
  rootBg = "rgb(255, 255, 255)",
  rootColor = "rgb(17, 17, 17)",
  bodyBg = "rgb(255, 255, 255)",
  bodyColor = "rgb(17, 17, 17)",
  styledNodes = [],
  shadowHosts = [],
} = {}) {
  const docListeners = new Map();
  const winListeners = new Map();
  const rafQueue = [];
  let nextRafId = 1;
  let nextTimerId = 1;
  let clearedIntervals = 0;

  const doc = {
    contentType,
    documentURI: url,
    readyState,
    hidden: false,
    styleSheets,
    adoptedStyleSheets: [],
    documentElement: null,
    body: null,
    createElement(tag) {
      return createMockElement(tag, doc);
    },
    createElementNS(_ns, tag) {
      return createMockElement(tag, doc);
    },
    addEventListener(type, fn, _opts) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
    dispatchEvent(type, event = {}) {
      for (const fn of Array.from(docListeners.get(type) ?? [])) {
        fn({ type, target: doc, ...event });
      }
    },
    querySelector(selector) {
      if (/^meta\[name="color-scheme"\s+i\]$/i.test(selector)) {
        return metaColorScheme
          ? { getAttribute: () => metaColorScheme }
          : null;
      }
      return doc.documentElement?.querySelectorAll(selector)[0] ?? null;
    },
    querySelectorAll(selector) {
      return doc.documentElement?.querySelectorAll(selector) ?? [];
    },
  };

  doc.body = createMockElement("body", doc, {
    children: [...styledNodes, ...shadowHosts],
  });
  doc.documentElement = createMockElement("html", doc, { children: [doc.body] });
  doc.children = [doc.documentElement];

  class MockCSSStyleSheet {
    constructor() {
      this.cssText = "";
    }
    replaceSync(css) {
      this.cssText = css;
    }
  }

  class MockMutationObserver {
    constructor(cb) {
      this.cb = cb;
      this.disconnected = false;
    }
    observe() {}
    disconnect() {
      this.disconnected = true;
    }
  }

  const win = {
    location: { href: url },
    performance: { now: () => 100 },
    CSSRule: { STYLE_RULE: 1, IMPORT_RULE: 3 },
    NodeFilter: { SHOW_ELEMENT: 1 },
    CSS: {
      escape(value) {
        return String(value).replace(/([^\w-])/g, "\\$1");
      },
    },
    CSSStyleSheet: MockCSSStyleSheet,
    MutationObserver: MockMutationObserver,
    getComputedStyle(el) {
      if (el === doc.body) {
        return { backgroundColor: bodyBg, color: bodyColor };
      }
      return { backgroundColor: rootBg, color: rootColor };
    },
    requestAnimationFrame(cb) {
      const id = nextRafId++;
      rafQueue.push({ id, cb });
      return id;
    },
    cancelAnimationFrame(id) {
      const idx = rafQueue.findIndex(item => item.id === id);
      if (idx !== -1) rafQueue.splice(idx, 1);
    },
    setInterval() {
      return nextTimerId++;
    },
    clearInterval() {
      clearedIntervals++;
    },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      winListeners.get(type)?.delete(fn);
    },
  };
  win.self = win;
  win.top = win;

  return {
    win,
    doc,
    flushRaf() {
      let guard = 0;
      while (rafQueue.length > 0 && guard < 20) {
        guard++;
        const next = rafQueue.shift();
        next.cb();
      }
    },
    getLayerStyle(layer) {
      return doc.querySelector(`style[data-stratacat-dark-layer="${layer}"]`);
    },
    getClearedIntervals() {
      return clearedIntervals;
    },
  };
}

function parseZipEntries(zipBuf) {
  let eocdOffset = -1;
  for (let i = zipBuf.length - 22; i >= 0; i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  assert.notEqual(eocdOffset, -1, "EOCD signature must exist");
  const entryCount = zipBuf.readUInt16LE(eocdOffset + 10);
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);

  const entries = [];
  let cursor = cdOffset;
  for (let i = 0; i < entryCount; i++) {
    assert.equal(zipBuf.readUInt32LE(cursor), 0x02014b50, "Central directory signature");
    const method = zipBuf.readUInt16LE(cursor + 10);
    const storedCrc = zipBuf.readUInt32LE(cursor + 16);
    const compSize = zipBuf.readUInt32LE(cursor + 20);
    const uncompSize = zipBuf.readUInt32LE(cursor + 24);
    const nameLen = zipBuf.readUInt16LE(cursor + 28);
    const extraLen = zipBuf.readUInt16LE(cursor + 30);
    const commentLen = zipBuf.readUInt16LE(cursor + 32);
    const localOffset = zipBuf.readUInt32LE(cursor + 42);
    const name = zipBuf.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");
    cursor += 46 + nameLen + extraLen + commentLen;

    assert.equal(zipBuf.readUInt32LE(localOffset), 0x04034b50, "Local header signature");
    const localNameLen = zipBuf.readUInt16LE(localOffset + 26);
    const localExtraLen = zipBuf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const compData = zipBuf.subarray(dataStart, dataStart + compSize);
    const data = method === 8 ? zlib.inflateRawSync(compData) : compData;

    assert.equal(data.length, uncompSize, `Size mismatch for ${name}`);
    assert.equal(crc32(data), storedCrc, `CRC-32 mismatch for ${name}`);
    entries.push({ name, data, method });
  }
  return entries;
}

test("storage.mjs defaults, eligibility, normalization, toggle, import hygiene, and fetch URL validation", () => {
  assert.equal(STORAGE_KEY, "stratacatDarkModeState");
  assert.deepStrictEqual(EXT_DARK_MODES, ["dynamic", "filter", "off"]);
  assert.deepStrictEqual(EXT_DEFAULT_DARK_CONFIG, {
    ...DEFAULT_DARK_CONFIG,
    mode: "dynamic",
  });

  // native -> dynamic coercion and clamping
  const coerced = normalizeExtensionConfig({
    mode: "native",
    surface: "obsidian",
    bgHex: "#AbC",
    fgHex: "not-hex",
    brightness: 200,
    contrast: 10,
    sepia: 140,
    grayscale: -5,
    imageBrightness: 25,
    autoSkipDark: false,
  });
  assert.equal(coerced.mode, "dynamic");
  assert.equal(coerced.surface, "obsidian");
  assert.equal(coerced.bgHex, "#aabbcc");
  assert.equal(coerced.fgHex, DARK_SURFACE_PRESETS.obsidian.fgHex);
  assert.equal(coerced.brightness, 150);
  assert.equal(coerced.contrast, 50);
  assert.equal(coerced.sepia, 100);
  assert.equal(coerced.grayscale, 0);
  assert.equal(coerced.imageBrightness, 50);
  assert.equal(coerced.autoSkipDark, false);

  // URL eligibility
  assert.equal(isEligibleUrl("https://example.com/path"), true);
  assert.equal(isEligibleUrl("http://localhost:8080/"), true);
  assert.equal(isEligibleUrl("file:///tmp/page.html"), true);
  assert.equal(isEligibleUrl("about:blank"), false);
  assert.equal(isEligibleUrl("moz-extension://abc/src/popup.html"), false);
  assert.equal(isEligibleUrl("chrome://settings"), false);
  assert.equal(isEligibleUrl("view-source:https://example.com"), false);
  assert.equal(isEligibleUrl("data:text/html,hi"), false);
  assert.equal(isEligibleUrl("javascript:alert(1)"), false);
  assert.equal(isEligibleUrl(""), false);
  assert.equal(isEligibleUrl(null), false);

  // resolveSiteState
  const state = normalizeStorageState({
    globalDefault: { mode: "dynamic", surface: "midnight" },
    siteRules: {
      "Example.COM": { mode: "filter", brightness: 112 },
    },
  });
  const siteHit = resolveSiteState(state, "https://example.com/docs");
  assert.equal(siteHit.eligible, true);
  assert.equal(siteHit.siteKey, "example.com");
  assert.equal(siteHit.hasSiteRule, true);
  assert.equal(siteHit.source, "site");
  assert.equal(siteHit.config.mode, "filter");
  assert.equal(siteHit.config.brightness, 112);

  const globalHit = resolveSiteState(state, "https://other.org/");
  assert.equal(globalHit.eligible, true);
  assert.equal(globalHit.siteKey, "other.org");
  assert.equal(globalHit.hasSiteRule, false);
  assert.equal(globalHit.source, "global");
  assert.equal(globalHit.config.mode, "dynamic");

  const fileHit = resolveSiteState(state, "file:///tmp/index.html");
  assert.equal(fileHit.eligible, true);
  assert.equal(fileHit.siteKey, null);
  assert.equal(fileHit.source, "global");

  const aboutHit = resolveSiteState(state, "about:debugging");
  assert.equal(aboutHit.eligible, false);
  assert.equal(aboutHit.siteKey, null);
  assert.equal(aboutHit.source, "ineligible");

  // computeToggleConfig preserves sliders and palette
  const toggledOff = computeToggleConfig(siteHit, "filter");
  assert.equal(toggledOff.mode, "off");
  assert.equal(toggledOff.brightness, 112);
  const toggledOn = computeToggleConfig(toggledOff, "filter");
  assert.equal(toggledOn.mode, "filter");
  assert.equal(toggledOn.brightness, 112);
  assert.equal(computeToggleConfig(toggledOff, "native").mode, "dynamic");

  // sanitizeImportPayload: invalid shapes, prototype-pollution keys, and 2000-rule cap
  assert.equal(sanitizeImportPayload(null).ok, false);
  assert.equal(sanitizeImportPayload([]).ok, false);
  assert.equal(sanitizeImportPayload({ version: 2, globalDefault: {} }).ok, false);
  assert.equal(sanitizeImportPayload({ version: 1 }).ok, false);
  assert.equal(sanitizeImportPayload({ version: 1, siteRules: [] }).ok, false);

  const protoPayload = JSON.parse(
    '{"version":1,"globalDefault":{"mode":"native"},"siteRules":{"__proto__":{"mode":"off"},"constructor":{"mode":"off"},"prototype":{"mode":"off"},"safe.example":{"mode":"filter"}}}',
  );
  const imported = sanitizeImportPayload(protoPayload);
  assert.equal(imported.ok, true);
  assert.equal(imported.state.globalDefault.mode, "dynamic");
  assert.deepStrictEqual(Object.keys(imported.state.siteRules), ["safe.example"]);
  assert.equal(({}).mode, undefined);

  const hugeRules = {};
  for (let i = 0; i < 2105; i++) {
    hugeRules[`site-${i}.example`] = { mode: "off" };
  }
  const capped = sanitizeImportPayload({ version: 1, siteRules: hugeRules });
  assert.equal(capped.ok, true);
  assert.equal(Object.keys(capped.state.siteRules).length, 2000);

  // normalizeCssFetchUrl
  assert.equal(normalizeCssFetchUrl("https://cdn.example.com/app.css?v=1"), "https://cdn.example.com/app.css?v=1");
  assert.equal(normalizeCssFetchUrl("http://example.com/base.css"), "http://example.com/base.css");
  assert.equal(normalizeCssFetchUrl("https://user:pass@example.com/a.css"), null);
  assert.equal(normalizeCssFetchUrl("https://user:@example.com/a.css"), null);
  assert.equal(normalizeCssFetchUrl("https://:pass@example.com/a.css"), null);
  assert.equal(normalizeCssFetchUrl("javascript:alert(1)"), null);
  assert.equal(normalizeCssFetchUrl("data:text/css,body{}"), null);
  assert.equal(normalizeCssFetchUrl("file:///etc/passwd"), null);
  assert.equal(normalizeCssFetchUrl("/relative.css"), null);
  assert.equal(normalizeCssFetchUrl("not a url"), null);
});

test("background.js message handlers, serialized storage, layer lifecycle, command toggle, and icon updates", async () => {
  const sandbox = createSandbox();
  const core = loadCoreIntoSandbox(sandbox);
  const bgSource = fs.readFileSync(BACKGROUND_JS, "utf8");
  vm.runInContext(bgSource, sandbox, { filename: "src/background.js" });

  const mock = createMockBrowser([
    { id: 1, url: "https://light.example/home", active: true, currentWindow: true },
    { id: 2, url: "https://custom.example/app", active: false, currentWindow: true },
    { id: 3, url: "about:blank", active: false, currentWindow: true },
  ]);

  const bg = sandbox.__StratacatDarkBackground.createBackgroundController({
    browserApi: mock.api,
    core,
    fetchFn: async () => makeMockResponse({ bodyText: "body { color: #111; }" }),
  });
  bg.start();

  // Default state: Dynamic Midnight ON globally
  const tabState = await bg.handleMessage({ type: "GET_TAB_STATE", tabId: 1 });
  assert.equal(tabState.ok, true);
  assert.equal(tabState.eligible, true);
  assert.equal(tabState.siteKey, "light.example");
  assert.equal(tabState.config.mode, "dynamic");
  assert.equal(tabState.config.surface, "midnight");
  assert.equal(tabState.hasSiteRule, false);
  assert.ok(tabState.presets.obsidian);

  // PREVIEW_SITE sends preview: true and does not write storage
  const setsBeforePreview = mock.calls.storageSets.length;
  const previewRes = await bg.handleMessage({
    type: "PREVIEW_SITE",
    tabId: 1,
    siteKey: "light.example",
    config: { mode: "dynamic", brightness: 120 },
  });
  assert.equal(previewRes.ok, true);
  assert.equal(previewRes.config.brightness, 120);
  assert.equal(mock.calls.storageSets.length, setsBeforePreview);
  assert.equal(mock.calls.sendMessage.at(-1).message.preview, true);
  assert.equal(mock.calls.sendMessage.at(-1).message.config.brightness, 120);

  // Concurrent SET_SITE_RULE writes are serialized without losing either rule
  await Promise.all([
    bg.handleMessage({ type: "SET_SITE_RULE", siteKey: "custom.example", config: { mode: "filter", contrast: 115 } }),
    bg.handleMessage({ type: "SET_SITE_RULE", siteKey: "other.example", config: { mode: "off" } }),
  ]);
  const allState = await bg.handleMessage({ type: "GET_ALL_STATE" });
  assert.equal(allState.state.siteRules["custom.example"].mode, "filter");
  assert.equal(allState.state.siteRules["other.example"].mode, "off");

  // SET_GLOBAL_DEFAULT broadcasts only to tabs without site rules (tab 1, not tab 2)
  mock.calls.sendMessage.length = 0;
  const globalRes = await bg.handleMessage({
    type: "SET_GLOBAL_DEFAULT",
    config: { surface: "amoled", bgHex: "#000000", fgHex: "#e6e6e6" },
  });
  assert.equal(globalRes.ok, true);
  assert.equal(globalRes.globalDefault.surface, "amoled");
  assert.deepStrictEqual(mock.calls.sendMessage.map(c => c.tabId), [1]);

  // Command Alt+Shift+D toggles active tab (light.example: dynamic -> off -> dynamic) and updates icons
  mock.calls.setIcon.length = 0;
  await bg.handleCommand("toggle-site-dark-mode");
  assert.equal(mock.calls.setIcon.at(-1).path, "icons/toolbar-sun.svg");
  await bg.handleCommand("toggle-site-dark-mode");
  assert.equal(mock.calls.setIcon.at(-1).path, "icons/toolbar-moon.svg");

  // TOGGLE_SITE remembers filter mode on custom.example
  await bg.handleMessage({ type: "TOGGLE_SITE", tabId: 2 });
  assert.equal((await bg.handleMessage({ type: "GET_TAB_STATE", tabId: 2 })).config.mode, "off");
  await bg.handleMessage({ type: "TOGGLE_SITE", tabId: 2 });
  assert.equal((await bg.handleMessage({ type: "GET_TAB_STATE", tabId: 2 })).config.mode, "filter");

  // RESET_SITE_CONFIG and DELETE_SITE_RULE
  const resetRes = await bg.handleMessage({ type: "RESET_SITE_CONFIG", tabId: 1, siteKey: "light.example" });
  assert.equal(resetRes.state.hasSiteRule, false);
  const delRes = await bg.handleMessage({ type: "DELETE_SITE_RULE", siteKey: "other.example" });
  assert.equal(Object.hasOwn(delRes.siteRules, "other.example"), false);

  // SET_SITE_CONFIG
  const setSiteRes = await bg.handleMessage({
    type: "SET_SITE_CONFIG",
    tabId: 1,
    siteKey: "light.example",
    config: { mode: "dynamic", surface: "warm" },
  });
  assert.equal(setSiteRes.state.config.surface, "warm");

  // CONTENT_READY (subframe inherits parent tab host rule) + CONTENT_STATUS
  const subReady = await bg.handleMessage(
    { type: "CONTENT_READY", url: "https://cdn.frame.example/embed", isSubframe: true },
    { tab: { id: 2, url: "https://custom.example/app" }, frameId: 5 },
  );
  assert.equal(subReady.siteKey, "custom.example");
  assert.equal(subReady.config.mode, "filter");
  await bg.handleMessage(
    { type: "CONTENT_STATUS", autoSkipped: false, overflowFallback: true },
    { tab: { id: 2 }, frameId: 0 },
  );
  assert.equal((await bg.handleMessage({ type: "GET_TAB_STATE", tabId: 2 })).overflowFallback, true);

  // IMPORT_STATE validation and application
  assert.equal((await bg.handleMessage({ type: "IMPORT_STATE", payload: "bad" })).ok, false);
  const importRes = await bg.handleMessage({
    type: "IMPORT_STATE",
    payload: { version: 1, globalDefault: { mode: "dynamic", surface: "slate" }, siteRules: {} },
  });
  assert.equal(importRes.ok, true);
  assert.equal(importRes.state.globalDefault.surface, "slate");

  // APPLY_CSS_LAYER insert, replace, dedupe, clear, error fallback, and tab close cleanup
  mock.calls.insertCSS.length = 0;
  mock.calls.removeCSS.length = 0;
  const sender = { tab: { id: 1 }, frameId: 0 };
  assert.equal(
    (await bg.handleMessage({ type: "APPLY_CSS_LAYER", layer: "base", css: ":root{}", origin: "user", revision: 1 }, sender)).applied,
    true,
  );
  assert.equal(mock.calls.insertCSS.length, 1);
  assert.equal(mock.calls.insertCSS[0].details.cssOrigin, "user");

  // Identical CSS + origin does not re-insert
  await bg.handleMessage({ type: "APPLY_CSS_LAYER", layer: "base", css: ":root{}", origin: "user", revision: 2 }, sender);
  assert.equal(mock.calls.insertCSS.length, 1);

  // Replacing CSS inserts new then removes old
  await bg.handleMessage({ type: "APPLY_CSS_LAYER", layer: "base", css: ":root{color:#fff}", origin: "user", revision: 3 }, sender);
  assert.equal(mock.calls.insertCSS.length, 2);
  assert.equal(mock.calls.removeCSS.length, 1);
  assert.equal(mock.calls.removeCSS[0].details.code, ":root{}");

  // Clearing removes tracked sheet
  await bg.handleMessage({ type: "APPLY_CSS_LAYER", layer: "base", css: "", origin: "user", revision: 4 }, sender);
  assert.equal(mock.calls.removeCSS.length, 2);

  // Failing insertCSS returns { ok: true, applied: false }
  mock.setFailInsertCss(true);
  const failLayer = await bg.handleMessage(
    { type: "APPLY_CSS_LAYER", layer: "rules", css: "a{color:#fff}", origin: "author", revision: 5 },
    sender,
  );
  assert.equal(failLayer.ok, true);
  assert.equal(failLayer.applied, false);
  mock.setFailInsertCss(false);

  // tabs.onUpdated on ineligible URL switches to sun icon; tabs.onRemoved cleans tracked data
  await bg.handleMessage({ type: "APPLY_CSS_LAYER", layer: "rules", css: "p{color:#fff}", origin: "author", revision: 6 }, { tab: { id: 2 }, frameId: 0 });
  assert.equal(bg.getDebugState().injectedLayerCount, 1);
  mock.calls.setIcon.length = 0;
  await bg.handleTabUpdated(3, { url: "about:blank" }, { id: 3, url: "about:blank" });
  assert.equal(mock.calls.setIcon.at(-1).path, "icons/toolbar-sun.svg");
  bg.handleTabRemoved(2);
  assert.equal(bg.getDebugState().injectedLayerCount, 0);
  assert.equal(bg.getDebugState().tabStatusSize, 0);

  bg.dispose();
});

test("background.js FETCH_STYLESHEET enforces scheme guard, HTML rejection, 2 MiB limit, timeout, and 128-entry LRU cache", async () => {
  const sandbox = createSandbox();
  const core = loadCoreIntoSandbox(sandbox);
  vm.runInContext(fs.readFileSync(BACKGROUND_JS, "utf8"), sandbox, { filename: "src/background.js" });

  let fetchCalls = [];
  const bg = sandbox.__StratacatDarkBackground.createBackgroundController({
    browserApi: createMockBrowser().api,
    core,
    fetchFn: async (url, opts) => {
      fetchCalls.push({ url, hasSignal: Boolean(opts?.signal) });
      if (url.includes("html-type")) {
        return makeMockResponse({ contentType: "text/html", bodyText: "body { color: #000; }" });
      }
      if (url.includes("html-body")) {
        return makeMockResponse({ contentType: "text/css", bodyText: "<!DOCTYPE html><html></html>" });
      }
      if (url.includes("html-tag")) {
        return makeMockResponse({ contentType: "text/css", bodyText: "  <html><body>err</body></html>" });
      }
      if (url.includes("too-big-header")) {
        return makeMockResponse({ contentLength: 2 * 1024 * 1024 + 1, bodyText: "" });
      }
      if (url.includes("too-big-stream")) {
        const chunk = new Uint8Array(1024 * 1024 + 1);
        return makeMockResponse({ streamChunks: [chunk, chunk] });
      }
      if (url.includes("timeout")) {
        const err = new Error("Aborted");
        err.name = "AbortError";
        throw err;
      }
      return makeMockResponse({ bodyText: `/* ${url} */ body { background: #fff; }` });
    },
  });

  // Scheme and credential rejection
  assert.equal((await bg.fetchStylesheet("javascript:alert(1)")).ok, false);
  assert.equal((await bg.fetchStylesheet("data:text/css,body{}")).ok, false);
  assert.equal((await bg.fetchStylesheet("file:///tmp/a.css")).ok, false);
  assert.equal((await bg.fetchStylesheet("https://user:pass@cdn.example/a.css")).ok, false);
  assert.equal(fetchCalls.length, 0);

  // HTML and size rejection and timeout handling
  assert.equal((await bg.fetchStylesheet("https://cdn.example/html-type.css")).ok, false);
  assert.equal((await bg.fetchStylesheet("https://cdn.example/html-body.css")).ok, false);
  assert.equal((await bg.fetchStylesheet("https://cdn.example/html-tag.css")).ok, false);
  assert.equal((await bg.fetchStylesheet("https://cdn.example/too-big-header.css")).ok, false);
  assert.equal((await bg.fetchStylesheet("https://cdn.example/too-big-stream.css")).ok, false);
  assert.equal((await bg.fetchStylesheet("https://cdn.example/timeout.css")).ok, false);

  // LRU cache of 128 entries
  fetchCalls = [];
  for (let i = 0; i < 128; i++) {
    const res = await bg.fetchStylesheet(`https://cdn.example/s${i}.css`);
    assert.equal(res.ok, true);
  }
  assert.equal(fetchCalls.length, 128);
  assert.equal(bg.getDebugState().fetchCacheSize, 128);

  // Touch s0 so s1 becomes the least recently used entry
  const hitS0 = await bg.fetchStylesheet("https://cdn.example/s0.css");
  assert.equal(hitS0.ok, true);
  assert.equal(fetchCalls.length, 128);
  assert.equal(fetchCalls[0].hasSignal, true);

  // Inserting s128 evicts s1, not s0
  await bg.fetchStylesheet("https://cdn.example/s128.css");
  assert.equal(fetchCalls.length, 129);
  await bg.fetchStylesheet("https://cdn.example/s0.css");
  assert.equal(fetchCalls.length, 129);
  await bg.fetchStylesheet("https://cdn.example/s1.css");
  assert.equal(fetchCalls.length, 130);
});

test("content.js curtain, auto-skip, dynamic parity, cross-origin fetch, inline/SVG, shadow DOM, filter/overflow, and live preview", async () => {
  const sandbox = createSandbox();
  const core = loadCoreIntoSandbox(sandbox);
  vm.runInContext(fs.readFileSync(CONTENT_JS, "utf8"), sandbox, { filename: "src/content.js" });
  const { createContentController, monochromeSvgCss, stripResourceDeclarationsFromCss } =
    sandbox.__StratacatDarkContent;

  // Test resource declaration stripping preserves background-color fallback
  const sanitized = stripResourceDeclarationsFromCss(
    '.hero { background: #ffffff url("bg.png") no-repeat; color: #111111; } .pic { background-image: url("x.png"); } @font-face { src: url("f.woff2"); }',
    core.parseCssColor,
  );
  assert.ok(!sanitized.includes("url("));
  assert.ok(sanitized.includes("background-color: #ffffff;"));
  assert.ok(sanitized.includes("color: #111111;"));

  // 1) Prepaint curtain at document_start + fallback <style> when applied: false + dynamic IR parity
  const pageRules = [{ selectorText: ".card", style: { cssText: "background-color: #ffffff; color: #111111;" }, cssRules: null, type: 1 }];
  let cssRulesAccessCount = 0;
  const sameOriginSheet = {
    disabled: false,
    media: { mediaText: "" },
    get cssRules() {
      cssRulesAccessCount++;
      return pageRules;
    },
  };
  const crossOriginSheet = {
    disabled: false,
    href: "https://cdn.example.org/theme.css",
    media: { mediaText: "" },
    get cssRules() {
      const err = new Error("Blocked");
      err.name = "SecurityError";
      throw err;
    },
  };

  const dom1 = createMockDom({
    readyState: "loading",
    styleSheets: [sameOriginSheet, crossOriginSheet],
  });
  const inlineEl = createMockElement("div", dom1.doc, {
    attrs: { style: "background: #ffffff; color: #222222;" },
  });
  dom1.doc.body.appendChild(inlineEl);

  const shadowRoot = {
    host: { isConnected: true },
    styleSheets: [{
      disabled: false,
      media: { mediaText: "" },
      cssRules: [{ selectorText: ".shadow-box", style: { cssText: "background: #fafafa;" }, cssRules: null, type: 1 }],
    }],
    adoptedStyleSheets: [],
    addEventListener() {},
    removeEventListener() {},
    querySelectorAll() {
      return [];
    },
  };
  const hostEl = createMockElement("my-card", dom1.doc, { shadowRoot });
  dom1.doc.body.appendChild(hostEl);

  const messages1 = [];
  const runtime1 = {
    onMessage: createEventRegistry(),
    async sendMessage(msg) {
      messages1.push(plain(msg));
      if (msg.type === "CONTENT_READY") {
        return { ok: true, revision: 1, siteKey: "example.com", config: EXT_DEFAULT_DARK_CONFIG, active: true };
      }
      if (msg.type === "APPLY_CSS_LAYER") {
        return { ok: true, applied: false };
      }
      if (msg.type === "FETCH_STYLESHEET") {
        return { ok: true, css: '.remote { background: #fefefe url("hero.png"); color: #333333; }' };
      }
      return { ok: true };
    },
  };

  const ctrl1 = createContentController({ win: dom1.win, doc: dom1.doc, core, runtime: runtime1 });
  ctrl1.start();
  await new Promise(resolve => setImmediate(resolve));

  // Curtain appears immediately at document_start
  assert.ok(dom1.getLayerStyle("curtain")?.textContent.includes("color-scheme: dark"));

  // Fire DOMContentLoaded and flush rAF + cross-origin fetch
  dom1.doc.readyState = "interactive";
  dom1.doc.dispatchEvent("DOMContentLoaded");
  ctrl1.flush();
  await new Promise(resolve => setImmediate(resolve));
  ctrl1.flush();
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(dom1.getLayerStyle("curtain"), null);
  assert.ok(dom1.getLayerStyle("base")?.textContent.includes("--sc-dm-bg:"));
  const rulesText = dom1.getLayerStyle("rules")?.textContent || "";
  const expectedSameOrigin = renderIRToCss(
    compileRulesetToIR([
      { selector: ".card", declarations: [{ property: "background-color", value: "#ffffff", important: false }, { property: "color", value: "#111111", important: false }] },
    ]),
    EXT_DEFAULT_DARK_CONFIG,
  );
  // Same-origin rule mapping matches BrandDarkCssEngine parity
  assert.ok(rulesText.includes(".card {"));
  assert.ok(expectedSameOrigin.includes(".card {"));
  const expectedCardBg = /background-color:\s*([^;]+);/.exec(expectedSameOrigin)[1];
  assert.ok(rulesText.includes(`background-color: ${expectedCardBg};`));

  // Cross-origin CSS was fetched, url(...) stripped, background-color kept
  assert.ok(messages1.some(m => m.type === "FETCH_STYLESHEET" && m.url === "https://cdn.example.org/theme.css"));
  assert.ok(rulesText.includes(".remote {"));
  assert.ok(!rulesText.includes("url("));

  // Inline [style] and monochrome SVG CSS present
  const inlineText = dom1.getLayerStyle("inline")?.textContent || "";
  assert.ok(inlineText.includes(monochromeSvgCss(EXT_DEFAULT_DARK_CONFIG).slice(0, 40)));
  assert.ok(inlineText.includes("[style*=\":\"]"));

  // Open Shadow DOM received adoptedStyleSheets entry
  assert.equal(shadowRoot.adoptedStyleSheets.length, 1);
  assert.ok(shadowRoot.adoptedStyleSheets[0].cssText.includes(".shadow-box"));

  // Live preview updates colors without re-reading sheet.cssRules
  const readsBeforePreview = cssRulesAccessCount;
  ctrl1.applyState({
    type: "APPLY_STATE",
    revision: 2,
    active: true,
    preview: true,
    config: { ...EXT_DEFAULT_DARK_CONFIG, brightness: 130 },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(cssRulesAccessCount, readsBeforePreview);
  assert.notEqual(dom1.getLayerStyle("rules").textContent, rulesText);

  // Switch to mode: off resets cleanly
  ctrl1.applyState({ type: "APPLY_STATE", revision: 3, active: false, config: { ...EXT_DEFAULT_DARK_CONFIG, mode: "off" } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(dom1.getLayerStyle("base"), null);
  assert.equal(dom1.getLayerStyle("rules"), null);
  assert.equal(dom1.getLayerStyle("inline"), null);
  assert.equal(shadowRoot.adoptedStyleSheets.length, 0);
  assert.ok(dom1.getClearedIntervals() >= 1);
  ctrl1.destroy();

  // 2) Dual CSS delivery: when background returns applied: true, no fallback <style> stays in DOM
  const domBg = createMockDom({ readyState: "interactive" });
  const bgLayerCalls = [];
  const ctrlBg = createContentController({
    win: domBg.win,
    doc: domBg.doc,
    core,
    runtime: {
      onMessage: createEventRegistry(),
      async sendMessage(msg) {
        if (msg.type === "CONTENT_READY") {
          return { ok: true, revision: 1, siteKey: "example.com", config: { ...EXT_DEFAULT_DARK_CONFIG, mode: "filter" }, active: true };
        }
        if (msg.type === "APPLY_CSS_LAYER") {
          bgLayerCalls.push(plain(msg));
          return { ok: true, applied: true };
        }
        return { ok: true };
      },
    },
  });
  ctrlBg.start();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(domBg.getLayerStyle("base"), null);
  const filterCall = bgLayerCalls.find(c => c.layer === "base");
  assert.equal(filterCall.origin, "user");
  assert.equal(filterCall.css, buildFilterModeCss({ ...EXT_DEFAULT_DARK_CONFIG, mode: "filter" }));
  ctrlBg.destroy();

  // 3) alreadyDark auto-skip via meta color-scheme and dark computed colors
  const domDarkMeta = createMockDom({ readyState: "interactive", metaColorScheme: "dark" });
  const darkMetaStatuses = [];
  const ctrlDarkMeta = createContentController({
    win: domDarkMeta.win,
    doc: domDarkMeta.doc,
    core,
    runtime: {
      onMessage: createEventRegistry(),
      async sendMessage(msg) {
        if (msg.type === "CONTENT_READY") {
          return { ok: true, revision: 1, siteKey: "dark.example", config: EXT_DEFAULT_DARK_CONFIG, active: true };
        }
        if (msg.type === "CONTENT_STATUS") {
          darkMetaStatuses.push(plain(msg));
        }
        return { ok: true, applied: false };
      },
    },
  });
  ctrlDarkMeta.start();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(darkMetaStatuses.at(-1)?.autoSkipped, true);
  assert.equal(domDarkMeta.getLayerStyle("base"), null);
  ctrlDarkMeta.destroy();

  const domDarkColors = createMockDom({
    readyState: "interactive",
    rootBg: "rgb(18, 20, 26)",
    bodyBg: "rgb(18, 20, 26)",
    bodyColor: "rgb(238, 242, 247)",
  });
  const darkColorStatuses = [];
  const ctrlDarkColors = createContentController({
    win: domDarkColors.win,
    doc: domDarkColors.doc,
    core,
    runtime: {
      onMessage: createEventRegistry(),
      async sendMessage(msg) {
        if (msg.type === "CONTENT_READY") {
          return { ok: true, revision: 1, siteKey: "dark2.example", config: EXT_DEFAULT_DARK_CONFIG, active: true };
        }
        if (msg.type === "CONTENT_STATUS") {
          darkColorStatuses.push(plain(msg));
        }
        return { ok: true, applied: false };
      },
    },
  });
  ctrlDarkColors.start();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(darkColorStatuses.at(-1)?.autoSkipped, true);
  ctrlDarkColors.destroy();

  // 4) 25k-slot overflow falls back automatically to filter mode and reports overflowFallback: true
  const hugeRules = [];
  for (let i = 0; i < 25005; i++) {
    hugeRules.push({
      selectorText: `.c${i}`,
      style: { cssText: "color: #111111;" },
      cssRules: null,
      type: 1,
    });
  }
  const domOverflow = createMockDom({
    readyState: "interactive",
    styleSheets: [{ disabled: false, media: { mediaText: "" }, cssRules: hugeRules }],
  });
  const overflowStatuses = [];
  const ctrlOverflow = createContentController({
    win: domOverflow.win,
    doc: domOverflow.doc,
    core,
    runtime: {
      onMessage: createEventRegistry(),
      async sendMessage(msg) {
        if (msg.type === "CONTENT_READY") {
          return { ok: true, revision: 1, siteKey: "huge.example", config: EXT_DEFAULT_DARK_CONFIG, active: true };
        }
        if (msg.type === "CONTENT_STATUS") {
          overflowStatuses.push(plain(msg));
        }
        return { ok: true, applied: false };
      },
    },
  });
  ctrlOverflow.start();
  await new Promise(resolve => setImmediate(resolve));
  ctrlOverflow.flush();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(overflowStatuses.at(-1)?.overflowFallback, true);
  assert.ok(domOverflow.getLayerStyle("base")?.textContent.includes("invert(0.94)"));
  assert.equal(domOverflow.getLayerStyle("rules"), null);
  ctrlOverflow.destroy();

  // 5) Ineligible document is ignored completely
  let ineligibleCalls = 0;
  const domIneligible = createMockDom({ url: "about:blank", readyState: "complete" });
  const ctrlIneligible = createContentController({
    win: domIneligible.win,
    doc: domIneligible.doc,
    core,
    runtime: {
      onMessage: createEventRegistry(),
      async sendMessage() {
        ineligibleCalls++;
        return { ok: true };
      },
    },
  });
  ctrlIneligible.start();
  assert.equal(ineligibleCalls, 0);
});

test("build.mjs creates deterministic valid .xpi archive and VM-executable lib/dark-core.js", t => {
  const tmp1 = fs.mkdtempSync(path.join(os.tmpdir(), "stratacat-dm-1-"));
  const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), "stratacat-dm-2-"));
  t.after(() => {
    fs.rmSync(tmp1, { recursive: true, force: true });
    fs.rmSync(tmp2, { recursive: true, force: true });
  });

  execFileSync(process.execPath, [BUILD_SCRIPT, "--check"], { encoding: "utf8" });
  execFileSync(process.execPath, [BUILD_SCRIPT, "--out-dir", tmp1], { encoding: "utf8" });
  execFileSync(process.execPath, [BUILD_SCRIPT, "--out-dir", tmp2], { encoding: "utf8" });

  const unpackedDir = path.join(tmp1, "darkmode-extension", "unpacked");
  const manifest = JSON.parse(fs.readFileSync(path.join(unpackedDir, "manifest.json"), "utf8"));
  assert.equal(manifest.manifest_version, 2);
  assert.equal(manifest.version, "1.6.1");
  assert.equal(manifest.browser_specific_settings.gecko.id, "stratacat-darkmode@cyberfracture.com");
  assert.equal(manifest.browser_specific_settings.gecko.strict_min_version, "109.0");
  assert.deepStrictEqual(manifest.browser_specific_settings.gecko.data_collection_permissions.required, ["none"]);
  assert.equal(manifest.browser_action.default_area, "navbar");

  // Execute bundled lib/dark-core.js inside a clean VM context
  const coreSource = fs.readFileSync(path.join(unpackedDir, "lib", "dark-core.js"), "utf8");
  const sandbox = createSandbox();
  vm.runInContext(coreSource, sandbox, { filename: "lib/dark-core.js" });
  const core = sandbox.StratacatDarkCore;
  assert.equal(Object.isFrozen(core), true);
  const expectedExports = [
    "DARK_MODES",
    "DARK_SURFACE_PRESETS",
    "DEFAULT_DARK_CONFIG",
    "normalizeHexColor",
    "normalizeDarkConfig",
    "canonicalizeSiteKey",
    "resolveEffectiveDarkConfig",
    "isDarkModeActive",
    "parseCssColor",
    "parseBareRgbTriplet",
    "srgbToOklch",
    "oklchToSrgb",
    "relativeLuminance",
    "contrastRatio",
    "applyColorAdjustments",
    "createColorMapper",
    "buildPrepaintCurtainCss",
    "buildBaseTokensCss",
    "buildFilterModeCss",
    "compileRulesetToIR",
    "renderIRToCss",
    "transformInlineStyleDeclarations",
    "STORAGE_KEY",
    "EXT_DARK_MODES",
    "EXT_DEFAULT_DARK_CONFIG",
    "isEligibleUrl",
    "normalizeExtensionConfig",
    "normalizeStorageState",
    "resolveSiteState",
    "computeToggleConfig",
    "sanitizeImportPayload",
    "normalizeCssFetchUrl",
  ];
  for (const name of expectedExports) {
    assert.ok(name in core, `Missing export ${name} on StratacatDarkCore`);
  }
  const ir = core.compileRulesetToIR("body { background-color: #ffffff; color: #111111; }");
  assert.equal(ir.overflow, false);
  const rendered = core.renderIRToCss(ir, core.EXT_DEFAULT_DARK_CONFIG);
  assert.ok(rendered.includes("background-color: #14171f;"));

  // Deterministic .xpi archive integrity check
  const xpi1Path = path.join(tmp1, "stratacat-darkmode-1.6.1.xpi");
  const xpi2Path = path.join(tmp2, "stratacat-darkmode-1.6.1.xpi");
  const xpi1 = fs.readFileSync(xpi1Path);
  const xpi2 = fs.readFileSync(xpi2Path);
  assert.equal(Buffer.compare(xpi1, xpi2), 0, ".xpi output must be byte-for-byte deterministic");

  const entries = parseZipEntries(xpi1);
  const names = entries.map(e => e.name);
  assert.deepStrictEqual(names, [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
  for (const name of names) {
    assert.equal(name.includes("\\"), false);
  }
  assert.ok(names.includes("manifest.json"));
  assert.ok(names.includes("lib/dark-core.js"));
  assert.ok(names.includes("src/background.js"));
  assert.ok(names.includes("src/content.js"));

  const xpiManifest = JSON.parse(entries.find(e => e.name === "manifest.json").data.toString("utf8"));
  assert.deepStrictEqual(xpiManifest, manifest);
});

test("content.js excludes own fallback <style> and shadow.injectedStyle from sourceSheets, mutated, and onLoad", async () => {
  const sandbox = createSandbox();
  const core = loadCoreIntoSandbox(sandbox);
  vm.runInContext(fs.readFileSync(CONTENT_JS, "utf8"), sandbox, { filename: "src/content.js" });
  const { createContentController } = sandbox.__StratacatDarkContent;

  const dom = createMockDom({ readyState: "interactive" });
  const observers = [];
  const docLoadListeners = [];
  const shadowLoadListeners = [];
  const intervals = [];
  let pageSheetReads = 0;
  let ownSheetReads = 0;

  dom.win.MutationObserver = class TrackingMutationObserver {
    constructor(cb) {
      this.cb = cb;
      this.target = null;
      this.disconnected = false;
      observers.push(this);
    }
    observe(target) {
      this.target = target;
    }
    disconnect() {
      this.disconnected = true;
    }
  };
  dom.win.setInterval = cb => {
    intervals.push(cb);
    return intervals.length;
  };

  function emitRecords(targetRoot, records) {
    for (const obs of observers) {
      if (!obs.disconnected && obs.target === targetRoot) {
        obs.cb(records);
      }
    }
  }

  function attachSheetBehavior(rootEl, sheetList, targetRoot, styleEl) {
    if (styleEl.tagName !== "STYLE") {
      return;
    }
    const isOwn = styleEl.getAttribute("data-stratacat-dark-layer") !== null;
    if (!styleEl.sheet) {
      styleEl.sheet = {
        ownerNode: styleEl,
        disabled: false,
        media: { mediaText: "" },
        get cssRules() {
          if (isOwn) {
            ownSheetReads++;
          } else {
            pageSheetReads++;
          }
          return [];
        },
      };
    }
    if (!sheetList.includes(styleEl.sheet)) {
      sheetList.push(styleEl.sheet);
    }
    emitRecords(targetRoot, [{
      type: "childList",
      target: rootEl,
      addedNodes: [styleEl],
      removedNodes: [],
    }]);
  }

  function detachSheetBehavior(rootEl, sheetList, targetRoot, styleEl) {
    if (styleEl.sheet) {
      const idx = sheetList.indexOf(styleEl.sheet);
      if (idx !== -1) {
        sheetList.splice(idx, 1);
      }
    }
    emitRecords(targetRoot, [{
      type: "childList",
      target: rootEl,
      addedNodes: [],
      removedNodes: [styleEl],
    }]);
  }

  const realStyleEl = createMockElement("style", dom.doc);
  const realPageSheet = {
    ownerNode: realStyleEl,
    disabled: false,
    media: { mediaText: "" },
    get cssRules() {
      pageSheetReads++;
      return [{
        selectorText: ".page-box",
        style: { cssText: "background-color: #ffffff; color: #111111;" },
        cssRules: null,
        type: 1,
      }];
    },
  };
  realStyleEl.sheet = realPageSheet;
  dom.doc.styleSheets.push(realPageSheet);

  const origDocAddEvent = dom.doc.addEventListener.bind(dom.doc);
  dom.doc.addEventListener = (type, fn, opts) => {
    if (type === "load") {
      docLoadListeners.push(fn);
    }
    origDocAddEvent(type, fn, opts);
  };

  const origDocAppend = dom.doc.documentElement.appendChild.bind(dom.doc.documentElement);
  dom.doc.documentElement.appendChild = child => {
    const out = origDocAppend(child);
    attachSheetBehavior(dom.doc.documentElement, dom.doc.styleSheets, dom.doc, child);
    return out;
  };
  const origDocCreate = dom.doc.createElementNS.bind(dom.doc);
  dom.doc.createElementNS = (ns, tag) => {
    const el = origDocCreate(ns, tag);
    const origRemove = el.remove.bind(el);
    el.remove = () => {
      const prevParent = el.parentNode;
      origRemove();
      if (prevParent === dom.doc.documentElement) {
        detachSheetBehavior(dom.doc.documentElement, dom.doc.styleSheets, dom.doc, el);
      } else if (prevParent === shadowRoot) {
        detachSheetBehavior(shadowRoot, shadowRoot.styleSheets, shadowRoot, el);
      }
    };
    return el;
  };

  // Shadow root without adoptedStyleSheets forces shadow.injectedStyle <style> fallback
  const shadowChildren = [];
  const shadowRoot = {
    host: { isConnected: true },
    styleSheets: [],
    adoptedStyleSheets: null,
    appendChild(child) {
      child.parentNode = shadowRoot;
      child.parentElement = shadowRoot;
      if (!shadowChildren.includes(child)) {
        shadowChildren.push(child);
      }
      attachSheetBehavior(shadowRoot, shadowRoot.styleSheets, shadowRoot, child);
      return child;
    },
    addEventListener(type, fn) {
      if (type === "load") {
        shadowLoadListeners.push(fn);
      }
    },
    removeEventListener(type, fn) {
      if (type === "load") {
        const idx = shadowLoadListeners.indexOf(fn);
        if (idx !== -1) shadowLoadListeners.splice(idx, 1);
      }
    },
    querySelectorAll() {
      return [];
    },
  };
  shadowRoot.styleSheets.push({
    disabled: false,
    media: { mediaText: "" },
    cssRules: [{
      selectorText: ".shadow-item",
      style: { cssText: "background-color: #fafafa; color: #222222;" },
      cssRules: null,
      type: 1,
    }],
  });
  const hostEl = createMockElement("fallback-shadow-card", dom.doc, { shadowRoot });
  dom.doc.body.appendChild(hostEl);

  const ctrl = createContentController({
    win: dom.win,
    doc: dom.doc,
    core,
    runtime: {
      onMessage: createEventRegistry(),
      async sendMessage(msg) {
        if (msg.type === "CONTENT_READY") {
          return { ok: true, revision: 1, siteKey: "example.com", config: EXT_DEFAULT_DARK_CONFIG, active: true };
        }
        if (msg.type === "APPLY_CSS_LAYER") {
          return { ok: true, applied: false };
        }
        return { ok: true };
      },
    },
  });
  ctrl.start();
  await new Promise(resolve => setImmediate(resolve));
  ctrl.flush();
  await new Promise(resolve => setImmediate(resolve));
  ctrl.flush();

  const baseStyle = dom.getLayerStyle("base");
  const rulesStyle = dom.getLayerStyle("rules");
  const shadowStyle = shadowChildren.find(el => el.getAttribute("data-stratacat-dark-layer") === "shadow");
  assert.ok(baseStyle, "base fallback <style> should be appended");
  assert.ok(rulesStyle?.textContent.includes(".page-box"), "real page stylesheet should be transformed");
  assert.ok(shadowStyle?.textContent.includes(".shadow-item"), "shadow.injectedStyle should be populated");
  assert.equal(ownSheetReads, 0, "own injected stylesheets must never be read via cssRules");
  assert.equal(pageSheetReads, 1, "own style insertion must not trigger re-reads of page stylesheets");

  // Emit characterData, attribute, childList removal, and load events for own layers
  emitRecords(dom.doc, [
    { type: "characterData", target: { nodeType: 3, parentElement: baseStyle }, addedNodes: [], removedNodes: [] },
    { type: "attributes", target: baseStyle, attributeName: "media", addedNodes: [], removedNodes: [] },
    { type: "childList", target: dom.doc.documentElement, addedNodes: [], removedNodes: [baseStyle] },
  ]);
  for (const fn of docLoadListeners) {
    fn({ target: baseStyle });
  }
  for (const fn of shadowLoadListeners) {
    fn({ target: shadowStyle });
  }
  ctrl.flush();
  assert.equal(ownSheetReads, 0, "mutation/load must ignore own stylesheets");
  assert.equal(pageSheetReads, 1, "mutation/load on own layers must not re-read page sheets");

  // pollSheets() runs changed() once on the page sheet, never reads own sheets, and does not re-extract
  for (const cb of intervals) {
    cb();
  }
  assert.equal(ownSheetReads, 0, "poll must ignore own stylesheets");
  assert.equal(pageSheetReads, 2, "poll should only run a single changed() check on the page sheet");
  ctrl.flush();
  assert.equal(pageSheetReads, 2, "poll on own layers must not trigger re-extraction on flush");

  // Positive control: load event on a real page <style> still triggers a re-read
  for (const fn of docLoadListeners) {
    fn({ target: realStyleEl });
  }
  ctrl.flush();
  assert.equal(pageSheetReads, 3);

  ctrl.destroy();
});

test("content.js awaits clearing in-flight curtain APPLY_CSS_LAYER before alreadyDark()", async () => {
  const sandbox = createSandbox();
  const core = loadCoreIntoSandbox(sandbox);
  vm.runInContext(fs.readFileSync(CONTENT_JS, "utf8"), sandbox, { filename: "src/content.js" });
  const { createContentController } = sandbox.__StratacatDarkContent;

  function makeDeferred() {
    let resolve;
    const promise = new Promise(r => {
      resolve = r;
    });
    return { promise, resolve };
  }

  const dom = createMockDom({
    readyState: "loading",
    rootBg: "rgb(18, 20, 26)",
    bodyBg: "rgb(18, 20, 26)",
    bodyColor: "rgb(238, 242, 247)",
  });
  const events = [];
  const origGetComputedStyle = dom.win.getComputedStyle.bind(dom.win);
  dom.win.getComputedStyle = el => {
    events.push("alreadyDark");
    return origGetComputedStyle(el);
  };

  const insertDeferred = makeDeferred();
  const clearDeferred = makeDeferred();
  const layerMessages = [];
  const statuses = [];

  const ctrl = createContentController({
    win: dom.win,
    doc: dom.doc,
    core,
    runtime: {
      onMessage: createEventRegistry(),
      sendMessage(msg) {
        if (msg.type === "CONTENT_READY") {
          return Promise.resolve({
            ok: true,
            revision: 10,
            siteKey: "dark.example",
            config: EXT_DEFAULT_DARK_CONFIG,
            active: true,
          });
        }
        if (msg.type === "APPLY_CSS_LAYER") {
          layerMessages.push(plain(msg));
          if (msg.layer === "curtain" && msg.css !== "") {
            events.push("insert-start");
            return insertDeferred.promise;
          }
          if (msg.layer === "curtain" && msg.css === "") {
            events.push("clear-start");
            return clearDeferred.promise;
          }
        }
        if (msg.type === "CONTENT_STATUS") {
          statuses.push(plain(msg));
        }
        return Promise.resolve({ ok: true, applied: true });
      },
    },
  });

  ctrl.start();
  await new Promise(resolve => setImmediate(resolve));

  assert.ok(dom.getLayerStyle("curtain")?.textContent.includes("color-scheme: dark"));
  assert.equal(events.includes("insert-start"), true);

  // Trigger DOMContentLoaded while curtain insert APPLY_CSS_LAYER is still in flight
  dom.doc.readyState = "interactive";
  dom.doc.dispatchEvent("DOMContentLoaded");
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(dom.getLayerStyle("curtain"), null, "fallback curtain should be removed immediately");
  const clearMsg = layerMessages.find(m => m.layer === "curtain" && m.css === "");
  assert.ok(clearMsg, "clearing APPLY_CSS_LAYER must still be sent while insert is in flight");
  assert.ok(clearMsg.prevCss.includes("color-scheme: dark"));
  assert.equal(clearMsg.prevOrigin, "user");
  assert.equal(events.includes("alreadyDark"), false, "alreadyDark must wait for clear APPLY_CSS_LAYER");

  // Resolve insert first; alreadyDark must still wait for clear
  events.push("insert-done");
  insertDeferred.resolve({ ok: true, applied: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(events.includes("alreadyDark"), false, "alreadyDark must wait until clear finishes");

  // Resolve clear; now alreadyDark runs and reports autoSkipped
  events.push("clear-done");
  clearDeferred.resolve({ ok: true, applied: true });
  await new Promise(resolve => setImmediate(resolve));

  const clearStartIdx = events.indexOf("clear-start");
  const clearDoneIdx = events.indexOf("clear-done");
  const alreadyDarkIdx = events.indexOf("alreadyDark");
  assert.ok(clearStartIdx >= 0 && clearDoneIdx > clearStartIdx && alreadyDarkIdx > clearDoneIdx);
  assert.equal(statuses.at(-1)?.autoSkipped, true);
  assert.equal(layerMessages.some(m => m.layer === "base"), false);
  ctrl.destroy();
});

test("background.js suspend/wake uses monotonic revisions, removes pre-wake CSS via prevCss/prevOrigin, and clears stale tab data", async () => {
  const sandbox = createSandbox();
  const core = loadCoreIntoSandbox(sandbox);
  vm.runInContext(fs.readFileSync(BACKGROUND_JS, "utf8"), sandbox, { filename: "src/background.js" });
  vm.runInContext(fs.readFileSync(CONTENT_JS, "utf8"), sandbox, { filename: "src/content.js" });

  const mock = createMockBrowser([
    { id: 1, url: "https://site.example/page", active: true, currentWindow: true },
    { id: 2, url: "https://other.example/page", active: false, currentWindow: true },
  ]);

  const startMs = Date.now();
  const bg1 = sandbox.__StratacatDarkBackground.createBackgroundController({
    browserApi: mock.api,
    core,
    fetchFn: async () => makeMockResponse({ bodyText: "" }),
  });
  bg1.start();

  const rev1 = bg1.getDebugState().revision;
  assert.ok(rev1 >= startMs, "revision should initialize from Date.now()");

  await bg1.handleMessage(
    { type: "APPLY_CSS_LAYER", layer: "base", css: ":root{background:#14171f}", origin: "user", revision: rev1 },
    { tab: { id: 1 }, frameId: 0 },
  );
  await bg1.handleMessage({ type: "SET_SITE_RULE", siteKey: "site.example", config: { mode: "filter" } });
  const postBg1Rev = mock.calls.sendMessage.at(-1).message.revision;
  assert.ok(postBg1Rev > rev1);

  const dom = createMockDom({ readyState: "interactive" });
  const ctrl = sandbox.__StratacatDarkContent.createContentController({
    win: dom.win,
    doc: dom.doc,
    core,
    runtime: {
      onMessage: createEventRegistry(),
      async sendMessage() {
        return { ok: true, applied: true };
      },
    },
  });
  ctrl.applyState({
    type: "APPLY_STATE",
    revision: postBg1Rev,
    active: true,
    config: { ...EXT_DEFAULT_DARK_CONFIG, mode: "filter" },
  });
  assert.equal(ctrl.getState().revision, postBg1Rev);

  // Simulate MV2 persistent:false suspend and wake after wall-clock tick
  bg1.dispose();
  while (Date.now() <= postBg1Rev) {
    await new Promise(resolve => setTimeout(resolve, 2));
  }

  const bg2 = sandbox.__StratacatDarkBackground.createBackgroundController({
    browserApi: mock.api,
    core,
    fetchFn: async () => makeMockResponse({ bodyText: "" }),
  });
  bg2.start();
  assert.equal(bg2.getDebugState().injectedLayerCount, 0);

  await bg2.handleMessage({ type: "SET_SITE_RULE", siteKey: "site.example", config: { mode: "dynamic" } });
  const postWakeRev = mock.calls.sendMessage.at(-1).message.revision;
  assert.ok(postWakeRev > postBg1Rev, "post-wake revision must be strictly greater than pre-wake revision");

  ctrl.applyState({
    type: "APPLY_STATE",
    revision: postWakeRev,
    active: true,
    config: { ...EXT_DEFAULT_DARK_CONFIG, mode: "dynamic" },
  });
  assert.equal(ctrl.getState().revision, postWakeRev, "content script must accept post-wake revision");
  ctrl.destroy();

  // Replace after wake removes pre-wake CSS using prevCss/prevOrigin fallback
  mock.calls.insertCSS.length = 0;
  mock.calls.removeCSS.length = 0;
  const replaceRes = await bg2.handleMessage(
    {
      type: "APPLY_CSS_LAYER",
      layer: "base",
      css: ":root{background:#000000}",
      origin: "author",
      revision: postWakeRev,
      prevCss: ":root{background:#14171f}",
      prevOrigin: "user",
    },
    { tab: { id: 1 }, frameId: 0 },
  );
  assert.equal(replaceRes.applied, true);
  assert.equal(mock.calls.insertCSS.length, 1);
  assert.equal(mock.calls.insertCSS[0].details.code, ":root{background:#000000}");
  assert.equal(mock.calls.insertCSS[0].details.cssOrigin, "author");
  assert.equal(mock.calls.removeCSS.length, 1);
  assert.equal(mock.calls.removeCSS[0].details.code, ":root{background:#14171f}");
  assert.equal(mock.calls.removeCSS[0].details.cssOrigin, "user");

  // Clear after wake removes pre-wake CSS using prevCss/prevOrigin fallback
  mock.calls.removeCSS.length = 0;
  const clearRes = await bg2.handleMessage(
    {
      type: "APPLY_CSS_LAYER",
      layer: "rules",
      css: "",
      origin: "author",
      revision: postWakeRev,
      prevCss: "a{color:#fff}",
      prevOrigin: "author",
    },
    { tab: { id: 2 }, frameId: 0 },
  );
  assert.equal(clearRes.applied, true);
  assert.equal(mock.calls.removeCSS.length, 1);
  assert.equal(mock.calls.removeCSS[0].details.code, "a{color:#fff}");
  assert.equal(mock.calls.removeCSS[0].details.cssOrigin, "author");

  // Invalid prevOrigin is ignored
  mock.calls.removeCSS.length = 0;
  await bg2.handleMessage(
    {
      type: "APPLY_CSS_LAYER",
      layer: "inline",
      css: "",
      origin: "user",
      revision: postWakeRev,
      prevCss: "p{color:#fff}",
      prevOrigin: "invalid",
    },
    { tab: { id: 2 }, frameId: 0 },
  );
  assert.equal(mock.calls.removeCSS.length, 0);

  // Replace with identical prevCss/prevOrigin after wake must not remove the newly inserted sheet
  mock.calls.insertCSS.length = 0;
  mock.calls.removeCSS.length = 0;
  await bg2.handleMessage(
    {
      type: "APPLY_CSS_LAYER",
      layer: "inline",
      css: "span{color:#fff}",
      origin: "user",
      revision: postWakeRev,
      prevCss: "span{color:#fff}",
      prevOrigin: "user",
    },
    { tab: { id: 2 }, frameId: 0 },
  );
  assert.equal(mock.calls.insertCSS.length, 1);
  assert.equal(mock.calls.removeCSS.length, 0);

  // Navigating a tab to an ineligible URL clears stale tabStatus and injectedLayers for that tab only
  await bg2.handleMessage(
    { type: "CONTENT_STATUS", autoSkipped: false, overflowFallback: true },
    { tab: { id: 1 }, frameId: 0 },
  );
  assert.equal(bg2.getDebugState().tabStatusSize, 1);
  assert.equal(bg2.getDebugState().injectedLayerCount, 2);
  mock.calls.setIcon.length = 0;
  await bg2.handleTabUpdated(1, { url: "about:debugging" }, { id: 1, url: "about:debugging" });
  assert.equal(bg2.getDebugState().tabStatusSize, 0);
  assert.equal(bg2.getDebugState().injectedLayerCount, 1);
  assert.equal(mock.calls.setIcon.at(-1).path, "icons/toolbar-sun.svg");

  mock.calls.removeCSS.length = 0;
  await bg2.handleMessage(
    { type: "APPLY_CSS_LAYER", layer: "base", css: "", origin: "author", revision: postWakeRev },
    { tab: { id: 1 }, frameId: 0 },
  );
  assert.equal(mock.calls.removeCSS.length, 0);
  await bg2.handleMessage(
    { type: "APPLY_CSS_LAYER", layer: "inline", css: "", origin: "user", revision: postWakeRev },
    { tab: { id: 2 }, frameId: 0 },
  );
  assert.equal(mock.calls.removeCSS.length, 1);
  assert.equal(mock.calls.removeCSS[0].tabId, 2);
  assert.equal(mock.calls.removeCSS[0].details.code, "span{color:#fff}");
  assert.equal(bg2.getDebugState().injectedLayerCount, 0);

  bg2.dispose();
});

test("content.js extractRules fetches cross-origin @import rules and preserves @media/@supports/@layer wrappers", async () => {
  const sandbox = createSandbox();
  const core = loadCoreIntoSandbox(sandbox);
  vm.runInContext(fs.readFileSync(CONTENT_JS, "utf8"), sandbox, { filename: "src/content.js" });
  const { createContentController } = sandbox.__StratacatDarkContent;

  function makeCrossOriginSheet(href) {
    return {
      href,
      disabled: false,
      media: { mediaText: "" },
      get cssRules() {
        const err = new Error("Blocked");
        err.name = "SecurityError";
        throw err;
      },
    };
  }

  let hostReads = 0;
  const hostSheet = {
    disabled: false,
    media: { mediaText: "" },
    get cssRules() {
      hostReads++;
      return [
        {
          type: 3,
          media: { mediaText: "screen" },
          supportsText: "display: grid",
          layerName: "remote",
          styleSheet: makeCrossOriginSheet("https://cdn.example.org/imported-ok.css"),
        },
        {
          type: 3,
          media: { mediaText: "" },
          supportsText: "",
          layerName: "",
          styleSheet: makeCrossOriginSheet("https://cdn.example.org/imported-anon.css"),
        },
        {
          type: 3,
          media: { mediaText: "" },
          supportsText: "",
          layerName: null,
          styleSheet: makeCrossOriginSheet("https://cdn.example.org/imported-fail.css"),
        },
      ];
    },
  };

  const dom = createMockDom({ readyState: "interactive", styleSheets: [hostSheet] });
  const intervals = [];
  dom.win.setInterval = cb => {
    intervals.push(cb);
    return intervals.length;
  };

  const fetchCounts = new Map();
  const ctrl = createContentController({
    win: dom.win,
    doc: dom.doc,
    core,
    runtime: {
      onMessage: createEventRegistry(),
      async sendMessage(msg) {
        if (msg.type === "CONTENT_READY") {
          return { ok: true, revision: 1, siteKey: "example.com", config: EXT_DEFAULT_DARK_CONFIG, active: true };
        }
        if (msg.type === "APPLY_CSS_LAYER") {
          return { ok: true, applied: false };
        }
        if (msg.type === "FETCH_STYLESHEET") {
          fetchCounts.set(msg.url, (fetchCounts.get(msg.url) ?? 0) + 1);
          if (msg.url.endsWith("imported-ok.css")) {
            return { ok: true, css: '.imp { background: #fefefe url("bg.png"); color: #222222; }' };
          }
          if (msg.url.endsWith("imported-anon.css")) {
            return { ok: true, css: ".anon { color: #333333; }" };
          }
          return { ok: false, error: "HTTP 500" };
        }
        return { ok: true };
      },
    },
  });

  ctrl.start();
  await new Promise(resolve => setImmediate(resolve));
  ctrl.flush();
  await new Promise(resolve => setImmediate(resolve));
  ctrl.flush();
  await new Promise(resolve => setImmediate(resolve));

  const rulesText = dom.getLayerStyle("rules")?.textContent || "";
  assert.ok(rulesText.includes("@layer remote {"), "should preserve named @layer wrapper");
  assert.ok(rulesText.includes("@supports (display: grid) {"), "should preserve @supports wrapper");
  assert.ok(rulesText.includes("@media screen {"), "should preserve @media wrapper");
  assert.ok(rulesText.includes(".imp {"), "should render transformed cross-origin @import rules");
  assert.ok(!rulesText.includes("url("), "should strip url() from imported CSS");
  assert.ok(rulesText.includes("@layer {"), "should preserve anonymous @layer wrapper");
  assert.ok(rulesText.includes(".anon {"), "should render anonymous @layer imported rules");

  assert.equal(fetchCounts.get("https://cdn.example.org/imported-ok.css"), 1);
  assert.equal(fetchCounts.get("https://cdn.example.org/imported-anon.css"), 1);
  assert.equal(fetchCounts.get("https://cdn.example.org/imported-fail.css"), 1);

  // Polling sheets after error/ready imports checks changed() once and must not refetch or re-extract
  const readsBeforePoll = hostReads;
  for (const cb of intervals) {
    cb();
  }
  assert.equal(hostReads, readsBeforePoll + 1);
  ctrl.flush();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(hostReads, readsBeforePoll + 1);
  assert.equal(fetchCounts.get("https://cdn.example.org/imported-fail.css"), 1);
  assert.equal(fetchCounts.get("https://cdn.example.org/imported-ok.css"), 1);

  ctrl.destroy();
});

test("content.js rewrites HTML presentational color attributes and bridges cross-scope CSS variables", async () => {
  const sandbox = createSandbox();
  const core = loadCoreIntoSandbox(sandbox);
  vm.runInContext(fs.readFileSync(CONTENT_JS, "utf8"), sandbox, { filename: "src/content.js" });
  const { createContentController } = sandbox.__StratacatDarkContent;

  const docSheet = {
    disabled: false,
    media: { mediaText: "" },
    cssRules: [
      {
        selectorText: ":root",
        style: { cssText: "--modal-bg: #ffffff; --fg-default: #1f2328;" },
        cssRules: null,
        type: 1,
      },
      {
        selectorText: ".author-link",
        style: { cssText: "color: var(--author-color);" },
        cssRules: null,
        type: 1,
      },
    ],
  };

  const dom = createMockDom({ readyState: "interactive", styleSheets: [docSheet] });
  const hnTable = createMockElement("table", dom.doc, { attrs: { id: "hnmain", bgcolor: "#f6f6ef" } });
  const hnBar = createMockElement("td", dom.doc, { attrs: { bgcolor: "#ff6600" } });
  const legacyFont = createMockElement("font", dom.doc, { attrs: { color: "#000000" } });
  const authorLink = createMockElement("a", dom.doc, {
    attrs: { style: "--author-color: var(--fg-default);" },
  });
  hnTable.appendChild(hnBar);
  dom.doc.body.appendChild(hnTable);
  dom.doc.body.appendChild(legacyFont);
  dom.doc.body.appendChild(authorLink);

  const shadowRoot = {
    host: { isConnected: true },
    styleSheets: [],
    adoptedStyleSheets: [{
      disabled: false,
      media: { mediaText: "" },
      cssRules: [{
        selectorText: ":host",
        style: { cssText: "background: var(--modal-bg);" },
        cssRules: null,
        type: 1,
      }],
    }],
    addEventListener() {},
    removeEventListener() {},
    querySelectorAll() {
      return [];
    },
  };
  const modalHost = createMockElement("auth-flow-modal", dom.doc, { shadowRoot });
  dom.doc.body.appendChild(modalHost);

  const ctrl = createContentController({
    win: dom.win,
    doc: dom.doc,
    core,
    runtime: {
      onMessage: createEventRegistry(),
      async sendMessage(msg) {
        if (msg.type === "CONTENT_READY") {
          return { ok: true, revision: 1, siteKey: "example.com", config: EXT_DEFAULT_DARK_CONFIG, active: true };
        }
        if (msg.type === "APPLY_CSS_LAYER") {
          return { ok: true, applied: false };
        }
        return { ok: true };
      },
    },
  });

  ctrl.start();
  await new Promise(resolve => setImmediate(resolve));
  ctrl.flush();
  await new Promise(resolve => setImmediate(resolve));
  ctrl.flush();

  const rulesText = dom.getLayerStyle("rules")?.textContent || "";
  assert.ok(rulesText.includes(':where([bgcolor="\\#f6f6ef"]) { background-color: #161920; }'), rulesText);
  assert.ok(rulesText.includes(':where([bgcolor="\\#ff6600"]) { background-color: #b04400; }'), rulesText);
  assert.ok(rulesText.includes(':where(font[color="\\#000000"]) { color: #e8edf5; }'), rulesText);
  assert.ok(rulesText.includes("--sc-bg--modal-bg: #14171f;"), rulesText);
  assert.ok(rulesText.includes("color: var(--sc-fg--author-color, var(--author-color));"), rulesText);

  const inlineText = dom.getLayerStyle("inline")?.textContent || "";
  assert.ok(inlineText.includes("--sc-fg--author-color: var(--sc-fg--fg-default, var(--fg-default)) !important;"), inlineText);

  const injectedShadow = shadowRoot.adoptedStyleSheets[1]?.cssText || "";
  assert.ok(injectedShadow.includes("background: var(--sc-bg--modal-bg, var(--modal-bg));"), injectedShadow);

  ctrl.destroy();
});
