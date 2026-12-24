/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

const lazy = {};
ChromeUtils.defineLazyGetter(lazy, "BrandDarkModeSchema", () =>
  ChromeUtils.importESModule(
    "resource:///modules/brandbrowser/core/BrandDarkModeSchema.mjs",
  ),
);
ChromeUtils.defineLazyGetter(lazy, "BrandDarkCssEngine", () =>
  ChromeUtils.importESModule(
    "resource:///modules/brandbrowser/core/BrandDarkCssEngine.mjs",
  ),
);

const SHARED_KEY = "Stratacat:DarkMode";
const FRAME_BUDGET_MS = 4;
const SHEET_POLL_MS = 500;
const SHADOW_POLL_MS = 2_000;
const SHADOW_POLL_MAX_MS = 15_000;
const SLOT_LIMIT = 25_000;
const STYLE_NODE = "style, link[rel~='stylesheet' i]";
const GROUP_RULE = /^@(media|supports|layer|container|scope)\b/;
const RESOURCE_VALUE = /\b(?:url|image|(?:-webkit-)?image-set|src)\(/i;
const COLOR_STYLE_HINT = /--|\\|color|background|border|outline|fill|stroke|shadow|filter|column-rule|scrollbar|text-decoration|text-emphasis/i;
const PRESENTATIONAL_ATTRS = new Set(["bgcolor", "color", "text", "link", "vlink", "alink", "bordercolor"]);
const PRESENTATIONAL_SELECTOR = "[bgcolor], font[color], hr[color], body[text], body[link], body[vlink], body[alink], [bordercolor]";
let textEncoder = null;

function collectPresentationalAttrs(root) {
  const map = new Map();
  if (!root?.querySelectorAll) {
    return map;
  }
  const add = (kind, value) => {
    if (typeof value !== "string" || !value.trim()) {
      return;
    }
    let set = map.get(kind);
    if (!set) {
      set = new Set();
      map.set(kind, set);
    }
    set.add(value);
  };
  for (const el of root.querySelectorAll(PRESENTATIONAL_SELECTOR)) {
    const tag = (el.tagName || "").toUpperCase();
    const bg = el.getAttribute?.("bgcolor");
    if (bg != null) add("bgcolor", bg);
    const border = el.getAttribute?.("bordercolor");
    if (border != null) add("bordercolor", border);
    if (tag === "FONT") {
      const color = el.getAttribute?.("color");
      if (color != null) add("font-color", color);
    } else if (tag === "HR") {
      const color = el.getAttribute?.("color");
      if (color != null) add("hr-color", color);
    } else if (tag === "BODY") {
      for (const attr of ["text", "link", "vlink", "alink"]) {
        const val = el.getAttribute?.(attr);
        if (val != null) add("body-" + attr, val);
      }
    }
  }
  return map;
}

function presentationalEqual(a, b) {
  if (a === b) return true;
  if (!a || !b || a.size !== b.size) return false;
  for (const [kind, values] of a) {
    const other = b.get(kind);
    if (!other || other.size !== values.size) return false;
    for (const v of values) {
      if (!other.has(v)) return false;
    }
  }
  return true;
}

function serializeVarMap(map) {
  if (!(map instanceof Map) || map.size === 0) return "";
  return Array.from(map.entries()).map(([k, v]) => `${k}=${v}`).sort().join("\n");
}

function mergeVarMaps(parentMap, childMap) {
  if (!(parentMap instanceof Map) || parentMap.size === 0) {
    return childMap instanceof Map && childMap.size > 0 ? childMap : null;
  }
  if (!(childMap instanceof Map) || childMap.size === 0) {
    return parentMap;
  }
  const merged = new Map(parentMap);
  for (const [k, v] of childMap) {
    merged.set(k, (merged.get(k) ?? 0) | v);
  }
  return merged;
}

function siteHash(salt, userContextId, siteKey) {
  const hash = Cc["@mozilla.org/security/hash;1"].createInstance(Ci.nsICryptoHash);
  const bytes = (textEncoder ??= new TextEncoder()).encode(`${salt}\0${userContextId}\0${siteKey}`);
  hash.init(Ci.nsICryptoHash.SHA256);
  hash.update(bytes, bytes.length);
  return Array.from(hash.finish(false).slice(0, 16), byte =>
    byte.charCodeAt(0).toString(16).padStart(2, "0"),
  ).join("");
}

function supportsDocument(doc) {
  return doc?.documentElement &&
    /^(?:text\/html|(?:text|application)\/xml|[\w.+-]+\/[\w.+-]+\+xml)$/.test(doc.contentType) &&
    /^(https?|file):/.test(doc.documentURI);
}

function cssRules(sheet) {
  try {
    return sheet.cssRules;
  } catch (error) {
    // Gecko can throw while a sheet is loading or when CSSOM access is denied.
    if (error.name !== "InvalidAccessError" && error.name !== "SecurityError") {
      throw error;
    }
    return null;
  }
}

function parseDeclarationText(cssText) {
  const result = [];
  if (!cssText) {
    return result;
  }
  const len = cssText.length;
  let i = 0;
  let start = 0;
  let depth = 0;
  let quote = "";
  const pushEntry = raw => {
    const trimmed = raw.trim();
    if (!trimmed) {
      return;
    }
    let colon = -1;
    let d = 0;
    let q = "";
    for (let k = 0; k < trimmed.length; k++) {
      const ch = trimmed[k];
      if (q) {
        if (ch === "\\") {
          k++;
        } else if (ch === q) {
          q = "";
        }
      } else if (ch === "\"" || ch === "'") {
        q = ch;
      } else if (ch === "(" || ch === "[" || ch === "{") {
        d++;
      } else if (ch === ")" || ch === "]" || ch === "}") {
        d = Math.max(0, d - 1);
      } else if (ch === ":" && d === 0) {
        colon = k;
        break;
      }
    }
    if (colon <= 0) {
      return;
    }
    const property = trimmed.slice(0, colon).trim();
    let value = trimmed.slice(colon + 1).trim();
    let important = false;
    if (/!\s*important\s*$/i.test(value)) {
      important = true;
      value = value.replace(/!\s*important\s*$/i, "").trim();
    }
    if (property && value) {
      result.push({ property, value, important });
    }
  };
  while (i < len) {
    const ch = cssText[i];
    if (quote) {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === quote) {
        quote = "";
      }
    } else if (ch === "/" && cssText[i + 1] === "*") {
      const end = cssText.indexOf("*/", i + 2);
      i = end === -1 ? len : end + 2;
      continue;
    } else if (ch === "\"" || ch === "'") {
      quote = ch;
    } else if (ch === "(" || ch === "[" || ch === "{") {
      depth++;
    } else if (ch === ")" || ch === "]" || ch === "}") {
      depth = Math.max(0, depth - 1);
    } else if (ch === ";" && depth === 0) {
      pushEntry(cssText.slice(start, i));
      start = i + 1;
    }
    i++;
  }
  if (start < len) {
    pushEntry(cssText.slice(start));
  }
  return result;
}

function declarations(style) {
  const cssText = style?.cssText;
  const parsed = cssText
    ? parseDeclarationText(cssText)
    : Array.from(style, property => ({
      property,
      value: style.getPropertyValue(property),
      important: style.getPropertyPriority(property) === "important",
    }));
  const out = [];
  for (const decl of parsed) {
    if (!RESOURCE_VALUE.test(decl.value)) {
      out.push(decl);
    } else if (decl.property.toLowerCase() === "background") {
      // Preserve solid background-color when a background shorthand also contains url(...).
      const bgColor = style.getPropertyValue("background-color");
      if (bgColor && !RESOURCE_VALUE.test(bgColor)) {
        out.push({
          property: "background-color",
          value: bgColor,
          important: style.getPropertyPriority("background-color") === "important" || decl.important,
        });
      }
    }
  }
  return out;
}

// CSSOM serializes group preludes as part of cssText. Braces in strings and
// selector functions do not terminate the prelude.
function groupPrelude(text) {
  const tokens = /\\[\s\S]|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|[()[\]{}]/g;
  let depth = 0;
  for (const match of text.matchAll(tokens)) {
    switch (match[0]) {
      case "(":
      case "[":
        depth++;
        break;
      case ")":
      case "]":
        depth--;
        break;
      case "{":
        if (depth === 0) {
          return text.slice(0, match.index).trimEnd();
        }
        break;
    }
  }
  return "";
}

function group(prelude, rules) {
  return { type: "group", header: prelude, prelude, rules };
}

function* extractRules(ruleList, entry, sheetPath, ruleTypes) {
  const rules = [];
  // CSSRuleList is live and can change between animation frames.
  for (const rule of Array.from(ruleList)) {
    yield;
    if (rule.type === ruleTypes.IMPORT_RULE) {
      const imported = rule.styleSheet;
      entry.imports.set(rule, imported);
      if (!imported || sheetPath.has(imported)) {
        continue;
      }
      const importedRules = cssRules(imported);
      entry.dependencies.set(imported, importedRules?.length);
      if (!importedRules) {
        continue;
      }
      sheetPath.add(imported);
      let children = yield* extractRules(importedRules, entry, sheetPath, ruleTypes);
      sheetPath.delete(imported);
      if (rule.media?.mediaText) {
        children = [group(`@media ${rule.media.mediaText}`, children)];
      }
      if (rule.supportsText) {
        const condition = rule.supportsText;
        children = [group(`@supports ${condition.startsWith("(") ? condition : `(${condition})`}`, children)];
      }
      if (rule.layerName != null) {
        const name = rule.layerName;
        children = [group(name ? `@layer ${name}` : "@layer", children)];
      }
      for (const child of children) {
        rules.push(child);
        yield;
      }
    } else if (rule.type === ruleTypes.STYLE_RULE || rule.constructor.name === "CSSNestedDeclarations") {
      const selector = rule.selectorText ?? "&";
      rules.push({
        type: "style",
        selector,
        selectorText: selector,
        declarations: declarations(rule.style),
        rules: rule.cssRules ? yield* extractRules(rule.cssRules, entry, sheetPath, ruleTypes) : [],
      });
    } else if (rule.cssRules) {
      const text = rule.cssText;
      if (GROUP_RULE.test(text)) {
        rules.push(group(groupPrelude(text), yield* extractRules(rule.cssRules, entry, sheetPath, ruleTypes)));
      }
    }
  }
  return rules;
}

function luminance(color) {
  const match = /^rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)$/.exec(color);
  if (!match || (match[4] != null && Number(match[4]) < 0.9)) {
    return null;
  }
  const [r, g, b] = match.slice(1, 4).map(value => {
    const channel = Number(value) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function alreadyDark(doc, win) {
  const meta = doc.querySelector('meta[name="color-scheme" i]')?.getAttribute("content");
  const scheme = meta?.toLowerCase().split(/\s+/).find(token => token === "light" || token === "dark");
  if (scheme === "dark") {
    return true;
  }

  const root = win.getComputedStyle(doc.documentElement);
  const body = doc.body && win.getComputedStyle(doc.body);
  const bg = (body && luminance(body.backgroundColor)) ?? luminance(root.backgroundColor);
  const fg = luminance((body ?? root).color);
  return bg != null && fg != null && bg <= 0.2 && (fg + 0.05) / (bg + 0.05) >= 4.5;
}

// Select explicit dark neutral SVG paints only when the SVG has no other
// painted colors, paint servers, embedded images, or referenced artwork.
function monochromeSvgCss(config) {
  const foreground = config.fgHex || "#e8edf5";
  const dark = ["black", "#000", "#000000", "#111", "#111111", "#222", "#222222", "#333", "#333333"];
  const swatches = (property, colors) => colors.map(color => `[${property}="${color}" i]`).join(", ");
  const colorful = ["fill", "stroke"].map(property =>
    `[${property}]:not(${swatches(property, [...dark, "none", "transparent"])})`,
  ).join(", ");
  const icon = `svg:not(${colorful}):not(:has(${colorful}, image, use, foreignObject, [style]))`;
  return ["fill", "stroke"].map(property => {
    const paint = `:is(${swatches(property, dark)})`;
    return `${icon}${paint}, ${icon} ${paint} { ${property}: ${foreground} !important; }`;
  }).join("\n");
}

export class BrandDarkModeChild extends JSWindowActorChild {
  #doc;
  #win;
  #utils;
  #sheets = new Map();
  #cache = new WeakMap();
  #scopes = new Map();
  #dirty = new Set();
  #work;
  #frame = 0;
  #timer = 0;
  #config;
  #revision = -1;
  #stateEpoch = 0;
  #ready = false;
  #activated = false;
  #skipDark = false;
  #nextShadowPoll = 0;
  #shadowPollDelay = SHADOW_POLL_MS;
  #onVisibilityChange = null;

  get #isSubframe() {
    return Boolean(this.browsingContext?.parent);
  }

  handleEvent(event) {
    const doc = this.document;
    if (!event.isTrusted || !supportsDocument(doc) ||
        (event.target !== doc && event.target !== doc.documentElement)) {
      return;
    }

    this.#doc = doc;
    // Actors run with the SystemPrincipal. Keep native Xray wrappers for every
    // DOM and stylesheet read, including reads of closed shadow roots.
    this.#win = this.contentWindow;
    switch (event.type) {
      case "DOMDocElementInserted": {
        const state = this.#sharedState();
        if (state && this.#revision < 0) {
          this.#setState(state);
        }
        break;
      }
      case "DOMContentLoaded": {
        this.#ready = true;
        this.#activate();
        const shared = Services.cpmm.sharedData.get(SHARED_KEY);
        const definitivelyOff = Boolean(
          shared &&
          !shared.hasAnyActiveRule &&
          !shared.stealthAutoPossible &&
          !shared.hasPrivateRules &&
          this.#revision >= 0 &&
          (!this.#config || this.#config.mode === "off"),
        );
        if (!definitivelyOff) {
          this.#queryState();
        }
        break;
      }
      case "pageshow":
        if (event.persisted) {
          this.#ready = true;
          const state = this.#sharedState();
          if (state?.revision > this.#revision) {
            this.#setState(state);
          }
          const shared = Services.cpmm.sharedData.get(SHARED_KEY);
          const definitivelyOff = Boolean(
            shared &&
            !shared.hasAnyActiveRule &&
            !shared.stealthAutoPossible &&
            !shared.hasPrivateRules &&
            this.#revision >= 0 &&
            (!this.#config || this.#config.mode === "off"),
          );
          if (!definitivelyOff) {
            this.#queryState();
          }
          if (this.#activated) {
            this.#pollSheets();
          }
        }
        break;
    }
  }

  receiveMessage({ name, data }) {
    switch (name) {
      case "BrandDarkMode:Clear":
        this.#setState({ revision: data?.revision, active: false });
        break;
      case "BrandDarkMode:Apply":
      case "BrandDarkMode:Preview":
        if (supportsDocument(this.document)) {
          this.#doc = this.document;
          this.#win = this.contentWindow;
          this.#ready ||= this.#doc.readyState !== "loading";
          this.#setState(data?.mode ? { config: data } : data);
        }
        break;
    }
  }

  didDestroy() {
    this.#stateEpoch++;
    try {
      this.#reset();
    } finally {
      this.#doc = null;
      this.#win = null;
      this.#utils = null;
    }
  }

  #sharedState() {
    const shared = Services.cpmm.sharedData.get(SHARED_KEY);
    if (!shared) {
      return null;
    }
    const top = this.browsingContext?.top;
    const { userContextId = 0, privateBrowsingId = 0 } = top?.originAttributes ?? {};
    const tab = shared.activeTabs?.[top?.id];
    const key = shared.hasAnyActiveRule && !privateBrowsingId && !this.#isSubframe &&
      lazy.BrandDarkModeSchema.canonicalizeSiteKey(this.#doc.documentURI);
    const site = key && shared.salt &&
      shared.siteRules?.[siteHash(shared.salt, userContextId, key)];
    const config = site || tab?.config ||
      (!privateBrowsingId && (shared.brandDefaults?.[userContextId] ?? shared.profileDefault));
    return {
      revision: Math.max(shared.revision ?? 0, tab?.revision ?? 0),
      config,
      active: Boolean(config && config.mode !== "off"),
    };
  }

  async #queryState() {
    const epoch = this.#stateEpoch;
    try {
      const state = await this.sendQuery("BrandDarkMode:QueryState");
      if (state && epoch === this.#stateEpoch) {
        this.#setState(state);
      }
    } catch {
      // A navigation can disconnect the actor while the query is in flight.
    }
  }

  #setState(state) {
    if (!state || state.revision < this.#revision) {
      return;
    }
    this.#revision = state.revision ?? this.#revision;
    this.#stateEpoch++;

    const config = state.config && state.active !== false &&
      lazy.BrandDarkModeSchema.normalizeDarkConfig(state.config);
    if (!config || config.mode === "off" || config.mode === "native") {
      this.#reset();
      this.#config = config;
      return;
    }
    if (this.#config && Object.keys(config).every(key => config[key] === this.#config[key])) {
      return;
    }

    const restart = this.#config?.mode !== config.mode ||
      this.#config.autoSkipDark !== config.autoSkipDark;
    this.#config = config;
    if (restart) {
      this.#reset();
      this.#activate();
    } else if (!this.#ready) {
      this.#curtain();
    } else if (!this.#activated) {
      this.#activate();
    } else {
      this.#render();
    }
  }

  #setSheet(layer, css, type) {
    const old = this.#sheets.get(layer);
    if (old?.css === css) {
      return;
    }
    if (old) {
      this.#sheets.delete(layer);
      try {
        this.#utils.removeSheetUsingURIString(old.uri, old.type);
      } catch {
        // The window or its pres shell may already be gone.
      }
    }
    if (css) {
      try {
        const fragment = `sc-dark-${this.manager.innerWindowId}-${layer}`;
        const uri = `data:text/css;charset=utf-8,${encodeURIComponent(css.toWellFormed())}#${fragment}`;
        this.#utils ??= this.#win.windowUtils;
        this.#utils.loadSheetUsingURIString(uri, type);
        this.#sheets.set(layer, { css, uri, type });
      } catch {
        // Loading can race window teardown as well.
      }
    }
  }

  #curtain() {
    const css = lazy.BrandDarkCssEngine.buildPrepaintCurtainCss(this.#config);
    this.#setSheet("curtain", css, Ci.nsIDOMWindowUtils.USER_SHEET);
  }

  #activate() {
    const config = this.#config;
    if (!config || !["dynamic", "filter"].includes(config.mode)) {
      return;
    }
    if (!this.#ready) {
      this.#curtain();
      return;
    }
    if (this.#activated) {
      return;
    }
    this.#activated = true;
    if (config.autoSkipDark) {
      const curtain = this.#sheets.has("curtain");
      this.#setSheet("curtain", "");
      this.#skipDark = alreadyDark(this.#doc, this.#win);
      if (curtain && !this.#skipDark && config.mode === "dynamic") {
        this.#curtain();
      }
    }
    if (this.#skipDark) {
      return;
    }
    this.#render();
    if (config.mode === "dynamic") {
      this.#observe(this.#doc);
      this.#shadowPollDelay = SHADOW_POLL_MS;
      this.#nextShadowPoll = this.#win.performance.now() + SHADOW_POLL_MS;
      this.#timer = this.#win.setInterval(() => this.#pollSheets(), SHEET_POLL_MS);
      this.#onVisibilityChange = () => {
        if (!this.#doc?.hidden && this.#activated) {
          this.#pollSheets();
        }
      };
      this.#doc.addEventListener("visibilitychange", this.#onVisibilityChange);
    }
  }

  #observe(root) {
    if (this.#scopes.has(root)) {
      return;
    }
    const scope = {
      root,
      nodes: new Set([root]),
      sheets: [],
      ir: null,
      inline: new Map(),
      inlineInfo: { externalUses: [], externalDefs: [], signature: "" },
      lastInlineInfoSig: "",
      presentational: new Map(),
      styledInline: new WeakSet(),
      stylesDirty: true,
      inlineDirty: true,
      presentationalDirty: true,
      compileSig: "",
      exportedVarsSig: "",
      inheritedVarsSig: "",
      lastShadowExtSig: "",
      observer: new this.#win.MutationObserver(records => this.#mutated(scope, records)),
      onLoad: event => {
        if (event.target.matches?.(STYLE_NODE)) {
          this.#invalidateStyle(scope, event.target);
          this.#schedule(scope);
        }
      },
    };
    this.#scopes.set(root, scope);
    scope.observer.observe(root, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: [
        "style", "href", "rel", "media", "disabled", "type",
        "bgcolor", "color", "text", "link", "vlink", "alink", "bordercolor",
      ],
    });
    root.addEventListener("load", scope.onLoad, true);
    this.#schedule(scope);
  }

  #invalidateStyle(scope, element) {
    scope.stylesDirty = true;
    const sheet = element.sheet;
    if (sheet) {
      this.#cache.delete(sheet);
    }
  }

  #mutated(scope, records) {
    let domChanged = false;
    for (const record of records) {
      const { target, type, attributeName, addedNodes, removedNodes } = record;
      if (type === "attributes" && attributeName && PRESENTATIONAL_ATTRS.has(attributeName)) {
        scope.presentationalDirty = true;
        continue;
      }
      if (type === "attributes" && attributeName === "style") {
        const raw = target.getAttribute?.("style") ?? "";
        if (raw && COLOR_STYLE_HINT.test(raw)) {
          scope.styledInline.add(target);
          if (!scope.inline.has(raw)) {
            scope.inlineDirty = true;
          }
        } else if (scope.styledInline.has(target)) {
          scope.styledInline.delete(target);
          scope.inlineDirty = true;
        }
        continue;
      }
      domChanged = true;
      const element = target.nodeType === target.ELEMENT_NODE ? target : target.parentElement;
      if (element?.matches(STYLE_NODE) ||
          (attributeName === "rel" && element?.matches("link") &&
            scope.sheets.some(({ sheet }) => sheet.ownerNode === element))) {
        this.#invalidateStyle(scope, element);
      }
      for (const node of addedNodes) {
        if (node.nodeType === node.ELEMENT_NODE) {
          scope.nodes.add(node);
        }
      }
      if (!scope.stylesDirty || !scope.inlineDirty || !scope.presentationalDirty) {
        for (const nodes of [addedNodes, removedNodes]) {
          for (const node of nodes) {
            if (node.nodeType !== node.ELEMENT_NODE) {
              continue;
            }
            scope.stylesDirty ||= node.matches(STYLE_NODE) || Boolean(node.querySelector(STYLE_NODE));
            if (!scope.inlineDirty) {
              const raw = node.getAttribute?.("style");
              scope.inlineDirty = Boolean(
                (raw && COLOR_STYLE_HINT.test(raw)) ||
                node.querySelector("[style]"),
              );
            }
            if (!scope.presentationalDirty) {
              scope.presentationalDirty = Boolean(
                node.matches(PRESENTATIONAL_SELECTOR) ||
                node.querySelector(PRESENTATIONAL_SELECTOR),
              );
            }
          }
        }
      }
    }
    if (domChanged) {
      this.#shadowPollDelay = SHADOW_POLL_MS;
    }
    if (scope.nodes.size || scope.stylesDirty || scope.inlineDirty || scope.presentationalDirty) {
      this.#schedule(scope);
    }
  }

  #sourceSheets(scope) {
    const { root, injected } = scope;
    return [...root.styleSheets, ...root.adoptedStyleSheets].filter(sheet => sheet !== injected);
  }

  #pollSheets() {
    if (!this.#doc || this.#doc.hidden) {
      return;
    }
    const now = this.#win?.performance.now();
    const discoverShadows = now >= this.#nextShadowPoll;
    if (discoverShadows) {
      this.#nextShadowPoll = now + this.#shadowPollDelay;
      this.#shadowPollDelay = Math.min(SHADOW_POLL_MAX_MS, this.#shadowPollDelay * 2);
    }
    for (const scope of this.#scopes.values()) {
      if (scope.root !== this.#doc && !scope.root.host.isConnected) {
        this.#unobserve(scope);
        this.#schedule();
        continue;
      }
      const sources = this.#sourceSheets(scope);
      if (!scope.stylesDirty && (sources.length !== scope.sheets.length || sources.some((sheet, index) =>
        sheet !== scope.sheets[index].sheet || this.#changed(scope.sheets[index]),
      ))) {
        scope.stylesDirty = true;
        this.#schedule(scope);
      }
      if (scope.injected && !scope.root.adoptedStyleSheets.includes(scope.injected)) {
        scope.root.adoptedStyleSheets = [...scope.root.adoptedStyleSheets, scope.injected];
      }
      // Attaching a root to an existing host does not enqueue a DOM mutation.
      if (discoverShadows && !scope.scanning) {
        scope.nodes.add(scope.root);
        this.#schedule(scope);
      }
    }
  }

  #changed(entry) {
    if (entry.disabled !== entry.sheet.disabled || entry.media !== entry.sheet.media.mediaText) {
      return true;
    }
    for (const [sheet, count] of entry.dependencies) {
      if (cssRules(sheet)?.length !== count) {
        return true;
      }
    }
    for (const [rule, sheet] of entry.imports) {
      if (rule.styleSheet !== sheet) {
        return true;
      }
    }
    return false;
  }

  #schedule(scope) {
    if (scope) {
      this.#dirty.add(scope);
    }
    this.#frame ||= this.#win.requestAnimationFrame(() => this.#flush());
  }

  #flush() {
    this.#frame = 0;
    if (!this.#activated) {
      return;
    }
    const deadline = this.#win.performance.now() + FRAME_BUDGET_MS;
    let completed = false;
    do {
      if (!this.#work) {
        const scope = this.#dirty.values().next().value;
        if (!scope) {
          this.#render();
          return;
        }
        this.#dirty.delete(scope);
        this.#work = this.#refresh(scope);
      }
      if (this.#work.next().done) {
        this.#work = null;
        completed = true;
      }
    } while (this.#win.performance.now() < deadline);
    if (completed) {
      this.#render();
    }
    this.#schedule();
  }

  #collectShadowExternalUses() {
    const seen = new Set();
    const uses = [];
    for (const s of this.#scopes.values()) {
      if (s.root === this.#doc) {
        continue;
      }
      for (const u of [...(s.ir?.unresolvedUses ?? []), ...(s.inlineInfo?.externalUses ?? [])]) {
        if (!u?.name || !u?.role) continue;
        const key = `${u.rgbChannels ? "rgb:" : ""}${u.name}\0${u.role}`;
        if (!seen.has(key)) {
          seen.add(key);
          uses.push(u);
        }
      }
    }
    return { uses, sig: Array.from(seen).sort().join("\n") };
  }

  *#refresh(scope) {
    const { root } = scope;
    if (this.#scopes.get(root) !== scope) {
      return;
    }
    const nodes = scope.nodes;
    scope.nodes = new Set();
    scope.scanning = true;
    for (const node of nodes) {
      const walker = this.#doc.createTreeWalker(node, this.#win.NodeFilter.SHOW_ELEMENT);
      for (let el = node.nodeType === node.ELEMENT_NODE ? node : walker.nextNode();
        el;
        el = walker.nextNode()) {
        const shadow = el.openOrClosedShadowRoot;
        if (shadow && !shadow.isUAWidget() && el.isConnected && el.ownerDocument === this.#doc) {
          if (!this.#scopes.has(shadow)) {
            this.#shadowPollDelay = SHADOW_POLL_MS;
          }
          this.#observe(shadow);
        }
        yield;
      }
    }
    scope.scanning = false;

    if (scope.presentationalDirty) {
      scope.presentationalDirty = false;
      const nextPres = collectPresentationalAttrs(root);
      if (!presentationalEqual(nextPres, scope.presentational)) {
        scope.presentational = nextPres;
      }
    }

    if (scope.inlineDirty) {
      scope.inlineDirty = false;
      const inline = new Map();
      let hasNewStyles = false;
      for (const el of root.querySelectorAll("[style]")) {
        const raw = el.getAttribute("style");
        if (raw && COLOR_STYLE_HINT.test(raw)) {
          scope.styledInline.add(el);
          if (el.style && !inline.has(raw)) {
            const previous = scope.inline.get(raw);
            inline.set(raw, previous ?? declarations(el.style));
            hasNewStyles ||= !previous;
          }
        }
        yield;
      }
      if (hasNewStyles || inline.size !== scope.inline.size) {
        scope.inline = inline;
      }
      const info = lazy.BrandDarkCssEngine.collectInlineVarInfo(scope.inline);
      scope.inlineInfo = info;
      if (info.signature !== scope.lastInlineInfoSig) {
        scope.lastInlineInfoSig = info.signature;
        scope.stylesDirty = true;
      }
    }
    if (scope.stylesDirty) {
      scope.stylesDirty = false;
      const sheets = [];
      for (const sheet of this.#sourceSheets(scope)) {
        let entry = this.#cache.get(sheet);
        if (!entry || this.#changed(entry)) {
          const list = cssRules(sheet);
          const dependencies = new Map([[sheet, list?.length]]);
          const media = sheet.media.mediaText;
          const disabled = sheet.disabled;
          entry = { sheet, media, disabled, dependencies, imports: new Map(), rules: [] };
          if (list && !disabled) {
            let rules = yield* extractRules(list, entry, new Set([sheet]), this.#win.CSSRule);
            if (media) {
              rules = [group(`@media ${media}`, rules)];
            }
            entry.rules = rules;
          }
          // A mutation during a yielded walk can invalidate the result.
          if (!scope.stylesDirty) {
            this.#cache.set(sheet, entry);
          }
        }
        sheets.push(entry);
        yield;
      }
      const sheetsChanged = sheets.length !== scope.sheets.length ||
        sheets.some((entry, index) => entry !== scope.sheets[index]);
      const docScope = this.#scopes.get(this.#doc);
      let compileOptions = {};
      let compileSig = "";
      if (root === this.#doc) {
        const shadowExt = this.#collectShadowExternalUses();
        scope.lastShadowExtSig = shadowExt.sig;
        compileOptions = {
          externalUses: [...(scope.inlineInfo?.externalUses ?? []), ...shadowExt.uses],
          externalDefs: scope.inlineInfo?.externalDefs ?? [],
        };
        compileSig = `${scope.inlineInfo?.signature ?? ""}##${shadowExt.sig}`;
      } else {
        const docVars = docScope?.ir?.exportedVars ?? null;
        const docVarsSig = serializeVarMap(docVars);
        scope.inheritedVarsSig = docVarsSig;
        compileOptions = {
          externalUses: scope.inlineInfo?.externalUses ?? [],
          externalDefs: scope.inlineInfo?.externalDefs ?? [],
          inheritedVars: docVars,
        };
        compileSig = `${scope.inlineInfo?.signature ?? ""}##${docVarsSig}`;
      }
      if (sheetsChanged || compileSig !== scope.compileSig) {
        scope.sheets = sheets;
        scope.compileSig = compileSig;
        const combined = [];
        for (const entry of sheets) {
          for (const rule of entry.rules) {
            combined.push(rule);
          }
        }
        scope.ir = combined.length
          ? lazy.BrandDarkCssEngine.compileRulesetToIR(combined, compileOptions)
          : null;
        if (root === this.#doc) {
          const nextExportSig = serializeVarMap(scope.ir?.exportedVars);
          if (nextExportSig !== scope.exportedVarsSig) {
            scope.exportedVarsSig = nextExportSig;
            for (const shadow of this.#scopes.values()) {
              if (shadow.root !== this.#doc && shadow.inheritedVarsSig !== nextExportSig) {
                shadow.stylesDirty = true;
                this.#schedule(shadow);
              }
            }
          }
        } else if (docScope) {
          const shadowExt = this.#collectShadowExternalUses();
          if (shadowExt.sig !== docScope.lastShadowExtSig) {
            docScope.lastShadowExtSig = shadowExt.sig;
            docScope.stylesDirty = true;
            this.#schedule(docScope);
          }
        }
      }
    }
    scope.ready = true;
  }

  #inlineCss(scope) {
    if (!scope) {
      return "";
    }
    const docVars = scope.root !== this.#doc ? this.#scopes.get(this.#doc)?.ir?.exportedVars : null;
    const inheritedVars = mergeVarMaps(docVars, scope.ir?.exportedVars);
    const varsSig = serializeVarMap(inheritedVars);
    if (
      scope.renderedInline?.config === this.#config &&
      scope.renderedInline.source === scope.inline &&
      scope.renderedInline.varsSig === varsSig
    ) {
      return scope.renderedInline.css;
    }
    const rules = [monochromeSvgCss(this.#config)];
    for (const [raw, decls] of scope.inline) {
      const css = lazy.BrandDarkCssEngine.transformInlineStyleDeclarations(decls, this.#config, { inheritedVars });
      if (css) {
        const value = this.#win.CSS.escape(raw);
        rules.push(`[style*=":"][style="${value}"] { ${css} }`);
      }
    }
    const css = `@media not print { ${rules.join("\n")} }`;
    scope.renderedInline = { config: this.#config, source: scope.inline, varsSig, css };
    return css;
  }

  #rulesCss(scope) {
    if (!scope) {
      return "";
    }
    if (
      scope.renderedRules?.config === this.#config &&
      scope.renderedRules.source === scope.ir &&
      scope.renderedRules.presentational === scope.presentational
    ) {
      return scope.renderedRules.css;
    }
    const pres = lazy.BrandDarkCssEngine.buildPresentationalAttrsCss(
      scope.presentational,
      this.#config,
      raw => this.#win.CSS.escape(raw),
    );
    const rendered = scope.ir
      ? lazy.BrandDarkCssEngine.renderIRToCss(scope.ir, this.#config)
      : "";
    const css = pres && rendered ? `${pres}\n${rendered}` : (pres || rendered);
    scope.renderedRules = {
      config: this.#config,
      source: scope.ir,
      presentational: scope.presentational,
      css,
    };
    return css;
  }

  #render() {
    if (this.#skipDark) {
      return;
    }
    const engine = lazy.BrandDarkCssEngine;
    const config = this.#config;
    const options = { isSubframe: this.#isSubframe };
    const { USER_SHEET, AUTHOR_SHEET } = Ci.nsIDOMWindowUtils;
    let slots = 0;
    const overflow = Array.from(this.#scopes.values()).some(scope => {
      const ir = scope.ir;
      slots += ir?.slotCount ?? ir?.slots?.length ?? 0;
      return Boolean(ir?.overflow) || slots > SLOT_LIMIT;
    });
    if (config.mode === "filter" || overflow) {
      this.#setSheet("base", engine.buildFilterModeCss(config, options), USER_SHEET);
      this.#setSheet("curtain", "");
      this.#setSheet("rules", "");
      this.#setSheet("inline", "");
      for (const scope of this.#scopes.values()) {
        this.#removeShadowSheet(scope);
      }
      return;
    }

    const scope = this.#scopes.get(this.#doc);
    this.#setSheet("base", engine.buildBaseTokensCss(config, options), USER_SHEET);
    this.#setSheet("rules", this.#rulesCss(scope), AUTHOR_SHEET);
    this.#setSheet("inline", this.#inlineCss(scope), USER_SHEET);
    if (scope?.ready) {
      this.#setSheet("curtain", "");
    }
    for (const shadow of this.#scopes.values()) {
      if (shadow.root === this.#doc || !shadow.root.host.isConnected) {
        continue;
      }
      const css = [this.#rulesCss(shadow), this.#inlineCss(shadow)].join("\n");
      if (css === shadow.injectedCss) {
        continue;
      }
      if (!shadow.injected) {
        shadow.injected = new this.#win.CSSStyleSheet();
        shadow.root.adoptedStyleSheets = [...shadow.root.adoptedStyleSheets, shadow.injected];
      }
      shadow.injected.replaceSync(css);
      shadow.injectedCss = css;
    }
  }

  #removeShadowSheet(scope) {
    const injected = scope.injected;
    if (!injected) {
      return;
    }
    scope.injected = null;
    scope.injectedCss = null;
    try {
      scope.root.adoptedStyleSheets = scope.root.adoptedStyleSheets.filter(sheet => sheet !== injected);
    } catch {
      // A discarded shadow root can have a dead wrapper.
    }
  }

  #unobserve(scope) {
    try {
      scope.observer.disconnect();
    } catch {
      // The observer can belong to a discarded window.
    }
    try {
      scope.root.removeEventListener("load", scope.onLoad, true);
    } catch {
      // Keep cleaning up if the root wrapper is dead.
    }
    this.#removeShadowSheet(scope);
    this.#dirty.delete(scope);
    this.#scopes.delete(scope.root);
  }

  #reset() {
    this.#activated = false;
    if (this.#frame) {
      try {
        this.#win.cancelAnimationFrame(this.#frame);
      } catch {
        // Window teardown may have invalidated the wrapper.
      }
    }
    if (this.#timer) {
      try {
        this.#win.clearInterval(this.#timer);
      } catch {
        // Keep cleaning up if the window wrapper is dead.
      }
    }
    if (this.#onVisibilityChange) {
      try {
        this.#doc?.removeEventListener("visibilitychange", this.#onVisibilityChange);
      } catch {
        // Keep cleaning up if the document wrapper is dead.
      }
      this.#onVisibilityChange = null;
    }
    this.#frame = 0;
    this.#timer = 0;
    this.#work = null;
    for (const scope of this.#scopes.values()) {
      this.#unobserve(scope);
    }
    for (const layer of this.#sheets.keys()) {
      this.#setSheet(layer, "");
    }
    this.#cache = new WeakMap();
    this.#skipDark = false;
    this.#nextShadowPoll = 0;
    this.#shadowPollDelay = SHADOW_POLL_MS;
  }
}
