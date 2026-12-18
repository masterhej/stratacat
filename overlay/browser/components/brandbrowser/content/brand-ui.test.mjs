/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { IMMUTABLE_LOCKS as locks } from "../core/BrandInvariantLocks.mjs";
import { PRESET_IDS, PRIVACY_PRESETS } from "../core/BrandPrivacyPresets.mjs";
import { ENDPOINT_KEYS, normalizeRefererOrigin } from "../core/BrandEndpointPolicy.mjs";
import * as DarkModeSchema from "../core/BrandDarkModeSchema.mjs";
import * as AgentProtocol from "../core/BrandAgentProtocol.mjs";
import { normalizedBrandSlug } from "../core/BrandAgentAdminLogic.mjs";
import * as AgentAuthLogic from "../core/BrandAgentAuthLogic.mjs";
import { AGENT_EPHEMERAL_ATTR, AGENT_HANDOFF_ATTR } from "../core/BrandAgentLifecycle.mjs";
import * as BrandSchema from "../core/BrandSchema.mjs";

const { STEALTH_UNDER_RFP_PREF } = DarkModeSchema;
const CONTENT_DIR = path.dirname(fileURLToPath(import.meta.url));
const CONTROLLER_PATH = path.resolve(CONTENT_DIR, "../BrandWindowController.sys.mjs");
const ACTIVE_KEY = "brandbrowser-active-brand";

class TestEvent {
  constructor(type, properties = {}) {
    Object.assign(this, {
      type,
      bubbles: true,
      cancelable: true,
      defaultPrevented: false,
    }, properties);
  }

  preventDefault() {
    this.defaultPrevented = true;
  }

  stopPropagation() {
    this.__stopPropagation = true;
  }

  stopImmediatePropagation() {
    this.__stopImmediatePropagation = true;
    this.__stopPropagation = true;
  }
}

class TestEventTarget {
  constructor() {
    this.__listeners = new Map();
  }

  addEventListener(type, listener, options = {}) {
    if (!listener) {
      return;
    }
    if (typeof options === "boolean") {
      options = { capture: options };
    }
    if (options.signal?.aborted) {
      return;
    }
    const record = { listener, once: Boolean(options.once) };
    if (!this.__listeners.has(type)) {
      this.__listeners.set(type, []);
    }
    this.__listeners.get(type).push(record);
    options.signal?.addEventListener("abort", () => {
      this.removeEventListener(type, listener);
    }, { once: true });
  }

  removeEventListener(type, listener) {
    const listeners = this.__listeners.get(type);
    if (!listeners) {
      return;
    }
    const index = listeners.findIndex(record => record.listener === listener);
    if (index !== -1) {
      listeners.splice(index, 1);
    }
  }

  dispatchEvent(event) {
    if (typeof event === "string") {
      event = new TestEvent(event);
    }
    if (!event?.type) {
      throw new TypeError("A test event requires a type");
    }
    if (event.target == null) {
      event.target = this;
    }
    const path = [];
    for (let node = this; node; node = node.parentElement) {
      path.push(node);
      if (!event.bubbles) {
        break;
      }
    }
    for (const currentTarget of path) {
      event.currentTarget = currentTarget;
      for (const record of [...(thisListeners(currentTarget, event.type))]) {
        if (record.once) {
          currentTarget.removeEventListener(event.type, record.listener);
        }
        record.listener.call(currentTarget, event);
        if (event.__stopImmediatePropagation) {
          break;
        }
      }
      if (event.__stopPropagation) {
        break;
      }
    }
    event.currentTarget = null;
    return !event.defaultPrevented;
  }
}

function thisListeners(target, type) {
  return target.__listeners?.get(type) ?? [];
}

class TestClassList {
  constructor(element) {
    this.element = element;
  }

  tokens() {
    return new Set((this.element.className ?? "").split(/\s+/).filter(Boolean));
  }

  write(tokens) {
    this.element.className = [...tokens].join(" ");
    // Per WHATWG DOMTokenList spec, add/remove always queue a class attribute mutation.
    notifyDomMutation(this.element, "attributes", "class");
  }

  add(...names) {
    const tokens = this.tokens();
    for (const name of names) {
      tokens.add(name);
    }
    this.write(tokens);
  }

  remove(...names) {
    const tokens = this.tokens();
    for (const name of names) {
      tokens.delete(name);
    }
    this.write(tokens);
  }

  contains(name) {
    return this.tokens().has(name);
  }
}

class TestStyle {
  constructor() {
    this.properties = new Map();
  }

  setProperty(name, value) {
    this.properties.set(name, String(value));
  }

  getPropertyValue(name) {
    return this.properties.get(name) ?? "";
  }

  removeProperty(name) {
    this.properties.delete(name);
  }
}

class TestElement extends TestEventTarget {
  constructor(document, tagName) {
    super();
    this.ownerDocument = document;
    this.localName = tagName;
    this.tagName = tagName.toUpperCase();
    this.children = [];
    this.parentElement = null;
    this.attributes = new Map();
    this.dataset = {};
    this.style = new TestStyle();
    this.classList = new TestClassList(this);
    this.className = "";
    this.hidden = false;
    this.open = false;
    this.__textContent = "";
  }

  get isConnected() {
    if (this.__connectedOverride != null) {
      return this.__connectedOverride;
    }
    let root = this;
    while (root.parentElement) {
      root = root.parentElement;
    }
    return root === this.ownerDocument.documentElement;
  }

  set isConnected(value) {
    this.__connectedOverride = value;
  }

  clearConnectionOverride() {
    delete this.__connectedOverride;
  }

  get firstElementChild() {
    return this.children[0] ?? null;
  }

  get nextElementSibling() {
    if (!this.parentElement) {
      return null;
    }
    const siblings = this.parentElement.children;
    return siblings[siblings.indexOf(this) + 1] ?? null;
  }

  get childElementCount() {
    return this.children.length;
  }

  get textContent() {
    return this.__textContent + this.children.map(child => child.textContent).join("");
  }

  set textContent(value) {
    const next = String(value ?? "");
    if (this.children.length === 0 && this.__textContent === next) {
      return;
    }
    const removedChildren = this.children.length > 0;
    for (const child of this.children) {
      child.parentElement = null;
    }
    this.children = [];
    this.__textContent = next;
    if (removedChildren) {
      notifyDomMutation(this, "childList");
    }
    notifyDomMutation(this, "characterData");
  }

  append(...nodes) {
    let added = false;
    for (const node of nodes) {
      if (!node) {
        continue;
      }
      if (node.nodeType === 11) {
        this.append(...node.children);
        continue;
      }
      if (node.parentElement) {
        node.remove();
      }
      node.parentElement = this;
      this.children.push(node);
      added = true;
    }
    if (added) {
      notifyDomMutation(this, "childList");
    }
  }

  prepend(...nodes) {
    for (const node of nodes.reverse()) {
      if (!node) {
        continue;
      }
      if (node.parentElement) {
        node.remove();
      }
      node.parentElement = this;
      this.children.unshift(node);
    }
  }

  replaceChildren(...nodes) {
    for (const child of this.children) {
      child.parentElement = null;
    }
    this.children = [];
    this.append(...nodes);
  }

  remove() {
    const parent = this.parentElement;
    if (!parent) {
      return;
    }
    const siblings = parent.children;
    siblings.splice(siblings.indexOf(this), 1);
    this.parentElement = null;
    notifyDomMutation(parent, "childList");
  }

  contains(node) {
    for (let current = node; current; current = current.parentElement) {
      if (current === this) {
        return true;
      }
    }
    return false;
  }

  querySelector(selector) {
    assert.ok(selector.startsWith("."), selector);
    return findElement(this, node => node.classList.contains(selector.slice(1)));
  }

  get elements() {
    return descendants(this).filter(node => ["input", "select", "button"].includes(node.localName));
  }

  closest(selector) {
    const selectors = selector.split(",").map(part => part.trim());
    for (let node = this; node; node = node.parentElement) {
      if (selectors.includes("#" + node.id)) {
        return node;
      }
    }
    return null;
  }

  setAttribute(name, value) {
    const next = String(value);
    if (this.attributes.get(name) === next) {
      return;
    }
    this.attributes.set(name, next);
    notifyDomMutation(this, "attributes", name);
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  hasAttribute(name) {
    return this.attributes.has(name);
  }

  removeAttribute(name) {
    if (!this.attributes.has(name)) {
      return;
    }
    this.attributes.delete(name);
    notifyDomMutation(this, "attributes", name);
  }

  toggleAttribute(name, force) {
    const present = force ?? !this.hasAttribute(name);
    if (present) {
      this.setAttribute(name, "");
    } else {
      this.removeAttribute(name);
    }
    return present;
  }

  click() {
    this.dispatchEvent(new TestEvent("click", { cancelable: true }));
  }

  focus() {
    this.ownerDocument.activeElement = this;
  }

  showModal() {
    this.open = true;
  }

  close(returnValue = "") {
    if (this.localName === "dialog" && this.open) {
      this.returnValue = returnValue;
      this.open = false;
      this.dispatchEvent(new TestEvent("close"));
    }
  }

  add(node) {
    this.append(node);
  }

  openPopup() {}
  openPopupAtScreen() {}
  scrollIntoView() {}
  setCustomValidity(message) {
    this.validationMessage = message;
  }
  reportValidity() {
    return !this.validationMessage;
  }

  getBoundingClientRect() {
    return { top: 0, bottom: 40, left: 0, right: 40 };
  }
}

function* walkElements(node) {
  yield node;
  for (const child of node.children) {
    yield* walkElements(child);
  }
}

class TestDocument extends TestEventTarget {
  constructor() {
    super();
    this.documentElement = this.createElementNS("http://www.w3.org/1999/xhtml", "html");
    this.head = this.createElementNS("http://www.w3.org/1999/xhtml", "head");
    this.body = this.createElementNS("http://www.w3.org/1999/xhtml", "body");
    this.documentElement.append(this.head, this.body);
    this.activeElement = this.body;
    this.title = "";
    this.l10n = {
      addResourceIds() {},
      setAttributes(element, id) {
        element.setAttribute("data-l10n-id", id);
      },
      formatValue: async id => id,
      formatMessages: async keys => keys.map(() => null),
      translateElements: async () => {},
    };
  }

  createElementNS(_namespace, tagName) {
    return new TestElement(this, tagName);
  }

  createXULElement(tagName) {
    return new TestElement(this, tagName);
  }

  createDocumentFragment() {
    const fragment = new TestElement(this, "#document-fragment");
    fragment.nodeType = 11;
    return fragment;
  }

  getElementById(id) {
    for (const element of walkElements(this.documentElement)) {
      if (element.id === id) {
        return element;
      }
    }
    return null;
  }

  querySelector(selector) {
    const [, href] = /^link\[href="([^"]+)"\]$/.exec(selector);
    return findElement(this.documentElement, element =>
      element.localName === "link" && (element.getAttribute("href") ?? element.href) === href
    );
  }
}

const liveMutationObservers = new Set();
let mutationFlushScheduled = false;

function scheduleMutationDelivery() {
  if (mutationFlushScheduled) {
    return;
  }
  mutationFlushScheduled = true;
  queueMicrotask(() => {
    mutationFlushScheduled = false;
    for (const observer of [...liveMutationObservers]) {
      if (!observer.records.length) {
        continue;
      }
      const records = observer.records.splice(0, observer.records.length);
      observer.callback(records, observer);
    }
  });
}

function mutationRecordMatches(spec, target, type, attributeName) {
  const { target: root, options } = spec;
  if (type === "attributes") {
    if (!options.attributes) {
      return false;
    }
    if (options.attributeFilter && !options.attributeFilter.includes(attributeName)) {
      return false;
    }
  } else if (type === "characterData") {
    if (!options.characterData) {
      return false;
    }
  } else if (!options.childList) {
    return false;
  }
  if (root === target) {
    return true;
  }
  return Boolean(options.subtree && root.contains?.(target));
}

function notifyDomMutation(target, type, attributeName) {
  let queued = false;
  for (const observer of liveMutationObservers) {
    for (const spec of observer.observing) {
      if (!mutationRecordMatches(spec, target, type, attributeName)) {
        continue;
      }
      observer.records.push({ type, target, attributeName });
      queued = true;
    }
  }
  if (queued) {
    scheduleMutationDelivery();
  }
}

class TestMutationObserver {
  constructor(callback) {
    this.callback = callback;
    this.records = [];
    this.observing = [];
    liveMutationObservers.add(this);
  }

  observe(target, options = {}) {
    this.observing.push({ target, options });
  }

  disconnect() {
    this.observing = [];
    this.records = [];
    liveMutationObservers.delete(this);
  }

  takeRecords() {
    const records = this.records.splice(0, this.records.length);
    return records;
  }
}

let nextPanelId = 1;

class TestBrowser extends TestEventTarget {
  constructor(window) {
    super();
    this.window = window;
    this.tabs = [];
    this.tabContainer = new TestEventTarget();
    this.tabpanels = { children: [], selectedIndex: 0 };
    this.deferSelection = false;
    this.hideTabCalls = 0;
    this.clearMultiSelectedTabs = () => {};
    this.addTrustedTab("about:blank");
  }

  getTabForBrowser(browser) {
    return this.tabs.find(tab => tab.linkedBrowser === browser) ?? null;
  }

  get selectedTab() {
    return this._selectedTab;
  }

  set selectedTab(tab) {
    if (this.deferSelection) {
      return;
    }
    this._selectedTab = tab;
    const index = this.tabs.indexOf(tab);
    if (index !== -1) {
      this.tabpanels.selectedIndex = index;
    }
  }

  addTrustedTab(url, options = {}) {
    return this.addTab(url, options);
  }

  addWebTab(url, options = {}) {
    return this.addTab(url, options);
  }

  addTab(url, { userContextId = 0 } = {}) {
    const tab = new TestElement(this.window.document, "tab");
    tab.isConnected = true;
    tab.closing = false;
    tab.hidden = false;
    tab.setAttribute("usercontextid", String(Number(userContextId) || 0));
    const panel = new TestElement(this.window.document, "panel");
    panel.id = "test-panel-" + nextPanelId++;
    tab.linkedPanel = panel.id;
    tab.linkedBrowser = {
      currentURI: { spec: url },
      hasLayers: true,
      isConnected: true,
      isRemoteBrowser: true,
    };
    this.tabs.push(tab);
    this.tabpanels.children.push(panel);
    if (!this._selectedTab) {
      this.selectedTab = tab;
    }
    return tab;
  }

  removeTab(tab) {
    const index = this.tabs.indexOf(tab);
    if (index === -1) {
      return;
    }
    this.tabs.splice(index, 1);
    this.tabpanels.children.splice(index, 1);
    tab.isConnected = false;
    tab.closing = true;
    if (tab.linkedBrowser) {
      tab.linkedBrowser.isConnected = false;
    }
    if (this._selectedTab === tab) {
      this._selectedTab = this.tabs[0] ?? null;
    }
    this.tabpanels.selectedIndex = this.tabs.indexOf(this._selectedTab);
  }

  hideTab(tab) {
    this.hideTabCalls++;
    tab.hidden = true;
  }

  showTab(tab) {
    tab.hidden = false;
  }
}

function createBrowserWindow({ shareControls = false } = {}) {
  const window = new TestEventTarget();
  window.closed = false;
  window.AbortController = AbortController;
  window.MutationObserver = TestMutationObserver;
  window.URL = URL;
  window.__now = 0;
  window.__rafId = 0;
  window.__raf = new Map();
  window.framesRun = 0;
  window.performance = { now: () => window.__now };
  window.requestAnimationFrame = callback => {
    const id = ++window.__rafId;
    window.__raf.set(id, callback);
    return id;
  };
  window.cancelAnimationFrame = id => {
    window.__raf.delete(id);
  };
  window.__timeoutId = 0;
  window.__timeouts = new Map();
  window.setTimeout = (callback, delay = 0) => {
    const id = ++window.__timeoutId;
    window.__timeouts.set(id, { callback, delay });
    return id;
  };
  window.clearTimeout = id => {
    window.__timeouts.delete(id);
  };
  window.runTimeout = id => {
    const timer = window.__timeouts.get(id);
    if (timer) {
      window.__timeouts.delete(id);
      timer.callback();
    }
  };
  window.runAnimationFrame = (step = 100) => {
    window.__now += step;
    const callbacks = [...window.__raf.values()];
    window.__raf.clear();
    window.framesRun += callbacks.length;
    for (const callback of callbacks) {
      callback(window.__now);
    }
    return callbacks.length;
  };
  window.document = new TestDocument();
  window.getComputedStyle = element => element.style;
  window.gBrowser = new TestBrowser(window);
  window.gURLBar = { select() {} };
  window.createImageBitmap = async () => {
    throw new Error("createImageBitmap is not needed by these tests");
  };

  const browserBox = window.document.createElementNS("http://www.w3.org/1999/xhtml", "div");
  browserBox.id = "browser";
  const toolbox = window.document.createElementNS("http://www.w3.org/1999/xhtml", "div");
  toolbox.id = "nav-bar-customization-target";
  const contentBox = window.document.createElementNS("http://www.w3.org/1999/xhtml", "div");
  contentBox.id = "tabbrowser-tabbox";
  browserBox.append(contentBox);
  window.document.body.append(browserBox, toolbox);
  const userContextIcons = window.document.createXULElement("hbox");
  userContextIcons.id = "userContext-icons";
  userContextIcons.hidden = true;
  const userContextIndicator = window.document.createXULElement("image");
  userContextIndicator.id = "userContext-indicator";
  const userContextLabel = window.document.createXULElement("label");
  userContextLabel.id = "userContext-label";
  userContextLabel.textContent = "Alpha";
  userContextIcons.setAttribute("tooltiptext", "Alpha");
  userContextIcons.append(userContextIndicator, userContextLabel);
  toolbox.append(userContextIcons);
  if (shareControls) {
    const pageActions = window.document.createXULElement("hbox");
    pageActions.id = "page-action-buttons";
    toolbox.append(pageActions);
    const tabMenu = window.document.createXULElement("menupopup");
    tabMenu.id = "tabContextMenu";
    window.document.body.append(tabMenu);
  }
  return window;
}

function loadUiFile(url, ui) {
  const file = url.split("/").pop();
  const source = readFileSync(path.join(CONTENT_DIR, file), "utf8");
  const exportNames = {
    "brand-rail.js": ["BrandRail"],
    "brand-dialogs.js": ["BrandDialogs"],
    "brand-drawer.js": ["BrandDrawer"],
    "brand-darkmode-control.js": ["BrandDarkModeControl", "createDarkModeFields"],
  }[file];
  assert.ok(exportNames, "Test harness recognizes " + file);
  const context = vm.createContext({
    ui,
    ChromeUtils: {
      importESModule(specifier) {
        if (specifier === "resource:///modules/brandbrowser/core/BrandAgentProtocol.mjs") {
          return AgentProtocol;
        }
        assert.equal(specifier, "resource:///modules/brandbrowser/BrandCatalog.sys.mjs");
        return loadCatalog();
      },
    },
  });
  vm.runInContext(`${source}\nObject.assign(ui, { ${exportNames.join(", ")} });`, context, {
    filename: path.join(CONTENT_DIR, file),
  });
}

function loadCatalog() {
  const catalogPath = path.resolve(CONTENT_DIR, "../BrandCatalog.sys.mjs");
  const source = readFileSync(catalogPath, "utf8")
    .replace(/^import\s+[\s\S]*?from\s+"[^"]+";\n/gm, "")
    .replace(/^export\s+/gm, "");
  const identityService = {
    _dataReady: false,
    ensureDataReady() {
      this._dataReady = true;
    },
    getPublicIdentities() {
      return [];
    },
    getPrivateUserContextIds() {
      return [];
    },
    ensureBrandIdentity() {},
    async flushNow() {},
    remove() {},
  };
  let uuidCounter = 0;
  const context = vm.createContext({
    ChromeUtils: {
      defineESModuleGetters(target, specs) {
        for (const key of Object.keys(specs)) {
          Object.defineProperty(target, key, {
            get: () => key === "ContextualIdentityService" ? identityService : {},
          });
        }
      },
    },
    Services: {
      uuid: {
        generateUUID() {
          const uuid = ++uuidCounter;
          return { toString: () => `{test-uuid-${uuid}}` };
        },
      },
      prefs: {
        getStringPref: (_name, fallback = "") => fallback,
        setStringPref() {},
        getIntPref: (_name, fallback = 0) => fallback,
        setIntPref() {},
        getBoolPref: (_name, fallback = false) => fallback,
        setBoolPref() {},
        clearUserPref() {},
        savePrefFile() {},
      },
      obs: { notifyObservers() {} },
    },
    PathUtils: {
      profileDir: "/tmp/brand-catalog-test",
      join: (...parts) => parts.join("/"),
    },
    CATALOG_DDL: "",
    DEFAULT_BRAND_PRIVACY: {
      resistFingerprinting: false,
      letterboxing: false,
      spoofTimezoneUtc: true,
      allowDynamicTheme: true,
      strictFirstPartyIsolation: false,
      mockBeaconApi: false,
      geoEnabled: false,
      geoUseNetwork: false,
      geoSpoofEnabled: false,
      geoSpoofLatitude: null,
      geoSpoofLongitude: null,
      geoSpoofAccuracy: 100,
      screenWakeLock: false,
      videoWakeLock: true,
      vpnEnforced: false,
      blockWebRtc: false,
      blockPrivateNetwork: false,
    },
    normalizeBrandPrivacy(input) {
      return { ...context.DEFAULT_BRAND_PRIVACY, ...(input || {}) };
    },
    computeEffectiveBrandPrivacy(privacy, route) {
      const base = context.normalizeBrandPrivacy(privacy);
      if (route && route.type && route.type !== "direct") {
        return {
          ...base,
          vpnEnforced: route.failClosed !== false,
          blockWebRtc: true,
          blockPrivateNetwork: true,
          geoEnabled: false,
          geoUseNetwork: false,
        };
      }
      return { ...base, vpnEnforced: false };
    },
    ROUTE_TYPES: ["direct", "socks5", "http", "wireguard", "openvpn"],
    isRoutedBrand(route) {
      return Boolean(route && route.type && route.type !== "direct");
    },
    serializeBrandPrivacyOverrides() {
      return "{}";
    },
    allocateNextUserContextId() {
      return 6;
    },
    normalizedBrandSlug,
    normalizeAllowedOrigins: AgentProtocol.normalizeAllowedOrigins,
    validatePolicyOriginFields: AgentProtocol.validatePolicyOriginFields,
    console,
  });
  vm.runInContext(
    `${source}\nthis.__catalogTestModule = { BRAND_COLOR_PALETTE, nextBrandPaletteAccent, BrandCatalog };`,
    context,
    { filename: catalogPath },
  );
  return context.__catalogTestModule;
}

async function saveBrandPresentation(catalog, cachedBrands, draft = {}, uuid, retiredContextIds = []) {
  const presentations = [];
  catalog._db = {
    executeTransaction: async operation => operation(),
    execute: async (sql, params = {}) => {
      if (sql.includes("INSERT OR REPLACE INTO brand_rail")) {
        presentations.push(JSON.parse(params.presentation));
      }
      return [];
    },
  };
  catalog._brandCache = new Map(cachedBrands.map(brand => [brand.uuid, brand]));
  catalog._retiredContextIds = new Set(retiredContextIds);
  catalog._privacyByBrand = new Map();
  catalog.syncPrivacyOverrides = () => {};
  catalog._refresh = async () => {};
  catalog.notifyListeners = () => {};
  await catalog._save({ name: "Test Brand", ...draft }, uuid);
  return presentations.at(-1);
}

function createSessionStore() {
  const values = new WeakMap();
  return {
    promiseInitialized: Promise.resolve(),
    getCustomWindowValue(window, key) {
      return values.get(window)?.get(key) ?? "";
    },
    setCustomWindowValue(window, key, value) {
      if (!values.has(window)) {
        values.set(window, new Map());
      }
      values.get(window).set(key, value);
    },
    getClosedTabDataForWindow() {
      return [];
    },
    undoCloseById() {
      return null;
    },
  };
}

function installTestGlobals() {
  const windows = [];
  const observerListeners = new Map();
  const prefValues = new Map([["extensions.activeThemeID", "default-theme@mozilla.org"]]);
  const prefObservers = [];
  const notifyPrefObservers = name => {
    for (const { observed, observer } of [...prefObservers]) {
      if (observed !== name) {
        continue;
      }
      if (typeof observer === "function") {
        observer(null, "nsPref:changed", name);
      } else {
        observer.observe?.(null, "nsPref:changed", name);
      }
    }
  };
  const services = {
    prefs: {
      getStringPref(name, fallback = "") {
        return prefValues.has(name) ? prefValues.get(name) : fallback;
      },
      setStringPref(name, value) {
        prefValues.set(name, String(value));
        notifyPrefObservers(name);
      },
      getBoolPref(name, fallback = false) {
        return prefValues.has(name) ? Boolean(prefValues.get(name)) : fallback;
      },
      setBoolPref(name, value) {
        prefValues.set(name, Boolean(value));
        notifyPrefObservers(name);
      },
      prefIsLocked() {
        return false;
      },
      addObserver(name, observer) {
        if (!prefObservers.some(entry => entry.observed === name && entry.observer === observer)) {
          prefObservers.push({ observed: name, observer });
        }
      },
      removeObserver(name, observer) {
        const index = prefObservers.findIndex(entry => entry.observed === name && entry.observer === observer);
        if (index !== -1) {
          prefObservers.splice(index, 1);
        }
      },
      observerCount() {
        return prefObservers.length;
      },
    },
    obs: {
      addObserver(observer, topic) {
        if (!observerListeners.has(topic)) {
          observerListeners.set(topic, []);
        }
        observerListeners.get(topic).push(observer);
      },
      removeObserver(observer, topic) {
        const listeners = observerListeners.get(topic) ?? [];
        const index = listeners.indexOf(observer);
        if (index !== -1) {
          listeners.splice(index, 1);
        }
      },
      notifyObservers(subject, topic) {
        for (const observer of [...(observerListeners.get(topic) ?? [])]) {
          observer(subject, topic);
        }
      },
    },
    wm: {
      getEnumerator() {
        return windows.filter(window => !window.closed);
      },
    },
    scriptloader: {
      loadSubScript: loadUiFile,
    },
  };
  const sessionStore = createSessionStore();
  globalThis.Services = services;
  globalThis.SessionStore = sessionStore;
  globalThis.BrowserWindowTracker = {};
  globalThis.PrivateBrowsingUtils = { isWindowPrivate: () => false };
  globalThis.Cc = {
    "@mozilla.org/supports-string;1": {
      createInstance: () => ({ data: "" }),
    },
  };
  globalThis.Ci = { nsISupportsString: 1 };
  return { services, sessionStore, windows };
}

installTestGlobals();
globalThis.AGENT_EPHEMERAL_ATTR = AGENT_EPHEMERAL_ATTR;
globalThis.AGENT_HANDOFF_ATTR = AGENT_HANDOFF_ATTR;
const controllerSource = readFileSync(CONTROLLER_PATH, "utf8")
  .replace(/^import\s+[\s\S]*?from\s+"[^"]+";\n/gm, "")
  .replace(/^export\s+/gm, "") +
  "\nglobalThis.__brandUiTestModule = { BrandWindowController, hydrateChromeBeforeShow, initialBrands };";
vm.runInThisContext(controllerSource, { filename: CONTROLLER_PATH });
const { BrandWindowController, hydrateChromeBeforeShow, initialBrands } = globalThis.__brandUiTestModule;

function loadGlue(services, modules = {}, globals = {}) {
  const gluePath = path.resolve(CONTENT_DIR, "../BrandBrowserGlue.sys.mjs");
  const source = readFileSync(gluePath, "utf8")
    .replace(/^import\s+[\s\S]*?from\s+"[^"]+";\n/gm, "")
    .replace(/^export\s+/gm, "");
  return vm.runInNewContext(`${source}\nBrandBrowserGlue;`, {
    Services: services,
    PRESET_IDS,
    BrandDarkModeService: { init() {}, uninit() {}, attachWindow() {} },
    ...globals,
    ChromeUtils: {
      defineESModuleGetters(target) {
        Object.assign(target, { hydrateChromeBeforeShow, ...modules });
      },
    },
    console,
  }, { filename: gluePath });
}

function baseBrands() {
  return [
    { uuid: "brand-a", name: "Alpha", userContextId: 1, accent: "#7569e8" },
    { uuid: "brand-b", name: "Beta", userContextId: 2, accent: "#16877c" },
  ];
}

function createBackend(brands = baseBrands(), library = {}) {
  const state = {
    brands: brands.map(brand => ({ ...brand })),
    nextContext: 10,
  };
  const backend = {
    state,
    listBrands: async () => state.brands.map(brand => ({ ...brand })),
    saveBrand: async (draft, uuid) => {
      const existing = uuid && state.brands.find(brand => brand.uuid === uuid);
      if (existing) {
        Object.assign(existing, draft);
        return { ...existing };
      }
      const brand = {
        ...draft,
        uuid: uuid ?? "brand-" + state.nextContext,
        userContextId: state.nextContext++,
      };
      state.brands.push(brand);
      return { ...brand };
    },
    subscribe(listener) {
      this.notify = listener;
      return () => { this.notify = null; };
    },
    getBrandStatus() {
      return {};
    },
    getBrandLibrary: async () => ({
      pinnedApps: [],
      bookmarks: [],
      history: [],
      downloads: [],
      downloadDir: "",
      ...library,
    }),
    clearBrandHistory: async () => {},
  };
  return backend;
}

async function flushMicrotasks(turns = 20) {
  for (let index = 0; index < turns; index++) {
    await Promise.resolve();
  }
}

function flushAnimationFrames(window, limit = 20) {
  let frames = 0;
  while (window.__raf.size && frames < limit) {
    window.runAnimationFrame();
    frames++;
  }
  return frames;
}

async function setupController({ brands, library, shareControls = false, backendOverrides, beforeAttach } = {}) {
  const mocks = installTestGlobals();
  const window = createBrowserWindow({ shareControls });
  beforeAttach?.(window.document);
  mocks.windows.push(window);
  const backend = Object.assign(createBackend(brands, library), backendOverrides);
  const controller = new BrandWindowController(window, backend);
  await controller.init();
  flushAnimationFrames(window);
  return { ...mocks, window, browser: window.gBrowser, backend, controller };
}

function descendants(node) {
  return [...walkElements(node)];
}

function findElement(node, predicate) {
  return descendants(node).find(predicate) ?? null;
}

function findL10n(node, id) {
  return findElement(node, element => element.getAttribute("data-l10n-id") === "brandbrowser-" + id);
}

function contextId(tab) {
  return Number(tab.getAttribute("usercontextid"));
}

function contrastRatio(first, second) {
  const luminance = color => [0.2126, 0.7152, 0.0722].reduce((sum, weight, index) => {
    const component = Number.parseInt(color.slice(1 + index * 2, 3 + index * 2), 16) / 255;
    return sum + weight * (component <= 0.04045 ? component / 12.92 : ((component + 0.055) / 1.055) ** 2.4);
  }, 0);
  const [a, b] = [luminance(first) + 0.05, luminance(second) + 0.05];
  return Math.max(a, b) / Math.min(a, b);
}

test("native search keeps Ctrl+K and Ctrl+E while Ctrl+Alt+K opens Brand search", async t => {
  const { controller, window } = await setupController();
  t.after(() => controller.destroy());
  let searches = 0;
  const { document } = window;
  const searchCommand = document.createXULElement("command");
  searchCommand.id = "Tools:Search";
  searchCommand.doCommand = () => searches++;
  document.body.append(searchCommand);

  const keydown = (key, properties = {}) => {
    const event = new TestEvent("keydown", {
      key, ctrlKey: true, getModifierState: () => false, ...properties,
    });
    window.dispatchEvent(event);
    return event;
  };

  const nativeShortcut = keydown("k");
  assert.equal(nativeShortcut.defaultPrevented, false);
  assert.equal(nativeShortcut.__stopImmediatePropagation, undefined);
  await flushMicrotasks();
  assert.equal(searches, 0);
  assert.equal(controller.dialogs.isOpen, false);

  const searchShortcut = keydown("e");
  assert.equal(searchShortcut.defaultPrevented, true);
  assert.equal(searchShortcut.__stopImmediatePropagation, true);
  await flushMicrotasks();
  assert.equal(searches, 1);
  assert.equal(controller.dialogs.isOpen, false);

  const consumedShortcut = keydown("e", { defaultPrevented: true });
  assert.equal(consumedShortcut.__stopImmediatePropagation, undefined);
  await flushMicrotasks();
  assert.equal(searches, 1);

  searchCommand.remove();
  const shortcutWithoutCommand = keydown("e");
  assert.equal(shortcutWithoutCommand.defaultPrevented, false);
  assert.equal(shortcutWithoutCommand.__stopImmediatePropagation, undefined);

  const shortcut = keydown("k", { altKey: true });
  assert.equal(shortcut.defaultPrevented, true);
  assert.equal(shortcut.__stopImmediatePropagation, true);
  await flushMicrotasks();
  assert.equal(controller.dialogs.isOpen, true);
  assert.ok(findL10n(controller.dialogs.dialog, "switch-title"));
  const button = findL10n(controller.rail.root, "switch-action");
  assert.equal(button.getAttribute("aria-keyshortcuts"), "Control+Alt+K");
});

test("the pinned rail starts with brand buttons and no heading", async t => {
  const brands = baseBrands();
  brands[0].pinned = true;
  const { controller } = await setupController({ brands });
  t.after(() => controller.destroy());
  const section = controller.rail.list.firstElementChild;
  assert.ok(section.classList.contains("brandbrowser-rail-pinned"));
  assert.deepEqual(section.children.map(child => child.dataset.uuid), ["brand-a"]);
  assert.doesNotMatch(section.textContent, /◆/);
});

test("agent status updates and the tab context menu shares the intended tab when agents are allowed", async t => {
  const states = new Map();
  const toggles = [];
  const switches = [];
  const brands = baseBrands().map(brand => ({ ...brand, agentAllowed: true }));
  const { backend, browser, controller, window } = await setupController({
    brands,
    shareControls: true,
    backendOverrides: {
      getTabAgentState: tab => states.get(tab) ?? null,
      async toggleTabAgentShare(tab) {
        toggles.push(tab);
        states.set(tab, states.get(tab) ? null : "shared");
      },
      onBrandSwitched: (...args) => switches.push(args),
    },
  });
  t.after(() => controller.destroy());
  const { document } = window;
  assert.equal(document.getElementById("brandbrowser-agent-share-button"), null);
  const item = document.getElementById("brandbrowser-tab-agent-share");
  assert.equal(item.parentElement.id, "tabContextMenu");
  assert.deepEqual(switches, [[window, "brand-a"]]);

  const tab = browser.selectedTab;
  const menu = item.parentElement;
  window.TabContextMenu = { contextTab: tab };
  menu.dispatchEvent(new TestEvent("popupshowing"));
  menu.state = "open";
  assert.equal(item.hidden, false);
  assert.equal(item.getAttribute("checked"), "false");
  assert.equal(item.getAttribute("data-l10n-id"), "brandbrowser-agent-share-menu");
  item.dispatchEvent(new TestEvent("command"));
  await flushMicrotasks();
  assert.deepEqual(toggles, [tab]);
  assert.equal(tab.getAttribute("brand-agent-state"), "shared");
  menu.dispatchEvent(new TestEvent("popupshowing"));
  assert.equal(item.getAttribute("checked"), "true");
  assert.equal(item.getAttribute("brand-agent-state"), "shared");

  states.set(tab, "active");
  backend.notify("status");
  flushAnimationFrames(window);
  assert.equal(tab.getAttribute("brand-agent-state"), "active");
  assert.equal(item.getAttribute("brand-agent-state"), "active");
  item.dispatchEvent(new TestEvent("command"));
  await flushMicrotasks();
  assert.deepEqual(toggles, [tab, tab]);
  assert.equal(tab.hasAttribute("brand-agent-state"), false);
  menu.dispatchEvent(new TestEvent("popupshowing"));
  assert.equal(item.getAttribute("checked"), "false");

  const other = browser.addTrustedTab("about:blank", { userContextId: 1 });
  browser.tabContainer.dispatchEvent(new TestEvent("TabOpen", { target: other }));
  window.TabContextMenu = { contextTab: other };
  menu.state = "closed";
  menu.dispatchEvent(new TestEvent("popupshowing"));
  menu.state = "open";
  assert.equal(item.getAttribute("checked"), "false");
  menu.state = "closed";
  menu.dispatchEvent(new TestEvent("popuphidden"));
  window.TabContextMenu.contextTab = null;
  await flushMicrotasks();
  item.dispatchEvent(new TestEvent("command"));
  await flushMicrotasks();
  assert.deepEqual(toggles, [tab, tab, other]);
  assert.equal(other.getAttribute("brand-agent-state"), "shared");
  assert.equal(tab.hasAttribute("brand-agent-state"), false);
  assert.equal(item.getAttribute("checked"), "false");

  window.TabContextMenu.contextTab = other;
  states.set(other, "paused");
  menu.dispatchEvent(new TestEvent("popupshowing"));
  menu.state = "open";
  assert.equal(other.getAttribute("brand-agent-state"), "paused");
  assert.equal(item.getAttribute("checked"), "true");
  item.dispatchEvent(new TestEvent("command"));
  menu.state = "closed";
  menu.dispatchEvent(new TestEvent("popuphidden"));
  await flushMicrotasks();
  assert.deepEqual(toggles, [tab, tab, other, other]);
  assert.equal(other.hasAttribute("brand-agent-state"), false);

  browser.selectedTab = other;
  states.set(other, "handoff");
  menu.state = "open";
  browser.tabContainer.dispatchEvent(new TestEvent("TabSelect", { target: other }));
  assert.equal(other.getAttribute("brand-agent-state"), "handoff");
  assert.equal(item.getAttribute("brand-agent-state"), "handoff");

  const unbranded = browser.addTrustedTab("about:blank");
  window.TabContextMenu.contextTab = unbranded;
  menu.dispatchEvent(new TestEvent("popupshowing"));
  assert.equal(item.hidden, true);
  menu.dispatchEvent(new TestEvent("popuphidden"));
  other.linkedBrowser.browsingContext = { originAttributes: { privateBrowsingId: 1 } };
  window.TabContextMenu.contextTab = other;
  backend.notify("status");
  flushAnimationFrames(window);
  menu.dispatchEvent(new TestEvent("popupshowing"));
  assert.equal(item.hidden, true);
  assert.equal(other.hasAttribute("brand-agent-state"), false);

  controller.switchBrand("brand-b");
  controller.switchBrand("brand-b");
  assert.deepEqual(switches, [[window, "brand-a"], [window, "brand-b"]]);
  states.set(browser.selectedTab, "shared");
  backend.notify("status");
  flushAnimationFrames(window);
  assert.equal(browser.selectedTab.getAttribute("brand-agent-state"), "shared");
  controller.destroy();
  assert.equal(document.getElementById("brandbrowser-agent-share-button"), null);
  assert.equal(document.getElementById(item.id), null);
  assert.ok(browser.tabs.every(liveTab => !liveTab.hasAttribute("brand-agent-state")));
});

test("tab agent share stays hidden unless the profile allows agents or sharing is already active", async t => {
  const states = new Map();
  const toggles = [];
  const { browser, controller, window } = await setupController({
    shareControls: true,
    backendOverrides: {
      getTabAgentState: tab => states.get(tab) ?? null,
      async toggleTabAgentShare(tab) {
        toggles.push(tab);
        states.set(tab, states.get(tab) ? null : "shared");
      },
    },
  });
  t.after(() => controller.destroy());
  const { document } = window;
  assert.equal(document.getElementById("brandbrowser-agent-share-button"), null);
  const item = document.getElementById("brandbrowser-tab-agent-share");
  const menu = item.parentElement;
  const tab = browser.selectedTab;
  window.TabContextMenu = { contextTab: tab };
  menu.dispatchEvent(new TestEvent("popupshowing"));
  assert.equal(item.hidden, true, "agent access defaults off");

  for (const state of ["active", "paused", "handoff", "shared"]) {
    states.set(tab, state);
    menu.dispatchEvent(new TestEvent("popupshowing"));
    assert.equal(item.hidden, false, state);
    assert.equal(tab.getAttribute("brand-agent-state"), state);
    assert.equal(item.getAttribute("checked"), "true");
  }

  item.dispatchEvent(new TestEvent("command"));
  await flushMicrotasks();
  assert.deepEqual(toggles, [tab]);
  menu.dispatchEvent(new TestEvent("popupshowing"));
  assert.equal(item.hidden, true, "revoking the last share hides the menu again");
  assert.equal(tab.hasAttribute("brand-agent-state"), false);

  controller.activeBrand.agentAllowed = true;
  menu.dispatchEvent(new TestEvent("popupshowing"));
  assert.equal(item.hidden, false, "agentAllowed shows the menu before a tab is shared");
  assert.equal(item.getAttribute("checked"), "false");
});

test("address bar profile chip shows a monogram or a 16px logo and keeps the full name on hover", async t => {
  const { browser, controller, window } = await setupController();
  t.after(() => controller.destroy());
  const { document } = window;
  const icons = document.getElementById("userContext-icons");
  const label = document.getElementById("userContext-label");
  const indicator = document.getElementById("userContext-indicator");
  assert.equal(icons.hidden, false);
  assert.equal(icons.getAttribute("data-stratacat-profile"), "monogram");
  assert.equal(icons.getAttribute("tooltiptext"), "Alpha");
  assert.equal(label.hidden, false);
  assert.equal(label.textContent, "A");
  assert.equal(label.hasAttribute("value"), false);
  assert.equal(label.classList.contains("stratacat-profile-monogram"), true);
  assert.equal(indicator.hidden, true);
  assert.equal(indicator.classList.contains("stratacat-profile-logo"), false);

  controller.activeBrand.name = "Delta Bravo";
  controller.renderChrome();
  assert.equal(label.textContent, "DB");
  assert.equal(label.hasAttribute("value"), false);
  assert.equal(icons.getAttribute("tooltiptext"), "Delta Bravo");

  browser.tabContainer.addEventListener("TabSelect", () => {
    label.textContent = "Delta Bravo";
    label.setAttribute("value", "Delta Bravo");
    icons.setAttribute("tooltiptext", "Delta Bravo");
  });
  browser.tabContainer.dispatchEvent(new TestEvent("TabSelect", { target: browser.selectedTab }));
  await flushMicrotasks();
  assert.equal(label.textContent, "DB");
  assert.equal(label.hasAttribute("value"), false);
  assert.equal(icons.getAttribute("tooltiptext"), "Delta Bravo");

  label.textContent = "Delta Bravo";
  icons.setAttribute("tooltiptext", "not the profile");
  await flushMicrotasks();
  assert.equal(label.textContent, "DB", "tabbrowser text updates collapse back to the monogram");
  assert.equal(icons.getAttribute("tooltiptext"), "Delta Bravo");

  const avatar = "data:image/png;base64,iVBORw0KGgo=";
  controller.activeBrand.avatar = avatar;
  controller.renderChrome();
  assert.equal(icons.getAttribute("data-stratacat-profile"), "logo");
  assert.equal(label.hidden, true);
  assert.equal(label.classList.contains("stratacat-profile-monogram"), false);
  assert.equal(indicator.hidden, false);
  assert.equal(indicator.classList.contains("stratacat-profile-logo"), true);
  assert.equal(indicator.style.getPropertyValue("background-image"), `url("${avatar}")`);
  assert.equal(indicator.style.getPropertyValue("list-style-image"), "none");
  assert.equal(icons.getAttribute("tooltiptext"), "Delta Bravo");

  indicator.setAttribute("src", "chrome://branding/content/icon32.png");
  await flushMicrotasks();
  assert.equal(indicator.hasAttribute("src"), false);
  assert.equal(indicator.style.getPropertyValue("list-style-image"), "none");

  delete controller.activeBrand.avatar;
  controller.renderChrome();
  assert.equal(icons.getAttribute("data-stratacat-profile"), "monogram");
  assert.equal(label.hidden, false);
  assert.equal(label.textContent, "DB");
  assert.equal(indicator.hidden, true);
  assert.equal(indicator.classList.contains("stratacat-profile-logo"), false);
  assert.equal(indicator.style.getPropertyValue("background-image"), "");

  // Verify DOMTokenList mutations settle without looping in microtasks.
  let syncCount = 0;
  const origSync = controller.syncUserContextIndicator.bind(controller);
  controller.syncUserContextIndicator = () => {
    syncCount++;
    return origSync();
  };
  label.textContent = "Delta Bravo";
  for (let i = 0; i < 6; i++) {
    await flushMicrotasks();
  }
  assert.equal(syncCount, 1, "MutationObserver sync settles in a single pass");
  assert.equal(label.textContent, "DB");

  controller.activeBrand.name = "Delta Point";
  label.setAttribute("value", "DP");
  controller.renderChrome();
  assert.equal(label.textContent, "DP");
  assert.equal(label.hasAttribute("value"), false);

  controller.destroy();
  assert.equal(icons.hasAttribute("data-stratacat-profile"), false);
  assert.equal(label.classList.contains("stratacat-profile-monogram"), false);
  assert.equal(indicator.classList.contains("stratacat-profile-logo"), false);
});

test("address bar monogram ink meets AA contrast on light and dark profile accents", async t => {
  const brands = baseBrands();
  brands[0].accent = "#ffffff";
  brands[1].accent = "#192031";
  const { controller, window } = await setupController({ brands });
  t.after(() => controller.destroy());
  const { style } = window.document.documentElement;
  const ink = () => style.getPropertyValue("--brandbrowser-accent-ink");
  const accent = () => style.getPropertyValue("--brandbrowser-monogram-accent");
  assert.equal(ink(), "#000000");
  assert.ok(contrastRatio(ink(), accent()) > 4.5);
  controller.switchBrand("brand-b");
  assert.equal(ink(), "#ffffff");
  assert.ok(contrastRatio(ink(), accent()) > 4.5);
  for (const color of ["#facc15", "#7c5cff", "#767676", "#777777"]) {
    controller.activeBrand.accent = color;
    controller.renderChrome();
    assert.equal(accent(), color);
    assert.ok(contrastRatio(ink(), accent()) >= 4.5, `${ink()} on ${color}`);
  }
  const css = readFileSync(path.join(CONTENT_DIR, "brandbrowser.css"), "utf8");
  assert.match(css, /#userContext-label\.stratacat-profile-monogram\s*\{[^}]*color:\s*var\(--brandbrowser-accent-ink\);/);
  controller.destroy();
  assert.equal(ink(), "");
  assert.equal(accent(), "");
});

test("both Stratacat theme variants give popup and sidebar highlights AA contrast", () => {
  const manifest = JSON.parse(readFileSync(path.join(CONTENT_DIR, "../../../themes/addons/stratacat/manifest.json"), "utf8"));
  for (const variant of ["theme", "dark_theme"]) {
    for (const name of ["popup_highlight", "sidebar_highlight"]) {
      const colors = manifest[variant].colors;
      assert.equal(colors[name], "#6344e6");
      assert.ok(contrastRatio(colors[name], colors[`${name}_text`]) >= 4.5, `${variant} ${name}`);
    }
  }
});

test("small MIME form POSTs protect tabs as active fetches without showing an upload badge", () => {
  class MIMEInputStream {
    available() { return 32; }
  }
  class FileInputStream {}
  const Ci = {
    nsIChannel: Symbol(),
    nsIUploadChannel: Symbol(),
    nsIHttpChannel: Symbol(),
    nsIMIMEInputStream: MIMEInputStream,
    nsIFileInputStream: FileInputStream,
  };
  const window = createBrowserWindow();
  const [brand] = baseBrands();
  const tab = window.gBrowser.addTrustedTab("about:blank", { userContextId: brand.userContextId });
  const browsingContext = { id: 1, originAttributes: { userContextId: brand.userContextId } };
  browsingContext.top = browsingContext;
  tab.linkedBrowser.browsingContext = browsingContext;
  const filename = path.resolve(CONTENT_DIR, "../BrandTabUnloader.sys.mjs");
  const source = readFileSync(filename, "utf8")
    .replace(/^import\s+[\s\S]*?from\s+"[^"]+";\n/gm, "")
    .replace(/^export\s+/gm, "");
  const unloader = vm.runInNewContext(`${source}\nBrandTabUnloader;`, {
    Ci,
    ChromeUtils: { generateQI() {} },
    BrandUnloaderLogicModule: {},
    BrandCatalog: {
      getCachedBrandByContextId: () => brand,
      getCachedBrands: () => [brand],
      notifyListeners() {},
    },
    Services: { wm: { getEnumerator: () => [window] } },
  }, { filename });

  const checkRequest = (uploadStream, headers, expectedUpload) => {
    const channel = {
      loadInfo: { browsingContext, originAttributes: browsingContext.originAttributes },
      requestMethod: "POST",
      uploadStream,
      contentLength: 100000,
      QueryInterface(iid) {
        if ([Ci.nsIChannel, Ci.nsIUploadChannel, Ci.nsIHttpChannel].includes(iid)) {
          return this;
        }
        throw new Error("Unsupported interface");
      },
      getRequestHeader: name => headers[name],
    };
    const getSignal = () => unloader.collectTabSignals().find(signal => signal.tab === tab);
    unloader.observe(channel, "http-on-opening-request");
    assert.equal(getSignal().activeFetch, true);
    assert.equal(getSignal().activeUpload, expectedUpload);
    assert.equal(unloader.getBrandStatusSignals(brand.uuid).upload, expectedUpload);
    unloader.observe(channel, "http-on-stop-request");
    assert.equal(getSignal().activeFetch, false);
    assert.equal(unloader.getBrandStatusSignals(brand.uuid).upload, false);
  };

  const formHeaders = { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": "32" };
  checkRequest(new MIMEInputStream(), formHeaders, false);
  checkRequest(new FileInputStream(), formHeaders, true);
  delete Ci.nsIFileInputStream;
  checkRequest(new MIMEInputStream(), formHeaders, false);
  checkRequest(new MIMEInputStream(), { "Content-Type": "multipart/form-data; boundary=test" }, true);
  Ci.nsIFileInputStream = { [Symbol.hasInstance]() { throw new Error("Unavailable"); } };
  checkRequest(new MIMEInputStream(), { "Content-Length": "65536" }, true);
  checkRequest({ available: () => 65536 }, {}, true);
});

test("SSWindowStateReady restores synchronously before a queued TabSelect correction", async () => {
  const { controller, window, browser, sessionStore } = await setupController();
  assert.equal(controller.active_brand_uuid, "brand-a");

  for (const tab of browser.tabs.filter(candidate => contextId(candidate) === 1)) {
    browser.removeTab(tab);
  }
  const restored = browser.addTrustedTab("https://beta.example/", { userContextId: 2 });
  browser.selectedTab = restored;
  const tabCount = browser.tabs.length;

  browser.tabContainer.dispatchEvent(new TestEvent("TabSelect", { target: restored }));
  assert.equal(controller.active_brand_uuid, "brand-a");

  sessionStore.setCustomWindowValue(window, ACTIVE_KEY, "brand-b");
  window.dispatchEvent(new TestEvent("SSWindowStateReady"));

  assert.equal(controller.active_brand_uuid, "brand-b");
  assert.equal(browser.selectedTab, restored);
  await flushMicrotasks();
  assert.equal(controller.active_brand_uuid, "brand-b");
  assert.equal(browser.tabs.length, tabCount);
  assert.equal(browser.tabs.some(tab => contextId(tab) === 1), false);
  controller.destroy();
});

test("startup and brand switches update the UI when window state is unavailable", async t => {
  const { sessionStore } = installTestGlobals();
  const window = createBrowserWindow();
  const browser = window.gBrowser;
  const writes = [];
  sessionStore.setCustomWindowValue = (_window, _key, uuid) => {
    writes.push(uuid);
    throw new Error("SessionStore is not tracking this window");
  };

  const controller = await BrandWindowController.attach(window, createBackend());
  t.after(() => controller.destroy());
  assert.equal(controller.active_brand_uuid, "brand-a");
  assert.equal(window.document.title, "[Alpha]");
  assert.equal(window.document.getElementById("brandbrowser-active-pill"), null);

  controller.drawer.toggle();
  controller.drawer.search.value = "Alpha history";
  window.document.title = "Page title";
  let clearAttempts = 0;
  browser.clearMultiSelectedTabs = () => {
    clearAttempts++;
    throw new Error("Multi-selection is unavailable");
  };

  assert.equal(controller.switchBrand("brand-b"), true);
  assert.equal(clearAttempts, 1);
  assert.deepEqual(writes, ["brand-a", "brand-b"]);
  assert.equal(controller.drawer.search.value, "");
  assert.equal(window.document.getElementById("brandbrowser-active-pill"), null);
  assert.equal(window.document.documentElement.style.getPropertyValue("--brandbrowser-accent"), "#16877c");
  assert.equal(window.document.title, "[Beta] - Page title");
});

test("brand notifications and late window state preserve an explicit brand switch", async t => {
  const { sessionStore } = installTestGlobals();
  const window = createBrowserWindow();
  const backend = createBackend();
  let notify;
  backend.subscribe = listener => {
    notify = listener;
    return () => {};
  };
  sessionStore.setCustomWindowValue(window, ACTIVE_KEY, "brand-a");
  const controller = await BrandWindowController.attach(window, backend);
  t.after(() => controller.destroy());

  sessionStore.setCustomWindowValue(window, ACTIVE_KEY, "brand-b");
  await controller.refreshBrands();
  assert.equal(controller.active_brand_uuid, "brand-a");

  sessionStore.setCustomWindowValue(window, ACTIVE_KEY, "brand-a");
  sessionStore.setCustomWindowValue = () => {
    throw new Error("SessionStore is not tracking this window");
  };

  assert.equal(controller.switchBrand("brand-b"), true);
  const selected = window.gBrowser.selectedTab;
  notify("brands");
  await flushMicrotasks();
  await controller.refreshTask;

  assert.equal(controller.active_brand_uuid, "brand-b");
  assert.equal(window.gBrowser.selectedTab, selected);
  window.dispatchEvent(new TestEvent("SSWindowStateReady"));
  assert.equal(controller.active_brand_uuid, "brand-b");
  assert.equal(window.gBrowser.selectedTab, selected);
});

test("reopening a closed tab tolerates an untracked window", async t => {
  const { controller, browser, sessionStore } = await setupController();
  t.after(() => controller.destroy());
  const selected = browser.selectedTab;
  sessionStore.getClosedTabDataForWindow = () => {
    throw new Error("SessionStore is not tracking this window");
  };
  sessionStore.undoCloseById = () => assert.fail("No closed tab was available to reopen");

  assert.doesNotThrow(() => controller.reopenTab());
  assert.equal(browser.selectedTab, selected);
});

test("initial brand attach removes a lone startup placeholder and preserves a web tab", async t => {
  installTestGlobals();
  for (const url of ["about:blank", "about:newtab", "about:home",
    "chrome://browser/content/blanktab.html", "https://unbranded.example/"]) {
    const window = createBrowserWindow();
    const browser = window.gBrowser;
    const initial = browser.selectedTab;
    assert.equal(contextId(initial), 0);
    initial.linkedBrowser.currentURI.spec = url;

    assert.equal(BrandWindowController.forWindow(window), null);
    const controller = await BrandWindowController.attach(window, createBackend());
    t.after(() => controller.destroy());
    assert.equal(BrandWindowController.forWindow(window), controller);
    assert.equal(contextId(browser.selectedTab), 1);
    if (url !== "https://unbranded.example/") {
      assert.deepEqual(browser.tabs, [browser.selectedTab]);
      assert.equal(initial.isConnected, false);
    } else {
      assert.ok(browser.tabs.includes(initial));
      assert.equal(initial.getAttribute("brand-hidden"), "true");
      assert.equal(initial.hidden, false);
    }
    controller.destroy();
    assert.equal(BrandWindowController.forWindow(window), null);
  }
});

test("brand filtering uses only the brand-hidden attribute", async () => {
  const { controller, browser } = await setupController();
  const alpha = browser.tabs.find(tab => contextId(tab) === 1);
  const unbranded = browser.addWebTab("https://unbranded.example/", { userContextId: 0 });
  browser.tabContainer.dispatchEvent(new TestEvent("TabOpen", { target: unbranded }));
  assert.ok(alpha);
  assert.equal(alpha.getAttribute("brand-hidden"), null);
  assert.equal(unbranded.getAttribute("brand-hidden"), "true");

  const beta = browser.addTrustedTab("https://beta.example/", { userContextId: 2 });
  assert.equal(controller.switchBrand("brand-b"), true);
  assert.equal(beta.getAttribute("brand-hidden"), null);
  assert.equal(alpha.getAttribute("brand-hidden"), "true");
  assert.equal(alpha.hidden, false);
  assert.equal(unbranded.hidden, false);
  assert.equal(browser.hideTabCalls, 0);
  controller.destroy();
});

test("new-tab commands on both Firefox buttons and their children use the active brand", async t => {
  const { controller, window, browser } = await setupController();
  t.after(() => controller.destroy());
  assert.equal(controller.switchBrand("brand-b"), true);
  const initialTabCount = browser.tabs.length;
  for (const id of ["tabs-newtab-button", "new-tab-button"]) {
    const button = controller.element("button");
    button.id = id;
    button.setAttribute("command", "");
    const icon = controller.element("span");
    button.append(icon);
    for (const target of [button, icon]) {
      const previous = browser.selectedTab;
      const event = new TestEvent("command", { target });
      window.dispatchEvent(event);
      assert.equal(event.defaultPrevented, true);
      assert.equal(event.__stopImmediatePropagation, true);
      await flushMicrotasks();
      assert.notEqual(browser.selectedTab, previous);
      assert.equal(contextId(browser.selectedTab), 2);
    }
  }
  assert.equal(browser.tabs.length, initialTabCount + 4);
});

test("switch curtain closes for missing browsers and non-matching tabs", async () => {
  const { controller, window, browser } = await setupController();
  const alpha = browser.tabs.find(tab => contextId(tab) === 1);
  controller.hideCurtain();

  controller.curtain.hidden = false;
  controller.setCurtainTarget(alpha);
  alpha.linkedBrowser = null;
  window.runAnimationFrame();
  assert.equal(controller.curtain.hidden, true);
  assert.equal(controller.curtainFrame, 0);

  alpha.linkedBrowser = {
    currentURI: { spec: "https://alpha.example/" },
    hasLayers: true,
    isConnected: true,
    isRemoteBrowser: true,
  };
  const beta = browser.addTrustedTab("https://beta.example/", { userContextId: 2 });
  browser.selectedTab = beta;
  controller.curtain.hidden = false;
  controller.setCurtainTarget(beta);
  window.runAnimationFrame();
  assert.equal(controller.curtain.hidden, true);
  assert.equal(controller.curtainFrame, 0);
  controller.destroy();
});

test("switch curtain hard timeout terminates the animation frame loop", async () => {
  const { controller, window, browser } = await setupController();
  const alpha = browser.tabs.find(tab => contextId(tab) === 1);
  browser.selectedTab = alpha;
  alpha.linkedBrowser.hasLayers = false;
  controller.hideCurtain();

  window.__now = 0;
  window.framesRun = 0;
  controller.curtain.hidden = false;
  controller.setCurtainTarget(alpha);
  const frames = flushAnimationFrames(window, 20);

  assert.equal(controller.curtain.hidden, true);
  assert.equal(controller.curtainFrame, 0);
  assert.ok(frames <= 6, `curtain timed out after ${frames} frames`);
  assert.equal(window.__raf.size, 0);
  controller.destroy();
});

test("deferred or failed brand switches never leave the curtain open", async () => {
  const { controller, browser } = await setupController();
  controller.hideCurtain();

  browser.deferSelection = true;
  assert.equal(controller.switchBrand("brand-b"), false);
  assert.equal(controller.curtain.hidden, true);
  assert.ok(controller.pendingSelection);
  browser.deferSelection = false;
  controller.pendingSelection = null;

  controller.applyTabFilter = () => {
    throw new Error("selection failure");
  };
  assert.throws(() => controller.switchBrand("brand-b"), /selection failure/);
  assert.equal(controller.curtain.hidden, true);
  controller.destroy();
});

test("TabSelect correction hides the curtain when the active brand is unavailable", async t => {
  const { controller, window, browser } = await setupController();
  t.after(() => controller.destroy());
  const beta = browser.addTrustedTab("https://beta.example/", { userContextId: 2 });
  browser.selectedTab = beta;
  browser.tabContainer.dispatchEvent(new TestEvent("TabSelect", { target: beta }));
  assert.equal(controller.curtain.hidden, false);
  controller.brandsByUuid.delete("brand-a");

  await flushMicrotasks();
  assert.equal(controller.curtain.hidden, true);
  assert.equal(window.__raf.size, 0);
});

test("TabSelect hides the curtain if committing a deferred selection fails", async t => {
  const { controller, window, browser } = await setupController();
  t.after(() => controller.destroy());
  browser.deferSelection = true;
  assert.equal(controller.switchBrand("brand-b"), false);
  const { tab } = controller.pendingSelection;
  browser.deferSelection = false;
  browser.selectedTab = tab;
  controller.applyTabFilter = () => {
    throw new Error("Tab filter failure");
  };

  browser.tabContainer.dispatchEvent(new TestEvent("TabSelect", { target: tab }));
  assert.equal(controller.curtain.hidden, true);
  assert.equal(controller.pendingSelection, null);
  assert.equal(window.__raf.size, 0);
  await flushMicrotasks();
  assert.equal(controller.dialogs.isOpen, true);
});

test("catalog palette chooses distinct studio colors and cycles by brand count", async () => {
  const {
    BRAND_COLOR_PALETTE,
    nextBrandPaletteAccent,
    BrandCatalog: catalog,
  } = loadCatalog();
  assert.deepEqual([...BRAND_COLOR_PALETTE], [
    "#7c5cff",
    "#00c2ff",
    "#ff3d9a",
    "#10c98f",
    "#ff8a1e",
    "#3b82f6",
    "#f43f5e",
    "#eab308",
  ]);
  assert.equal(nextBrandPaletteAccent([]), "#7c5cff");
  assert.equal(
    nextBrandPaletteAccent([{ accent: "#7c5cff" }, { accent: "#00c2ff" }]),
    "#ff3d9a",
  );
  const cachedBrands = accents => accents.map((accent, index) => ({
    uuid: "cached-" + index,
    name: "Cached " + index,
    userContextId: 20 + index,
    position: index,
    accent,
  }));
  const allUsed = BRAND_COLOR_PALETTE.map(accent => ({ accent }));
  assert.equal(nextBrandPaletteAccent(allUsed), "#7c5cff");
  assert.equal(nextBrandPaletteAccent([...allUsed, { accent: "#123456" }]), "#00c2ff");
  assert.equal(nextBrandPaletteAccent([{ accent: "blue" }]), "#00c2ff");

  assert.equal((await saveBrandPresentation(catalog, [])).accent, "#7c5cff");
  assert.equal(
    (await saveBrandPresentation(catalog, cachedBrands(["#7C5CFF", "#00c2ff"]))).accent,
    "#ff3d9a",
  );
  assert.equal(
    (await saveBrandPresentation(catalog, cachedBrands(BRAND_COLOR_PALETTE))).accent,
    "#7c5cff",
  );
  assert.equal(
    (await saveBrandPresentation(catalog, cachedBrands([...BRAND_COLOR_PALETTE, "#123456"]))).accent,
    "#00c2ff",
  );
  assert.equal((await saveBrandPresentation(catalog, [], { accent: "#123456" })).accent, "#123456");
  assert.equal((await saveBrandPresentation(catalog, [], { accent: "blue" })).accent, "#7c5cff");
  assert.equal(
    (await saveBrandPresentation(catalog, cachedBrands(["blue"]))).accent,
    "#00c2ff",
    "a legacy non-hex accent reserves the first palette color",
  );
  const retiredBrands = cachedBrands(["#7c5cff"]);
  assert.equal(
    (await saveBrandPresentation(catalog, retiredBrands, {}, undefined, [retiredBrands[0].userContextId])).accent,
    "#7c5cff",
    "a color retired with a pending deletion remains available for a new brand",
  );
  const legacyBrands = cachedBrands(["blue"]);
  catalog.assertBrandWritable = async uuid => catalog.getCachedBrand(uuid);
  assert.equal(
    (await saveBrandPresentation(catalog, legacyBrands, {}, legacyBrands[0].uuid)).accent,
    "blue",
  );
  assert.equal(
    (await saveBrandPresentation(catalog, legacyBrands, { accent: undefined }, legacyBrands[0].uuid)).accent,
    "blue",
    "an undefined editor accent preserves the saved accent",
  );
});

test("catalog rebases only profile-managed file roots and persists the migration once", async () => {
  const { BrandCatalog: catalog } = loadCatalog();
  const rows = [
    {
      id: "alpha",
      upload_root: "/tmp/brand-catalog-test-old/brand-files/alpha/upload_root/",
      download_root: "C:\\Users\\me\\AppData\\Roaming\\brandbrowser\\a1b2c3d4.default\\brand-files\\alpha\\download_root",
    },
    {
      id: "beta",
      upload_root: "/tmp/brand-catalog-test/brand-files/beta/upload_root",
      download_root: "C:\\legacy\\brand-files\\beta\\download_root",
    },
    { id: "gamma", upload_root: "", download_root: null },
  ];
  const updates = [];
  catalog._db = {
    async execute(sql, params) {
      if (sql.startsWith("SELECT")) {
        return rows.map(row => ({ getResultByName: name => row[name] }));
      }
      assert.match(sql, /^UPDATE brands SET upload_root=:upload, download_root=:download WHERE id=:id$/);
      const { id, upload, download } = params;
      updates.push(id);
      Object.assign(rows.find(row => row.id === id), { upload_root: upload, download_root: download });
    },
  };
  await catalog._rebaseBrandFileRoots();
  assert.equal(rows[0].upload_root, "/tmp/brand-catalog-test/brand-files/alpha/upload_root");
  assert.equal(rows[0].download_root, "/tmp/brand-catalog-test/brand-files/alpha/download_root");
  assert.equal(rows[1].download_root, "C:\\legacy\\brand-files\\beta\\download_root");
  await catalog._rebaseBrandFileRoots();
  assert.deepEqual(updates, ["alpha"]);
});

test("before-show hydration applies the saved accent synchronously to non-private windows", () => {
  const { services } = installTestGlobals();
  const glue = loadGlue(services);
  globalThis.PrivateBrowsingUtils = { isWindowPrivate: window => window.isPrivate };
  services.prefs.setStringPref("extensions.activeThemeID", "stratacat@cyberfracture.com");
  services.prefs.setStringPref("stratacat.lastAccent", "#16877c");
  const window = createBrowserWindow();
  glue.observe(window, "browser-window-before-show");
  const root = window.document.documentElement;
  assert.equal(root.hasAttribute("brandbrowser-active"), true);
  assert.equal(root.hasAttribute("brandbrowser-tint-chrome"), true);
  assert.equal(root.hasAttribute("brandbrowser-ready"), false);
  assert.equal(root.style.getPropertyValue("--brandbrowser-accent"), "#16877c");

  services.prefs.setStringPref("extensions.activeThemeID", "third-party@example.com");
  services.prefs.setStringPref("stratacat.lastAccent", "invalid");
  glue.observe(window, "browser-window-before-show");
  assert.equal(root.hasAttribute("brandbrowser-tint-chrome"), false);
  assert.equal(root.style.getPropertyValue("--brandbrowser-accent"), "#7c5cff");

  const throwingPrefs = {
    getStringPref(name) {
      if (name === "stratacat.lastAccent") {
        throw new Error("wrong pref type");
      }
      return "stratacat@cyberfracture.com";
    },
  };
  const fallbackGlue = loadGlue({ prefs: throwingPrefs });
  const fallbackWindow = createBrowserWindow();
  fallbackGlue.observe(fallbackWindow, "browser-window-before-show");
  assert.equal(fallbackWindow.document.documentElement.hasAttribute("brandbrowser-active"), true);
  assert.equal(fallbackWindow.document.documentElement.style.getPropertyValue("--brandbrowser-accent"), "#7c5cff");

  const privateWindow = createBrowserWindow();
  privateWindow.isPrivate = true;
  glue.observe(privateWindow, "browser-window-before-show");
  assert.equal(privateWindow.document.documentElement.hasAttribute("brandbrowser-active"), false);
  assert.equal(privateWindow.document.documentElement.style.getPropertyValue("--brandbrowser-accent"), "");
});

test("controller reuses the static stylesheet and enables transitions after initial styling", async t => {
  installTestGlobals();
  const window = createBrowserWindow();
  const { document } = window;
  const link = document.createElementNS("http://www.w3.org/1999/xhtml", "link");
  link.setAttribute("href", "chrome://browser/content/brandbrowser/brandbrowser.css");
  document.head.append(link);
  const controller = new BrandWindowController(window, createBackend());
  t.after(() => controller.destroy());
  let initialAccentApplied = false;
  window.getComputedStyle = root => {
    assert.equal(root.hasAttribute("brandbrowser-ready"), false);
    assert.equal(root.style.getPropertyValue("--brandbrowser-accent"), "#7569e8");
    initialAccentApplied = true;
    return root.style;
  };
  await controller.init();
  assert.equal(initialAccentApplied, true);
  assert.equal(document.getElementById("brandbrowser-stylesheet"), null);
  assert.equal(document.documentElement.hasAttribute("brandbrowser-ready"), true);
  controller.destroy();
  assert.equal(link.parentElement, document.head);
  assert.equal(document.documentElement.hasAttribute("brandbrowser-ready"), false);
});

test("theme initialization installs the Stratacat theme and respects later choices", async () => {
  const defaultTheme = "default-theme@mozilla.org";
  const legacyTheme = "cyber-brand@cyberbrand.net";
  const stratacatTheme = "stratacat@cyberfracture.com";
  const darkTheme = "firefox-compact-dark@mozilla.org";
  for (const [active, initialized, migrated, hasStratacat, alreadyActive, expected, expectedOps] of [
    [defaultTheme, false, false, true, false, stratacatTheme, ["ensure", "enable", "uninstall"]],
    [legacyTheme, true, false, true, false, stratacatTheme, ["ensure", "enable", "uninstall"]],
    [darkTheme, false, true, true, false, darkTheme, ["uninstall"]],
    [legacyTheme, false, false, false, false, defaultTheme, ["ensure", "enable", "uninstall"]],
    [legacyTheme, false, false, false, true, defaultTheme, ["ensure", "uninstall"]],
    [stratacatTheme, false, false, true, true, stratacatTheme, ["ensure", "uninstall"]],
    [darkTheme, false, false, true, false, darkTheme, ["uninstall"]],
    [defaultTheme, true, true, true, false, defaultTheme, ["uninstall"]],
  ]) {
    const prefs = new Map([
      ["extensions.activeThemeID", active],
      ["stratacat.themeInitialized", initialized],
    ]);
    if (migrated) {
      prefs.set("brandbrowser.defaultThemeApplied", true);
    }
    const operations = [];
    let ensured = false;
    const services = {
      prefs: {
        prefIsLocked: () => false,
        prefHasUserValue: name => prefs.has(name),
        getChildList: () => [],
        clearUserPref: name => prefs.delete(name),
        getBoolPref: (name, fallback) => prefs.get(name) ?? fallback,
        getStringPref: (name, fallback) => prefs.get(name) ?? fallback,
        setBoolPref: (name, value) => prefs.set(name, value),
        setStringPref: (name, value) => prefs.set(name, value),
      },
    };
    const glue = loadGlue(services, {
      BuiltInThemes: {
        async ensureBuiltInThemes() {
          ensured = true;
          operations.push("ensure");
        },
      },
      AddonManager: {
        readyPromise: Promise.resolve(),
        PERM_CAN_UNINSTALL: 1,
        async getAddonByID(id) {
          if (id === legacyTheme) {
            return { id, permissions: 1, uninstall: async () => operations.push("uninstall") };
          }
          if (id === defaultTheme || (id === stratacatTheme && hasStratacat && ensured)) {
            return {
              id,
              isActive: alreadyActive,
              async enable() {
                operations.push("enable");
                prefs.set("extensions.activeThemeID", id);
              },
            };
          }
          return null;
        },
      },
    });
    glue._migrateLegacyPrefs();
    await glue._ensureDefaultTheme();
    assert.equal(prefs.get("extensions.activeThemeID"), expected);
    assert.equal(prefs.get("stratacat.themeInitialized"), true);
    assert.equal(prefs.has("brandbrowser.defaultThemeApplied"), false);
    assert.deepEqual(operations, expectedOps);
  }
});

test("active brand tint tracks brand switches and theme preference changes", async t => {
  const { controller, window, services } = await setupController();
  t.after(() => controller.destroy());
  const root = window.document.documentElement;
  assert.equal(root.hasAttribute("brandbrowser-active"), true);
  assert.equal(root.hasAttribute("brandbrowser-tint-chrome"), true);
  assert.equal(root.style.getPropertyValue("--brandbrowser-accent"), "#7569e8");
  assert.equal(services.prefs.getStringPref("stratacat.lastAccent"), "#7569e8");
  assert.equal(services.prefs.observerCount(), 2);

  assert.equal(controller.switchBrand("brand-b"), true);
  assert.equal(root.style.getPropertyValue("--brandbrowser-accent"), "#16877c");
  assert.equal(services.prefs.getStringPref("stratacat.lastAccent"), "#16877c");
  assert.equal(root.hasAttribute("brandbrowser-tint-chrome"), true);

  services.prefs.setStringPref("extensions.activeThemeID", "third-party@example.com");
  assert.equal(root.hasAttribute("brandbrowser-tint-chrome"), false);
  for (const theme of [
    "firefox-compact-dark@mozilla.org",
    "firefox-compact-light@mozilla.org",
    "default-theme@mozilla.org",
    "stratacat@cyberfracture.com",
  ]) {
    services.prefs.setStringPref("extensions.activeThemeID", theme);
    assert.equal(root.hasAttribute("brandbrowser-tint-chrome"), true, theme);
  }

  services.prefs.setStringPref("extensions.activeThemeID", "cyber-brand@cyberbrand.net");
  assert.equal(root.hasAttribute("brandbrowser-tint-chrome"), false, "CYBER BRAND Studio is not tintable");
  assert.doesNotMatch(readFileSync(CONTROLLER_PATH, "utf8"), /cyber-brand@cyberbrand\.net/);

  controller.destroy();
  assert.equal(services.prefs.observerCount(), 0);
  assert.equal(root.hasAttribute("brandbrowser-tint-chrome"), false);
  assert.equal(root.hasAttribute("brandbrowser-active"), false);
  assert.equal(root.style.getPropertyValue("--brandbrowser-accent"), "");
  controller.activeThemeObserver.observe(null, "nsPref:changed", "extensions.activeThemeID");
  assert.equal(root.hasAttribute("brandbrowser-tint-chrome"), false, "late preference notifications are ignored");
});

test("chrome tint setup tolerates a missing or partial preference service", async () => {
  for (const [prefs, tint] of [
    [undefined, false],
    [{}, false],
    [{ getStringPref: () => "default-theme@mozilla.org" }, true],
  ]) {
    const mocks = installTestGlobals();
    mocks.services.prefs = prefs;
    const window = createBrowserWindow();
    mocks.windows.push(window);
    const controller = new BrandWindowController(window, createBackend());
    try {
      await controller.init();
      assert.equal(window.document.documentElement.hasAttribute("brandbrowser-tint-chrome"), tint);
    } finally {
      controller.destroy();
    }
  }
});

test("rail avatars ignore legacy container icons and use crisp monograms", async t => {
  const { controller } = await setupController();
  t.after(() => controller.destroy());
  for (const icon of [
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
  ]) {
    assert.equal(
      controller.avatar({ name: "Delta Bravo", icon, accent: "#7c5cff" }).textContent,
      "DB",
      `${icon} falls back to initials`,
    );
  }
  assert.equal(controller.avatar({ name: "Delta Bravo", icon: "★", accent: "#7c5cff" }).textContent, "★");
  assert.equal(controller.avatar({ name: "Delta Bravo", icon: "◆", accent: "#7c5cff" }).textContent, "◆");
  assert.equal(controller.avatar({ name: "Delta Bravo", icon: "sparkle", accent: "#7c5cff" }).textContent, "DB");
  const avatar = "data:image/png;base64,iVBORw0KGgo=";
  assert.equal(controller.avatar({ name: "Delta Bravo", icon: "circle", avatar }).children[0].src, avatar);
});

test("onboarding is limited to the first interactive window", () => {
  for (const [scenario, headlessEnv, expected] of [
    ["human", "", 1], ["human", "0", 1], ["human", "1", 0], ["gfx-headless", "0", 0],
    ["automation", "", 0], ["opt-out", "", 0], ["completed", "", 0],
  ]) {
    const env = { MOZ_HEADLESS: headlessEnv, STRATACAT_NO_ONBOARDING: scenario === "opt-out" ? "1" : "" };
    const Ci = { nsIGfxInfo: Symbol("nsIGfxInfo") };
    const glue = loadGlue({
      env: { get: name => env[name] },
      prefs: { prefIsLocked: () => false, getBoolPref: () => scenario === "completed" },
    }, {}, {
      Cu: { isInAutomation: scenario === "automation" }, Ci,
      Cc: { "@mozilla.org/gfx/info;1": { getService(iface) {
        assert.equal(iface, Ci.nsIGfxInfo);
        return { isHeadless: scenario === "gfx-headless" };
      } } },
    });
    let count = 0;
    const dialogs = { openPrivacyOnboarding() { count++; return true; } };
    glue._showOnboarding({ dialogs });
    glue._showOnboarding({ dialogs });
    assert.equal(count, expected, `${scenario} with MOZ_HEADLESS=${headlessEnv}`);
  }
});

test("first-run preset selection applies on close and dismissal keeps Airgap", async t => {
  const { controller } = await setupController();
  t.after(() => controller.destroy());
  for (const choice of [null, ...PRESET_IDS]) {
    const applied = [];
    assert.ok(controller.dialogs.openPrivacyOnboarding(PRESET_IDS, id => applied.push(id)));
    const dialog = controller.dialogs.dialog;
    const select = findElement(dialog, el => el.localName === "select");
    assert.equal(select.value, "airgap");
    select.value = choice ?? "open";
    select.dispatchEvent("change");
    if (choice) {
      findElement(dialog, el => el.getAttribute("data-l10n-id") === "brandbrowser-onboarding-apply").click();
    } else {
      dialog.close();
    }
    assert.deepEqual(applied, [choice ?? "airgap"]);
  }
});

test("the editor, rail, and address bar share profile symbol normalization", async t => {
  const { controller } = await setupController({
    brands: [{ uuid: "brand-a", name: "Alpha", userContextId: 1, accent: "#7c5cff", icon: "circle" }],
  });
  t.after(() => controller.destroy());

  const brand = controller.activeBrand;
  for (const [stored, editor, displayed] of [["circle", "", "A"], ["  🐱★  ", "🐱★", "🐱★"], ["  ", "", "A"]]) {
    brand.icon = stored;
    controller.renderChrome();
    controller.dialogs.openEditor(brand);
    const dialog = controller.dialogs.dialog;
    assert.ok(dialog?.open);
    const icon = findElement(dialog, element => element.localName === "select");
    assert.ok(icon);
    assert.equal(icon.value, editor);
    assert.equal(icon.children.some(option => option.value === "circle"), false);
    assert.equal(icon.children[0].getAttribute("data-l10n-id"), "brandbrowser-icon-monogram");
    const railButton = controller.rail.statusNodes.get(brand.uuid).parentElement;
    assert.equal(railButton.firstElementChild.textContent, displayed);
    assert.equal(controller.document.getElementById("userContext-label").textContent, displayed);
    dialog.close();
  }
});

test("brand editor pre-fills distinct palette colors and synchronizes color controls", async t => {
  const { controller, backend } = await setupController({
    brands: [
      { uuid: "brand-a", name: "Alpha", userContextId: 1, accent: "#7c5cff" },
      { uuid: "brand-b", name: "Beta", userContextId: 2, accent: "#00c2ff" },
    ],
  });
  t.after(() => controller.destroy());

  controller.dialogs.openEditor();
  const dialog = controller.dialogs.dialog;
  assert.ok(dialog?.open);
  const color = findElement(dialog, element =>
    element.localName === "input" && element.type === "text" && element.pattern === "#[0-9a-fA-F]{6}"
  );
  const picker = findElement(dialog, element => element.localName === "input" && element.type === "color");
  assert.ok(color);
  assert.ok(picker);
  assert.equal(color.value, "#ff3d9a");
  assert.equal(picker.value, "#ff3d9a");

  const swatches = descendants(dialog).filter(element => element.classList.contains("brandbrowser-swatch"));
  assert.equal(swatches.length, 8);
  assert.deepEqual(swatches.map(swatch => swatch.getAttribute("data-l10n-id")), [
    "brandbrowser-color-violet",
    "brandbrowser-color-cyan",
    "brandbrowser-color-pink",
    "brandbrowser-color-emerald",
    "brandbrowser-color-orange",
    "brandbrowser-color-blue",
    "brandbrowser-color-rose",
    "brandbrowser-color-yellow",
  ]);

  swatches[4].click();
  assert.equal(color.value, "#ff8a1e");
  assert.equal(picker.value, "#ff8a1e");
  picker.value = "#10c98f";
  picker.dispatchEvent(new TestEvent("input"));
  assert.equal(color.value, "#10c98f");
  color.value = "#3b82f6";
  color.dispatchEvent(new TestEvent("input"));
  assert.equal(picker.value, "#3b82f6");
  const name = findElement(dialog, element => element.autofocus);
  name.value = "Custom accent";
  findElement(dialog, element => element.localName === "form")
    .dispatchEvent(new TestEvent("submit"));
  await flushMicrotasks();
  assert.equal(backend.state.brands.at(-1).accent, "#3b82f6");
});

test("Brand Browser chrome uses sidebar theme tokens, tinting, and hidden stock buttons", () => {
  const css = readFileSync(path.join(CONTENT_DIR, "brandbrowser.css"), "utf8");
  for (const token of [
    "--sidebar-background-color",
    "--sidebar-text-color",
    "--sidebar-border-color",
    "--toolbarbutton-background-color-hover",
    "--toolbarbutton-background-color-active",
  ]) {
    assert.match(css, new RegExp(`var\\(\\s*${token}\\s*[,)]`), `uses ${token}`);
  }
  for (const required of [
    "[lwtheme]",
    '[lwt-sidebar="light"]',
    '[lwt-sidebar="dark"]',
    ":-moz-window-inactive",
  ]) {
    assert.ok(css.includes(required), `includes ${required}`);
  }
  assert.match(css, /#firefox-view-button,\s*#alltabs-button\s*\{\s*display:\s*none\s*!important\s*;/);

  const extractRuleBody = pattern => {
    const match = pattern.exec(css);
    assert.ok(match, `missing rule matching ${pattern}`);
    const openBrace = css.indexOf("{", match.index);
    let depth = 0;
    for (let index = openBrace; index < css.length; index++) {
      if (css[index] === "{") {
        depth++;
      } else if (css[index] === "}") {
        depth--;
        if (depth === 0) {
          return css.slice(openBrace + 1, index);
        }
      }
    }
    assert.fail(`unterminated rule matching ${pattern}`);
  };

  const railTokenRule = extractRuleBody(/#brandbrowser-rail\s*\{\s*--brandbrowser-border/);
  assert.match(railTokenRule, /--brandbrowser-badge-ring:\s*var\(--toolbar-background-color,\s*var\(--toolbox-background-color,\s*Canvas\)\);/);
  assert.match(railTokenRule, /color:\s*inherit;/);
  assert.match(railTokenRule, /color-scheme:\s*var\(--toolbar-color-scheme,\s*inherit\);/);
  assert.doesNotMatch(railTokenRule, /background-color\s*:/);
  assert.doesNotMatch(railTokenRule, /--sidebar-text-color/);
  assert.doesNotMatch(railTokenRule, /lwt-sidebar/);

  const panelRule = extractRuleBody(/\.brandbrowser-dialog,\s*\.brandbrowser-drawer\s*\{/);
  for (const required of [
    "--brandbrowser-panel-bg: var(--sidebar-background-color,",
    "--brandbrowser-text: var(--sidebar-text-color,",
    "background-color: var(--brandbrowser-panel-bg);",
    "color: var(--brandbrowser-text);",
    "--brandbrowser-toolbox-bg: var(--toolbox-background-color);",
    "--brandbrowser-toolbox-bg: var(--toolbox-background-color-inactive, var(--toolbox-background-color));",
    "--brandbrowser-toolbox-text: var(--toolbox-text-color-inactive, var(--toolbox-text-color));",
    ':root[lwt-sidebar="light"] &',
    ':root[lwt-sidebar="dark"] &',
  ]) {
    assert.ok(panelRule.includes(required), `panel rule includes ${required}`);
  }

  const railRule = extractRuleBody(/^#brandbrowser-rail\s*\{\s*box-sizing/m);
  assert.match(railRule, /background-color:\s*transparent;/);
  assert.doesNotMatch(css, /--brandbrowser-rail-bg/);

  assert.match(
    css,
    /:root\[lwtheme\]\s+#browser\s*\{\s*background-color:\s*transparent;\s*color:\s*var\(--toolbox-text-color\);\s*&:-moz-window-inactive\s*\{\s*color:\s*var\(--toolbox-text-color-inactive,\s*var\(--toolbox-text-color\)\);\s*\}\s*\}/
  );
  assert.match(
    css,
    /:root\[lwtheme\]\s+#brandbrowser-rail\s*\{\s*color-scheme:\s*inherit;\s*--brandbrowser-badge-ring:\s*var\(--toolbox-background-color,\s*Canvas\);\s*&:-moz-window-inactive\s*\{\s*--brandbrowser-badge-ring:\s*var\(--toolbox-background-color-inactive,\s*var\(--toolbox-background-color,\s*Canvas\)\);\s*\}\s*\}/
  );
  assert.match(css, /:root\[lwtheme\]\s+\.brandbrowser-rail-action\s*\{\s*color:\s*inherit;\s*\}/);
  assert.match(
    css,
    /\.brandbrowser-rail-action\s*\{\s*inline-size:\s*26px;\s*block-size:\s*26px;\s*font:\s*inherit;\s*font-size:\s*15px;\s*line-height:\s*1;\s*color:\s*var\(--toolbarbutton-icon-fill,\s*inherit\);\s*\}/
  );
  assert.match(
    css,
    /:root\[lwtheme\]\[theme-image-in-toolbox\]\s+#brandbrowser-rail\s*\{\s*background-color:\s*var\(--toolbox-background-color\);\s*background-image:\s*var\(--toolbox-background-image\);\s*background-repeat:\s*var\(--toolbox-background-repeat\);\s*background-position:\s*var\(--toolbox-background-position\);\s*background-size:\s*var\(--toolbox-background-size\);\s*&:-moz-window-inactive\s*\{\s*background-color:\s*var\(--toolbox-background-color-inactive,\s*var\(--toolbox-background-color\)\);\s*\}\s*\}/
  );
  assert.doesNotMatch(css, /linear-gradient\(var\(--toolbar-background-color\)/);
  assert.match(css, /\.brandbrowser-badge\s*\{[^}]*border:\s*1px solid var\(--brandbrowser-badge-ring\);/);
  assert.doesNotMatch(css, /sidebar\.verticalTabs/);
  assert.doesNotMatch(css, /brandbrowser-active-pill/);
  for (const required of [
    ":root[brandbrowser-active][brandbrowser-tint-chrome]",
    "@property --brandbrowser-accent",
    "transition: --brandbrowser-accent 200ms ease",
    "[lwtheme-brighttext]",
    "radial-gradient(",
    "#navigator-toolbox,",
    "#brandbrowser-rail {",
    "#nav-bar {",
    ".tab-background[selected]",
    "#urlbar[focused] #urlbar-background",
    "prefers-reduced-motion: reduce",
    "forced-colors: active",
  ]) {
    assert.ok(css.includes(required), `includes chrome tint fragment ${required}`);
  }
  const prePaintTintRule = extractRuleBody(/:root\[brandbrowser-active\]\[brandbrowser-tint-chrome\]\s*\{/);
  assert.doesNotMatch(prePaintTintRule, /transition:/);
  const readyTintRule = extractRuleBody(/:root\[brandbrowser-active\]\[brandbrowser-tint-chrome\]\[brandbrowser-ready\]\s*\{/);
  assert.match(readyTintRule, /transition:\s*--brandbrowser-accent 200ms ease;/);

  const baseTintRule = extractRuleBody(/:root\[brandbrowser-active\]\[brandbrowser-tint-chrome\]\s+#navigator-toolbox,\s*:root\[brandbrowser-active\]\[brandbrowser-tint-chrome\]\s+#brandbrowser-rail\s*\{/);
  assert.match(baseTintRule, /radial-gradient\(/);
  assert.match(baseTintRule, /linear-gradient\(135deg/);
  assert.doesNotMatch(baseTintRule, /background-color\s*:/);

  const opaqueTintRule = extractRuleBody(/:root:not\(\[lwtheme\]\)\[brandbrowser-active\]\[brandbrowser-tint-chrome\]\s+#navigator-toolbox,\s*:root:not\(\[lwtheme\]\)\[brandbrowser-active\]\[brandbrowser-tint-chrome\]\s+#brandbrowser-rail\s*\{/);
  assert.match(opaqueTintRule, /background-color:\s*color-mix\(in srgb, var\(--brandbrowser-tint-ink\) 12%, var\(--brandbrowser-tint-surface\)\);/);

  const lightweightTintRule = extractRuleBody(/:root\[lwtheme\]\[brandbrowser-active\]\[brandbrowser-tint-chrome\]\s+#navigator-toolbox,\s*:root\[lwtheme\]\[brandbrowser-active\]\[brandbrowser-tint-chrome\]\s+#brandbrowser-rail\s*\{/);
  assert.match(lightweightTintRule, /background-color:\s*transparent;/);
  assert.doesNotMatch(lightweightTintRule, /--brandbrowser-tint-surface/);

  const themeImageTintRule = extractRuleBody(/:root\[lwtheme\]\[theme-image-in-toolbox\]\[brandbrowser-active\]\[brandbrowser-tint-chrome\]\s+#navigator-toolbox,\s*:root\[lwtheme\]\[theme-image-in-toolbox\]\[brandbrowser-active\]\[brandbrowser-tint-chrome\]\s+#brandbrowser-rail\s*\{/);
  assert.match(themeImageTintRule, /background-color:\s*transparent;/);
  const linearAuroraIndex = themeImageTintRule.indexOf("linear-gradient(135deg");
  const themeImageIndex = themeImageTintRule.indexOf("var(--toolbox-background-image, none)");
  assert.ok(linearAuroraIndex !== -1, "theme-image tint rule includes the linear aurora layer");
  assert.ok(themeImageIndex > linearAuroraIndex, "the theme image is layered beneath the aurora wash");
  assert.match(themeImageTintRule, /background-repeat:\s*no-repeat,\s*no-repeat,\s*no-repeat,\s*var\(--toolbox-background-repeat,\s*no-repeat\);/);
  assert.match(themeImageTintRule, /background-position:\s*0 0,\s*0 0,\s*0 0,\s*var\(--toolbox-background-position,\s*0 0\);/);
  assert.match(themeImageTintRule, /background-size:\s*100% 100%,\s*100% 100%,\s*100% 100%,\s*var\(--toolbox-background-size,\s*auto\);/);

  assert.match(
    css,
    /:root\[lwtheme\]\[brandbrowser-active\]\[brandbrowser-tint-chrome\]\s+#navigator-toolbox,\s*:root\[lwtheme\]\[brandbrowser-active\]\[brandbrowser-tint-chrome\]\s+#brandbrowser-rail\s*\{\s*background-color:\s*transparent;\s*&:-moz-window-inactive\s*\{\s*color:\s*var\(--toolbox-text-color-inactive,\s*var\(--toolbox-text-color\)\);\s*\}\s*\}/,
  );

  assert.match(css, /:root\[brandbrowser-active\]\[brandbrowser-tint-chrome\]\s+#tabbrowser-tabs\s+\.tab-background\[selected\],/);
  const selectedTabRule = extractRuleBody(/:root\[brandbrowser-active\]\[brandbrowser-tint-chrome\]\s+#tabbrowser-tabs\s+\.tab-background\[selected\],\s*:root\[brandbrowser-active\]\[brandbrowser-tint-chrome\]\s+#tabbrowser-tabs\s+\.tabbrowser-tab\[selected\]\s+\.tab-background\s*\{/);
  assert.match(selectedTabRule, /background-color:.*var\(--brandbrowser-tint-ink\)/);
  assert.match(selectedTabRule, /background-image:\s*linear-gradient\(transparent,/);
  assert.doesNotMatch(selectedTabRule, /border-color:\s*var\(--brandbrowser-accent\)/);
  assert.doesNotMatch(selectedTabRule, /outline-color:\s*var\(--brandbrowser-accent\)/);
  assert.doesNotMatch(selectedTabRule, /box-shadow:\s*inset/);
  const navBarRule = extractRuleBody(/:root\[brandbrowser-active\]\[brandbrowser-tint-chrome\]\s+#nav-bar\s*\{/);
  assert.match(navBarRule, /background-image:\s*linear-gradient\(/);
  assert.doesNotMatch(navBarRule, /backdrop-filter/);
  assert.match(css, /\.tabbrowser-tab\[usercontextid\] > \.tab-stack > \.tab-background > \.tab-context-line\s*\{\s*display:\s*none\s*!important/);
  assert.match(css, /\.tabbrowser-tab\[brand-agent-state\] .tab-content::after\s*\{\s*content:\s*"✦ AI"/);
  const agentBorderRule = extractRuleBody(/\.tabbrowser-tab\[brand-agent-state\] > \.tab-stack > \.tab-background::after\s*\{/);
  assert.match(agentBorderRule, /border:\s*1px solid var\(--brandbrowser-agent-color\)/);
  assert.match(agentBorderRule, /border-radius:\s*inherit/);
  assert.match(agentBorderRule, /box-shadow:.*var\(--brandbrowser-agent-glow\)/);
  const urlbarFocusRule = extractRuleBody(/:root\[brandbrowser-active\]\[brandbrowser-tint-chrome\]\s+#urlbar\[focused\]\s+#urlbar-background\s*\{/);
  assert.match(urlbarFocusRule, /border-color:\s*var\(--brandbrowser-accent\)\s*!important;/);
  assert.match(urlbarFocusRule, /outline-color:\s*var\(--brandbrowser-accent\);/);
  assert.match(urlbarFocusRule, /--focus-outline-color:\s*var\(--brandbrowser-accent\);/);
  assert.match(urlbarFocusRule, /box-shadow:\s*inset 0 0 0 1px var\(--brandbrowser-accent\);/);
  assert.doesNotMatch(urlbarFocusRule, /18px/);

  const forcedColors = css.slice(css.indexOf("@media (forced-colors: active)"));
  assert.match(forcedColors, /#tabbrowser-tabs\s+\.tab-background\[selected\]/);
  assert.match(forcedColors, /outline:\s*2px solid Highlight/);
  assert.match(forcedColors, /#urlbar-background\s*\{\s*background-color:\s*Field\s*!important;\s*background-image:\s*none\s*!important;\s*color:\s*FieldText;/);
  assert.doesNotMatch(css, /inset 0 -2px var\(--brandbrowser-accent\)/);

  const bottomTabsRule = extractRuleBody(/@media -moz-pref\('stratacat\.tabsOnBottom'\)\s*\{/);
  for (const [selector, order] of [
    ["#toolbar-menubar", 0],
    ["#nav-bar", 1],
    ["#PersonalToolbar", 2],
    ["#TabsToolbar", 3],
  ]) {
    assert.match(bottomTabsRule, new RegExp(`${selector}\\s*\\{\\s*order:\\s*${order};`), `${selector} has order ${order}`);
  }
  assert.match(bottomTabsRule, /#nav-bar\s*\{\s*order:\s*1;\s*z-index:\s*2;\s*box-shadow:\s*none\s*!important;/);
  assert.match(css, /:root\[customtitlebar\]:not\(\[inFullscreen\]\)\s+#toolbar-menubar:is\(\[autohide\]:not\(\[autohide="false"\]\),\s*\[collapsed\]:not\(\[collapsed="false"\]\)\)\s*~\s*#nav-bar\s*>\s*\.titlebar-buttonbox-container\s*\{\s*display:\s*flex;/);
  assert.match(css, /@media\s+\(-moz-platform:\s*macos\)\s*\{\s*:root\[customtitlebar\]:not\(\[inFullscreen\]\)\s+#nav-bar\s*>\s*\.titlebar-buttonbox-container\s*\{\s*display:\s*flex;/);
  assert.match(css, /:root\[customtitlebar\]\s+#TabsToolbar\s*>\s*:is\(\.titlebar-buttonbox-container,\s*\.titlebar-spacer\)\s*\{\s*display:\s*none;/);
  assert.match(css, /:root\[customtitlebar\]\s+#nav-bar\s*\{\s*-moz-window-dragging:\s*drag;/);
  assert.match(css, /:root\[customtitlebar\]\s+#TabsToolbar\s*\{\s*-moz-window-dragging:\s*no-drag;/);
  assert.match(css, /\.brandbrowser-drawer\s+\.brandbrowser-library-row\s*\{[^}]*background-color:\s*var\(--brandbrowser-surface\)\s*;/);
  assert.doesNotMatch(css, /image\(var\(--/);
  assert.doesNotMatch(css, /#(?:e9e9ef|202129)\b/i);
});

test("chrome surfaces are rectangular and the bottom tab bar stays flush", () => {
  const css = readFileSync(path.join(CONTENT_DIR, "brandbrowser.css"), "utf8");
  const root = css.match(/:root\s*\{([\s\S]*?)\n\}/)?.[1];
  assert.ok(root, "root token block");
  for (const token of [
    "--border-radius-xsmall",
    "--border-radius-small",
    "--border-radius-medium",
    "--border-radius-large",
    "--border-radius-xlarge",
    "--border-radius-xxlarge",
    "--button-border-radius",
    "--card-border-radius",
    "--checkbox-border-radius",
    "--input-text-border-radius",
    "--panel-border-radius",
    "--panel-menuitem-border-radius",
    "--menuitem-border-radius",
    "--toolbarbutton-border-radius",
    "--tab-border-radius",
    "--urlbar-border-radius",
    "--urlbar-inner-border-radius",
    "--urlbar-background-border-radius",
    "--urlbar-icon-border-radius",
    "--urlbarview-border-radius",
    "--arrowpanel-border-radius",
    "--chrome-block-radius",
    "--tab-block-margin",
    "--tab-overflow-clip-margin",
  ]) {
    assert.match(root, new RegExp(`${token}:\\s*0px;`), token);
  }
  assert.doesNotMatch(css, /--brandbrowser-button-radius\b/);
  const locale = readFileSync(path.join(CONTENT_DIR, "../locales/en-US/brandbrowser.ftl"), "utf8");
  assert.doesNotMatch(locale, /^brandbrowser-agent-share-button\s*=/m);
  assert.match(locale, /^brandbrowser-agent-share-menu\s*=/m);
  for (const token of [
    "--tab-selected-shadow:\\s*none;",
    "--tab-outline:\\s*none;",
    "--tab-outline-color:\\s*transparent;",
    "--tab-hover-outline-color:\\s*transparent;",
    "--tab-selected-outline-color:\\s*transparent;",
  ]) {
    assert.match(root, new RegExp(token), token);
  }

  const rectangular = css.slice(css.indexOf(".urlbar,\n.urlbar-background,"), css.indexOf("#firefox-view-button"));
  assert.match(rectangular, /border-radius:\s*0 !important;/);
  for (const selector of [
    ".urlbar,",
    ".urlbar-background,",
    ".urlbar-input-container,",
    "#urlbar,",
    "#urlbar-background,",
    "#urlbar-input-container,",
    ".urlbarView,",
    ".urlbarView-row,",
    ".urlbarView-row-inner,",
    ".urlbarView-button,",
    "#urlbar-search-mode-indicator,",
    ".searchmode-switcher,",
    ".searchmode-switcher-chicklet,",
    "#identity-box,",
    ".identity-box-button,",
    "#tracking-protection-icon-container,",
    ".urlbar-page-action,",
    "#page-action-buttons > *,",
    "#searchbar,",
    "#searchbar-new,",
    ".searchbar-textbox,",
    "#search-container,",
    ".search-panel-one-offs,",
    ".searchbar-engine-one-off-item,",
    ".toolbarbutton-1,",
    ".toolbarbutton-1 > .toolbarbutton-icon,",
    ".toolbarbutton-1 > .toolbarbutton-badge-stack,",
    "#PersonalToolbar .bookmark-item,",
    ".tab-close-button,",
    ".tab-audio-button,",
    "panel,",
    "menupopup,",
    "menuitem,",
    "\nmenu,",
    "findbar,",
    ".findbar-textbox,",
    ".findbar-button,",
    ".infobar,",
    "notification-message,",
    ".brandbrowser-rail-brand,",
    ".brandbrowser-rail-action,",
    ".brandbrowser-rail-brand[aria-current='true']::before,",
    ".brandbrowser-rail-brand[data-drop]::after,",
    ".brandbrowser-avatar,",
    ".brandbrowser-badge,",
    ".tabbrowser-tab[brand-agent-state] .tab-content::after,",
    ".brandbrowser-dialog,",
    ".brandbrowser-fieldset,",
    ".brandbrowser-dialog :is(input, select, textarea, button),",
    ".brandbrowser-drawer :is(input, select, textarea, button),",
    ".brandbrowser-swatch,",
    ".brandbrowser-agent-pill,",
    ".brandbrowser-agent-watch-frame {",
  ]) {
    assert.ok(rectangular.includes(selector), selector);
  }

  assert.match(
    css,
    /#tabbrowser-tabs\[orient='horizontal'\]::before,\s*#tabbrowser-tabs\[orient='horizontal'\]::after\s*\{\s*display:\s*none !important;\s*content:\s*none !important;\s*border:\s*0 !important;\s*padding:\s*0 !important;\s*margin:\s*0 !important;/
  );
  assert.match(
    css,
    /#TabsToolbar,\s*#TabsToolbar > \.toolbar-items,\s*#TabsToolbar-customization-target,\s*#tabbrowser-tabs\[orient='horizontal'\],\s*#tabbrowser-arrowscrollbox\s*\{[^}]*padding-inline:\s*0 !important;[^}]*margin-inline:\s*0 !important;[^}]*border-inline:\s*0 !important;/
  );
  assert.match(css, /@media -moz-pref\('stratacat\.tabsOnBottom'\)\s*\{[\s\S]*#TabsToolbar > \.titlebar-spacer\s*\{\s*display:\s*none !important;/);
  assert.doesNotMatch(css, /#brandbrowser-agent-share-button/);
  assert.doesNotMatch(css, /brandbrowser\.tabsOnBottom/);
  assert.match(
    css,
    /:root,\s*#TabsToolbar,\s*#tabbrowser-tabs\[orient='horizontal'\]\s*\{[^}]*--tab-block-margin:\s*0px !important;[^}]*--tabstrip-min-height:\s*var\(--tab-min-height,\s*29px\) !important;[^}]*--tab-overflow-clip-margin:\s*0px !important;/
  );
  assert.match(
    css,
    /#TabsToolbar,\s*#TabsToolbar > \.toolbar-items,\s*#TabsToolbar-customization-target,\s*#tabbrowser-tabs\[orient='horizontal'\],\s*#tabbrowser-arrowscrollbox,\s*#tabbrowser-arrowscrollbox::part\(scrollbox\)\s*\{[^}]*align-items:\s*stretch !important;/
  );
  assert.match(
    css,
    /#tabbrowser-tabs \.tabbrowser-tab,\s*#tabbrowser-tabs \.tab-stack,\s*#tabbrowser-tabs \.tab-background,\s*#tabbrowser-tabs \.tab-content\s*\{[^}]*align-self:\s*stretch !important;[^}]*height:\s*100% !important;[^}]*padding-block:\s*0 !important;[^}]*margin-block:\s*0 !important;/
  );
  assert.match(
    css,
    /#tabbrowser-tabs \.tab-background\s*\{[^}]*min-height:\s*var\(--tab-min-height,\s*29px\) !important;/
  );
  assert.match(css, /#userContext-label\.stratacat-profile-monogram\s*\{[^}]*height:\s*16px;[^}]*min-width:\s*16px;[^}]*border-radius:\s*0;/);
  assert.match(css, /#userContext-indicator\.stratacat-profile-logo\s*\{[^}]*width:\s*16px;[^}]*height:\s*16px;[^}]*border-radius:\s*0;[^}]*list-style-image:\s*none !important;/);
  assert.match(css, /#userContext-icons\[data-stratacat-profile="logo"\] > #userContext-label,\s*#userContext-icons\[data-stratacat-profile="monogram"\] > #userContext-indicator\s*\{\s*display:\s*none !important;/);
  assert.match(
    css,
    /#tabbrowser-tabs\[orient='horizontal'\] \.tabbrowser-tab:not\(\[brand-hidden='true'\]\) ~ \.tabbrowser-tab:not\(\[brand-hidden='true'\]\) > \.tab-stack > \.tab-background\s*\{\s*border-inline-start:\s*1px solid color-mix\(in srgb, currentColor 14%, transparent\) !important;/
  );
  const tabsToolbar = css.match(/#TabsToolbar\s*\{\s*--tab-selected-shadow:\s*none;[\s\S]*?\}/)?.[0];
  assert.ok(tabsToolbar);
  assert.match(tabsToolbar, /background-color:\s*light-dark\(rgb\(0 0 0 \/ 6%\), rgb\(0 0 0 \/ 26%\)\);/);
  assert.match(tabsToolbar, /border-block-start:\s*1px solid color-mix\(in srgb, currentColor 16%, transparent\);/);
  assert.match(tabsToolbar, /border-block-end:\s*1px solid color-mix\(in srgb, currentColor 16%, transparent\);/);
  assert.match(tabsToolbar, /box-shadow:\s*none !important;/);
  assert.match(css, /\.tabbrowser-tab\[brand-agent-state\] > \.tab-stack > \.tab-background::after\s*\{[^}]*border-radius:\s*inherit/);
  assert.match(css, /\.tabbrowser-tab\[brand-agent-state\] \.tab-content::after\s*\{[^}]*border-radius:\s*0/);
});

test("the bookmarks toolbar gives the search bar a bounded width at the end", () => {
  const css = readFileSync(path.join(CONTENT_DIR, "brandbrowser.css"), "utf8");
  const toolbarRule = css.match(/#PersonalToolbar:not\(\[collapsed\]\)\s*\{([^}]+)\}/)?.[1];
  assert.match(toolbarRule, /display: flex;\s*align-items: center;\s*gap: 4px;/);
  assert.match(toolbarRule, /min-height: 28px;[^}]*overflow: visible !important;/);
  assert.match(css, /#PersonalToolbar\[collapsed\]\s*\{\s*overflow: clip;/);
  assert.match(css, /#PersonalToolbar #personal-bookmarks\s*\{\s*flex: 1 1 0 !important;\s*min-inline-size: 0 !important;/);
  assert.match(css, /#PersonalToolbar #personal-toolbar-empty\s*\{\s*flex: 1 1 0 !important;\s*min-inline-size: 0 !important;\s*overflow: hidden !important;/);
  const hintRule = css.match(/#PersonalToolbar #personal-toolbar-empty-description\s*\{([^}]+)\}/)?.[1];
  assert.match(hintRule, /opacity: 0\.72;\s*overflow: hidden;\s*text-overflow: ellipsis;\s*white-space: nowrap;/);

  const tintRule = css.match(/:root\[brandbrowser-active\]\[brandbrowser-tint-chrome\] #PersonalToolbar\s*\{([^}]+)\}/)?.[1];
  assert.match(tintRule, /background-color: color-mix\(in srgb, var\(--toolbar-background-color, Canvas\) 74%, transparent\)/);
  assert.match(tintRule, /background-image: linear-gradient\([^}]*var\(--brandbrowser-tint-ink\)/);
  assert.match(tintRule, /border-block-end: 1px solid color-mix\(in srgb, var\(--brandbrowser-tint-border\)/);
  assert.match(css, /#PersonalToolbar \.bookmark-item\s*\{\s*padding: 2px 6px;\s*margin-block: 0;/);
  assert.match(css, /#PersonalToolbar \.bookmark-item:hover[^\n]*\{\s*background-color: color-mix\(in srgb, var\(--brandbrowser-accent\) 18%, transparent\);/);
  assert.match(css, /#PersonalToolbar \.bookmark-item:is\(:hover:active,[^\n]*\{\s*background-color: color-mix\(in srgb, var\(--brandbrowser-accent\) 28%, transparent\);/);

  const searchRule = css.match(/#PersonalToolbar :is\(#search-container, #wrapper-search-container\)\s*\{([^}]+)\}/)?.[1];
  assert.ok(searchRule);
  for (const declaration of [
    "position: relative !important;",
    "flex: 0 0 auto !important;",
    "inline-size: clamp(160px, 18vw, 240px) !important;",
    "min-inline-size: 140px !important;",
    "max-inline-size: 260px !important;",
    "margin-inline-start: auto !important;",
    "--urlbar-margin-inline: 0px;",
    "--urlbar-min-height: 24px;",
    "--urlbar-height: 24px;",
    "--urlbar-container-height: 24px;",
  ]) {
    assert.ok(searchRule.includes(declaration), declaration);
  }
  const nonBreakoutSearch = css.match(/#PersonalToolbar #searchbar-new:not\(\[breakout\]\)\s*\{([^}]+)\}/)?.[1];
  assert.match(nonBreakoutSearch, /width: 100% !important;\s*max-width: 100% !important;/);
  const restingSearch = css.match(/#PersonalToolbar #searchbar-new\[breakout\]:not\(\[breakout-extend\]\)\s*\{([^}]+)\}/)?.[1];
  assert.match(restingSearch, /width: var\(--urlbar-width\) !important;\s*max-width: var\(--urlbar-width\) !important;/);
  assert.match(restingSearch, /min-height: 24px !important;\s*height: 24px !important;\s*margin: 0 !important;/);
  const openSearch = css.match(/#PersonalToolbar #searchbar-new\[breakout\]\[breakout-extend\]\s*\{([^}]+)\}/)?.[1];
  assert.match(openSearch, /width: var\(--urlbar-width\) !important;\s*max-width: var\(--urlbar-width\) !important;\s*margin-inline: 0 !important;/);
  assert.match(css, /#PersonalToolbar #searchbar\s*\{\s*width: 100% !important;\s*min-height: 24px !important;\s*height: 24px !important;/);
  assert.match(css, /#searchbar > \.searchbar-search-button\s*\{\s*order:\s*3 !important;\s*\}/);
  assert.match(css, /#searchbar > \.searchbar-textbox\s*\{\s*order:\s*1 !important;\s*padding-inline-start:\s*6px !important;\s*\}/);
  assert.match(css, /#searchbar > \.search-go-container\s*\{\s*order:\s*2 !important;\s*\}/);
  assert.match(
    css,
    /#searchbar-new > \.urlbar-input-container > \.searchmode-switcher\s*\{\s*order:\s*10 !important;\s*margin-inline-start:\s*4px !important;\s*margin-inline-end:\s*0 !important;\s*\}/
  );
  assert.match(css, /#searchbar-new > \.urlbar-input-container > \.urlbar-input-box\s*\{\s*order:\s*1 !important;\s*padding-inline-start:\s*6px !important;\s*\}/);
  assert.match(css, /#searchbar-new > \.urlbar-input-container > \.urlbar-go-button\s*\{\s*order:\s*5 !important;\s*\}/);
  assert.doesNotMatch(css, /^\.urlbar-input-box\s*\{/m);
  assert.doesNotMatch(css, /^\.urlbar-go-button\s*\{/m);
});

test("tabs are square and stock sidebar and Picture-in-Picture controls are hidden", () => {
  const css = readFileSync(path.join(CONTENT_DIR, "brandbrowser.css"), "utf8");
  assert.match(css, /#tabbrowser-tabs \.tabbrowser-tab,\s*#tabbrowser-tabs \.tab-background\s*\{\s*border-radius:\s*0 !important;\s*margin:\s*0 !important;\s*box-shadow:\s*none !important;/);
  assert.match(css, /#tabbrowser-tabs \.tabbrowser-tab\s*\{\s*padding-inline:\s*0 !important;/);
  assert.match(css, /#tabs-newtab-button,\s*#TabsToolbar #new-tab-button\s*\{\s*border-radius:\s*0 !important;\s*padding:\s*0 !important;\s*margin:\s*0 !important;\s*align-self:\s*stretch;/);
  assert.match(
    css,
    /#TabsToolbar \.toolbarbutton-1 > \.toolbarbutton-icon\s*\{\s*border-radius:\s*0 !important;\s*box-sizing:\s*border-box !important;\s*width:\s*28px !important;\s*height:\s*var\(--tab-min-height,\s*29px\) !important;\s*padding:\s*calc\(\(var\(--tab-min-height,\s*29px\) - 14px\) \/ 2\) 7px !important;\s*margin:\s*0 !important;/
  );
  const hiddenIds = css.match(/((?:#[\w-]+,\s*)*#context-video-pictureinpicture)\s*\{\s*display:\s*none !important;/)?.[1];
  assert.deepEqual(hiddenIds?.split(/,\s*/), [
    "#sidebar-button",
    "#sidebar-main",
    "#sidebar-box",
    "#sidebar-splitter",
    "#viewSidebarMenuMenu",
    "#appMenu-sidebar-button",
    "#picture-in-picture-button",
    "#context-video-pictureinpicture",
  ]);
});

test("local address bar suggestions are configurable and Places history stays locked off", () => {
  const stratacatBranding = path.join(CONTENT_DIR, "../../../branding/stratacat/pref/firefox-branding.js");
  const brandbrowserBranding = path.join(CONTENT_DIR, "../../../branding/brandbrowser/pref/firefox-branding.js");
  const brandingPath = existsSync(stratacatBranding) ? stratacatBranding : brandbrowserBranding;
  const branding = readFileSync(brandingPath, "utf8");
  const defaults = new Map();
  vm.runInNewContext(branding, { pref: (name, value) => defaults.set(name, value) });
  assert.equal(defaults.get("stratacat.tabsOnBottom"), true);
  const enabled = [
    "browser.search.suggest.enabled",
    "browser.search.visualSearch.featureGate",
    "browser.urlbar.suggest.searches",
    "browser.urlbar.suggest.bookmark",
    "browser.urlbar.suggest.openpage",
    "browser.urlbar.suggest.history",
    "browser.urlbar.suggest.engines",
  ];
  const disabled = [
    "browser.urlbar.suggest.topsites",
    "browser.urlbar.suggest.quickactions",
    "browser.urlbar.suggest.quicksuggest.nonsponsored",
    "browser.urlbar.suggest.quicksuggest.sponsored",
    "browser.urlbar.suggest.quicksuggest.all",
    "browser.urlbar.quicksuggest.enabled",
    "browser.urlbar.quicksuggest.online.available",
    "browser.urlbar.quicksuggest.online.enabled",
    "browser.urlbar.trending.featureGate",
    "browser.urlbar.weather.featureGate",
  ];
  for (const [prefs, value] of [[enabled, true], [disabled, false]]) {
    for (const pref of prefs) {
      assert.equal(defaults.get(pref), value, pref);
      assert.ok(!Object.hasOwn(locks, pref), `${pref} is unlocked`);
    }
  }

  for (const [pref, value] of [
    ["places.history.enabled", false],
    ["stratacat.sidebar.disabled", true],
    ["sidebar.revamp", false],
    ["sidebar.verticalTabs", false],
    ["sidebar.visibility", "hide-sidebar"],
    ["sidebar.main.tools", ""],
    ["media.videocontrols.picture-in-picture.enabled", false],
    ["media.videocontrols.picture-in-picture.video-toggle.enabled", false],
    ["media.videocontrols.picture-in-picture.enable-when-switching-tabs.enabled", false],
  ]) {
    assert.equal(defaults.get(pref), value, pref);
    assert.equal(locks[pref], value, `${pref} is locked`);
  }
});

test("rail dragleave ignores bubbling into children and clears only outside exits", async () => {
  const { controller } = await setupController();
  const button = findElement(controller.rail.root, element =>
    element.classList.contains("brandbrowser-rail-brand") && element.dataset.uuid === "brand-b"
  );
  assert.ok(button);
  const child = button.children[0];
  const rail = controller.rail;
  rail.dragged = "brand-a";
  rail.dropTarget = button;
  button.dataset.drop = "before";

  child.dispatchEvent(new TestEvent("dragleave", { relatedTarget: child }));
  assert.equal(button.dataset.drop, "before");
  assert.equal(rail.dropTarget, button);

  const outside = controller.element("span");
  child.dispatchEvent(new TestEvent("dragleave", { relatedTarget: outside }));
  assert.equal(button.dataset.drop, undefined);
  assert.equal(rail.dropTarget, null);

  const css = readFileSync(path.join(CONTENT_DIR, "brandbrowser.css"), "utf8");
  assert.match(css, /\.brandbrowser-rail-status\s*\{[^}]*pointer-events:\s*auto/);
  assert.match(css, /\.brandbrowser-badge\s*\{[^}]*pointer-events:\s*auto/);
  controller.destroy();
});

test("brand editor retry after a post-save failure edits the saved brand", async () => {
  const { controller, backend } = await setupController();
  const saveCalls = [];
  const originalSave = backend.saveBrand;
  backend.saveBrand = async (draft, uuid) => {
    saveCalls.push({ draft: { ...draft }, uuid });
    // Simulate another window claiming the editor's suggested color before saving.
    return originalSave(uuid ? draft : { ...draft, accent: "#00c2ff" }, uuid ?? "brand-c");
  };
  const originalRefresh = controller.refreshBrands.bind(controller);
  let failRefresh = true;
  controller.refreshBrands = async () => {
    if (failRefresh) {
      failRefresh = false;
      throw new Error("transient refresh failure");
    }
    return originalRefresh();
  };

  controller.dialogs.openEditor();
  const dialog = controller.dialogs.dialog;
  assert.ok(dialog?.open);
  const name = findElement(dialog, element =>
    element.localName === "input" && element.type === "text" && element.required
  );
  assert.ok(name);
  name.value = "Gamma";
  const form = findElement(dialog, element => element.localName === "form");
  assert.ok(form);

  form.dispatchEvent(new TestEvent("submit", { cancelable: true }));
  await flushMicrotasks();
  assert.equal(saveCalls.length, 1);
  assert.equal(saveCalls[0].uuid, undefined);
  assert.equal(saveCalls[0].draft.accent, undefined);
  assert.equal(dialog.open, true);
  assert.equal(dialog.firstElementChild.getAttribute("data-l10n-id"), "brandbrowser-edit-title");
  assert.equal(findElement(dialog, element => element.type === "color").value, "#00c2ff");

  form.dispatchEvent(new TestEvent("submit", { cancelable: true }));
  await flushMicrotasks();
  assert.equal(saveCalls.length, 2);
  assert.equal(saveCalls[1].uuid, "brand-c");
  assert.equal(saveCalls[1].draft.accent, undefined);
  assert.equal(backend.state.brands.filter(brand => brand.uuid === "brand-c").length, 1);
  assert.equal(dialog.open, false);
  controller.destroy();
});

test("openInNewWindow waits for startup, ignores document unload, and removes initial blank tab", async () => {
  const { controller, services, windows } = await setupController();
  const openedWindows = [];
  controller.window.OpenBrowserWindow = ({ args }) => {
    assert.equal(args.data, "about:blank");
    const opened = createBrowserWindow();
    openedWindows.push(opened);
    windows.push(opened);
    return opened;
  };

  const openedPromise = controller.openInNewWindow("brand-b");
  await flushMicrotasks(2);
  const opened = openedWindows[0];
  assert.ok(opened);
  let settled = false;
  openedPromise.then(() => {
    settled = true;
  });

  opened.dispatchEvent(new TestEvent("unload"));
  services.obs.notifyObservers(createBrowserWindow(), "domwindowclosed");
  await flushMicrotasks();
  assert.equal(settled, false);

  services.obs.notifyObservers(opened, "browser-delayed-startup-finished");
  await openedPromise;
  assert.equal(settled, true);
  assert.equal(initialBrands.get(opened), undefined);
  assert.ok(BrandWindowController.forWindow(opened));
  assert.equal(opened.gBrowser.tabs.some(tab => contextId(tab) === 0), false);
  const beta = opened.gBrowser.tabs.find(tab => contextId(tab) === 2);
  assert.ok(beta);
  assert.equal(opened.gBrowser.selectedTab, beta);

  const closedPromise = controller.openInNewWindow("brand-b");
  await flushMicrotasks(2);
  const closing = openedWindows[1];
  closing.closed = true;
  services.obs.notifyObservers(closing, "domwindowclosed");
  await closedPromise;
  assert.equal(BrandWindowController.forWindow(closing), null);

  BrandWindowController.forWindow(opened).destroy();
  controller.destroy();
});

test("openInNewWindow falls back to BrowserWindowTracker when the window opener is unavailable", async t => {
  const { controller, services, window } = await setupController();
  t.after(() => controller.destroy());
  await controller.openInNewWindow("brand-b");

  const opened = createBrowserWindow();
  BrowserWindowTracker.openWindow = ({ openerWindow, args }) => {
    assert.equal(openerWindow, window);
    assert.equal(args.data, "about:blank");
    return opened;
  };
  const openedPromise = controller.openInNewWindow("brand-b");
  services.obs.notifyObservers(opened, "browser-delayed-startup-finished");
  await openedPromise;

  const attached = BrandWindowController.forWindow(opened);
  assert.ok(attached);
  t.after(() => attached.destroy());
  assert.equal(attached.active_brand_uuid, "brand-b");
  assert.deepEqual(opened.gBrowser.tabs.map(contextId), [2]);
});

test("single-profile startup inherits an opener or recent non-private profile after checking seeds", async t => {
  const { services, sessionStore, windows } = installTestGlobals();
  const attach = async (window, expected) => {
    windows.push(window);
    const controller = await BrandWindowController.attach(window, createBackend());
    t.after(() => controller.destroy());
    assert.equal(controller.active_brand_uuid, expected);
    assert.deepEqual(window.gBrowser.tabs.map(contextId), [expected === "brand-a" ? 1 : 2]);
    return controller;
  };
  const opener = createBrowserWindow();
  const recent = createBrowserWindow();
  const privateWindow = createBrowserWindow();
  const openerController = await attach(opener, "brand-a");
  openerController.switchBrand("brand-b");
  await attach(recent, "brand-a");
  await attach(privateWindow, "brand-a");
  PrivateBrowsingUtils.isWindowPrivate = window => window === privateWindow;
  services.prefs.setBoolPref("stratacat.singleProfileMode", true);

  const opened = createBrowserWindow();
  opened.opener = opener;
  BrowserWindowTracker.orderedWindows = [opened, recent, opener];
  await attach(opened, "brand-b");

  const withoutOpener = createBrowserWindow();
  BrowserWindowTracker.orderedWindows = [withoutOpener, privateWindow, opener, recent];
  await attach(withoutOpener, "brand-b");

  const restored = createBrowserWindow();
  sessionStore.setCustomWindowValue(restored, ACTIVE_KEY, "brand-a");
  await attach(restored, "brand-a");

  const explicitlySeeded = createBrowserWindow();
  explicitlySeeded.opener = opener;
  initialBrands.set(explicitlySeeded, "brand-a");
  sessionStore.setCustomWindowValue(explicitlySeeded, ACTIVE_KEY, "brand-b");
  await attach(explicitlySeeded, "brand-a");
});

test("drawer opens the active brand library, filters history, and reveals downloads", async () => {
  const library = {
    pinnedApps: [{ title: "Alpha Suite", url: "https://suite.example/" }],
    bookmarks: [{ title: "Alpha Bookmark", url: "https://bookmark.example/" }],
    history: [
      { title: "Alpha Research", url: "https://alpha.example/research", timestamp: 1000 },
      { title: "Unrelated Page", url: "https://other.example/", timestamp: 2000 },
    ],
    downloads: [{ name: "asset.png", timestamp: 3000 }],
    downloadDir: "/tmp/brand-alpha",
  };
  const { controller } = await setupController({ library });
  controller.drawer.toggle();
  await flushMicrotasks();

  assert.equal(controller.drawer.isOpen, true);
  assert.equal(controller.drawer.root.classList.contains("is-open"), true);
  assert.match(controller.drawer.results.textContent, /Alpha Suite/);

  controller.drawer.selectView("history");
  assert.match(controller.drawer.results.textContent, /Alpha Research/);
  assert.match(controller.drawer.results.textContent, /Unrelated Page/);
  controller.drawer.search.value = "alpha";
  controller.drawer.search.dispatchEvent(new TestEvent("input"));
  assert.match(controller.drawer.results.textContent, /Alpha Research/);
  assert.doesNotMatch(controller.drawer.results.textContent, /Unrelated Page/);

  controller.drawer.selectView("downloads");
  assert.equal(controller.drawer.reveal.hidden, false);
  assert.equal(controller.drawer.reveal.disabled, false);
  let revealed = null;
  controller.revealDirectory = path => {
    revealed = path;
  };
  controller.drawer.reveal.click();
  await flushMicrotasks();
  assert.equal(revealed, "/tmp/brand-alpha");
  controller.destroy();
});

test("status notifications update the Agent button without replacing library rows or moving focus", async t => {
  const library = {
    bookmarks: [{ id: 1, title: "Bookmark", url: "https://bookmark.example/" }],
    history: [{ title: "Visit", url: "https://visit.example/", timestamp: 2000 }],
    downloads: [{ id: 2, name: "File", timestamp: 3000 }],
    downloadDir: "/tmp/brand-alpha",
  };
  const { controller, backend, window } = await setupController({ library });
  t.after(() => controller.destroy());
  const { drawer } = controller;
  let agent = "idle";
  let requests = 0;
  backend.getBrandStatus = () => ({ agent });
  const getLibrary = backend.getBrandLibrary;
  backend.getBrandLibrary = async uuid => {
    requests++;
    return structuredClone(await getLibrary(uuid));
  };
  drawer.toggle();
  await flushMicrotasks();

  const firstRow = () => findElement(drawer.results, element => element.classList.contains("brandbrowser-library-row"));
  const agentButton = drawer.buttons.get("agent");
  for (const view of ["bookmarks", "history", "downloads"]) {
    drawer.selectView(view);
    const row = firstRow();
    assert.ok(row);
    const focused = view === "downloads" ? drawer.reveal : row;
    focused.focus();
    const before = requests;
    for (agent of ["active", "idle"]) {
      backend.notify("status");
      flushAnimationFrames(window);
      assert.equal(agentButton.hidden, agent === "idle");
      assert.equal(firstRow(), row);
      assert.equal(window.document.activeElement, focused);
      assert.equal(requests, before);
    }
    backend.notify("library");
    await flushMicrotasks();
    assert.equal(firstRow(), row, "a fresh response with equal data leaves rows in place");
    assert.equal(window.document.activeElement, focused);
  }

  drawer.selectView("history");
  const previousRow = firstRow();
  previousRow.focus();
  library.history.unshift({ ...library.history[0], title: "Another visit", timestamp: 3000 });
  library.history[1].title = "Updated visit";
  backend.notify("library");
  await flushMicrotasks();
  assert.equal(previousRow.isConnected, false);
  const updated = findElement(drawer.results, element => element.localName === "button" &&
    element.textContent.startsWith("Updated visit"));
  assert.ok(updated?.isConnected);
  assert.equal(window.document.activeElement, updated, "focus follows the visit through a reorder and title update");
});

test("non-restorable history rows display their details without opening a tab", async t => {
  const history = [
    { title: "POST result", url: "https://example.com/form", timestamp: 1000, restorable: false },
    { title: "GET result", url: "https://example.com/result", timestamp: 2000, restorable: true },
  ];
  const { controller, browser } = await setupController({ library: { history } });
  t.after(() => controller.destroy());
  const { drawer } = controller;
  drawer.toggle();
  drawer.selectView("history");
  await flushMicrotasks();
  const [post, get] = descendants(drawer.results).filter(element => element.classList.contains("brandbrowser-library-row"));
  assert.equal(post.localName, "div");
  assert.match(post.textContent, /POST result/);
  assert.equal(post.children[1].localName, "time");
  assert.equal(get.localName, "button");
  const count = browser.tabs.length;
  post.click();
  await flushMicrotasks();
  assert.equal(browser.tabs.length, count);
  get.click();
  await flushMicrotasks();
  assert.equal(browser.selectedTab.linkedBrowser.currentURI.spec, history[1].url);
});

test("refreshing the open drawer without an active brand closes it without fetching", async t => {
  const { controller, backend } = await setupController();
  t.after(() => controller.destroy());
  controller.drawer.toggle();
  await flushMicrotasks();
  assert.equal(controller.drawer.isOpen, true);
  let requests = 0;
  backend.getBrandLibrary = async () => {
    requests++;
  };
  controller.active_brand_uuid = null;

  await controller.drawer.refresh();

  assert.equal(requests, 0);
  assert.equal(controller.drawer.isOpen, false);
  assert.equal(controller.drawer.root.inert, true);
});

test("brand editor defaults agent access off and submits agent policy", async t => {
  const { controller, backend } = await setupController();
  t.after(() => controller.destroy());

  controller.dialogs.openEditor(controller.brands[0]);
  let dialog = controller.dialogs.dialog;
  assert.ok(dialog?.open);
  let agentAllowed = findElement(dialog, element =>
    element.localName === "input" && element.name === "agentAllowed"
  );
  let allowedOrigins = findElement(dialog, element => element.localName === "textarea");
  assert.ok(agentAllowed);
  assert.ok(allowedOrigins);
  assert.equal(agentAllowed.checked, false, "existing brands default agent access off");
  assert.equal(allowedOrigins.disabled, true);
  dialog.close();

  controller.dialogs.openEditor();
  dialog = controller.dialogs.dialog;
  assert.ok(dialog?.open);
  agentAllowed = findElement(dialog, element =>
    element.localName === "input" && element.name === "agentAllowed"
  );
  allowedOrigins = findElement(dialog, element => element.localName === "textarea");
  assert.ok(agentAllowed);
  assert.ok(allowedOrigins);
  assert.equal(agentAllowed.checked, false, "new brands default agent access off");
  assert.equal(allowedOrigins.disabled, true);

  agentAllowed.checked = true;
  agentAllowed.dispatchEvent(new TestEvent("change"));
  assert.equal(allowedOrigins.disabled, false);
  allowedOrigins.value = " https://agent.example\n\nhttps://workspace.example/  \n";
  const name = findElement(dialog, element => element.autofocus);
  assert.ok(name);
  name.value = "Agent Brand";
  findElement(dialog, element => element.localName === "form")
    .dispatchEvent(new TestEvent("submit", { cancelable: true }));
  await flushMicrotasks();

  const saved = backend.state.brands.at(-1);
  assert.equal(saved.name, "Agent Brand");
  assert.equal(saved.agentAllowed, true);
  assert.deepEqual([...saved.allowedOrigins], ["https://agent.example", "https://workspace.example/"]);
});

test("brand editor reports rejected origins inline and saves after correction", async t => {
  const { controller, backend } = await setupController();
  t.after(() => controller.destroy());
  controller.dialogs.openEditor();
  const dialog = controller.dialogs.dialog;
  const form = findElement(dialog, element => element.localName === "form");
  const enabled = findElement(dialog, element => element.name === "agentAllowed");
  const origins = findElement(dialog, element => element.name === "allowedOrigins");
  findElement(dialog, element => element.autofocus).value = "Origin Test";
  enabled.checked = true;
  enabled.dispatchEvent(new TestEvent("change"));
  const count = backend.state.brands.length;
  origins.value = "https://example.com\n\n *.github.io \nexample.org";
  form.dispatchEvent(new TestEvent("submit", { cancelable: true }));
  await flushMicrotasks();
  const error = findElement(dialog, element => element.getAttribute("role") === "alert" && !element.hidden);
  assert.match(error.textContent, /\*\.github\.io.*Public Suffix List/);
  assert.match(error.textContent, /example\.org.*https:\/\//);
  assert.equal(dialog.open, true);
  assert.equal(backend.state.brands.length, count);

  origins.value = "https://github.io\n*.example.com";
  origins.dispatchEvent(new TestEvent("input"));
  assert.equal(error.hidden, true);
  form.dispatchEvent(new TestEvent("submit", { cancelable: true }));
  await flushMicrotasks();
  assert.deepEqual([...backend.state.brands.at(-1).allowedOrigins], ["https://github.io", "*.example.com"]);

  // Disabling agent access after entering an invalid origin must not trap form submission.
  controller.dialogs.openEditor(backend.state.brands.at(-1));
  const editDialog = controller.dialogs.dialog;
  const editForm = findElement(editDialog, element => element.localName === "form");
  const editEnabled = findElement(editDialog, element => element.name === "agentAllowed");
  const editOrigins = findElement(editDialog, element => element.name === "allowedOrigins");
  editOrigins.value = "*.github.io";
  editForm.dispatchEvent(new TestEvent("submit", { cancelable: true }));
  await flushMicrotasks();
  const editErr = findElement(editDialog, element => element.getAttribute("role") === "alert" && !element.hidden);
  assert.ok(editErr);
  editEnabled.checked = false;
  editEnabled.dispatchEvent(new TestEvent("change"));
  assert.equal(editErr.hidden, true);
  editForm.dispatchEvent(new TestEvent("submit", { cancelable: true }));
  await flushMicrotasks();
  assert.equal(editDialog.open, false);
  assert.equal(backend.state.brands.at(-1).agentAllowed, false);
  assert.deepEqual([...backend.state.brands.at(-1).allowedOrigins], ["https://github.io", "*.example.com"]);
});

test("Direct profiles enable the kill switch when converted to either VPN", async t => {
  const brands = baseBrands();
  brands[0].route = { type: "direct", failClosed: false };
  brands[1].route = { failClosed: false };
  const { controller, backend } = await setupController({ brands });
  t.after(() => controller.destroy());
  for (const [uuid, protocol, leafName] of [
    ["brand-a", "wireguard", "brand.conf"],
    ["brand-b", "openvpn", "brand.ovpn"],
  ]) {
    controller.dialogs.openEditor(controller.brandsByUuid.get(uuid));
    const dialog = controller.dialogs.dialog;
    const route = findL10n(dialog, "route-type").parentElement.children[1];
    const field = findL10n(dialog, "fail-closed").parentElement;
    const checkbox = findElement(field, element => element.type === "checkbox");
    assert.equal(route.value, "direct");
    assert.equal(field.hidden, true);
    assert.equal(checkbox.checked, true);
    route.value = protocol;
    route.dispatchEvent(new TestEvent("change"));
    assert.equal(field.hidden, false);
    assert.equal(checkbox.checked, true);
    const file = { leafName };
    controller.pickFile = async () => file;
    findL10n(dialog, "import-config").click();
    await flushMicrotasks();
    findElement(dialog, element => element.localName === "form")
      .dispatchEvent(new TestEvent("submit", { cancelable: true }));
    await flushMicrotasks();
    assert.equal(dialog.open, false);
    assert.deepEqual({ ...backend.state.brands.find(brand => brand.uuid === uuid).route },
      { type: protocol, failClosed: true, configFile: file });
  }
});

test("the route editor preserves explicit kill switch opt-outs on every already routed profile", async t => {
  const { controller } = await setupController();
  t.after(() => controller.destroy());
  for (const type of ["wireguard", "openvpn", "socks5", "http"]) {
    for (const failClosed of [false, true, undefined]) {
      const route = controller.dialogs.routeEditor({ type, failClosed, configId: "saved", host: "proxy.example", port: 1080 });
      const checkbox = findElement(route.field, element => element.type === "checkbox");
      assert.equal(checkbox.checked, failClosed !== false, `${type} ${failClosed}`);
      assert.equal(route.getValue().failClosed, failClosed !== false, `${type} ${failClosed}`);
    }
  }
});

test("rail renders agent badges and context menu controls without switching brands", async t => {
  const { controller, backend } = await setupController();
  t.after(() => controller.destroy());
  const agentStates = {
    "brand-a": { agent: "active" },
    "brand-b": { agent: "handoff", agentReason: "Confirm login" },
  };
  backend.getBrandStatus = uuid => agentStates[uuid] ?? {};
  controller.rail.updateStatus();

  const activeBadges = controller.rail.statusNodes.get("brand-a").children;
  assert.equal(activeBadges.length, 1);
  assert.equal(activeBadges[0].getAttribute("data-l10n-id"), "brandbrowser-badge-agent-active");
  assert.equal(activeBadges[0].classList.contains("badge-agent-active"), true);
  assert.equal(activeBadges[0].textContent, "✦");
  const handoffBadges = controller.rail.statusNodes.get("brand-b").children;
  assert.equal(handoffBadges.length, 1);
  assert.equal(handoffBadges[0].getAttribute("data-l10n-id"), "brandbrowser-badge-agent-handoff");
  assert.equal(handoffBadges[0].classList.contains("badge-agent-handoff"), true);
  assert.equal(handoffBadges[0].textContent, "!");

  const calls = [];
  backend.pauseBrandAgent = async uuid => calls.push(["pause", uuid]);
  backend.resumeBrandAgent = async uuid => calls.push(["resume", uuid]);
  backend.takeOverBrandAgent = async (...args) => calls.push(["takeover", ...args]);
  backend.stopBrandAgent = async uuid => calls.push(["stop", uuid]);
  const brand = controller.brandsByUuid.get("brand-a");
  const button = findElement(controller.rail.root, element =>
    element.classList.contains("brandbrowser-rail-brand") && element.dataset.uuid === "brand-a"
  );
  assert.ok(button);
  controller.rail.openMenu(brand, button, new TestEvent("contextmenu", { button: 2, screenX: 4, screenY: 5 }));
  const items = [...controller.rail.menu.children];
  assert.deepEqual(items.slice(0, 4).map(item => item.getAttribute("data-l10n-id")), [
    "brandbrowser-agent-watch-menu",
    "brandbrowser-agent-pause-menu",
    "brandbrowser-agent-take-over-menu",
    "brandbrowser-agent-stop-menu",
  ]);
  assert.equal(items[4].getAttribute("data-l10n-id"), "brandbrowser-edit-menu");

  items[0].dispatchEvent(new TestEvent("command"));
  await flushMicrotasks();
  assert.equal(controller.drawer.isOpen, true);
  assert.equal(controller.drawer.view, "agent");
  assert.equal(controller.drawer.watchBrandUuid, "brand-a");
  assert.equal(controller.active_brand_uuid, "brand-a", "watching does not switch the active brand");
  controller.drawer.close(false);

  items[1].dispatchEvent(new TestEvent("command"));
  items[2].dispatchEvent(new TestEvent("command"));
  items[3].dispatchEvent(new TestEvent("command"));
  await flushMicrotasks();
  assert.deepEqual(calls, [
    ["pause", "brand-a"],
    ["takeover", "brand-a", undefined, controller.window],
    ["stop", "brand-a"],
  ]);

  agentStates["brand-a"] = { agent: "paused" };
  controller.rail.openMenu(brand, button, new TestEvent("contextmenu", { button: 2, screenX: 4, screenY: 5 }));
  const pausedItems = [...controller.rail.menu.children];
  assert.equal(pausedItems[1].getAttribute("data-l10n-id"), "brandbrowser-agent-resume-menu");
  pausedItems[1].dispatchEvent(new TestEvent("command"));
  await flushMicrotasks();
  assert.deepEqual(calls.at(-1), ["resume", "brand-a"]);

  const handoffButton = findElement(controller.rail.root, element =>
    element.classList.contains("brandbrowser-rail-brand") && element.dataset.uuid === "brand-b"
  );
  assert.ok(handoffButton);
  handoffButton.click();
  await flushMicrotasks();
  assert.equal(controller.active_brand_uuid, "brand-a", "handoff clicks open passive watch instead of switching");
  assert.equal(controller.drawer.isOpen, true);
  assert.equal(controller.drawer.watchBrandUuid, "brand-b");
});

test("rail brand button exposes localized agent status and handoff reason", async t => {
  const { controller, backend, window } = await setupController();
  t.after(() => controller.destroy());
  const { l10n } = window.document;
  const { setAttributes } = l10n;
  l10n.setAttributes = (element, id, args) => {
    setAttributes(element, id, args);
    if (id === "brandbrowser-rail-brand-status") {
      const { brand, state, reason, reasonState } = args;
      const status = {
        active: "AI agent running",
        paused: "AI agent paused",
        handoff: reasonState === "some" ? `AI agent needs you: ${reason}` : "AI agent needs attention",
      }[state];
      const label = status ? `${brand} — ${status}` : brand;
      element.title = label;
      element.setAttribute("aria-label", label);
      if (element.getAttribute("data-l10n-attrs") === "tooltiptext") {
        element.setAttribute("tooltiptext", label);
      }
    }
  };
  const button = controller.rail.statusNodes.get("brand-b").parentElement;
  for (const [status, expected] of [
    [{ agent: "active" }, "Beta — AI agent running"],
    [{ agent: "paused" }, "Beta — AI agent paused"],
    [{ agent: "handoff" }, "Beta — AI agent needs attention"],
    [{ agent: "handoff", agentReason: "2FA code required" }, "Beta — AI agent needs you: 2FA code required"],
    [{ agent: "idle" }, "Beta"],
  ]) {
    backend.getBrandStatus = uuid => uuid === "brand-b" ? status : {};
    controller.rail.updateStatus();
    assert.equal(button.title, expected);
    assert.equal(button.getAttribute("tooltiptext"), expected);
    assert.equal(button.getAttribute("aria-label"), expected);
  }
});

test("every rail badge binds both tooltip attributes and the brand describes its active badges", async t => {
  const brands = baseBrands();
  brands[0].route = { type: "wireguard" };
  const { backend, controller, window } = await setupController({ brands });
  t.after(() => controller.destroy());
  const locale = readFileSync(path.join(CONTENT_DIR, "../locales/en-US/brandbrowser.ftl"), "utf8");
  const messages = new Map(locale.split("\n\n").flatMap(block =>
    [...block.matchAll(/^(brandbrowser-[\w-]+) =\n((?: {4}.*\n?)+)/gm)].map(
      ([, id, pattern]) => [id, pattern],
    ),
  ));
  const { l10n } = window.document;
  const { setAttributes } = l10n;
  const badgeTitle = id => messages.get("brandbrowser-" + id).match(/^    \.title = (.+)/m)[1];
  l10n.setAttributes = (element, id, args) => {
    setAttributes(element, id, args);
    if (element.classList.contains("brandbrowser-badge")) {
      const pattern = messages.get(id);
      assert.match(pattern, /^    \.title = .+/m);
      assert.ok(pattern.includes("    .tooltiptext = { " + id + ".title }"));
      assert.equal(element.getAttribute("data-l10n-attrs"), "tooltiptext");
      const title = id.endsWith("-handoff") ? "AI agent needs you: " + args.reason :
        pattern.match(/^    \.title = (.+)/m)[1];
      element.setAttribute("title", title);
      element.setAttribute("tooltiptext", title);
    } else if (id === "brandbrowser-rail-brand-status") {
      const { brand, audio, capture, upload, state, reason, vpn } = args;
      const pattern = messages.get(id);
      const labels = [brand];
      for (const [enabled, badge] of [
        [audio === "on", "badge-audio"],
        [capture === "on", "badge-capture"],
        [upload === "on", "badge-upload"],
        [vpn !== "none", vpn === "fallback" ? "rail-route-fallback" : "vpn-" + vpn],
        [state !== "idle", "badge-agent-" + state],
      ]) {
        if (enabled) {
          assert.ok(pattern.includes("{ brandbrowser-" + badge + "."));
          labels.push(badge === "badge-agent-handoff" ? "AI agent needs you: " + reason :
            badgeTitle(badge));
        }
      }
      for (const attr of ["title", "tooltiptext", "aria-label"]) {
        element.setAttribute(attr, labels.join(" — "));
      }
    }
  };
  const status = {};
  backend.getBrandStatus = uuid => uuid === "brand-a" ? status : {};
  const node = controller.rail.statusNodes.get("brand-a");
  const uploadText = "Upload in progress — a tab in this profile is actively uploading data";
  const seen = new Set();
  for (const flags of [
    { audio: true }, { capture: true }, { upload: true },
    { vpn: "connected", agent: "active" }, { vpn: "blocked", agent: "paused" },
    { vpn: "fallback" }, { vpn: "disconnected", agent: "handoff" },
  ]) {
    for (const key of Object.keys(status)) {
      delete status[key];
    }
    Object.assign(status, { agentReason: "Confirm sign-in", ...flags });
    controller.rail.updateStatus();
    const { vpn } = flags;
    if (vpn === "blocked" || vpn === "fallback") {
      const badge = node.children.find(child => child.classList.contains(`is-${vpn}`));
      const title = vpn === "blocked" ? "Network access blocked by kill switch" :
        "VPN unavailable — using normal network route";
      assert.equal(badge?.getAttribute("title"), title);
      assert.ok(node.parentElement.getAttribute("aria-label").includes(title));
      if (vpn === "fallback") {
        assert.doesNotMatch(node.parentElement.getAttribute("aria-label"), /kill switch/);
      }
    }
    for (const badge of node.children) {
      const title = badge.getAttribute("title");
      assert.ok(title);
      assert.equal(badge.getAttribute("tooltiptext"), title);
      if (badge.textContent === "↑") {
        assert.equal(title, uploadText);
      }
      seen.add(badge.getAttribute("data-l10n-id"));
      for (const attr of ["title", "tooltiptext", "aria-label"]) {
        assert.ok(node.parentElement.getAttribute(attr).includes(
          badge.textContent === "↑" ? "Upload in progress" : title,
        ));
      }
    }
  }
  assert.equal(seen.size, 11);

  Object.assign(status, { audio: true, capture: true, upload: true, vpn: "fallback" });
  controller.rail.updateStatus();
  assert.equal(node.children.length, 2);
  assert.ok(node.children[0].classList.contains("is-fallback"));
  assert.equal(node.children[1].textContent, "+4");
  assert.equal(node.children[1].getAttribute("aria-hidden"), "true");
  for (const attr of ["title", "tooltiptext", "aria-label"]) {
    const label = node.parentElement.getAttribute(attr);
    for (const id of ["badge-audio", "badge-capture", "rail-route-fallback"]) {
      assert.ok(label.includes(badgeTitle(id)));
    }
    assert.ok(label.includes("Upload in progress"));
    assert.ok(label.includes("AI agent needs you: Confirm sign-in"));
  }
  const css = readFileSync(new URL("./brandbrowser.css", import.meta.url), "utf8");
  assert.match(css, /#brandbrowser-rail \.brandbrowser-badge\.is-overflow\s*\{\s*inline-size: 16px;/);
});

test("rail updates skip unchanged status signatures and refresh changed badge text", async t => {
  const { controller, backend } = await setupController();
  t.after(() => controller.destroy());
  const node = controller.rail.statusNodes.get("brand-a");
  let status = { upload: true, agent: "handoff", agentReason: "Sign in" };
  backend.getBrandStatus = uuid => uuid === "brand-a" ? { ...status } : {};
  const { l10n } = controller.document;
  const { setAttributes } = l10n;
  let translations = 0;
  l10n.setAttributes = (...args) => {
    translations++;
    setAttributes(...args);
  };
  controller.rail.updateStatus();
  const badges = node.children;
  assert.ok(translations > 0);
  translations = 0;
  status = { ...status, agentTabCount: 2 };
  controller.rail.updateStatus();
  assert.equal(translations, 0);
  assert.equal(node.children, badges);

  status = { ...status, agentReason: "Confirm sign-in" };
  controller.rail.updateStatus();
  assert.ok(translations > 0);
  assert.notEqual(node.children, badges);
});

test("agent drawer tab appears for the active brand session", async t => {
  const { controller, backend } = await setupController();
  t.after(() => controller.destroy());
  backend.getBrandStatus = uuid => uuid === "brand-a" ? { agent: "paused" } : {};
  controller.drawer.toggle();
  await flushMicrotasks();

  const agentTab = controller.drawer.buttons.get("agent");
  assert.equal(agentTab.hidden, false);
  agentTab.click();
  await flushMicrotasks();
  assert.equal(controller.drawer.view, "agent");
  assert.equal(controller.drawer.watchBrandUuid, "brand-a");
  assert.equal(findL10n(controller.drawer.results, "agent-status-paused") !== null, true);
});

test("passive watch polls frames, exposes controls, and stops cleanly", async t => {
  const { controller, backend, window } = await setupController();
  t.after(() => controller.destroy());
  const frames = [];
  const calls = [];
  let frameTabId;
  backend.getBrandStatus = uuid => uuid === "brand-b" ? { agent: "active", agentTabCount: 2 } : {};
  backend.getAgentBrandSnapshot = async uuid => ({
    brand_uuid: uuid,
    status: "active",
    tabs: [
      { tab_id: "tab-1", title: "First agent tab", url: "https://one.example/" },
      { tab_id: "tab-2", title: "Second agent tab", url: "https://two.example/" },
    ],
  });
  backend.captureAgentWatchFrame = async (uuid, tabId) => {
    frames.push([uuid, tabId]);
    return { tab_id: frameTabId, mime_type: "image/png", data_base64: "aGVsbG8" };
  };
  backend.pauseBrandAgent = async uuid => calls.push(["pause", uuid]);
  backend.takeOverBrandAgent = async (...args) => calls.push(["takeover", ...args]);
  backend.stopBrandAgent = async uuid => calls.push(["stop", uuid]);

  controller.drawer.openAgentWatch("brand-b");
  assert.equal(controller.active_brand_uuid, "brand-a");
  await flushMicrotasks();
  assert.deepEqual(frames, [["brand-b", "tab-1"]]);
  assert.equal(window.__timeouts.size, 1);
  assert.equal([...window.__timeouts.values()][0].delay, 1200);
  const image = findElement(controller.drawer.results, element => element.localName === "img");
  assert.ok(image);
  assert.equal(image.src, "data:image/png;base64,aGVsbG8");
  const select = findElement(controller.drawer.results, element => element.localName === "select");
  assert.ok(select);
  assert.equal(select.children.length, 2);
  assert.equal(select.value, "tab-1");

  window.runTimeout([...window.__timeouts.keys()][0]);
  await flushMicrotasks();
  assert.deepEqual(frames.at(-1), ["brand-b", "tab-1"], "the timer captures the selected tab");
  assert.equal(window.__timeouts.size, 1, "a completed poll schedules the next frame");

  frameTabId = "tab-1";
  select.value = "tab-2";
  select.dispatchEvent(new TestEvent("change"));
  await flushMicrotasks();
  assert.deepEqual(frames.at(-1), ["brand-b", "tab-2"]);
  assert.ok(findL10n(controller.drawer.results, "agent-watch-loading"), "a mismatched reply is discarded");
  assert.equal(window.__timeouts.size, 1);
  frameTabId = "tab-2";

  controller.drawer.close(false);
  assert.equal(window.__timeouts.size, 0, "closing the drawer clears the polling timer");

  controller.drawer.toggle();
  await flushMicrotasks();
  assert.equal(window.__timeouts.size, 1, "reopening a passive-watch drawer resumes polling");
  findL10n(controller.drawer.results, "agent-watch-pause").click();
  await flushMicrotasks();
  assert.deepEqual(calls[0], ["pause", "brand-b"]);
  assert.equal(controller.drawer.isOpen, true);
  assert.equal(window.__timeouts.size, 1);

  findL10n(controller.drawer.results, "agent-watch-take-over").click();
  await flushMicrotasks();
  assert.deepEqual(calls[1], ["takeover", "brand-b", "tab-2", controller.window]);
  assert.equal(controller.drawer.isOpen, false);
  assert.equal(window.__timeouts.size, 0);

  controller.drawer.openAgentWatch("brand-b");
  await flushMicrotasks();
  findL10n(controller.drawer.results, "agent-watch-stop").click();
  await flushMicrotasks();
  assert.deepEqual(calls[2], ["stop", "brand-b"]);
  assert.equal(controller.drawer.isOpen, false);
  assert.equal(window.__timeouts.size, 0);

  const pendingCapture = Promise.withResolvers();
  const nextFrame = frames.length;
  backend.captureAgentWatchFrame = (uuid, tabId) => {
    frames.push([uuid, tabId]);
    return pendingCapture.promise;
  };
  controller.drawer.openAgentWatch("brand-b");
  await flushMicrotasks();
  assert.deepEqual(frames.slice(nextFrame), [["brand-b", "tab-2"]]);
  controller.destroy();
  pendingCapture.resolve(image.src);
  await flushMicrotasks();
  assert.equal(window.__timeouts.size, 0, "destroying during a capture does not leak or reschedule timers");
});

test("passive watch discards a closed tab's in-flight frame and takes over the replacement", async t => {
  const { controller, backend, window } = await setupController();
  t.after(() => controller.destroy());
  const { drawer } = controller;
  const tabA = { tab_id: "tab-a", title: "Agent tab A" };
  const tabB = { tab_id: "tab-b", title: "Agent tab B" };
  let tabs = [tabA, tabB];
  const preview = () => findElement(drawer.results, element => element.localName === "img");
  const firstFrame = { tab_id: "tab-a", dataURL: "data:image/png;base64,QQ==" };
  const lateFrame = { tab_id: "tab-a", dataURL: "data:image/png;base64,QUE=" };
  const replacementFrame = { tab_id: "tab-b", dataURL: "data:image/png;base64,Qg==" };
  const captureA = Promise.withResolvers();
  const captureB = Promise.withResolvers();
  const captures = [];
  const takeovers = [];
  backend.getAgentBrandSnapshot = async () => ({ status: "active", tabs });
  backend.captureAgentWatchFrame = async (_uuid, tabId) => {
    captures.push(tabId);
    if (tabId === "tab-b") {
      return captureB.promise;
    }
    return captures.length === 1 ? firstFrame : captureA.promise;
  };
  backend.takeOverBrandAgent = async (...args) => takeovers.push(args);

  drawer.openAgentWatch("brand-b");
  await flushMicrotasks();
  assert.equal(preview()?.src, firstFrame.dataURL);
  window.runTimeout([...window.__timeouts.keys()][0]);
  await flushMicrotasks();
  assert.deepEqual(captures, ["tab-a", "tab-a"]);

  tabs = [tabB];
  drawer.onAgentStatusChanged();
  await flushMicrotasks();
  assert.deepEqual(captures, ["tab-a", "tab-a", "tab-b"]);
  assert.equal(preview(), null, "switching tabs clears the old preview while B loads");
  assert.ok(findL10n(drawer.results, "agent-watch-loading"));

  captureA.resolve(lateFrame);
  await flushMicrotasks();
  assert.equal(preview(), null, "A's late frame cannot appear while watching B");
  assert.equal(window.__timeouts.size, 0, "A's stale poll cannot restart the timer");
  findL10n(drawer.results, "agent-watch-take-over").click();
  await flushMicrotasks();
  assert.deepEqual(takeovers, [["brand-b", "tab-b", window]]);
  assert.equal(drawer.isOpen, false);

  drawer.openAgentWatch("brand-b");
  await flushMicrotasks();
  captureB.resolve(replacementFrame);
  await flushMicrotasks();
  assert.equal(preview()?.src, replacementFrame.dataURL);
  assert.equal(window.__timeouts.size, 1);
  findL10n(drawer.results, "agent-watch-take-over").click();
  await flushMicrotasks();
  assert.deepEqual(takeovers[1], ["brand-b", "tab-b", window]);
  assert.equal(window.__timeouts.size, 0);
});

test("passive watch rechecks the selected tab after capture without a status notification", async t => {
  const { controller, backend } = await setupController();
  t.after(() => controller.destroy());
  const { drawer } = controller;
  const frame = Promise.withResolvers();
  let tabs = [{ tab_id: "tab-a" }];
  const takeovers = [];
  backend.getAgentBrandSnapshot = async () => ({ status: "active", tabs });
  backend.captureAgentWatchFrame = () => frame.promise;
  backend.takeOverBrandAgent = async (_uuid, tabId) => takeovers.push(tabId);

  drawer.openAgentWatch("brand-b");
  await flushMicrotasks();
  tabs = [{ tab_id: "tab-b" }];
  frame.resolve("data:image/png;base64,QQ==");
  await flushMicrotasks();

  assert.ok(findL10n(drawer.results, "agent-watch-loading"));
  assert.equal(findElement(drawer.results, element => element.localName === "img"), null);
  findL10n(drawer.results, "agent-watch-take-over").click();
  await flushMicrotasks();
  assert.deepEqual(takeovers, ["tab-b"]);
});

test("passive watch tolerates missing optional backend methods", async t => {
  const { controller, backend, window } = await setupController();
  t.after(() => controller.destroy());

  controller.drawer.openAgentWatch("brand-a");
  await flushMicrotasks();

  assert.equal(controller.drawer.isOpen, true);
  assert.ok(findL10n(controller.drawer.results, "agent-watch-idle"));
  assert.equal(findL10n(controller.drawer.results, "agent-watch-take-over").disabled, true);
  assert.equal(findL10n(controller.drawer.results, "agent-watch-pause").disabled, true);
  assert.equal(findL10n(controller.drawer.results, "agent-watch-stop").disabled, true);
  assert.equal(window.__timeouts.size, 0);

  let libraryRequests = 0;
  const originalLibrary = backend.getBrandLibrary;
  backend.getBrandLibrary = async uuid => {
    libraryRequests++;
    return originalLibrary(uuid);
  };
  controller.drawer.selectView("bookmarks");
  await flushMicrotasks();
  assert.equal(libraryRequests, 1, "leaving passive watch still populates the library view");
  assert.equal(findL10n(controller.drawer.results, "bookmarks-empty") !== null, true);
});

test("Agent Watch waits only for a selected live tab's first frame and clears the preview at idle", async t => {
  const { controller, backend } = await setupController();
  t.after(() => controller.destroy());
  const { drawer } = controller;
  const liveTab = { tab_id: "tab-1", title: "Live tab" };
  let snapshot = { agent: "active", tabs: [] };
  backend.getAgentBrandSnapshot = async () => snapshot;
  drawer.openAgentWatch("brand-a");
  await flushMicrotasks();
  assert.ok(findL10n(drawer.results, "agent-watch-no-tabs"));
  assert.equal(findL10n(drawer.results, "agent-watch-loading"), null);

  snapshot = { agent: "active", tabs: [liveTab] };
  backend.notify("status");
  await flushMicrotasks();
  assert.ok(findL10n(drawer.results, "agent-watch-unavailable"));

  const frame = Promise.withResolvers();
  backend.captureAgentWatchFrame = () => frame.promise;
  backend.notify("status");
  await flushMicrotasks();
  assert.ok(findL10n(drawer.results, "agent-watch-loading"));
  frame.resolve("data:image/png;base64,aGVsbG8=");
  await flushMicrotasks();
  assert.ok(findL10n(drawer.results, "agent-watch-image"));
  assert.equal(findL10n(drawer.results, "agent-watch-loading"), null);

  backend.captureAgentWatchFrame = async () => null;
  backend.notify("status");
  await flushMicrotasks();
  assert.ok(findL10n(drawer.results, "agent-watch-image"));
  assert.equal(findL10n(drawer.results, "agent-watch-loading"), null);

  let captures = 0;
  backend.captureAgentWatchFrame = async () => { captures++; };
  snapshot = { agent: "idle", tabs: [liveTab] };
  backend.notify("status");
  await flushMicrotasks();
  assert.ok(findL10n(drawer.results, "agent-watch-idle"));
  assert.equal(findL10n(drawer.results, "agent-watch-image"), null);
  assert.equal(findL10n(drawer.results, "agent-watch-loading"), null);
  assert.equal(findL10n(drawer.results, "agent-watch-take-over").disabled, true);
  assert.equal(captures, 0);
});

test("global moz-extension tabs stay visible and selectable across brands without leaking container 0", async t => {
  const { controller, browser } = await setupController();
  t.after(() => controller.destroy());

  const brandATab = browser.selectedTab;
  const extTab = browser.addTrustedTab("about:blank", { userContextId: 0 });
  extTab.setAttribute("brand-extension-tab", "true");
  extTab.linkedBrowser.currentURI = { spec: "moz-extension://abc/options.html", scheme: "moz-extension" };
  browser.tabContainer.dispatchEvent(new TestEvent("TabOpen", { target: extTab }));
  browser.selectedTab = extTab;
  await flushMicrotasks();

  assert.equal(controller.isExtensionTab(extTab), true);
  assert.equal(extTab.hasAttribute("brand-hidden"), false, "extension tab stays visible in active brand");
  assert.equal(browser.selectedTab, extTab, "selecting an extension tab is not yanked back");
  assert.equal(controller.active_brand_uuid, "brand-a", "active brand remains unchanged");

  // Restored lazy session tab with moz-extension:// URL in __SS_data is recognized.
  const lazyExtTab = browser.addTrustedTab("about:blank", { userContextId: 0 });
  lazyExtTab.linkedBrowser.__SS_data = { index: 1, entries: [{ url: "moz-extension://xyz/dashboard.html" }] };
  controller.applyTabFilter();
  assert.equal(controller.isExtensionTab(lazyExtTab), true);
  assert.equal(lazyExtTab.hasAttribute("brand-hidden"), false);

  // Non-extension container-0 web tab stays hidden and cannot be selected.
  const webZeroTab = browser.addTrustedTab("https://example.com", { userContextId: 0 });
  webZeroTab.linkedBrowser.currentURI = { spec: "https://example.com/", scheme: "https" };
  controller.applyTabFilter();
  assert.equal(controller.isExtensionTab(webZeroTab), false);
  assert.equal(webZeroTab.getAttribute("brand-hidden"), "true");

  // Switching to brand B selects brand B's own tab while keeping the extension tab visible.
  assert.equal(controller.switchBrand("brand-b"), true);
  assert.equal(controller.brandOfTab(browser.selectedTab), "brand-b");
  assert.equal(extTab.hasAttribute("brand-hidden"), false);
  assert.equal(brandATab.getAttribute("brand-hidden"), "true");

  // Navigating the extension tab away from moz-extension clears the extension marker and hides it.
  browser.selectedTab = extTab;
  await flushMicrotasks();
  assert.equal(browser.selectedTab, extTab);
  extTab.linkedBrowser.currentURI = { spec: "https://example.org/", scheme: "https" };
  controller.progressListener.onLocationChange(
    extTab.linkedBrowser,
    { isTopLevel: true },
    null,
    { scheme: "https", spec: "https://example.org/" },
  );
  await flushMicrotasks();
  assert.equal(extTab.hasAttribute("brand-extension-tab"), false);
  assert.equal(extTab.getAttribute("brand-hidden"), "true");
  assert.equal(controller.brandOfTab(browser.selectedTab), "brand-b");
});

test("unmarked pre-existing and restoring extension tabs are refiltered after top-level navigation", async t => {
  const mocks = installTestGlobals();
  const window = createBrowserWindow();
  mocks.windows.push(window);
  const browser = window.gBrowser;
  const extensionURL = "moz-extension://abc/options.html";
  const marker = "brand-extension-tab";
  const preExisting = browser.addTrustedTab(extensionURL);
  const savedData = { index: 2, entries: [{ url: "https://old.example/" }, { url: extensionURL }] };
  const preExistingWeb = browser.addWebTab("https://example.org/");
  preExistingWeb.linkedBrowser.__SS_data = savedData;
  const controller = new BrandWindowController(window, createBackend());
  t.after(() => controller.destroy());
  assert.equal(preExisting.hasAttribute(marker), false);
  await controller.init();
  assert.equal(preExisting.getAttribute(marker), "true");
  assert.equal(preExisting.hasAttribute("brand-hidden"), false);
  assert.equal(preExistingWeb.hasAttribute(marker), false);
  assert.equal(preExistingWeb.getAttribute("brand-hidden"), "true");

  const restored = browser.addTrustedTab("about:blank");
  restored.setAttribute("pending", "true");
  restored.linkedBrowser.__SS_data = savedData;
  browser.tabContainer.dispatchEvent(new TestEvent("SSTabRestoring", { target: restored }));
  assert.equal(restored.getAttribute(marker), "true");
  assert.equal(restored.hasAttribute("brand-hidden"), false);

  const progress = controller.progressListener;
  const web = { scheme: "https", spec: "https://new.example/" };
  progress.onLocationChange(restored.linkedBrowser, { isTopLevel: false }, null, web);
  assert.equal(restored.getAttribute(marker), "true");
  assert.equal(restored.hasAttribute("brand-hidden"), false);

  for (const tab of [preExisting, restored]) {
    browser.selectedTab = tab;
    tab.removeAttribute(marker);
    tab.linkedBrowser.currentURI = web;
    progress.onLocationChange(tab.linkedBrowser, { isTopLevel: true }, null, web);
    assert.equal(tab.hasAttribute(marker), false);
    assert.equal(tab.getAttribute("brand-hidden"), "true");
    assert.equal(controller.brandOfTab(browser.selectedTab), "brand-a");
  }
  const blank = { scheme: "about", spec: "about:blank" };
  restored.linkedBrowser.currentURI = blank;
  progress.onLocationChange(restored.linkedBrowser, { isTopLevel: true }, null, blank);
  controller.switchBrand("brand-b");
  assert.equal(restored.hasAttribute(marker), false, "stale restore data cannot reclassify a navigated tab");
  assert.equal(restored.getAttribute("brand-hidden"), "true");
});

test("initial attach keeps a lone pending extension tab with a blank live URI", async t => {
  installTestGlobals();
  const window = createBrowserWindow();
  const { gBrowser: browser } = window;
  const initial = browser.selectedTab;
  initial.setAttribute("pending", "true");
  initial.linkedBrowser.__SS_data = { entries: [{ url: "moz-extension://abc/options.html" }] };
  const controller = await BrandWindowController.attach(window, createBackend());
  t.after(() => controller.destroy());

  assert.ok(browser.tabs.includes(initial));
  assert.equal(initial.getAttribute("brand-extension-tab"), "true");
  assert.equal(initial.hasAttribute("brand-hidden"), false);

  const progress = controller.progressListener;
  const topLevel = { isTopLevel: true };
  progress.onLocationChange(initial.linkedBrowser, topLevel, null, initial.linkedBrowser.currentURI);
  assert.equal(initial.getAttribute("brand-extension-tab"), "true");
  const web = { scheme: "https", spec: "https://example.com/" };
  initial.linkedBrowser.currentURI = web;
  progress.onLocationChange(initial.linkedBrowser, topLevel, null, web);
  assert.equal(initial.hasAttribute("brand-extension-tab"), false);
  assert.equal(initial.getAttribute("brand-hidden"), "true");
});

test("newly opened moz-extension tab stays visible and selected while initial about:blank loads", async t => {
  const { window, controller } = await setupController();
  t.after(() => controller.destroy());
  const { gBrowser: browser } = window;
  const tab = browser.addTab("about:blank", { userContextId: 0 });
  tab.setAttribute("brand-extension-tab", "true");
  controller.onTabEvent({ type: "TabOpen", target: tab });
  browser.selectedTab = tab;
  controller.onTabEvent({ type: "TabSelect", target: tab });
  assert.equal(tab.hasAttribute("brand-hidden"), false);
  assert.equal(tab.getAttribute("brand-extension-tab"), "true");
  assert.equal(browser.selectedTab, tab);
});

function editorControl(dialog, id) {
  return findL10n(dialog, id).parentElement.children[1];
}

function submitEditor(dialog) {
  findElement(dialog, node => node.localName === "form")
    .dispatchEvent(new TestEvent("submit", { cancelable: true }));
}

test("VPN safeguards follow the route and submit editable privacy choices", async t => {
  const { controller, backend } = await setupController();
  t.after(() => controller.destroy());
  controller.dialogs.openEditor(controller.activeBrand);
  const dialog = controller.dialogs.dialog;
  const safeguards = findL10n(dialog, "vpn-safeguards").parentElement;
  const route = editorControl(dialog, "route-type");
  assert.equal(safeguards.hidden, true);
  for (const type of ["wireguard", "openvpn", "socks5", "http"]) {
    route.value = type;
    route.dispatchEvent("change");
    assert.equal(safeguards.hidden, false);
    for (const id of ["vpn-kill-switch", "vpn-webrtc", "vpn-private-network", "vpn-geolocation"]) {
      const control = editorControl(dialog, id);
      assert.ok(control.checked && control.disabled, id);
    }
    for (const id of ["vpn-fpi", "vpn-beacon", "vpn-fingerprinting"]) {
      const control = editorControl(dialog, id);
      assert.ok(control.checked && !control.disabled, id);
    }
  }
  const failClosed = editorControl(dialog, "fail-closed");
  for (const checked of [false, true]) {
    failClosed.checked = checked;
    failClosed.dispatchEvent("change");
    assert.equal(editorControl(dialog, "vpn-kill-switch").checked, checked);
  }
  editorControl(dialog, "proxy-host").value = "proxy.example";
  editorControl(dialog, "proxy-port").value = "1080";
  editorControl(dialog, "vpn-fpi").checked = false;
  submitEditor(dialog);
  await flushMicrotasks();
  assert.deepEqual({ ...backend.state.brands[0].privacy }, {
    strictFirstPartyIsolation: false, mockBeaconApi: true,
    resistFingerprinting: true, spoofTimezoneUtc: true,
  });
  controller.dialogs.openEditor(controller.activeBrand);
  assert.equal(editorControl(controller.dialogs.dialog, "vpn-fpi").checked, false);
});

test("VPN provenance downgrade requires an explicit revision-bound choice", async t => {
  const brands = baseBrands();
  Object.assign(brands[0], {
    route: { type: "wireguard", failClosed: true, configId: "saved" },
    vpnProvenance: { vpnBoundSince: 0, policyRevision: 8 },
  });
  const { controller, backend } = await setupController({ brands });
  t.after(() => controller.destroy());
  const saves = [], wipes = [];
  backend.saveBrand = (...args) => saves.push(args);
  let failWipe = true;
  backend.wipeBrandDataAndChangeRoute = (...args) => {
    wipes.push(args);
    if (failWipe) {
      throw new Error("wipe incomplete");
    }
  };
  for (const choice of ["cancel", "wipe-error", "wipe", "keep-data", "kill-switch"]) {
    controller.dialogs.openEditor(controller.activeBrand);
    const editor = controller.dialogs.dialog;
    const direct = choice !== "kill-switch";
    if (direct) {
      const route = editorControl(editor, "route-type");
      route.value = "direct";
      route.dispatchEvent("change");
    } else {
      editorControl(editor, "fail-closed").checked = false;
    }
    const saveCount = saves.length, wipeCount = wipes.length;
    submitEditor(editor);
    const modal = findL10n(controller.document.body, "vpn-downgrade-title").parentElement;
    assert.ok(modal.open);
    const safe = findL10n(modal, "vpn-keep-protection");
    assert.equal(controller.document.activeElement, safe);
    const wipe = findL10n(modal, "vpn-wipe-switch");
    assert.equal(Boolean(wipe), direct);
    if (choice === "cancel") {
      safe.click();
    } else if (choice.startsWith("wipe")) {
      failWipe = choice === "wipe-error";
      wipe.click();
    } else {
      const name = editorControl(modal, "vpn-downgrade-name");
      const accept = findL10n(modal, direct ? "vpn-expose-ip" : "vpn-disable-switch");
      assert.equal(accept.disabled, true);
      for (const wrong of ["alpha", "Alpha "]) {
        name.value = wrong;
        name.dispatchEvent("input");
        assert.equal(accept.disabled, true);
        accept.click();
        assert.equal(modal.open, true);
      }
      name.value = "Alpha";
      name.dispatchEvent("input");
      assert.equal(accept.disabled, false);
      accept.click();
    }
    await flushMicrotasks();
    assert.equal(saves.length - saveCount, Number(["keep-data", "kill-switch"].includes(choice)));
    assert.equal(wipes.length - wipeCount, Number(choice.startsWith("wipe")));
    if (wipes.length > wipeCount) {
      const [uuid, route, options] = wipes.at(-1);
      assert.equal(uuid, brands[0].uuid);
      assert.equal(route.type, "direct");
      assert.deepEqual({ ...options }, { expectedRevision: 8 });
    }
    if (saves.length > saveCount) {
      const [, uuid, options] = saves.at(-1);
      assert.equal(uuid, brands[0].uuid);
      assert.deepEqual({ ...options.vpnDowngradeConsent }, {
        action: direct ? "keep_data_expose_ip" : "disable_kill_switch",
        expectedRevision: 8, confirmedBrandName: "Alpha",
      });
    }
    if (choice === "wipe-error") {
      assert.equal(findL10n(editor, "vpn-wipe-error").hidden, false);
    }
    assert.equal(editor.open, choice === "cancel" || choice === "wipe-error");
    editor.close();
  }
});

test("renaming profiles with VPN provenance preserves their route and mixed privacy choices", async t => {
  const brands = baseBrands();
  Object.assign(brands[0], {
    route: { type: "direct", failClosed: false },
    vpnProvenance: { vpnBoundSince: 0, unprotectedMode: "direct_kept_data" },
  });
  Object.assign(brands[1], {
    route: { type: "wireguard", configId: "saved", failClosed: false },
    vpnProvenance: { vpnBoundSince: 0, unprotectedMode: "kill_switch_disabled" },
    privacy: { resistFingerprinting: false, spoofTimezoneUtc: true },
  });
  const { controller, backend } = await setupController({ brands });
  t.after(() => controller.destroy());
  for (const brand of brands) {
    controller.dialogs.openEditor(controller.brandsByUuid.get(brand.uuid));
    const editor = controller.dialogs.dialog;
    if (brand.privacy) {
      assert.equal(editorControl(editor, "vpn-fingerprinting").indeterminate, true);
    }
    const name = brand.name + " renamed";
    editorControl(editor, "name").value = name;
    submitEditor(editor);
    assert.equal(findL10n(controller.document.body, "vpn-downgrade-title"), null);
    await flushMicrotasks();
    assert.equal(editor.open, false);
    const saved = backend.state.brands.find(item => item.uuid === brand.uuid);
    assert.equal(saved.name, name);
    assert.deepEqual({ ...saved.route }, brand.route);
    if (brand.privacy) {
      assert.equal(saved.privacy.resistFingerprinting, false);
      assert.equal(saved.privacy.spoofTimezoneUtc, true);
    }
  }
});

test("VPN provenance warning persists on Direct and connected routes and clears on switch", async t => {
  const brands = baseBrands();
  const { controller } = await setupController({ brands, backendOverrides: {
    getBrandStatus: () => ({ vpn: "connected" }),
  } });
  t.after(() => controller.destroy());
  const icons = controller.document.getElementById("userContext-icons");
  const locale = readFileSync(path.join(CONTENT_DIR, "../locales/en-US/brandbrowser.ftl"), "utf8");
  const message = id => locale.split("brandbrowser-" + id + " =")[1].split(/\n(?=\S)/)[0];
  const railStatus = new WeakMap();
  const { l10n } = controller.document;
  const { setAttributes } = l10n;
  l10n.setAttributes = (element, id, args) => {
    setAttributes(element, id, args);
    if (id === "brandbrowser-rail-brand-status") {
      railStatus.set(element, args);
    }
  };
  for (const [mode, route, label] of [
    ["direct_kept_data", "direct", "rail-route-unprotected-direct"],
    ["kill_switch_disabled", "wireguard", "rail-route-killswitch-off"],
  ]) {
    const brand = controller.brandsByUuid.get("brand-a");
    const title = message(label).match(/\.title = (.+)/)[1];
    const reference = "{ brandbrowser-" + label + ".title }";
    assert.ok(message("rail-brand-status").includes(`[${mode}] { " — " }${reference}`));
    assert.ok(message("urlbar-unprotected").includes(`[${mode}] ${reference}`));
    l10n.formatValue = async (id, args) =>
      id === "brandbrowser-urlbar-unprotected" && args.mode === mode ? `${args.brand} — ${title}` : id;
    brand.vpnProvenance = { unprotectedMode: mode };
    brand.route = { type: route };
    controller.switchBrand(brand.uuid);
    controller.renderChrome();
    controller.rail.updateStatus();
    await flushMicrotasks();
    const node = controller.rail.statusNodes.get(brand.uuid);
    assert.equal(railStatus.get(node.parentElement).warning, mode);
    assert.equal(icons.getAttribute("tooltiptext"), `${brand.name} — ${title}`);
    assert.equal(findL10n(node, label).textContent, "⚠");
    assert.equal(node.parentElement.getAttribute("data-vpn-unprotected"), "true");
    assert.equal(icons.getAttribute("data-vpn-unprotected"), "true");
    controller.switchBrand("brand-b");
    assert.equal(icons.hasAttribute("data-vpn-unprotected"), false);
    assert.equal(icons.getAttribute("tooltiptext"), controller.activeBrand.name);
  }
});

function loadNetErrorActor(side, globals) {
  const name = "BrandNetError" + side;
  const file = path.join(CONTENT_DIR, "../actors", name + ".sys.mjs");
  const source = readFileSync(file, "utf8").replace(/^import .+;$/gm, "").replace("export class", "class");
  const Actor = vm.runInNewContext(source + "\n" + name, {
    ["JSWindowActor" + side]: class {}, ...globals,
  }, { filename: file });
  return new Actor();
}

test("neterror child preserves the failed document and reloads only verified GETs", async () => {
  class HttpChannel {
    loadInfo = { redirectChainIncludingInternalRedirects: [] };
  }
  for (const [method, redirected] of [["GET", false], ["POST", false], [null, false], ["GET", true]]) {
    const safe = method === "GET" && !redirected;
    const actor = loadNetErrorActor("Child", { Ci: { nsIHttpChannel: HttpChannel } });
    const doc = actor.document = new TestDocument();
    doc.documentURI = "about:neterror?e=proxyConnectFailure";
    const url = doc.URL = "https://example.invalid/attempt";
    const stock = doc.createXULElement("div");
    doc.body.append(stock);
    doc.querySelector = () => null;
    actor.browsingContext = {};
    actor.docShell = { failedChannel: method ? Object.assign(new HttpChannel(), { requestMethod: method }) : null };
    if (redirected) {
      actor.docShell.failedChannel.loadInfo.redirectChainIncludingInternalRedirects.push({});
    }
    let reloads = 0;
    actor.contentWindow = { location: { reload() { reloads++; } } };
    const messages = [];
    actor.sendAsyncMessage = message => messages.push(message);
    const event = { type: "DOMContentLoaded", target: doc };
    actor.sendQuery = () => null;
    await actor.handleEvent(event);
    assert.equal(doc.body.firstElementChild, stock);
    let reason;
    const setAttributes = doc.l10n.setAttributes;
    doc.l10n.setAttributes = (node, id, args) => {
      setAttributes(node, id, args);
      if (id.endsWith("-reason")) {
        reason = args.code;
      }
    };
    actor.sendQuery = (message, data) => {
      assert.equal(message, "BrandNetError:Query");
      assert.equal(data.requestMethod, redirected ? null : method);
      return { blocked: true, brandName: "<img>", routeType: "wireguard",
        reasonCode: "wg_peer_unreachable", isSafeReload: method !== null };
    };
    await actor.handleEvent(event);
    assert.ok(findL10n(doc.body, "neterror-title"));
    assert.equal(reason, "wg_peer_unreachable");
    assert.equal(doc.URL, url);
    findL10n(doc.body, "neterror-reconnect").click();
    findL10n(doc.body, "neterror-settings").click();
    assert.deepEqual(messages, ["BrandNetError:Reconnect", "BrandNetError:OpenSettings"]);
    const checkbox = findElement(doc.body, node => node.type === "checkbox");
    assert.equal(checkbox.checked, safe);
    assert.equal(checkbox.disabled, !safe);
    const connected = { name: "BrandNetError:StatusUpdate", data: { status: "connected" } };
    checkbox.checked = false;
    actor.receiveMessage(connected);
    assert.equal(reloads, 0);
    checkbox.checked = true;
    actor.receiveMessage(connected);
    assert.equal(reloads, Number(safe));
    findL10n(doc.body, "neterror-retry").click();
    assert.equal(reloads, 1 + Number(safe));
  }
});

test("neterror parent scopes actions and connected notifications to the failed profile", async () => {
  class HttpChannel {
    constructor(requestMethod, redirects = []) {
      this.requestMethod = requestMethod;
      this.loadInfo = { redirectChainIncludingInternalRedirects: redirects };
    }
  }
  const brand = { uuid: "a", userContextId: 42 };
  const calls = [];
  let notify, details = null, status = "blocked";
  const actor = loadNetErrorActor("Parent", {
    Ci: { nsIHttpChannel: HttpChannel },
    BrandTunnelManager: {
      getBlockDetails(id) { assert.equal(id, 42); return details; },
      getTunnelStatus(uuid) { assert.equal(uuid, brand.uuid); return status; },
      reconnect(uuid) { calls.push(uuid); },
    },
    BrandCatalog: {
      subscribe(fn) { notify = fn; return () => { notify = null; }; },
      getCachedBrandByContextId: () => brand,
    },
    BrandBrowserGlue: { getWindowController(win) {
      assert.equal(win, actor.browsingContext.topChromeWindow);
      return Promise.resolve({ dialogs: { openEditor(profile) { calls.push(profile); } } });
    } },
  });
  actor.manager = { documentURI: { spec: "about:neterror?e=proxyConnectFailure" } };
  actor.browsingContext = { currentWindowGlobal: actor.manager, topChromeWindow: {}, originAttributes: { userContextId: 42 } };
  actor.sendAsyncMessage = (name, data) => calls.push([name, data.status]);
  const query = { name: "BrandNetError:Query", data: { requestMethod: "GET" } };
  assert.equal(actor.receiveMessage(query), null);
  assert.equal(notify, undefined);
  details = { blocked: true, brandUuid: brand.uuid, status };
  assert.equal(actor.receiveMessage(query).isSafeReload, true);
  query.data.requestMethod = "POST";
  assert.equal(actor.receiveMessage(query).isSafeReload, false);
  // Parent WindowGlobalParent.failedChannel is authoritative under Fission.
  actor.manager.failedChannel = new HttpChannel("GET");
  assert.equal(actor.receiveMessage({ name: "BrandNetError:Query", data: { requestMethod: null } }).isSafeReload, true);
  actor.manager.failedChannel = new HttpChannel("POST");
  assert.equal(actor.receiveMessage({ name: "BrandNetError:Query", data: { requestMethod: "GET" } }).isSafeReload, false);
  actor.manager.failedChannel = new HttpChannel("GET", [{}]);
  assert.equal(actor.receiveMessage({ name: "BrandNetError:Query", data: { requestMethod: "GET" } }).isSafeReload, false);
  actor.manager.failedChannel = null;
  assert.equal(actor.receiveMessage({ name: "BrandNetError:Reconnect", data: { brandUuid: "other" } }), null);
  actor.receiveMessage({ name: "BrandNetError:OpenSettings" });
  await flushMicrotasks();
  status = "connected";
  notify("brands");
  notify("status");
  notify("status");
  assert.deepEqual(calls, ["a", brand, ["BrandNetError:StatusUpdate", "connected"]]);
  actor.didDestroy();
  assert.equal(notify, null);
});

const TOKYO_COORDINATES = "35.6762, 139.6503";

function loadPreferencesCards(globals) {
  const file = path.join(CONTENT_DIR, "../BrandPreferences.sys.mjs");
  const source = readFileSync(file, "utf8")
    .replace(/^import\s+[\s\S]*?from\s+"[^"]+";\n/gm, "")
    .replace("export const", "const");
  return vm.runInNewContext(source + "\n({ darkModeCard, privacyCard, profileHardeningCard })", {
    ChromeUtils: { defineESModuleGetters() {} },
    REFERER_MODES: BrandSchema.REFERER_MODES, normalizeRefererOrigin,
    ENDPOINT_KEYS, PRESET_IDS, PRIVACY_PRESETS, ...globals,
  }, { filename: file });
}

test("profile hardening respects preset locks and recovers from an invalid Referer origin", () => {
  const doc = new TestDocument();
  const modePref = "stratacat.referer.defaultMode";
  const originPref = "stratacat.referer.defaultCustomOrigin";
  const canonical = "https://example.invalid/";
  const values = new Map([[modePref, 0], [originPref, canonical]]);
  const get = (key, fallback) => values.get(key) ?? fallback;
  const prefs = {
    getIntPref: get, getBoolPref: get, getStringPref: get,
    setIntPref: (key, value) => values.set(key, value),
    setStringPref: (key, value) => values.set(key, value),
    prefIsLocked: key => key === "stratacat.privacy.preset",
  };
  const { profileHardeningCard } = loadPreferencesCards({
    Services: { prefs, obs: { notifyObservers() {} } },
    ChromeUtils: { defineESModuleGetters(target) {
      target.BrandBrowserGlue = { getProfileHardeningState: () => ({ presetId: "vault", endpoints: {} }) };
    } },
  });
  const refresh = profileHardeningCard(doc.body);
  const buttons = descendants(doc.body).filter(node => node.dataset.preset);
  assert.deepEqual(buttons.map(button => button.dataset.preset), PRESET_IDS);
  assert.ok(buttons.every(button => button.disabled));
  const form = doc.body.querySelector(".brandbrowser-referer-editor");
  const mode = findElement(form, node => node.name === "refererMode");
  const origin = findElement(form, node => node.name === "refererCustomOrigin");
  const status = findElement(form, node => node.getAttribute("role") === "status");
  assert.equal(mode.value, "default");
  values.set(modePref, 6);
  refresh();
  origin.value = "https://-";
  form.dispatchEvent("submit");
  assert.equal(status.hidden, false);
  assert.equal(values.get(originPref), canonical);
  origin.value = "HTTPS://Example.invalid:443";
  form.dispatchEvent("submit");
  assert.equal(status.hidden, true);
  assert.equal(origin.value, canonical);
});

async function mountPrivacyCard(initialPrivacy = {}) {
  const doc = new TestDocument();
  const brand = { name: "Alpha", uuid: "a", userContextId: 10, route: { type: "direct" } };
  const saved = new Map([[brand.uuid, initialPrivacy]]);
  const patches = [];
  let reads = 0;
  const catalog = {
    getCachedBrandByContextId: () => brand,
    getBrandPrivacy(uuid) {
      reads++;
      return saved.get(uuid);
    },
    setBrandPrivacy(uuid, patch) {
      patches.push({ uuid, patch: { ...patch } });
      const privacy = { ...saved.get(uuid), ...patch };
      saved.set(uuid, privacy);
      return privacy;
    },
  };
  const { privacyCard: mount } = loadPreferencesCards({
    BrandCatalog: catalog,
    // Inject the schema helpers, with fixture values for the standalone UI snapshot.
    parseGeoCoordinates: BrandSchema.parseGeoCoordinates ?? (raw =>
      raw === TOKYO_COORDINATES ? { latitude: 35.6762, longitude: 139.6503 } : null),
    hasValidGeoSpoof: BrandSchema.hasValidGeoSpoof ?? (privacy =>
      privacy.geoSpoofLatitude != null && privacy.geoSpoofLongitude != null),
  });
  const embedderElement = doc.createXULElement("browser");
  embedderElement.setAttribute("usercontextid", "10");
  const refresh = mount(doc.body, { browsingContext: { embedderElement } });
  await flushMicrotasks();
  const panel = findElement(doc.body, node => node.className === "brandbrowser-geo-spoof-panel");
  return {
    doc, brand, saved, patches, refresh, panel,
    control: key => findElement(doc.body, node => node.type === "checkbox" && node.value === key),
    input: name => findElement(panel, node => node.getAttribute("data-geo-field") === name),
    status: () => findElement(panel, node => node.getAttribute("role") === "status").getAttribute("data-l10n-id"),
    get reads() { return reads; },
  };
}

test("privacy settings keep geolocation spoofing available on WireGuard and Direct", async () => {
  const stored = { blockWebRtc: false, blockPrivateNetwork: false, geoEnabled: true, geoUseNetwork: true };
  const { doc, brand, refresh, control, panel, input, status, patches } = await mountPrivacyCard(stored);
  assert.deepEqual(descendants(doc.body).filter(node => node.type === "checkbox").map(node => node.value), [
    "resistFingerprinting", "letterboxing", "spoofTimezoneUtc", "allowDynamicTheme",
    "strictFirstPartyIsolation", "mockBeaconApi", "blockWebRtc", "blockPrivateNetwork",
    "geoEnabled", "geoUseNetwork", "geoSpoofEnabled", "wakeLock", "screenWakeLock", "videoWakeLock",
  ]);
  const spoof = control("geoSpoofEnabled");
  const row = spoof.parentElement;
  assert.equal(control("geoUseNetwork").parentElement.parentElement.nextElementSibling, row);
  assert.equal(row.nextElementSibling, panel);
  for (const routed of [true, false]) {
    brand.route.type = routed ? "wireguard" : "direct";
    await refresh();
    const notice = findElement(doc.body, node => node.getAttribute("data-l10n-id") === "brand-settings-vpn-locked");
    assert.equal(notice.hidden, !routed);
    assert.equal(spoof.disabled, false);
    assert.equal(panel.hidden, true);
    spoof.checked = true;
    spoof.dispatchEvent("change");
    await flushMicrotasks();
    assert.deepEqual(patches.at(-1), { uuid: brand.uuid, patch: { geoSpoofEnabled: true } });
    assert.equal(panel.hidden, false);
    assert.equal(panel.parentElement.disabled, false);
    assert.equal(status(), "brand-settings-geo-spoof-missing");
    assert.equal(doc.activeElement, input("paste"));
    for (const [key, saved] of Object.entries(stored)) {
      assert.equal(control(key).disabled, routed, key);
      assert.equal(control(key).checked, routed ? !saved : saved, key);
    }
    spoof.checked = false;
    spoof.dispatchEvent("change");
    await flushMicrotasks();
    assert.equal(panel.hidden, true);
  }
});

test("quick paste, latitude paste and submit fallback apply spoof coordinates", async () => {
  for (const method of ["input", "paste", "submit"]) {
    const { panel, input, status, patches } = await mountPrivacyCard({ geoSpoofEnabled: true });
    const paste = input("paste");
    const latitude = input("latitude");
    const longitude = input("longitude");
    assert.equal(input("accuracy").value, "100");
    input("accuracy").value = "";
    if (method === "paste") {
      latitude.dispatchEvent(new TestEvent("paste", {
        clipboardData: { getData: () => TOKYO_COORDINATES },
      }));
    } else {
      paste.value = TOKYO_COORDINATES;
      if (method === "input") {
        paste.dispatchEvent("input");
      }
    }
    if (method !== "submit") {
      assert.equal(latitude.value, "35.6762");
      assert.equal(longitude.value, "139.6503");
      assert.equal(status(), null);
    }
    assert.equal(panel.dispatchEvent("submit"), false);
    await flushMicrotasks();
    assert.deepEqual(patches, [{
      uuid: "a",
      patch: {
        geoSpoofEnabled: true,
        geoSpoofLatitude: 35.6762,
        geoSpoofLongitude: 139.6503,
        geoSpoofAccuracy: 100,
      },
    }]);
    assert.equal(paste.value, "");
    assert.equal(status(), "brand-settings-geo-spoof-saved");
  }
});

test("spoof form retains edits, rejects invalid coordinates and clears saved coordinates", async () => {
  const card = await mountPrivacyCard({
    geoSpoofEnabled: true,
    geoSpoofLatitude: 35.6762,
    geoSpoofLongitude: 139.6503,
    geoSpoofAccuracy: 25,
  });
  const { panel, input, status, patches, saved, brand, refresh } = card;
  const latitude = input("latitude");
  assert.equal(latitude.value, "35.6762");
  latitude.value = "95";
  latitude.dispatchEvent("input");
  const reads = card.reads;
  latitude.dispatchEvent("change");
  await flushMicrotasks();
  assert.equal(card.reads, reads);
  await refresh();
  assert.equal(latitude.value, "95");
  panel.dispatchEvent("submit");
  await flushMicrotasks();
  assert.equal(status(), "brand-settings-geo-spoof-invalid");
  assert.equal(patches.length, 0);

  const clear = findElement(panel, node => node.getAttribute("data-geo-action") === "clear");
  clear.click();
  await flushMicrotasks();
  assert.deepEqual(patches, [{
    uuid: "a",
    patch: { geoSpoofLatitude: null, geoSpoofLongitude: null, geoSpoofAccuracy: 100 },
  }]);
  assert.equal(saved.get("a").geoSpoofEnabled, true);
  assert.equal(latitude.value, "");
  assert.equal(input("longitude").value, "");
  assert.equal(input("accuracy").value, "100");
  assert.equal(status(), "brand-settings-geo-spoof-missing");

  input("paste").value = TOKYO_COORDINATES;
  input("paste").dispatchEvent("input");
  saved.set("b", { geoSpoofEnabled: true, geoSpoofLatitude: 0, geoSpoofLongitude: 0, geoSpoofAccuracy: 50 });
  brand.uuid = "b";
  await refresh();
  assert.equal(input("paste").value, "");
  assert.equal(latitude.value, "0");
  assert.equal(input("longitude").value, "0");
  assert.equal(input("accuracy").value, "50");
  assert.equal(status(), null);
});

const darkModeConfig = {
  mode: "dynamic", surface: "midnight", bgHex: "#14171f", fgHex: "#e8edf5",
  brightness: 100, contrast: 100, sepia: 0, grayscale: 0, imageBrightness: 92,
  autoSkipDark: false,
};

test("Dark Mode settings expose RFP, inherit the latest profile default, and manage Brand sites", async () => {
  const doc = new TestDocument();
  const brand = {
    uuid: "a", name: "Alpha", userContextId: 10,
    privacy: { resistFingerprinting: false, allowDynamicTheme: false },
  };
  const embedderElement = doc.createXULElement("browser");
  embedderElement.setAttribute("usercontextid", "10");
  const host = doc.createElementNS("http://www.w3.org/1999/xhtml", "brand-dark-mode");
  doc.body.append(host);
  const privacyWrites = [];
  const siteWrites = [];
  const brandDefaults = new Map();
  const sites = new Map([
    ["a", [
      { siteKey: "news.example", config: { ...darkModeConfig, brightness: 75 } },
      { siteKey: "photos.example", config: darkModeConfig },
    ]],
    ["b", [{ siteKey: "news.example", config: darkModeConfig }]],
  ]);
  const prefValues = new Map();
  let profileDefault = { ...darkModeConfig, mode: "off" };
  const { darkModeCard } = loadPreferencesCards({
    STEALTH_UNDER_RFP_PREF,
    Services: { prefs: {
      getBoolPref: (name, fallback) => prefValues.get(name) ?? fallback,
      setBoolPref: (name, value) => prefValues.set(name, value),
    } },
    BrandCatalog: {
      getCachedBrandByContextId: id => id === brand.userContextId ? brand : null,
      setBrandPrivacy(uuid, patch) {
        privacyWrites.push({ uuid, patch: { ...patch } });
        Object.assign(brand.privacy, patch);
      },
    },
    BrandDarkModeService: {
      getProfileDefault: () => profileDefault,
      setProfileDefault(config) { profileDefault = config; },
      getBrandDefault: uuid => brandDefaults.get(uuid),
      setBrandDefault: (uuid, config) => brandDefaults.set(uuid, config),
      listBrandSites: async uuid => sites.get(uuid),
      setSiteConfig({ brandUuid, userContextId, siteKey, config, isPrivate }) {
        siteWrites.push({ brandUuid, userContextId, siteKey, isPrivate, config: { ...config } });
        sites.get(brandUuid).find(site => site.siteKey === siteKey).config = config;
      },
      clearBrandSites: uuid => sites.set(uuid, []),
    },
    DARK_MODES: ["off", "native", "dynamic", "filter"],
    DARK_SURFACE_PRESETS: {},
  });
  const ui = {};
  loadUiFile("brand-darkmode-control.js", ui);
  const refresh = darkModeCard(host, { browsingContext: { embedderElement } }, ui.createDarkModeFields);

  const notice = doc.getElementById("brandbrowser-darkmode-rfp-notice");
  assert.equal(notice.hidden, true);
  brand.privacy.resistFingerprinting = true;
  refresh();
  assert.equal(notice.hidden, false);
  const stealth = doc.getElementById("brandbrowser-darkmode-stealth-under-rfp");
  assert.equal(stealth.checked, true);
  stealth.checked = false;
  stealth.dispatchEvent("change");
  assert.equal(prefValues.get(STEALTH_UNDER_RFP_PREF), false);
  refresh();
  assert.equal(stealth.checked, false);
  doc.getElementById("brandbrowser-darkmode-allow-dynamic-theme").click();
  await flushMicrotasks();
  assert.deepEqual(privacyWrites, [{ uuid: brand.uuid, patch: { allowDynamicTheme: true } }]);
  assert.equal(brand.privacy.resistFingerprinting, true);
  assert.equal(notice.hidden, true);

  const profile = doc.getElementById("brandbrowser-darkmode-profile-fields");
  const inherit = doc.getElementById("brandbrowser-darkmode-use-profile-default");
  const fields = doc.getElementById("brandbrowser-darkmode-brand-fields");
  const modeButton = (root, mode) => findElement(root, node => node.dataset.mode === mode);
  assert.equal(inherit.checked, true);
  assert.equal(fields.disabled, true);
  modeButton(profile, "native").click();
  // Uncheck inheritance while the profile edit is still queued.
  inherit.checked = false;
  inherit.dispatchEvent("change");
  await flushMicrotasks();
  assert.equal(profileDefault.mode, "native");
  assert.equal(brandDefaults.get(brand.uuid).mode, "native");
  assert.equal(modeButton(fields, "native").getAttribute("aria-pressed"), "true");
  assert.equal(fields.disabled, false);

  modeButton(fields, "filter").click();
  await flushMicrotasks();
  assert.equal(brandDefaults.get(brand.uuid).mode, "filter");
  assert.equal(profileDefault.mode, "native");
  inherit.checked = true;
  inherit.dispatchEvent("change");
  await flushMicrotasks();
  assert.equal(brandDefaults.get(brand.uuid), null);
  assert.equal(fields.disabled, true);
  assert.equal(modeButton(fields, "native").getAttribute("aria-pressed"), "true");

  const search = findElement(host, node => node.type === "search");
  const table = findElement(host, node => node.localName === "table");
  const rows = findElement(table, node => node.localName === "tbody");
  const hostnames = () => rows.children.map(row => row.firstElementChild.textContent);
  assert.deepEqual(hostnames(), ["news.example", "photos.example"]);
  search.value = "missing";
  search.dispatchEvent("input");
  assert.equal(table.hidden, true);
  search.value = " NEWS ";
  search.dispatchEvent("input");
  assert.equal(table.hidden, false);
  assert.deepEqual(hostnames(), ["news.example"]);
  const mode = findElement(rows, node => node.localName === "select");
  mode.value = "filter";
  mode.dispatchEvent("change");
  await flushMicrotasks();
  assert.deepEqual(siteWrites, [{
    brandUuid: brand.uuid, userContextId: brand.userContextId, siteKey: "news.example", isPrivate: false,
    config: { ...darkModeConfig, brightness: 75, mode: "filter" },
  }]);
  assert.equal(findElement(rows, node => node.localName === "select").value, "filter");
  const clear = findElement(host, node => node.getAttribute("data-l10n-id") === "brand-settings-darkmode-clear-sites");
  clear.click();
  await flushMicrotasks();
  assert.deepEqual(sites.get(brand.uuid), []);
  assert.equal(sites.get("b")[0].config.mode, "dynamic");
  assert.deepEqual(hostnames(), []);
  assert.equal(clear.disabled, true);
});

test("Dark Mode saves a live edit on navigation and discards a live edit on reset", async () => {
  const window = createBrowserWindow();
  const { document } = window;
  const element = tag => document.createElementNS("http://www.w3.org/1999/xhtml", tag);
  const actions = element("div");
  const popupSet = document.createXULElement("popupset");
  const browser = document.createXULElement("browser");
  document.body.append(actions, popupSet, browser);
  const controller = {
    window,
    document,
    element,
    browser: { selectedBrowser: browser },
    brandsByUuid: new Map(),
    run: operation => operation(),
  };
  const state = {
    eligible: true, siteKey: "first.example", config: darkModeConfig,
    brandUuid: "brand-a", userContextId: 1, hasSiteRule: true, isPrivate: false,
  };
  const previews = [];
  const writes = [];
  const resets = [];
  let notify;
  const service = {
    onChange(listener) {
      notify = listener;
      return () => { notify = null; };
    },
    getEffectiveConfigForBrowser: () => state,
    previewSiteConfigWithRevision: record => ({ revision: previews.push(record) }),
    setSiteConfig: record => writes.push(record),
    resetSiteConfig: site => resets.push({ ...site }),
  };
  const ui = {};
  loadUiFile("brand-darkmode-control.js", ui);
  const control = new ui.BrandDarkModeControl(controller, service, {}, actions, popupSet);
  control.panel.hidePopup = () => control.panel.dispatchEvent("popuphidden");
  assert.deepEqual(
    control.toggle.children.map(node => node.getAttribute("class")),
    ["brand-darkmode-icon brand-darkmode-icon-sun", "brand-darkmode-icon brand-darkmode-icon-moon"],
  );
  assert.deepEqual(
    control.menu.children.map(node => node.getAttribute("class")),
    ["brand-darkmode-chevron"],
  );
  assert.equal(control.box.getAttribute("active"), "true");
  assert.equal(control.toggle.getAttribute("data-l10n-id"), "brandbrowser-darkmode-toggle-on");

  control.openPanel();
  assert.equal(control.privacyStatus.hidden, true);
  state.rfpActive = true;
  for (const [mode, status] of [["native", "native"], ["off", "off"], ["filter", "stealth"], ["dynamic", "stealth"]]) {
    state.config = { ...darkModeConfig, mode };
    notify();
    assert.equal(control.privacyStatus.hidden, false);
    assert.equal(control.privacyStatus.getAttribute("data-l10n-id"), "brandbrowser-darkmode-status-" + status);
  }
  const slider = findElement(control.panel, node => node.name === "brightness");
  slider.valueAsNumber = 66;
  slider.dispatchEvent("input");
  assert.equal(previews[0].config.brightness, 66);
  assert.equal(writes.length, 0);
  assert.equal(window.__timeouts.get(control.timer).delay, 250);

  state.siteKey = "second.example";
  state.config = { ...darkModeConfig, mode: "off" };
  notify();
  await flushMicrotasks();
  assert.equal(browser.hasAttribute("stratacat-forcedark"), false);
  assert.equal(control.menu.getAttribute("aria-expanded"), "false");
  assert.equal(window.__timeouts.size, 0);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].siteKey, "first.example");
  assert.equal(writes[0].config.brightness, 66);

  control.openPanel();
  slider.valueAsNumber = 82;
  slider.dispatchEvent("input");
  assert.equal(previews.at(-1).config.brightness, 82);
  const timer = control.timer;
  control.reset.click();
  await flushMicrotasks();
  assert.equal(window.__timeouts.has(timer), false);
  assert.equal(control.pending, null);
  assert.equal(control.draft, null);
  assert.equal(writes.length, 1);
  assert.deepEqual(resets, [{
    userContextId: 1, brandUuid: "brand-a", siteKey: "second.example", isPrivate: false,
  }]);

  control.destroy();
  assert.equal(notify, null);
  assert.equal(control.box.isConnected, false);
  assert.equal(control.panel.isConnected, false);
});

function loadBrandService(name, globals) {
  const filename = path.join(CONTENT_DIR, "..", name + ".sys.mjs");
  const source = readFileSync(filename, "utf8")
    .replace(/^import\s+[\s\S]*?from\s+"[^"]+";\n/gm, "")
    .replace(/^export\s+/gm, "");
  return vm.runInNewContext(`${source}\n${name};`, {
    TextEncoder,
    ChromeUtils: { generateQI: () => {} },
    ...globals,
  }, { filename });
}

test("a failed Dark Mode save rolls back its preview across tabs and preserves newer edits", async () => {
  const window = createBrowserWindow();
  const { document } = window;
  const element = tag => document.createElementNS("http://www.w3.org/1999/xhtml", tag);
  const actions = element("div");
  const popupSet = document.createXULElement("popupset");
  document.body.append(actions, popupSet);
  const brand = baseBrands()[0];
  const siteKey = "preview.example";
  const browsers = [1, 2].map(id => {
    const browser = element("browser");
    const bc = browser.browsingContext = {
      id, originAttributes: { userContextId: brand.userContextId }, prefersColorSchemeOverride: "none",
    };
    bc.top = bc;
    browser.currentURI = { spec: "https://" + siteKey };
    return browser;
  });
  const saves = [];
  const sharedData = new Map();
  sharedData.flush = () => {};
  const service = loadBrandService("BrandDarkModeService", {
    ...DarkModeSchema,
    DARK_RULES_CHANGED: "stratacat-dark-mode-rules-changed",
    BrandCatalog: {
      getCachedBrand: () => brand,
      getCachedBrandByContextId: () => brand,
      isContextIdRetiredCached: () => false,
      setBrandDarkSite(uuid, site, config) {
        const pending = Promise.withResolvers();
        saves.push({ uuid, site, config, ...pending });
        return pending.promise;
      },
    },
    Services: {
      prefs: { getBoolPref: () => false },
      wm: { getEnumerator: () => [{ gBrowser: { browsers } }] },
      ppmm: { sharedData },
    },
    console,
  });
  service._session = { rulesLoaded: true, salt: "preview-test" };
  service._ready = Promise.resolve();
  service._catalogSites.set(brand.userContextId, new Map([[siteKey, darkModeConfig]]));

  const errors = [];
  const ui = {};
  loadUiFile("brand-darkmode-control.js", ui);
  const control = new ui.BrandDarkModeControl({
    window, document, element, brandsByUuid: new Map([[brand.uuid, brand]]),
    browser: { selectedBrowser: browsers[0] },
    run: operation => operation().catch(error => errors.push(error)),
  }, service, {}, actions, popupSet);
  control.panel.hidePopup = () => control.panel.dispatchEvent("popuphidden");
  control.openPanel();
  const slider = findElement(control.panel, node => node.name === "brightness");
  const assertBrightness = expected => {
    for (const { browsingContext } of browsers) {
      assert.equal(service.getStateForBrowsingContext(browsingContext).config.brightness, expected);
      assert.equal(sharedData.get("Stratacat:DarkMode").activeTabs[browsingContext.id].config.brightness,
        expected);
    }
    assert.equal(Number(slider.value), expected);
  };
  const edit = brightness => {
    slider.valueAsNumber = brightness;
    slider.dispatchEvent("input");
    assertBrightness(brightness);
  };

  edit(64);
  control.flush();
  await flushMicrotasks();
  assert.equal(saves[0].site, siteKey);
  assert.equal(saves[0].config.brightness, 64);

  edit(82);
  saves[0].reject(new Error("First save failed"));
  await control.saveTask;
  assertBrightness(82);

  control.flush();
  await flushMicrotasks();
  assert.equal(saves[1].config.brightness, 82);
  saves[1].reject(new Error("Second save failed"));
  await control.saveTask;
  assertBrightness(darkModeConfig.brightness);
  assert.equal(service._previews.size, 0);
  assert.equal(control.draft, null);
  assert.deepEqual(errors.map(error => error.message), ["First save failed", "Second save failed"]);
  control.destroy();
});

test("single-profile mode hides rail chrome, guards brand shortcuts, and syncs toolbar menus", async t => {
  const brandingPath = path.join(CONTENT_DIR, "../../../branding/stratacat/pref/firefox-branding.js");
  const defaults = new Map();
  vm.runInNewContext(readFileSync(brandingPath, "utf8"), { pref: (name, value) => defaults.set(name, value) });
  assert.equal(defaults.get("stratacat.singleProfileMode"), false);

  const chromeCss = readFileSync(new URL("./brandbrowser.css", import.meta.url), "utf8");
  assert.match(
    chromeCss,
    /@media -moz-pref\('stratacat\.singleProfileMode'\)\s*\{[\s\S]*#brandbrowser-rail,\s*#brandbrowser-drawer\s*\{\s*display:\s*none !important;[\s\S]*#userContext-icons:not\(\[data-vpn-unprotected="true"\]\)\s*\{\s*display:\s*none !important;/,
  );
  const prefsCss = readFileSync(new URL("./brand-preferences.css", import.meta.url), "utf8");
  assert.match(
    prefsCss,
    /@media -moz-pref\('stratacat\.singleProfileMode'\)\s*\{\s*#brandbrowser-settings-brand-bar:not\(:has\(> \[role="status"\]:not\(:empty\)\)\),\s*#brandbrowser-settings-brand-bar > :not\(\[role="status"\]\)\s*\{\s*display:\s*none !important;/,
  );

  const { controller, window, services } = await setupController({
    beforeAttach(doc) {
      const popupHost = doc.getElementById("mainPopupSet") ?? doc.body;
      const toolbarMenu = doc.createXULElement("menupopup");
      toolbarMenu.id = "toolbar-context-menu";
      const sep = doc.createXULElement("menuseparator");
      sep.id = "viewToolbarsMenuSeparator";
      toolbarMenu.append(sep);
      popupHost.append(toolbarMenu);

      const viewMenu = doc.createXULElement("menupopup");
      viewMenu.id = "view-menu-popup";
      viewMenu.append(doc.createXULElement("menuseparator"));
      popupHost.append(viewMenu);
    },
  });
  t.after(() => controller.destroy());
  const { document } = window;
  document.title = "Stratacat";
  controller.updateTitle();
  assert.equal(document.title, "[Alpha] - Stratacat");

  const contextItem = document.getElementById("brandbrowser-toggle-rail-context");
  const viewItem = document.getElementById("brandbrowser-toggle-rail-view");
  assert.ok(contextItem, "toolbar context menu item mounted");
  assert.ok(viewItem, "View -> Toolbars menu item mounted");
  assert.equal(contextItem.getAttribute("checked"), "true");
  assert.equal(viewItem.getAttribute("checked"), "true");

  await controller.drawer.open();
  assert.equal(controller.drawer.isOpen, true);
  controller.dialogs.openQuickSwitcher();
  assert.equal(controller.dialogs.isOpen, true);
  const menu = controller.rail.menu;
  let popupOpen = false;
  menu.openPopupAtScreen = () => { popupOpen = true; };
  menu.hidePopup = () => {
    popupOpen = false;
    menu.dispatchEvent("popuphidden");
  };
  const railContext = new TestEvent("contextmenu", {
    target: controller.rail.list, screenX: 12, screenY: 200,
  });
  controller.rail.openRailMenu(railContext);
  await flushMicrotasks();
  assert.equal(popupOpen, true);

  // Toggle into single-profile mode via toolbar context menu command.
  contextItem.dispatchEvent(new TestEvent("command"));
  assert.equal(services.prefs.getBoolPref("stratacat.singleProfileMode"), true);
  assert.equal(controller.drawer.isOpen, false);
  assert.equal(controller.dialogs.isOpen, false);
  assert.equal(popupOpen, false);
  assert.equal(document.title, "Stratacat");
  assert.equal(contextItem.getAttribute("checked"), "false");
  assert.equal(viewItem.getAttribute("checked"), "false");

  assert.equal(controller.drawer.open(), false);
  controller.drawer.openAgentWatch("brand-a");
  assert.equal(controller.drawer.isOpen, false);
  assert.equal(controller.drawer.watchBrandUuid, null);
  controller.dialogs.openQuickSwitcher();
  assert.equal(controller.dialogs.isOpen, false);
  controller.rail.openRailMenu(railContext);
  await flushMicrotasks();
  assert.equal(menu.firstElementChild, null);
  assert.equal(popupOpen, false);

  // Brand switcher shortcuts are suppressed while in single-profile mode.
  const switcherKey = new TestEvent("keydown", {
    key: "k", ctrlKey: true, altKey: true, getModifierState: () => false,
  });
  window.dispatchEvent(switcherKey);
  assert.equal(switcherKey.defaultPrevented, false);
  assert.equal(controller.dialogs.isOpen, false);

  const brandIndexKey = new TestEvent("keydown", {
    key: "2", altKey: true, getModifierState: () => false,
  });
  window.dispatchEvent(brandIndexKey);
  assert.equal(brandIndexKey.defaultPrevented, false);
  assert.equal(controller.active_brand_uuid, "brand-a");

  // Toggle back to multi-profile mode via View -> Toolbars command.
  viewItem.dispatchEvent(new TestEvent("command"));
  assert.equal(services.prefs.getBoolPref("stratacat.singleProfileMode"), false);
  assert.equal(document.title, "[Alpha] - Stratacat");
  assert.equal(contextItem.getAttribute("checked"), "true");
  assert.equal(viewItem.getAttribute("checked"), "true");

  // Right-clicking empty rail space offers Hide Profile Sidebar.
  const prefIsLocked = services.prefs.prefIsLocked;
  services.prefs.prefIsLocked = name => name === "stratacat.singleProfileMode";
  controller.rail.openRailMenu(railContext);
  await flushMicrotasks();
  assert.equal(menu.firstElementChild, null);
  assert.equal(popupOpen, false);
  services.prefs.prefIsLocked = prefIsLocked;
  controller.rail.root.dispatchEvent(railContext);
  await flushMicrotasks();
  assert.equal(railContext.defaultPrevented, true);
  const hideItem = controller.rail.menu.firstElementChild;
  assert.equal(hideItem?.getAttribute("data-l10n-id"), "brandbrowser-hide-rail-menu");
  hideItem.dispatchEvent(new TestEvent("command"));
  assert.equal(services.prefs.getBoolPref("stratacat.singleProfileMode"), true);

  controller.destroy();
  assert.equal(document.getElementById("brandbrowser-toggle-rail-context"), null);
  assert.equal(document.getElementById("brandbrowser-toggle-rail-view"), null);
  assert.equal(services.prefs.observerCount(), 0);
});

test("single-profile address bar shows live fallback and retains saved unprotected warnings", async t => {
  const { controller, backend, services, window } = await setupController();
  t.after(() => controller.destroy());
  const pref = "stratacat.singleProfileMode";
  services.prefs.setBoolPref(pref, true);
  const { document } = window;
  const icons = document.getElementById("userContext-icons");
  let vpn = "connected";
  backend.getBrandStatus = () => ({ vpn });
  document.l10n.formatMessages = async ([{ id, args }]) => {
    assert.equal(id, "brandbrowser-rail-brand-status");
    assert.equal(args.vpn, "fallback");
    return [{ attributes: [{ name: "title", value: args.brand + " — VPN unavailable" }] }];
  };
  document.l10n.formatValue = async (id, args) => {
    assert.equal(id, "brandbrowser-urlbar-unprotected");
    return args.brand + " — " + args.mode;
  };
  const update = async () => {
    backend.notify("status");
    flushAnimationFrames(window);
    await flushMicrotasks();
  };

  assert.equal(icons.hasAttribute("data-vpn-unprotected"), false);
  vpn = "fallback";
  await update();
  assert.equal(icons.getAttribute("data-vpn-unprotected"), "true");
  assert.equal(icons.getAttribute("tooltiptext"), "Alpha — VPN unavailable");

  vpn = "connected";
  await update();
  assert.equal(icons.hasAttribute("data-vpn-unprotected"), false);
  assert.equal(icons.getAttribute("tooltiptext"), "Alpha");

  controller.activeBrand.vpnProvenance = { unprotectedMode: "kill_switch_disabled" };
  await update();
  assert.equal(icons.getAttribute("data-vpn-unprotected"), "true");
  assert.equal(icons.getAttribute("tooltiptext"), "Alpha — kill_switch_disabled");
});

test("Agent server serializes listener teardown and ignores stale socket callbacks", async () => {
  const pending = Promise.withResolvers();
  const stopped = Promise.withResolvers();
  const events = [];
  const server = loadBrandService("BrandAgentServer", {
    BrandAgentManager: {
      stopAllSessions() {
        events.push("sessions");
        return stopped.promise;
      },
    },
    IOUtils: { remove: async path => events.push(path) },
  });
  const socket = { close: () => events.push("socket") };
  server._listening = socket;
  server.authToken = "test-token";
  server._socketFile = "socket-path";
  server._discoveryFile = "discovery-path";
  server._clients.add({ close: () => events.push("client") });
  server._syncPromise = pending.promise;

  server.onStopListening({}, 1);
  pending.resolve();
  await server._syncPromise;
  assert.deepEqual(events, []);
  assert.equal(server.listening, true);

  const queued = Promise.withResolvers();
  server._syncPromise = queued.promise;
  server.onStopListening(socket, 1);
  await flushMicrotasks();
  assert.deepEqual(events, []);
  assert.equal(server.listening, true);
  queued.resolve();
  await flushMicrotasks();
  assert.equal(server.listening, false);
  assert.equal(server.authToken, "");
  assert.equal(server._clients.size, 0);
  assert.deepEqual(events, ["socket", "client", "discovery-path", "socket-path", "sessions"]);
  stopped.resolve();
  await server._syncPromise;
  assert.equal(server.discoveryPath, null);
  assert.equal(server.socketPath, null);
  assert.deepEqual(events, ["socket", "client", "discovery-path", "socket-path", "sessions"]);
});

test("Agent server caps clients, expires unauthenticated clients, and cleans up failed starts", () => {
  const timers = new Map();
  let nextTimer = 0;
  const errors = [];
  const server = loadBrandService("BrandAgentServer", {
    ...AgentProtocol,
    ...AgentAuthLogic,
    Cr: { NS_BINDING_ABORTED: 1 },
    Ci: {},
    Cc: {
      "@mozilla.org/binaryinputstream;1": {
        createInstance: () => ({ setInputStream() {} }),
      },
    },
    console: { error: (...args) => errors.push(args) },
    Services: {
      env: { get: key => (key === "STRATACAT_ENABLE_AGENT" ? "1" : "") },
      tm: { mainThread: {} },
    },
    BrandAgentManager: { sessionForToken: token => token === "session-token" ? { id: "test-session" } : null },
    setTimeout(callback, delay) {
      assert.equal(delay, 5000);
      timers.set(++nextTimer, callback);
      return nextTimer;
    },
    clearTimeout: timer => timers.delete(timer),
  });
  const makeTransport = (fail = false) => {
    const input = {
      QueryInterface() { return this; },
      asyncWait() {
        if (fail) {
          throw new Error("Unexpected input failure");
        }
      },
      close() { this.closed = true; },
    };
    const output = { QueryInterface() { return this; }, close() { this.closed = true; } };
    return {
      input, output,
      openInputStream: () => input,
      openOutputStream: () => output,
      close() { this.closed = true; },
    };
  };

  const socket = server._listening = {};
  server.authToken = "test-token";
  const maxClients = server.MAX_CLIENTS ?? 128;
  assert.equal(maxClients, 128);
  for (let index = 0; index < maxClients; index++) {
    server.onSocketAccepted(socket, makeTransport());
  }
  assert.equal(server._clients.size, maxClients);
  assert.equal(timers.size, maxClients);
  const excess = makeTransport();
  server.onSocketAccepted(socket, excess);
  assert.equal(excess.closed, true);
  assert.equal(server._clients.size, maxClients);

  const [bootstrap, session, unauthenticated] = server._clients;
  assert.equal(bootstrap._authenticate({ token: "test-token" }).ok, true);
  assert.equal(session._authenticate({ token: "session-token" }).ok, true);
  assert.equal(timers.size, maxClients - 2);
  assert.throws(() => unauthenticated._authenticate({ token: "invalid" }), /Invalid agent authentication/);
  const expire = timers.get(unauthenticated.authTimer);
  expire();
  assert.equal(unauthenticated.closed, true);
  assert.equal(server._clients.size, maxClients - 1);
  assert.equal(timers.size, maxClients - 3);

  const broken = makeTransport(true);
  server.onSocketAccepted(socket, broken);
  assert.equal(broken.closed, true);
  assert.equal(broken.input.closed, true);
  assert.equal(broken.output.closed, true);
  assert.equal(errors.length, 1);
  assert.equal(server._clients.size, maxClients - 1);
  assert.equal(timers.size, maxClients - 3);
});

test("rail switches active selection in place and rebuilds only on structural changes", async t => {
  const { controller } = await setupController({
    brands: [
      { uuid: "brand-a", name: "Alpha", userContextId: 1, accent: "#7c5cff", pinned: true },
      { uuid: "brand-b", name: "Beta", userContextId: 2, accent: "#00c2ff", pinned: true },
    ],
  });
  t.after(() => controller.destroy());

  const btnA = controller.rail.buttonsByUuid.get("brand-a");
  const btnB = controller.rail.buttonsByUuid.get("brand-b");
  assert.ok(btnA && btnB);
  assert.equal(btnA.getAttribute("aria-current"), "true");
  assert.equal(btnB.getAttribute("aria-current"), null);

  // Switching brands must reuse existing rail button DOM nodes instead of rebuilding.
  assert.equal(controller.switchBrand("brand-b"), true);
  assert.equal(controller.rail.buttonsByUuid.get("brand-a"), btnA);
  assert.equal(controller.rail.buttonsByUuid.get("brand-b"), btnB);
  assert.equal(btnA.getAttribute("aria-current"), null);
  assert.equal(btnB.getAttribute("aria-current"), "true");

  // Mutating a rendered presentation property must trigger a clean structural rebuild.
  controller.brands = controller.brands.map(b =>
    b.uuid === "brand-b" ? { ...b, name: "Beta Renamed" } : b
  );
  controller.rail.render();
  const rebuiltB = controller.rail.buttonsByUuid.get("brand-b");
  assert.notEqual(rebuiltB, btnB);
  assert.equal(rebuiltB.getAttribute("aria-current"), "true");
  assert.equal(rebuiltB.getAttribute("aria-label"), "Beta Renamed");
});

test("startup attach waits for SessionStore.promiseAllWindowsRestored before selecting brand", async t => {
  const { sessionStore } = installTestGlobals();
  let resolveAllRestored;
  sessionStore.promiseAllWindowsRestored = new Promise(resolve => {
    resolveAllRestored = resolve;
  });

  const window = createBrowserWindow();
  const browser = window.gBrowser;
  const placeholder = browser.selectedTab;
  const attachPromise = BrandWindowController.attach(window, createBackend());
  await flushMicrotasks();

  // SessionStore restores tabs and window extData before resolving promiseAllWindowsRestored.
  const tabA = browser.addTrustedTab("https://alpha.example/", { userContextId: 1 });
  const tabB1 = browser.addTrustedTab("https://beta-1.example/", { userContextId: 2 });
  const tabB2 = browser.addTrustedTab("https://beta-2.example/", { userContextId: 2 });
  tabB1.lastAccessed = 1000;
  tabB2.lastAccessed = 5000;
  browser.selectedTab = tabB2;
  browser.removeTab(placeholder);
  sessionStore.setCustomWindowValue(window, ACTIVE_KEY, "brand-b");
  resolveAllRestored();

  const controller = await attachPromise;
  t.after(() => controller.destroy());

  assert.equal(controller.active_brand_uuid, "brand-b");
  assert.equal(browser.selectedTab, tabB2);
  assert.deepEqual(browser.tabs, [tabA, tabB1, tabB2]);
  assert.equal(tabA.getAttribute("brand-hidden"), "true");
  assert.equal(tabB1.getAttribute("brand-hidden"), null);
  assert.equal(tabB2.getAttribute("brand-hidden"), null);
});

test("SSWindowRestoring suspends mid-restore TabSelect yanking until SSWindowStateReady and honors manual restore", async t => {
  const { controller, window, browser, sessionStore } = await setupController();
  t.after(() => controller.destroy());

  // User explicitly switched to brand-b before triggering a manual session restore.
  assert.equal(controller.switchBrand("brand-b"), true);
  assert.equal(controller.hasExplicitBrandSwitch, true);

  // Simulate SessionStore.restoreWindow firing SSWindowRestoring, inserting tabs,
  // selecting a brand-a tab, then waiting asynchronously (resizePromises) before SSWindowStateReady.
  window.dispatchEvent(new TestEvent("SSWindowRestoring"));
  for (const existing of [...browser.tabs]) {
    browser.removeTab(existing);
  }
  const restoredA1 = browser.addTrustedTab("https://alpha-1.example/", { userContextId: 1 });
  const restoredA2 = browser.addTrustedTab("https://alpha-2.example/", { userContextId: 1 });
  const restoredB1 = browser.addTrustedTab("https://beta-1.example/", { userContextId: 2 });
  const restoredB2 = browser.addTrustedTab("https://beta-2.example/", { userContextId: 2 });
  restoredB1.lastAccessed = 1000;
  restoredB2.lastAccessed = 9000;
  browser.selectedTab = restoredA2;
  for (const tab of [restoredA1, restoredA2, restoredB1, restoredB2]) {
    browser.tabContainer.dispatchEvent(new TestEvent("TabOpen", { target: tab }));
    browser.tabContainer.dispatchEvent(new TestEvent("SSTabRestoring", { target: tab }));
  }
  browser.tabContainer.dispatchEvent(new TestEvent("TabSelect", { target: restoredA2 }));

  // Even after microtasks flush (simulating async desktop WM resizePromises),
  // BrandWindowController must NOT yank selection back to brand-b or create phantom tabs.
  await flushMicrotasks();
  assert.equal(browser.selectedTab, restoredA2);
  assert.equal(browser.tabs.length, 4);

  // Clear saved ACTIVE_KEY to also verify brandOfTab(selectedTab) fallback on manual restore.
  sessionStore.setCustomWindowValue(window, ACTIVE_KEY, "");
  window.dispatchEvent(new TestEvent("SSWindowStateReady"));

  assert.equal(controller.active_brand_uuid, "brand-a");
  assert.equal(browser.selectedTab, restoredA2);
  assert.equal(browser.tabs.length, 4);
  assert.equal(restoredA1.getAttribute("brand-hidden"), null);
  assert.equal(restoredA2.getAttribute("brand-hidden"), null);
  assert.equal(restoredB1.getAttribute("brand-hidden"), "true");
  assert.equal(restoredB2.getAttribute("brand-hidden"), "true");

  // Switching to brand-b must select its most recently accessed restored tab (restoredB2), not tab 0.
  controller.selectedTabs.delete("brand-b");
  assert.equal(controller.switchBrand("brand-b"), true);
  assert.equal(browser.selectedTab, restoredB2);
});

test("crash recovery about:sessionrestore and about:welcomeback survive attach as a lone visible tab", async t => {
  for (const [url, pending] of [
    ["about:sessionrestore", false],
    ["about:sessionrestore", true],
    ["about:welcomeback", false],
  ]) {
    const { sessionStore } = installTestGlobals();
    const window = createBrowserWindow();
    const browser = window.gBrowser;
    const initial = browser.selectedTab;
    assert.equal(contextId(initial), 0);
    if (pending) {
      initial.linkedBrowser.currentURI.spec = "about:blank";
      initial.setAttribute("pending", "true");
      sessionStore.getSessionHistory = tab =>
        tab === initial ? { index: 0, entries: [{ url }] } : null;
    } else {
      initial.linkedBrowser.currentURI.spec = url;
    }

    const controller = await BrandWindowController.attach(window, createBackend());
    t.after(() => controller.destroy());

    assert.deepEqual(browser.tabs, [initial], `${url} (pending=${pending}) must remain the lone tab`);
    assert.equal(browser.selectedTab, initial);
    assert.equal(initial.getAttribute("brand-session-restore"), "true");
    assert.equal(initial.hasAttribute("brand-hidden"), false);

    // Navigating away (e.g. clicking "Start New Session") refilters container 0 and activates a brand tab.
    const nextUri = { scheme: "chrome", spec: "chrome://browser/content/blanktab.html" };
    initial.linkedBrowser.currentURI = nextUri;
    controller.progressListener.onLocationChange(initial.linkedBrowser, { isTopLevel: true }, {}, nextUri);
    assert.equal(initial.hasAttribute("brand-session-restore"), false);
    assert.equal(initial.getAttribute("brand-hidden"), "true");
    assert.equal(controller.brandOfTab(browser.selectedTab), "brand-a");
    controller.destroy();
  }
});

test("Ctrl+Shift+T and RestoreLastClosedTabOrWindowOrSession fall back to last session or closed window without leaking brands", async t => {
  const { controller, window, browser, sessionStore } = await setupController();
  t.after(() => controller.destroy());

  let restoreLastSessionCalls = 0;
  let undoCloseWindowCalls = 0;
  const reopenedIds = [];
  sessionStore.canRestoreLastSession = true;
  sessionStore.restoreLastSession = () => {
    restoreLastSessionCalls++;
    sessionStore.canRestoreLastSession = false;
  };
  sessionStore.getClosedWindowCount = () => 1;
  sessionStore.undoCloseWindow = () => {
    undoCloseWindowCalls++;
  };
  sessionStore.undoCloseById = closedId => {
    reopenedIds.push(closedId);
    return browser.addTrustedTab("https://reopened.example/", { userContextId: 1 });
  };
  // Previous session deferred entries carry removeAfterRestore: true; another brand's tab must never leak.
  let closedEntries = [
    { closedId: 10, closedAt: 100, removeAfterRestore: true, state: { userContextId: 1 } },
    { closedId: 20, closedAt: 200, state: { userContextId: 2 } },
  ];
  sessionStore.getClosedTabDataForWindow = () => closedEntries;

  // History:UndoCloseTab stays strictly per-brand and never triggers restoreLastSession.
  const undoCmd = new TestEvent("command", {
    target: { id: "History:UndoCloseTab", getAttribute: () => null },
    cancelable: true,
  });
  window.dispatchEvent(undoCmd);
  await flushMicrotasks();
  assert.equal(restoreLastSessionCalls, 0);
  assert.deepEqual(reopenedIds, [10]);

  // With only removeAfterRestore tabs (or none) in active brand, Ctrl+Shift+T restores the last session.
  reopenedIds.length = 0;
  const restoreOrSessionCmd = new TestEvent("command", {
    target: { id: "History:RestoreLastClosedTabOrWindowOrSession", getAttribute: () => null },
    cancelable: true,
  });
  window.dispatchEvent(restoreOrSessionCmd);
  await flushMicrotasks();
  assert.equal(restoreLastSessionCalls, 1);
  assert.deepEqual(reopenedIds, []);

  // Once a tab is closed in the active brand during this session, Ctrl+Shift+T reopens it first even if canRestoreLastSession is true.
  sessionStore.canRestoreLastSession = true;
  closedEntries = [
    { closedId: 10, closedAt: 100, removeAfterRestore: true, state: { userContextId: 1 } },
    { closedId: 30, closedAt: 300, state: { userContextId: 1 } },
  ];
  window.dispatchEvent(new TestEvent("keydown", {
    key: "T",
    ctrlKey: true,
    shiftKey: true,
    cancelable: true,
    getModifierState: () => false,
  }));
  await flushMicrotasks();
  assert.equal(restoreLastSessionCalls, 1);
  assert.deepEqual(reopenedIds, [30]);

  // With no closed tabs in brand-a and canRestoreLastSession false, Ctrl+Shift+T falls back to undoCloseWindow(0).
  sessionStore.canRestoreLastSession = false;
  closedEntries = [{ closedId: 20, closedAt: 200, state: { userContextId: 2 } }];
  window.dispatchEvent(new TestEvent("keydown", {
    key: "T",
    ctrlKey: true,
    shiftKey: true,
    cancelable: true,
    getModifierState: () => false,
  }));
  await flushMicrotasks();
  assert.equal(undoCloseWindowCalls, 1);
  assert.deepEqual(reopenedIds, [30]);
});

test("tab filtering invalidates cached tabContainer visibleTabs and dragAndDropElements on change", async t => {
  const { controller, browser } = await setupController();
  t.after(() => controller.destroy());

  let invalidations = 0;
  browser.tabContainer = {
    _invalidateCachedVisibleTabs() {
      invalidations++;
    },
  };

  const tabA = browser.addTrustedTab("https://alpha.example/", { userContextId: 1 });
  const tabB = browser.addTrustedTab("https://beta.example/", { userContextId: 2 });
  invalidations = 0;

  controller.applyTabFilter();
  assert.equal(tabA.hasAttribute("brand-hidden"), false);
  assert.equal(tabB.getAttribute("brand-hidden"), "true");
  assert.equal(invalidations, 1, "Initial brand-hidden update invalidates tabContainer caches once");

  controller.applyTabFilter();
  assert.equal(invalidations, 1, "No-op refilter skips redundant invalidation");

  controller.switchBrand("brand-b");
  assert.equal(tabA.getAttribute("brand-hidden"), "true");
  assert.equal(tabB.hasAttribute("brand-hidden"), false);
  assert.ok(invalidations >= 2, "Switching brands invalidates tabContainer caches");
});
