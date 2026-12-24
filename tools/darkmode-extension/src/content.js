(function (globalScope) {
  "use strict";

  const FRAME_BUDGET_MS = 4;
  const SHEET_POLL_MS = 500;
  const SHADOW_POLL_MS = 2000;
  const SHADOW_POLL_MAX_MS = 15000;
  const SLOT_LIMIT = 25000;
  const STYLE_NODE = "style, link[rel~='stylesheet' i]";
  const GROUP_RULE = /^@(?:media|supports|layer|container|scope|starting-style)(?=\s|\(|$)/i;
  const RESOURCE_VALUE = /\b(?:url|image|(?:-webkit-)?image-set|src)\(/i;
  const COLOR_STYLE_HINT = /--|\\|color|background|border|outline|fill|stroke|shadow|filter|column-rule|scrollbar|text-decoration|text-emphasis/i;
  const IMPORTANT_SUFFIX = /\s*!(?:\s|\/\*[\s\S]*?\*\/)*important(?:\s|\/\*[\s\S]*?\*\/)*$/i;
  const LAYER_ATTR = "data-stratacat-dark-layer";
  const VARIABLE_NAME = /^--(?:[\w\u0080-\uffff-]|\\(?:[\da-f]{1,6}(?:\r\n|[ \t\r\n\f])?|[^\r\n\f]))+$/i;
  const PRESENTATIONAL_ATTRS = new Set(["bgcolor", "color", "text", "link", "vlink", "alink", "bordercolor"]);
  const PRESENTATIONAL_SELECTOR = "[bgcolor], font[color], hr[color], body[text], body[link], body[vlink], body[alink], [bordercolor]";

  function collectPresentationalAttrs(root) {
    const map = new Map();
    if (!root?.querySelectorAll) {
      return map;
    }
    function add(kind, value) {
      if (typeof value !== "string" || !value.trim()) {
        return;
      }
      let set = map.get(kind);
      if (!set) {
        set = new Set();
        map.set(kind, set);
      }
      set.add(value);
    }
    const nodes = Array.from(root.querySelectorAll(PRESENTATIONAL_SELECTOR));
    for (const el of nodes) {
      const tag = (el.tagName || "").toUpperCase();
      const bg = el.getAttribute?.("bgcolor");
      if (bg != null) {
        add("bgcolor", bg);
      }
      const border = el.getAttribute?.("bordercolor");
      if (border != null) {
        add("bordercolor", border);
      }
      if (tag === "FONT") {
        const color = el.getAttribute?.("color");
        if (color != null) {
          add("font-color", color);
        }
      } else if (tag === "HR") {
        const color = el.getAttribute?.("color");
        if (color != null) {
          add("hr-color", color);
        }
      } else if (tag === "BODY") {
        for (const attr of ["text", "link", "vlink", "alink"]) {
          const val = el.getAttribute?.(attr);
          if (val != null) {
            add("body-" + attr, val);
          }
        }
      }
    }
    return map;
  }

  function presentationalEqual(a, b) {
    if (a === b) {
      return true;
    }
    if (!a || !b || a.size !== b.size) {
      return false;
    }
    for (const [kind, values] of a) {
      const other = b.get(kind);
      if (!other || other.size !== values.size) {
        return false;
      }
      for (const v of values) {
        if (!other.has(v)) {
          return false;
        }
      }
    }
    return true;
  }

  function serializeVarMap(map) {
    if (!(map instanceof Map) || map.size === 0) {
      return "";
    }
    return Array.from(map.entries())
      .map(([k, v]) => k + "=" + v)
      .sort()
      .join("\n");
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

  function isOwnLayerNode(node) {
    return Boolean(
      node &&
      (node.getAttribute?.(LAYER_ATTR) != null ||
        node.hasAttribute?.(LAYER_ATTR) ||
        node.parentElement?.getAttribute?.(LAYER_ATTR) != null ||
        node.parentElement?.hasAttribute?.(LAYER_ATTR)),
    );
  }

  function supportsDocument(doc) {
    if (!doc?.documentElement) {
      return false;
    }
    const contentType = doc.contentType ?? "text/html";
    if (!/^(?:text\/html|(?:text|application)\/xml|[\w.+-]+\/[\w.+-]+\+xml)$/i.test(contentType)) {
      return false;
    }
    const uri = doc.documentURI || doc.location?.href || "";
    return /^(?:https?|file):/i.test(uri);
  }

  function detectSubframe(win) {
    try {
      return Boolean(win && win.top && win.self !== win.top);
    } catch {
      return true;
    }
  }

  function readCssRules(sheet) {
    try {
      return { rules: sheet.cssRules ?? null, securityError: false };
    } catch (error) {
      if (error?.name === "SecurityError") {
        return { rules: null, securityError: true };
      }
      if (error?.name === "InvalidAccessError") {
        return { rules: null, securityError: false };
      }
      throw error;
    }
  }

  function boundary(text, start, delimiters) {
    const closing = [];
    let quote = "";
    for (let i = start; i < text.length; i++) {
      const char = text[i];
      if (char === "\\") {
        i++;
      } else if (quote) {
        if (char === quote) {
          quote = "";
        }
      } else if (char === "'" || char === '"') {
        quote = char;
      } else if (char === "/" && text[i + 1] === "*") {
        const end = text.indexOf("*/", i + 2);
        if (end === -1) {
          return text.length;
        }
        i = end + 1;
      } else if (!closing.length && delimiters.includes(char)) {
        return i;
      } else if (char === "(" || char === "[" || char === "{") {
        closing.push(char === "(" ? ")" : char === "[" ? "]" : "}");
      } else if (char === closing[closing.length - 1]) {
        closing.pop();
      }
    }
    return text.length;
  }

  function parseDeclarationText(cssText) {
    const result = [];
    if (typeof cssText !== "string" || !cssText) {
      return result;
    }
    let start = 0;
    while (start < cssText.length) {
      const end = boundary(cssText, start, ";");
      const raw = cssText.slice(start, end).trim();
      start = end + 1;
      if (!raw) {
        continue;
      }
      const colon = boundary(raw, 0, ":");
      if (colon <= 0 || colon >= raw.length) {
        continue;
      }
      const property = raw.slice(0, colon).trim();
      let value = raw.slice(colon + 1).trim();
      let important = false;
      if (IMPORTANT_SUFFIX.test(value)) {
        important = true;
        value = value.replace(IMPORTANT_SUFFIX, "").trim();
      }
      if (property && value) {
        result.push({ property, value, important });
      }
    }
    return result;
  }

  function extractBgColorFallback(value, parseCssColor) {
    if (typeof parseCssColor !== "function") {
      return null;
    }
    let stripped = "";
    let i = 0;
    while (i < value.length) {
      const ch = value[i];
      if (ch === "'" || ch === '"') {
        let j = i + 1;
        while (j < value.length) {
          if (value[j] === "\\") {
            j += 2;
          } else if (value[j] === ch) {
            j++;
            break;
          } else {
            j++;
          }
        }
        stripped += " ";
        i = j;
        continue;
      }
      if (ch === "/" && value[i + 1] === "*") {
        const end = value.indexOf("*/", i + 2);
        i = end === -1 ? value.length : end + 2;
        stripped += " ";
        continue;
      }
      const prevIsIdent = i > 0 && /[a-z0-9_-]/i.test(value[i - 1]);
      if (!prevIsIdent) {
        const rest = value.slice(i);
        const fnMatch = /^(?:url|image|(?:-webkit-)?image-set|src|(?:(?:-webkit-)?(?:repeating-)?(?:linear|radial)|(?:repeating-)?conic)-gradient)\(/i.exec(rest);
        if (fnMatch) {
          let j = i + fnMatch[0].length;
          let depth = 1;
          let q = "";
          while (j < value.length && depth > 0) {
            const c = value[j];
            if (q) {
              if (c === "\\") {
                j += 2;
              } else {
                if (c === q) {
                  q = "";
                }
                j++;
              }
            } else if (c === "'" || c === '"') {
              q = c;
              j++;
            } else if (c === "(") {
              depth++;
              j++;
            } else if (c === ")") {
              depth--;
              j++;
            } else {
              j++;
            }
          }
          stripped += " ";
          i = j;
          continue;
        }
      }
      stripped += ch;
      i++;
    }
    const fnColor = /(?<![a-z0-9_-])(?:rgba?|hsla?|oklch|oklab)\([^)]*\)/i.exec(stripped);
    if (fnColor && parseCssColor(fnColor[0])) {
      return fnColor[0];
    }
    for (const token of stripped.split(/[\s,/]+/)) {
      if (token && token.toLowerCase() !== "transparent" && parseCssColor(token)) {
        return token;
      }
    }
    return null;
  }

  function stripResourceDeclarationsFromCss(cssText, parseCssColor) {
    if (typeof cssText !== "string" || !cssText) {
      return "";
    }
    const blocks = [];
    const stack = [blocks];
    let start = 0;
    while (start < cssText.length) {
      let end = boundary(cssText, start, "{;}");
      let part = cssText.slice(start, end).trim();
      const stripped = part.replace(/\/\*[\s\S]*?\*\//g, " ").trim();
      if (cssText[end] === "{" && stripped.startsWith("--")) {
        const colon = boundary(stripped, 0, ":");
        if (colon < stripped.length && VARIABLE_NAME.test(stripped.slice(0, colon).trim())) {
          end = boundary(cssText, end, ";}");
          part = cssText.slice(start, end).trim();
        }
      }
      if (cssText[end] === "{") {
        if (stripped && (!stripped.startsWith("@") || GROUP_RULE.test(stripped))) {
          const children = [];
          stack[stack.length - 1].push({ header: part, children });
          stack.push(children);
        } else {
          end = boundary(cssText, end + 1, "}");
        }
      } else {
        if (stack.length > 1 && part) {
          const colon = boundary(part, 0, ":");
          if (colon > 0 && colon < part.length) {
            const property = part.slice(0, colon).trim();
            let value = part.slice(colon + 1).trim();
            const important = IMPORTANT_SUFFIX.test(value);
            if (important) {
              value = value.replace(IMPORTANT_SUFFIX, "").trim();
            }
            if (property && value) {
              if (!RESOURCE_VALUE.test(value)) {
                stack[stack.length - 1].push(
                  property + ": " + value + (important ? " !important;" : ";"),
                );
              } else if (property.toLowerCase() === "background") {
                const bgColor = extractBgColorFallback(value, parseCssColor);
                if (bgColor) {
                  stack[stack.length - 1].push(
                    "background-color: " + bgColor + (important ? " !important;" : ";"),
                  );
                }
              }
            }
          }
        }
        if (cssText[end] === "}" && stack.length > 1) {
          stack.pop();
        }
      }
      start = end + 1;
    }

    function serialize(items) {
      const lines = [];
      for (const item of items) {
        if (typeof item === "string") {
          lines.push(item);
        } else {
          const body = serialize(item.children);
          if (body) {
            lines.push(item.header + " {\n" + body + "}");
          }
        }
      }
      return lines.length ? lines.join("\n") + "\n" : "";
    }

    return serialize(blocks);
  }

  function declarations(style, rawStyleText) {
    let parsed;
    if (style?.cssText) {
      parsed = parseDeclarationText(style.cssText);
    } else if (style && typeof style.getPropertyValue === "function" && typeof style.length === "number") {
      parsed = [];
      for (let i = 0; i < style.length; i++) {
        const property = style.item ? style.item(i) : style[i];
        if (property) {
          parsed.push({
            property,
            value: style.getPropertyValue(property),
            important: style.getPropertyPriority?.(property) === "important",
          });
        }
      }
    } else {
      parsed = parseDeclarationText(rawStyleText || "");
    }
    const out = [];
    for (const decl of parsed) {
      if (!RESOURCE_VALUE.test(decl.value)) {
        out.push(decl);
      } else if (decl.property.toLowerCase() === "background") {
        const bgColor = style?.getPropertyValue?.("background-color");
        if (bgColor && !RESOURCE_VALUE.test(bgColor)) {
          out.push({
            property: "background-color",
            value: bgColor,
            important: style?.getPropertyPriority?.("background-color") === "important" || decl.important,
          });
        }
      }
    }
    return out;
  }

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

  function* extractRules(ruleList, entry, sheetPath, ruleTypes, importCtx) {
    const rules = [];
    for (const rule of Array.from(ruleList)) {
      yield;
      if (rule.type === ruleTypes.IMPORT_RULE) {
        const imported = rule.styleSheet;
        entry.imports.set(rule, imported);
        if (!imported || sheetPath.has(imported)) {
          continue;
        }
        const importedRes = readCssRules(imported);
        entry.dependencies.set(imported, importedRes.rules?.length);
        if (!importedRes.rules) {
          if (importedRes.securityError && typeof imported.href === "string" && importCtx) {
            const { scope, rootSheet, crossOriginCache, requestCrossOriginSheet } = importCtx;
            const cached = crossOriginCache.get(imported.href);
            if (cached?.status === "ready" && cached.css) {
              let wrapped = cached.css;
              if (rule.media?.mediaText) {
                wrapped = "@media " + rule.media.mediaText + " {\n" + wrapped + "\n}";
              }
              if (rule.supportsText) {
                const condition = rule.supportsText;
                wrapped = "@supports " + (condition.startsWith("(") ? condition : "(" + condition + ")") + " {\n" + wrapped + "\n}";
              }
              if (rule.layerName != null) {
                const name = rule.layerName;
                wrapped = (name ? "@layer " + name : "@layer") + " {\n" + wrapped + "\n}";
              }
              rules.push(wrapped);
              yield;
            } else if (!cached) {
              requestCrossOriginSheet(imported.href, scope, rootSheet);
            }
          }
          continue;
        }
        sheetPath.add(imported);
        let children = yield* extractRules(importedRes.rules, entry, sheetPath, ruleTypes, importCtx);
        sheetPath.delete(imported);
        if (rule.media?.mediaText) {
          children = [group("@media " + rule.media.mediaText, children)];
        }
        if (rule.supportsText) {
          const condition = rule.supportsText;
          children = [group("@supports " + (condition.startsWith("(") ? condition : "(" + condition + ")"), children)];
        }
        if (rule.layerName != null) {
          const name = rule.layerName;
          children = [group(name ? "@layer " + name : "@layer", children)];
        }
        for (const child of children) {
          rules.push(child);
          yield;
        }
      } else if (rule.type === ruleTypes.STYLE_RULE || rule.constructor?.name === "CSSNestedDeclarations") {
        const selector = rule.selectorText ?? "&";
        rules.push({
          type: "style",
          selector,
          selectorText: selector,
          declarations: declarations(rule.style, ""),
          rules: rule.cssRules ? yield* extractRules(rule.cssRules, entry, sheetPath, ruleTypes, importCtx) : [],
        });
      } else if (rule.cssRules) {
        const text = rule.cssText || "";
        if (GROUP_RULE.test(text)) {
          rules.push(group(groupPrelude(text), yield* extractRules(rule.cssRules, entry, sheetPath, ruleTypes, importCtx)));
        }
      }
    }
    return rules;
  }

  function luminance(color) {
    if (typeof color !== "string") {
      return null;
    }
    const match = /^rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)$/.exec(color);
    if (!match || (match[4] != null && Number(match[4]) < 0.9)) {
      return null;
    }
    const channels = match.slice(1, 4).map(value => {
      const channel = Number(value) / 255;
      return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
  }

  function alreadyDark(doc, win) {
    const meta = doc.querySelector?.('meta[name="color-scheme" i]')?.getAttribute?.("content");
    const scheme = typeof meta === "string"
      ? meta.toLowerCase().split(/\s+/).find(token => token === "light" || token === "dark")
      : undefined;
    if (scheme === "dark") {
      return true;
    }
    if (!win?.getComputedStyle || !doc.documentElement) {
      return false;
    }
    const root = win.getComputedStyle(doc.documentElement);
    const body = doc.body && win.getComputedStyle(doc.body);
    const bg = (body && luminance(body.backgroundColor)) ?? luminance(root?.backgroundColor);
    const fg = luminance((body ?? root)?.color);
    return bg != null && fg != null && bg <= 0.2 && (fg + 0.05) / (bg + 0.05) >= 4.5;
  }

  function monochromeSvgCss(config) {
    const foreground = config.fgHex || "#e8edf5";
    const dark = ["black", "#000", "#000000", "#111", "#111111", "#222", "#222222", "#333", "#333333"];
    const swatches = (property, colors) => colors.map(color => "[" + property + '="' + color + '" i]').join(", ");
    const colorful = ["fill", "stroke"].map(property =>
      "[" + property + "]:not(" + swatches(property, [...dark, "none", "transparent"]) + ")",
    ).join(", ");
    const icon = "svg:not(" + colorful + "):not(:has(" + colorful + ", image, use, foreignObject, [style]))";
    return ["fill", "stroke"].map(property => {
      const paint = ":is(" + swatches(property, dark) + ")";
      return icon + paint + ", " + icon + " " + paint + " { " + property + ": " + foreground + " !important; }";
    }).join("\n");
  }

  function irSlotCount(ir) {
    if (!ir) {
      return 0;
    }
    if (typeof ir.slotCount === "number") {
      return ir.slotCount;
    }
    if (Array.isArray(ir.slots)) {
      return ir.slots.length;
    }
    if (Array.isArray(ir.template)) {
      return Math.floor(ir.template.length / 2);
    }
    return 0;
  }

  function escapeAttrValue(raw, win) {
    if (typeof win?.CSS?.escape === "function") {
      return win.CSS.escape(raw);
    }
    return String(raw).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/[\n\r\f]/g, " ");
  }

  function createStyleElement(doc, layer) {
    const el = typeof doc.createElementNS === "function"
      ? doc.createElementNS("http://www.w3.org/1999/xhtml", "style")
      : doc.createElement("style");
    el.setAttribute(LAYER_ATTR, layer);
    return el;
  }

  function walkElements(rootNode, doc, win, visit) {
    const showElement = win?.NodeFilter?.SHOW_ELEMENT ?? 1;
    if (typeof doc.createTreeWalker === "function") {
      const walker = doc.createTreeWalker(rootNode, showElement);
      const start = rootNode.nodeType === (rootNode.ELEMENT_NODE ?? 1) ? rootNode : walker.nextNode();
      for (let el = start; el; el = walker.nextNode()) {
        visit(el);
      }
      return;
    }
    const queue = [rootNode];
    while (queue.length > 0) {
      const node = queue.shift();
      if (!node) {
        continue;
      }
      if (node.nodeType === (node.ELEMENT_NODE ?? 1)) {
        visit(node);
      }
      if (node.children) {
        for (const child of Array.from(node.children)) {
          queue.push(child);
        }
      } else if (node.documentElement) {
        queue.push(node.documentElement);
      }
    }
  }

  function createContentController({ win, doc, core, runtime } = {}) {
    if (!win || !doc || !core) {
      throw new Error("win, doc, and core are required to initialize content controller.");
    }

    const isSubframe = detectSubframe(win);
    const ruleTypes = {
      IMPORT_RULE: win.CSSRule?.IMPORT_RULE ?? 3,
      STYLE_RULE: win.CSSRule?.STYLE_RULE ?? 1,
    };
    const nowFn = typeof win.performance?.now === "function"
      ? () => win.performance.now()
      : () => Date.now();
    const requestRaf = typeof win.requestAnimationFrame === "function"
      ? cb => win.requestAnimationFrame(cb)
      : cb => (win.setTimeout ?? globalScope.setTimeout)(cb, 0);
    const cancelRaf = typeof win.cancelAnimationFrame === "function"
      ? id => win.cancelAnimationFrame(id)
      : id => (win.clearTimeout ?? globalScope.clearTimeout)(id);
    const setInt = typeof win.setInterval === "function"
      ? (cb, ms) => win.setInterval(cb, ms)
      : (cb, ms) => globalScope.setInterval(cb, ms);
    const clearInt = typeof win.clearInterval === "function"
      ? id => win.clearInterval(id)
      : id => globalScope.clearInterval(id);

    const layers = new Map();
    const scopes = new Map();
    const dirty = new Set();
    const crossOriginCache = new Map();
    let sheetCache = new WeakMap();

    let work = null;
    let frameId = 0;
    let timerId = 0;
    let currentConfig = null;
    let revision = -1;
    let stateEpoch = 0;
    let ready = false;
    let activated = false;
    let skipDark = false;
    let overflowFallback = false;
    let lastReportedStatus = "";
    let nextShadowPoll = 0;
    let shadowPollDelay = SHADOW_POLL_MS;
    let started = false;
    let pendingDomReady = false;

    function sendRuntime(message) {
      if (!runtime?.sendMessage) {
        return Promise.resolve(null);
      }
      try {
        return Promise.resolve(runtime.sendMessage(message)).catch(() => null);
      } catch {
        return Promise.resolve(null);
      }
    }

    function ensureLayerState(layer) {
      let entry = layers.get(layer);
      if (!entry) {
        entry = {
          css: "",
          origin: "user",
          seq: 0,
          viaBackground: false,
          backgroundPending: false,
          lastBackgroundCss: "",
          lastBackgroundOrigin: "user",
          styleEl: null,
        };
        layers.set(layer, entry);
      }
      return entry;
    }

    function removeFallbackStyle(entry) {
      if (entry?.styleEl) {
        try {
          entry.styleEl.remove();
        } catch {
          // Element may already be detached.
        }
        entry.styleEl = null;
      }
    }

    function setFallbackStyle(layer, entry, css) {
      if (!css) {
        removeFallbackStyle(entry);
        return;
      }
      const rootEl = doc.documentElement;
      if (!rootEl) {
        return;
      }
      if (!entry.styleEl) {
        const existing = doc.querySelector?.("style[" + LAYER_ATTR + '="' + layer + '"]') ?? null;
        entry.styleEl = existing || createStyleElement(doc, layer);
      }
      if (entry.styleEl.textContent !== css) {
        entry.styleEl.textContent = css;
      }
      if (!entry.styleEl.parentNode) {
        rootEl.appendChild(entry.styleEl);
      }
    }

    function setSheet(layer, css, origin = "user", { syncFallback = false } = {}) {
      const entry = ensureLayerState(layer);
      if (entry.css === css && entry.origin === origin) {
        return Promise.resolve();
      }
      const oldCss = entry.css;
      const oldOrigin = entry.origin;
      const seq = ++entry.seq;
      entry.css = css;
      entry.origin = origin;

      if (!css) {
        removeFallbackStyle(entry);
        if (entry.viaBackground || entry.backgroundPending || entry.lastBackgroundCss) {
          const prevCss = entry.lastBackgroundCss || oldCss;
          const prevOrigin = entry.lastBackgroundOrigin || oldOrigin;
          entry.viaBackground = false;
          entry.backgroundPending = false;
          entry.lastBackgroundCss = "";
          entry.lastBackgroundOrigin = "user";
          return sendRuntime({
            type: "APPLY_CSS_LAYER",
            layer,
            css: "",
            origin,
            revision: revision < 0 ? 0 : revision,
            prevCss,
            prevOrigin,
          }).then(res => {
            if (
              res && res.ok && res.applied === true &&
              (entry.seq === seq || entry.lastBackgroundCss === prevCss)
            ) {
              entry.lastBackgroundCss = "";
              entry.lastBackgroundOrigin = "user";
            }
          });
        }
        return Promise.resolve();
      }

      if (syncFallback) {
        setFallbackStyle(layer, entry, css);
      }

      if (!runtime?.sendMessage) {
        entry.viaBackground = false;
        setFallbackStyle(layer, entry, css);
        return Promise.resolve();
      }

      const prevCss = entry.lastBackgroundCss;
      const prevOrigin = entry.lastBackgroundOrigin;
      entry.backgroundPending = true;

      return sendRuntime({
        type: "APPLY_CSS_LAYER",
        layer,
        css,
        origin,
        revision: revision < 0 ? 0 : revision,
        prevCss,
        prevOrigin,
      }).then(res => {
        if (entry.seq === seq) {
          entry.backgroundPending = false;
          if (res && res.ok && res.applied === true) {
            entry.viaBackground = true;
            entry.lastBackgroundCss = css;
            entry.lastBackgroundOrigin = origin;
            removeFallbackStyle(entry);
          } else {
            entry.viaBackground = false;
            setFallbackStyle(layer, entry, css);
          }
        } else if (res && res.ok && res.applied === true) {
          entry.lastBackgroundCss = css;
          entry.lastBackgroundOrigin = origin;
        }
      });
    }

    function reportStatus() {
      const key = Number(skipDark) + ":" + Number(overflowFallback);
      if (key === lastReportedStatus) {
        return;
      }
      lastReportedStatus = key;
      sendRuntime({
        type: "CONTENT_STATUS",
        autoSkipped: skipDark,
        overflowFallback,
      });
    }

    function showCurtain() {
      if (!currentConfig) {
        return;
      }
      const css = core.buildPrepaintCurtainCss(currentConfig);
      setSheet("curtain", css, "user", { syncFallback: true });
    }

    function sourceSheets(scope) {
      const { root, injected, injectedStyle } = scope;
      const ownSheet = injectedStyle?.sheet ?? null;
      const list = root.styleSheets ? Array.from(root.styleSheets) : [];
      const adopted = root.adoptedStyleSheets ? Array.from(root.adoptedStyleSheets) : [];
      return [...list, ...adopted].filter(sheet =>
        sheet &&
        sheet !== injected &&
        sheet !== ownSheet &&
        !isOwnLayerNode(sheet.ownerNode),
      );
    }

    function invalidateStyle(scope, element) {
      scope.stylesDirty = true;
      const sheet = element?.sheet;
      if (sheet) {
        sheetCache.delete(sheet);
      }
    }

    function mutated(scope, records) {
      let domChanged = false;
      for (const record of records) {
        const { target, type, attributeName, addedNodes = [], removedNodes = [] } = record;
        const element = target?.nodeType === (target?.ELEMENT_NODE ?? 1) ? target : target?.parentElement;
        if (isOwnLayerNode(target) || isOwnLayerNode(element)) {
          continue;
        }
        if (type === "attributes" && attributeName && PRESENTATIONAL_ATTRS.has(attributeName)) {
          scope.presentationalDirty = true;
          continue;
        }
        if (type === "attributes" && attributeName === "style") {
          const raw = target?.getAttribute?.("style") ?? "";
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
        const added = Array.from(addedNodes);
        const removed = Array.from(removedNodes);
        const relevantAdded = added.filter(node => !isOwnLayerNode(node));
        const relevantRemoved = removed.filter(node => !isOwnLayerNode(node));
        if (
          type !== "attributes" &&
          type !== "characterData" &&
          (added.length > 0 || removed.length > 0) &&
          relevantAdded.length === 0 &&
          relevantRemoved.length === 0
        ) {
          continue;
        }
        domChanged = true;
        if (
          element?.matches?.(STYLE_NODE) ||
          (attributeName === "rel" && element?.matches?.("link") &&
            scope.sheets.some(({ sheet }) => sheet.ownerNode === element))
        ) {
          invalidateStyle(scope, element);
        }
        for (const node of relevantAdded) {
          if (node?.nodeType === (node?.ELEMENT_NODE ?? 1)) {
            scope.nodes.add(node);
          }
        }
        if (!scope.stylesDirty || !scope.inlineDirty || !scope.presentationalDirty) {
          for (const nodes of [relevantAdded, relevantRemoved]) {
            for (const node of nodes) {
              if (node?.nodeType !== (node?.ELEMENT_NODE ?? 1)) {
                continue;
              }
              scope.stylesDirty = scope.stylesDirty ||
                Boolean(node.matches?.(STYLE_NODE)) ||
                Boolean(node.querySelector?.(STYLE_NODE));
              if (!scope.inlineDirty) {
                const raw = node.getAttribute?.("style");
                scope.inlineDirty = Boolean(
                  (raw && COLOR_STYLE_HINT.test(raw)) ||
                  node.querySelector?.("[style]"),
                );
              }
              if (!scope.presentationalDirty) {
                scope.presentationalDirty = Boolean(
                  node.matches?.(PRESENTATIONAL_SELECTOR) ||
                  node.querySelector?.(PRESENTATIONAL_SELECTOR),
                );
              }
            }
          }
        }
      }
      if (domChanged) {
        shadowPollDelay = SHADOW_POLL_MS;
      }
      if (scope.nodes.size || scope.stylesDirty || scope.inlineDirty || scope.presentationalDirty) {
        schedule(scope);
      }
    }

    function observe(root) {
      if (scopes.has(root)) {
        return;
      }
      const observer = typeof win.MutationObserver === "function"
        ? new win.MutationObserver(records => mutated(scope, records))
        : null;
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
        ready: false,
        scanning: false,
        renderedRules: null,
        renderedInline: null,
        injected: null,
        injectedStyle: null,
        injectedCss: null,
        observer,
        onLoad: event => {
          if (isOwnLayerNode(event.target)) {
            return;
          }
          if (event.target?.matches?.(STYLE_NODE)) {
            invalidateStyle(scope, event.target);
            schedule(scope);
          }
        },
      };
      scopes.set(root, scope);
      observer?.observe?.(root, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
        attributeFilter: [
          "style", "href", "rel", "media", "disabled", "type",
          "bgcolor", "color", "text", "link", "vlink", "alink", "bordercolor",
        ],
      });
      root.addEventListener?.("load", scope.onLoad, true);
      schedule(scope);
    }

    function changed(entry) {
      if (entry.disabled !== Boolean(entry.sheet.disabled) ||
          entry.media !== (entry.sheet.media?.mediaText ?? "")) {
        return true;
      }
      for (const [sheet, count] of entry.dependencies) {
        if (readCssRules(sheet).rules?.length !== count) {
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

    function requestCrossOriginSheet(href, scope, sheet) {
      if (!href || !/^https?:\/\//i.test(href) || crossOriginCache.has(href)) {
        return;
      }
      const epoch = stateEpoch;
      crossOriginCache.set(href, { status: "pending", css: "" });
      sendRuntime({ type: "FETCH_STYLESHEET", url: href }).then(res => {
        if (epoch !== stateEpoch || !activated) {
          return;
        }
        if (res?.ok && typeof res.css === "string") {
          const sanitized = stripResourceDeclarationsFromCss(res.css, core.parseCssColor);
          crossOriginCache.set(href, { status: "ready", css: sanitized });
          sheetCache.delete(sheet);
          scope.stylesDirty = true;
          schedule(scope);
        } else {
          crossOriginCache.set(href, { status: "error", css: "" });
        }
      });
    }

    function schedule(scope) {
      if (scope) {
        dirty.add(scope);
      }
      if (!frameId) {
        frameId = requestRaf(() => flush());
      }
    }

    function collectShadowExternalUses() {
      const seen = new Set();
      const uses = [];
      for (const s of scopes.values()) {
        if (s.root === doc) {
          continue;
        }
        const sources = [
          ...(s.ir?.unresolvedUses ?? []),
          ...(s.inlineInfo?.externalUses ?? []),
        ];
        for (const u of sources) {
          if (!u || !u.name || !u.role) {
            continue;
          }
          const key = (u.rgbChannels ? "rgb:" : "") + u.name + "\0" + u.role;
          if (!seen.has(key)) {
            seen.add(key);
            uses.push(u);
          }
        }
      }
      return { uses, sig: Array.from(seen).sort().join("\n") };
    }

    function* refresh(scope) {
      const { root } = scope;
      if (scopes.get(root) !== scope) {
        return;
      }
      const nodes = scope.nodes;
      scope.nodes = new Set();
      scope.scanning = true;
      for (const node of nodes) {
        const discovered = [];
        walkElements(node, doc, win, el => {
          const shadow = el.shadowRoot;
          if (shadow && el.isConnected !== false && (!el.ownerDocument || el.ownerDocument === doc)) {
            discovered.push(shadow);
          }
        });
        for (const shadow of discovered) {
          if (!scopes.has(shadow)) {
            shadowPollDelay = SHADOW_POLL_MS;
          }
          observe(shadow);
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
        const styledElements = root.querySelectorAll ? Array.from(root.querySelectorAll("[style]")) : [];
        for (const el of styledElements) {
          const raw = el.getAttribute?.("style");
          if (raw && COLOR_STYLE_HINT.test(raw)) {
            scope.styledInline.add(el);
            if (!inline.has(raw)) {
              const previous = scope.inline.get(raw);
              inline.set(raw, previous ?? declarations(el.style, raw));
              hasNewStyles = hasNewStyles || !previous;
            }
          }
          yield;
        }
        if (hasNewStyles || inline.size !== scope.inline.size) {
          scope.inline = inline;
        }
        const info = typeof core.collectInlineVarInfo === "function"
          ? core.collectInlineVarInfo(scope.inline)
          : { externalUses: [], externalDefs: [], signature: "" };
        scope.inlineInfo = info;
        if (info.signature !== scope.lastInlineInfoSig) {
          scope.lastInlineInfoSig = info.signature;
          scope.stylesDirty = true;
        }
      }

      if (scope.stylesDirty) {
        scope.stylesDirty = false;
        const sheets = [];
        for (const sheet of sourceSheets(scope)) {
          let entry = sheetCache.get(sheet);
          if (!entry || changed(entry)) {
            const media = sheet.media?.mediaText ?? "";
            const disabled = Boolean(sheet.disabled);
            const result = disabled ? { rules: null, securityError: false } : readCssRules(sheet);
            const dependencies = new Map([[sheet, result.rules?.length]]);
            entry = {
              sheet,
              media,
              disabled,
              dependencies,
              imports: new Map(),
              rules: [],
            };
            if (!disabled) {
              if (result.rules) {
                let rules = yield* extractRules(result.rules, entry, new Set([sheet]), ruleTypes, {
                  scope,
                  rootSheet: sheet,
                  crossOriginCache,
                  requestCrossOriginSheet,
                });
                if (media) {
                  rules = [group("@media " + media, rules)];
                }
                entry.rules = rules;
              } else if (result.securityError && typeof sheet.href === "string") {
                const cached = crossOriginCache.get(sheet.href);
                if (cached?.status === "ready" && cached.css) {
                  const wrapped = media ? "@media " + media + " {\n" + cached.css + "\n}" : cached.css;
                  entry.rules = [wrapped];
                } else if (!cached) {
                  requestCrossOriginSheet(sheet.href, scope, sheet);
                }
              }
            }
            if (!scope.stylesDirty) {
              sheetCache.set(sheet, entry);
            }
          }
          sheets.push(entry);
          yield;
        }
        const sheetsChanged = sheets.length !== scope.sheets.length ||
          sheets.some((entry, index) => entry !== scope.sheets[index]);
        const docScope = scopes.get(doc);
        let compileOptions = {};
        let compileSig = "";
        if (root === doc) {
          const shadowExt = collectShadowExternalUses();
          scope.lastShadowExtSig = shadowExt.sig;
          compileOptions = {
            externalUses: [...(scope.inlineInfo?.externalUses ?? []), ...shadowExt.uses],
            externalDefs: scope.inlineInfo?.externalDefs ?? [],
          };
          compileSig = (scope.inlineInfo?.signature ?? "") + "##" + shadowExt.sig;
        } else {
          const docVars = docScope?.ir?.exportedVars ?? null;
          const docVarsSig = serializeVarMap(docVars);
          scope.inheritedVarsSig = docVarsSig;
          compileOptions = {
            externalUses: scope.inlineInfo?.externalUses ?? [],
            externalDefs: scope.inlineInfo?.externalDefs ?? [],
            inheritedVars: docVars,
          };
          compileSig = (scope.inlineInfo?.signature ?? "") + "##" + docVarsSig;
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
          scope.ir = combined.length ? core.compileRulesetToIR(combined, compileOptions) : null;
          if (root === doc) {
            const nextExportSig = serializeVarMap(scope.ir?.exportedVars);
            if (nextExportSig !== scope.exportedVarsSig) {
              scope.exportedVarsSig = nextExportSig;
              for (const shadow of scopes.values()) {
                if (shadow.root !== doc && shadow.inheritedVarsSig !== nextExportSig) {
                  shadow.stylesDirty = true;
                  schedule(shadow);
                }
              }
            }
          } else if (docScope) {
            const shadowExt = collectShadowExternalUses();
            if (shadowExt.sig !== docScope.lastShadowExtSig) {
              docScope.lastShadowExtSig = shadowExt.sig;
              docScope.stylesDirty = true;
              schedule(docScope);
            }
          }
        }
      }
      scope.ready = true;
    }

    function inlineCss(scope) {
      if (!scope) {
        return "";
      }
      const docVars = scope.root !== doc ? scopes.get(doc)?.ir?.exportedVars : null;
      const inheritedVars = mergeVarMaps(docVars, scope.ir?.exportedVars);
      const varsSig = serializeVarMap(inheritedVars);
      if (
        scope.renderedInline?.config === currentConfig &&
        scope.renderedInline.source === scope.inline &&
        scope.renderedInline.varsSig === varsSig
      ) {
        return scope.renderedInline.css;
      }
      const rules = [monochromeSvgCss(currentConfig)];
      for (const [raw, decls] of scope.inline) {
        const css = core.transformInlineStyleDeclarations(decls, currentConfig, { inheritedVars });
        if (css) {
          const value = escapeAttrValue(raw, win);
          rules.push('[style*=":"][style="' + value + '"] { ' + css + " }");
        }
      }
      const css = "@media not print { " + rules.join("\n") + " }";
      scope.renderedInline = { config: currentConfig, source: scope.inline, varsSig, css };
      return css;
    }

    function rulesCss(scope) {
      if (!scope) {
        return "";
      }
      if (
        scope.renderedRules?.config === currentConfig &&
        scope.renderedRules.source === scope.ir &&
        scope.renderedRules.presentational === scope.presentational
      ) {
        return scope.renderedRules.css;
      }
      const pres = typeof core.buildPresentationalAttrsCss === "function"
        ? core.buildPresentationalAttrsCss(scope.presentational, currentConfig, raw => escapeAttrValue(raw, win))
        : "";
      const rendered = scope.ir ? core.renderIRToCss(scope.ir, currentConfig) : "";
      const css = pres && rendered ? pres + "\n" + rendered : (pres || rendered);
      scope.renderedRules = {
        config: currentConfig,
        source: scope.ir,
        presentational: scope.presentational,
        css,
      };
      return css;
    }

    function removeShadowSheet(scope) {
      const injected = scope.injected;
      if (injected) {
        scope.injected = null;
        scope.injectedCss = null;
        try {
          if (Array.isArray(scope.root.adoptedStyleSheets)) {
            scope.root.adoptedStyleSheets = scope.root.adoptedStyleSheets.filter(sheet => sheet !== injected);
          }
        } catch {
          // Dead shadow root wrapper.
        }
      }
      if (scope.injectedStyle) {
        try {
          scope.injectedStyle.remove();
        } catch {
          // Already detached.
        }
        scope.injectedStyle = null;
        scope.injectedCss = null;
      }
    }

    function unobserve(scope) {
      try {
        scope.observer?.disconnect?.();
      } catch {
        // Observer may belong to a discarded window.
      }
      try {
        scope.root.removeEventListener?.("load", scope.onLoad, true);
      } catch {
        // Keep cleaning up.
      }
      removeShadowSheet(scope);
      dirty.delete(scope);
      scopes.delete(scope.root);
    }

    function render() {
      if (skipDark || !currentConfig) {
        return;
      }
      const options = { isSubframe };
      let totalSlots = 0;
      let overflow = false;
      for (const scope of scopes.values()) {
        const ir = scope.ir;
        totalSlots += irSlotCount(ir);
        if (Boolean(ir?.overflow) || totalSlots > SLOT_LIMIT) {
          overflow = true;
          break;
        }
      }
      if (currentConfig.mode === "filter" || overflow) {
        overflowFallback = overflow && currentConfig.mode !== "filter";
        setSheet("base", core.buildFilterModeCss(currentConfig, options), "user");
        setSheet("curtain", "", "user");
        setSheet("rules", "", "author");
        setSheet("inline", "", "user");
        for (const scope of scopes.values()) {
          removeShadowSheet(scope);
        }
        reportStatus();
        return;
      }

      overflowFallback = false;
      const docScope = scopes.get(doc);
      setSheet("base", core.buildBaseTokensCss(currentConfig, options), "user");
      setSheet("rules", rulesCss(docScope), "author");
      setSheet("inline", inlineCss(docScope), "user");
      if (docScope?.ready) {
        setSheet("curtain", "", "user");
      }
      for (const shadow of scopes.values()) {
        if (shadow.root === doc || shadow.root.host?.isConnected === false) {
          continue;
        }
        const css = [rulesCss(shadow), inlineCss(shadow)].filter(Boolean).join("\n");
        if (css === shadow.injectedCss) {
          continue;
        }
        if (!shadow.injected && !shadow.injectedStyle) {
          if (typeof win.CSSStyleSheet === "function" && Array.isArray(shadow.root.adoptedStyleSheets)) {
            shadow.injected = new win.CSSStyleSheet();
            shadow.root.adoptedStyleSheets = [...shadow.root.adoptedStyleSheets, shadow.injected];
          } else {
            shadow.injectedStyle = createStyleElement(doc, "shadow");
            shadow.root.appendChild?.(shadow.injectedStyle);
          }
        }
        if (shadow.injected) {
          shadow.injected.replaceSync(css);
        } else if (shadow.injectedStyle) {
          shadow.injectedStyle.textContent = css;
        }
        shadow.injectedCss = css;
      }
      reportStatus();
    }

    function pollSheets() {
      if (!doc || doc.hidden || !activated) {
        return;
      }
      const now = nowFn();
      const discoverShadows = now >= nextShadowPoll;
      if (discoverShadows) {
        nextShadowPoll = now + shadowPollDelay;
        shadowPollDelay = Math.min(SHADOW_POLL_MAX_MS, shadowPollDelay * 2);
      }
      for (const scope of Array.from(scopes.values())) {
        if (scope.root !== doc && scope.root.host?.isConnected === false) {
          unobserve(scope);
          schedule();
          continue;
        }
        const sources = sourceSheets(scope);
        if (
          !scope.stylesDirty &&
          (sources.length !== scope.sheets.length ||
            sources.some((sheet, index) => sheet !== scope.sheets[index].sheet || changed(scope.sheets[index])))
        ) {
          scope.stylesDirty = true;
          schedule(scope);
        }
        if (
          scope.injected &&
          Array.isArray(scope.root.adoptedStyleSheets) &&
          !scope.root.adoptedStyleSheets.includes(scope.injected)
        ) {
          scope.root.adoptedStyleSheets = [...scope.root.adoptedStyleSheets, scope.injected];
        }
        if (discoverShadows && !scope.scanning) {
          scope.nodes.add(scope.root);
          schedule(scope);
        }
      }
    }

    function flush() {
      frameId = 0;
      if (!activated) {
        return;
      }
      const deadline = nowFn() + FRAME_BUDGET_MS;
      let completed = false;
      do {
        if (!work) {
          const nextScope = dirty.values().next().value;
          if (!nextScope) {
            render();
            return;
          }
          dirty.delete(nextScope);
          work = refresh(nextScope);
        }
        if (work.next().done) {
          work = null;
          completed = true;
        }
      } while (nowFn() < deadline);
      if (completed) {
        render();
      }
      schedule();
    }

    function onVisibilityChange() {
      if (!doc?.hidden && activated) {
        pollSheets();
      }
    }

    function finishActivate(config, hadCurtain) {
      if (skipDark) {
        reportStatus();
        return;
      }
      if (hadCurtain && config.mode === "dynamic") {
        showCurtain();
      }
      render();
      if (config.mode === "dynamic") {
        observe(doc);
        shadowPollDelay = SHADOW_POLL_MS;
        nextShadowPoll = nowFn() + SHADOW_POLL_MS;
        timerId = setInt(() => pollSheets(), SHEET_POLL_MS);
        doc.addEventListener?.("visibilitychange", onVisibilityChange);
      }
    }

    function activate() {
      const config = currentConfig;
      if (!config || (config.mode !== "dynamic" && config.mode !== "filter")) {
        return;
      }
      if (!ready) {
        showCurtain();
        return;
      }
      if (activated) {
        return;
      }
      activated = true;
      if (config.autoSkipDark) {
        const curtainEntry = layers.get("curtain");
        const hadCurtain = Boolean(curtainEntry && curtainEntry.css);
        if (curtainEntry && (curtainEntry.viaBackground || curtainEntry.backgroundPending)) {
          const epoch = stateEpoch;
          setSheet("curtain", "", "user").then(() => {
            if (epoch !== stateEpoch || !activated) {
              return;
            }
            skipDark = alreadyDark(doc, win);
            finishActivate(config, hadCurtain);
          });
          return;
        }
        if (hadCurtain) {
          setSheet("curtain", "", "user");
        }
        skipDark = alreadyDark(doc, win);
        finishActivate(config, hadCurtain);
        return;
      }
      skipDark = false;
      finishActivate(config, false);
    }

    function reset() {
      activated = false;
      if (frameId) {
        try {
          cancelRaf(frameId);
        } catch {
          // Ignore teardown failure.
        }
        frameId = 0;
      }
      if (timerId) {
        try {
          clearInt(timerId);
        } catch {
          // Ignore teardown failure.
        }
        timerId = 0;
      }
      try {
        doc.removeEventListener?.("visibilitychange", onVisibilityChange);
      } catch {
        // Ignore teardown failure.
      }
      work = null;
      for (const scope of Array.from(scopes.values())) {
        unobserve(scope);
      }
      for (const [layer, entry] of Array.from(layers.entries())) {
        if (
          entry.css ||
          entry.styleEl ||
          entry.viaBackground ||
          entry.backgroundPending ||
          entry.lastBackgroundCss
        ) {
          setSheet(layer, "", entry.origin);
        }
      }
      sheetCache = new WeakMap();
      skipDark = false;
      overflowFallback = false;
      lastReportedStatus = "";
      nextShadowPoll = 0;
      shadowPollDelay = SHADOW_POLL_MS;
    }

    function configsEqual(a, b) {
      if (!a || !b) {
        return false;
      }
      const keys = Object.keys(a);
      if (keys.length !== Object.keys(b).length) {
        return false;
      }
      return keys.every(key => a[key] === b[key]);
    }

    function applyState(state) {
      if (!state || typeof state !== "object") {
        return;
      }
      if (typeof state.revision === "number" && state.revision < revision) {
        return;
      }
      if (typeof state.revision === "number") {
        revision = state.revision;
      }
      stateEpoch++;

      const config = state.config && state.active !== false
        ? core.normalizeExtensionConfig(state.config)
        : null;
      if (!config || config.mode === "off") {
        reset();
        currentConfig = config;
        return;
      }
      if (currentConfig && configsEqual(config, currentConfig)) {
        return;
      }

      const restart = currentConfig?.mode !== config.mode ||
        currentConfig?.autoSkipDark !== config.autoSkipDark;
      currentConfig = config;
      if (restart) {
        reset();
        activate();
      } else if (!ready) {
        showCurtain();
      } else if (!activated) {
        activate();
      } else {
        render();
      }
    }

    function queryState() {
      const epoch = stateEpoch;
      const url = doc.documentURI || doc.location?.href || win.location?.href || "";
      return sendRuntime({
        type: "CONTENT_READY",
        url,
        isSubframe,
      }).then(res => {
        if (res && res.ok && epoch === stateEpoch) {
          applyState(res);
        }
      });
    }

    function onDomContentLoaded() {
      pendingDomReady = false;
      ready = true;
      activate();
    }

    function onPageShow(event) {
      if (event?.persisted) {
        ready = true;
        queryState();
        if (activated) {
          pollSheets();
        }
      }
    }

    function onRuntimeMessage(message) {
      if (!message || typeof message !== "object") {
        return;
      }
      if (message.type === "APPLY_STATE") {
        if (supportsDocument(doc)) {
          ready = ready || doc.readyState !== "loading";
          applyState(message);
        }
      }
    }

    function start() {
      if (started || !supportsDocument(doc)) {
        return;
      }
      started = true;
      runtime?.onMessage?.addListener?.(onRuntimeMessage);
      ready = doc.readyState !== "loading";
      if (!ready) {
        pendingDomReady = true;
        doc.addEventListener?.("DOMContentLoaded", onDomContentLoaded, { once: true });
      }
      win.addEventListener?.("pageshow", onPageShow);
      queryState();
    }

    function destroy() {
      if (!started) {
        return;
      }
      started = false;
      stateEpoch++;
      runtime?.onMessage?.removeListener?.(onRuntimeMessage);
      if (pendingDomReady) {
        doc.removeEventListener?.("DOMContentLoaded", onDomContentLoaded);
        pendingDomReady = false;
      }
      win.removeEventListener?.("pageshow", onPageShow);
      reset();
      crossOriginCache.clear();
    }

    function flushPending() {
      while (frameId || work || dirty.size > 0) {
        if (frameId) {
          try {
            cancelRaf(frameId);
          } catch {
            // Ignore.
          }
          frameId = 0;
        }
        flush();
        if (!work && dirty.size === 0) {
          break;
        }
      }
    }

    function getState() {
      return {
        revision,
        config: currentConfig ? { ...currentConfig } : null,
        ready,
        activated,
        skipDark,
        overflowFallback,
        isSubframe,
        scopeCount: scopes.size,
      };
    }

    return {
      start,
      destroy,
      applyState,
      queryState,
      flush: flushPending,
      getState,
    };
  }

  const contentExports = {
    createContentController,
    alreadyDark,
    monochromeSvgCss,
    stripResourceDeclarationsFromCss,
  };
  globalScope.__StratacatDarkContent = contentExports;
  if (typeof module === "object" && module && module.exports) {
    module.exports = contentExports;
  }
  if (
    typeof window !== "undefined" &&
    typeof document !== "undefined" &&
    globalScope.browser?.runtime?.sendMessage &&
    globalScope.StratacatDarkCore &&
    !globalScope.__STRATACAT_DARKMODE_SKIP_AUTOSTART
  ) {
    const defaultController = createContentController({
      win: window,
      doc: document,
      core: globalScope.StratacatDarkCore,
      runtime: globalScope.browser.runtime,
    });
    defaultController.start();
    globalScope.__StratacatDarkContentController = defaultController;
  }
})(typeof globalThis !== "undefined" ? globalThis : self);
