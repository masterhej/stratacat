import { createColorMapper, parseBareRgbTriplet, parseCssColor } from "./BrandDarkColorMath.mjs";
import { normalizeDarkConfig } from "./BrandDarkModeSchema.mjs";

const ROLE_BITS = { bg: 1, text: 2, border: 4, svg: 8, shadow: 16 };
const ROLE_PREFIXES = {
  bg: "--sc-bg", text: "--sc-fg", border: "--sc-bd", svg: "--sc-svg", shadow: "--sc-shadow",
};
const MAX_VAR_DEPTH = 8;
const MAX_VALUE_DEPTH = 32;
const MAX_SLOTS = 25_000;
const CSS_COLOR = 0;
const COMMA_TRIPLET = 1;
const SPACE_TRIPLET = 2;
const FORMAT_COUNT = 3;
const TEMPLATE_PALETTES = new WeakMap();
const HEX_BYTE = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"));

const INLINE_MEDIA = ":where(img, video, canvas, svg image, input[type=image])";
const GROUP_RULE = /^@(?:media|supports|layer|container|scope|starting-style)(?=\s|\(|$)/i;
const GRADIENT = /^(?:(?:-webkit-)?(?:repeating-)?(?:linear|radial)|(?:repeating-)?conic)-gradient$/;
const VARIABLE_NAME = /^--(?:[\w\u0080-\uffff-]|\\(?:[\da-f]{1,6}(?:\r\n|[ \t\r\n\f])?|[^\r\n\f]))+$/i;
const PROPERTY_NAME = /^-?[a-z][a-z\d-]*$/i;
const IMPORTANT = /\s*!(?:\s|\/\*[\s\S]*?\*\/)*important(?:\s|\/\*[\s\S]*?\*\/)*$/i;

function mediaCss(body) {
  return "@media not print {\n" + body + "}\n";
}

export function buildPrepaintCurtainCss(config) {
  const { baseBgHex, baseFgHex } = createColorMapper(config);
  return mediaCss(
    `:root { color-scheme: dark !important; background-color: ${baseBgHex} !important; color: ${baseFgHex} !important; }\n`,
  );
}

export function buildBaseTokensCss(rawConfig, { isSubframe = false } = {}) {
  const config = normalizeDarkConfig(rawConfig);
  const { baseBgHex, baseFgHex, borderHex, linkHex } = createColorMapper(config);
  const canvas = isSubframe ? "" : " background-color: var(--sc-dm-bg); color: var(--sc-dm-fg);";
  return mediaCss(
    `:root { color-scheme: dark !important; --sc-dm-bg: ${baseBgHex}; --sc-dm-fg: ${baseFgHex}; ` +
    `--sc-dm-border: ${borderHex}; --sc-dm-link: ${linkHex}; --sc-dm-img-brightness: ${config.imageBrightness / 100}; ` +
    `scrollbar-color: var(--sc-dm-border) var(--sc-dm-bg);${canvas} }\n` +
    ":any-link { color: var(--sc-dm-link); }\n" +
    ":where(button, input:not([type=image]), select, textarea) { background-color: var(--sc-dm-bg); " +
    "color: var(--sc-dm-fg); border-color: var(--sc-dm-border); }\n" +
    `${INLINE_MEDIA} { filter: brightness(var(--sc-dm-img-brightness)); }\n`,
  );
}

export function parseLegacyHtmlColor(raw) {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  const lower = trimmed.toLowerCase();
  if (lower === "transparent" || lower === "inherit" || lower === "currentcolor") {
    return null;
  }
  const direct = parseCssColor(trimmed);
  if (direct && direct.a > 0) {
    return direct;
  }
  if (/^[0-9a-f]{6}$/i.test(trimmed) || /^[0-9a-f]{3}$/i.test(trimmed)) {
    const prefixed = parseCssColor("#" + trimmed);
    if (prefixed && prefixed.a > 0) {
      return prefixed;
    }
  }
  return null;
}

function formatMappedColor({ r, g, b, a }) {
  return a === 1
    ? "#" + HEX_BYTE[r] + HEX_BYTE[g] + HEX_BYTE[b]
    : "rgba(" + r + ", " + g + ", " + b + ", " + a + ")";
}

function defaultEscapeAttr(raw) {
  return String(raw).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/[\n\r\f]/g, " ");
}

// Map legacy HTML presentational color attributes (bgcolor, font[color],
// hr[color], body[text|link|vlink|alink], bordercolor) at (0,0,0) specificity
// in the author sheet so they override HTML presentational hints while still
// yielding to author CSS rules and inline styles.
export function buildPresentationalAttrsCss(attrs, config, escapeAttr = defaultEscapeAttr) {
  if (!attrs) {
    return "";
  }
  const entries = attrs instanceof Map
    ? Array.from(attrs.entries()).flatMap(([kind, values]) =>
      Array.from(values ?? [], value => [kind, value]),
    )
    : Array.from(attrs);
  if (!entries.length) {
    return "";
  }
  const mapper = createColorMapper(config);
  const out = { r: 0, g: 0, b: 0, a: 1 };
  const rules = [];
  const seen = new Set();
  for (const [kind, rawValue] of entries) {
    if (typeof kind !== "string" || typeof rawValue !== "string") {
      continue;
    }
    const dedupeKey = kind + "\0" + rawValue;
    if (seen.has(dedupeKey)) {
      continue;
    }
    seen.add(dedupeKey);
    const rgba = parseLegacyHtmlColor(rawValue);
    if (!rgba) {
      continue;
    }
    const role = kind === "bgcolor"
      ? "bg"
      : (kind === "hr-color" || kind === "bordercolor")
        ? "border"
        : "text";
    mapper.mapSlotInto(role, rgba, null, 0, out);
    const mapped = formatMappedColor(out);
    const escaped = escapeAttr(rawValue);
    switch (kind) {
      case "bgcolor":
        rules.push(`:where([bgcolor="${escaped}"]) { background-color: ${mapped}; }`);
        break;
      case "font-color":
        rules.push(`:where(font[color="${escaped}"]) { color: ${mapped}; }`);
        break;
      case "hr-color":
        rules.push(`:where(hr[color="${escaped}"]) { background-color: ${mapped}; border-color: ${mapped}; }`);
        break;
      case "body-text":
        rules.push(`:where(body[text="${escaped}"]) { color: ${mapped}; }`);
        break;
      case "body-link":
        rules.push(`:where(body[link="${escaped}"] :link) { color: ${mapped}; }`);
        break;
      case "body-vlink":
        rules.push(`:where(body[vlink="${escaped}"] :visited) { color: ${mapped}; }`);
        break;
      case "body-alink":
        rules.push(`:where(body[alink="${escaped}"] :active) { color: ${mapped}; }`);
        break;
      case "bordercolor":
        rules.push(`:where([bordercolor="${escaped}"]) { border-color: ${mapped}; }`);
        break;
    }
  }
  return rules.length ? mediaCss(rules.join("\n") + "\n") : "";
}

export function collectInlineVarInfo(inlineMap) {
  const externalUses = [];
  const externalDefs = [];
  if (!inlineMap) {
    return { externalUses, externalDefs, signature: "" };
  }
  const seenUses = new Set();
  const seenDefs = new Set();
  const values = inlineMap instanceof Map ? inlineMap.values() : inlineMap;
  for (const decls of values) {
    for (const item of readDeclarations(decls)) {
      if (!item.role) {
        const key = item.property + "\0" + item.value;
        if (!seenDefs.has(key)) {
          seenDefs.add(key);
          externalDefs.push(item);
        }
      } else {
        const parts = parseValue(item.value);
        for (const token of valueTokens(parts)) {
          if (!token.name) {
            continue;
          }
          const key = variableKey(token.name, token.rgbChannels) + "\0" + item.role;
          if (!seenUses.has(key)) {
            seenUses.add(key);
            externalUses.push({
              name: token.name,
              role: item.role,
              rgbChannels: Boolean(token.rgbChannels),
            });
          }
        }
      }
    }
  }
  const sigParts = [
    ...Array.from(seenUses).sort(),
    "||",
    ...Array.from(seenDefs).sort(),
  ];
  return { externalUses, externalDefs, signature: sigParts.join("\n") };
}

export function buildFilterModeCss(rawConfig, { isSubframe = false } = {}) {
  const { brightness, contrast, sepia, grayscale, imageBrightness } = normalizeDarkConfig(rawConfig);
  // The top document's filter composites its frames as well.
  const page = isSubframe ? "" :
    `:root { color-scheme: light !important; background-color: #fff; ` +
    `filter: invert(0.94) hue-rotate(180deg) brightness(${brightness / 100}) contrast(${contrast / 100}) ` +
    `sepia(${sepia / 100}) grayscale(${grayscale / 100}) !important; }\n`;
  return mediaCss(page +
    `${INLINE_MEDIA} { filter: hue-rotate(180deg) invert(0.94) brightness(${imageBrightness / 100}) !important; }\n`,
  );
}

function declarationRole(property) {
  if (/^(?:background(?:-color|-image)?|border-image(?:-source)?)$/.test(property)) {
    return "bg";
  }
  if (/^(?:color|caret-color|accent-color|text-decoration(?:-color)?|text-emphasis(?:-color)?|-webkit-text-fill-color)$/.test(property)) {
    return "text";
  }
  if (/^(?:border(?:-(?:top|right|bottom|left|block|block-start|block-end|inline|inline-start|inline-end))?(?:-color)?|outline(?:-color)?|column-rule(?:-color)?|-webkit-text-stroke(?:-color)?|scrollbar-color)$/.test(property)) {
    return "border";
  }
  if (/^(?:fill|stroke|stop-color|flood-color|lighting-color)$/.test(property)) {
    return "svg";
  }
  if (/^(?:box-shadow|text-shadow|filter|backdrop-filter)$/.test(property)) {
    return "shadow";
  }
  return null;
}

// Find a delimiter outside quotes, comments and component value groups.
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
    } else if (char === closing.at(-1)) {
      closing.pop();
    }
  }
  return text.length;
}

function stripComments(value) {
  return value.replace(/("(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|\\[\s\S])|\/\*[\s\S]*?\*\//g,
    (match, protectedToken) => protectedToken ?? " ");
}

function declaration(name, value, priority) {
  const property = stripComments(name).trim();
  const custom = property.startsWith("--");
  if (!(custom ? VARIABLE_NAME : PROPERTY_NAME).test(property) || typeof value !== "string") {
    return null;
  }
  const normalized = custom ? property : property.toLowerCase();
  const role = custom ? null : declarationRole(normalized);
  if (!custom && !role) {
    return null;
  }
  const clean = value.trim();
  const important = priority === "important" || IMPORTANT.test(clean);
  return { property: normalized, role, value: clean.replace(IMPORTANT, "").trim(), important };
}

function parseCss(text, declarationsOnly = false) {
  const items = [];
  const scope = [items];
  let start = 0;
  while (start < text.length) {
    let end = boundary(text, start, "{;}");
    let part = text.slice(start, end).trim();
    const clean = stripComments(part).trim();
    // A custom property can contain curly blocks as component values.
    if (text[end] === "{" && clean.startsWith("--")) {
      const colon = boundary(clean, 0, ":");
      if (colon < clean.length && VARIABLE_NAME.test(clean.slice(0, colon).trim())) {
        end = boundary(text, end, ";}");
        part = text.slice(start, end).trim();
      }
    }
    if (text[end] === "{") {
      if (!declarationsOnly && clean && (!clean.startsWith("@") || GROUP_RULE.test(clean))) {
        const children = [];
        scope.at(-1).push({ header: part, items: children });
        scope.push(children);
      } else {
        end = boundary(text, end + 1, "}");
      }
    } else {
      if (scope.length > 1 || declarationsOnly) {
        const colon = boundary(part, 0, ":");
        if (colon < part.length) {
          const entry = declaration(part.slice(0, colon), part.slice(colon + 1));
          if (entry) {
            scope.at(-1).push(entry);
          }
        }
      }
      if (text[end] === "}" && scope.length > 1) {
        scope.pop();
      }
    }
    start = end + 1;
  }
  return items;
}

function readDeclarations(input) {
  if (typeof input === "string") {
    return parseCss(input, true);
  }
  const entries = [];
  if (typeof input?.getPropertyValue === "function") {
    for (let i = 0; i < input.length; i++) {
      const name = input.item(i);
      entries.push(declaration(name, input.getPropertyValue(name), input.getPropertyPriority(name)));
    }
  } else if (Array.isArray(input)) {
    for (const entry of input) {
      const [name, value, priority] = Array.isArray(entry) ? entry :
        [entry?.property ?? entry?.name, entry?.value, entry?.important ? "important" : entry?.priority];
      if (typeof name === "string") {
        entries.push(declaration(name, value, priority));
      }
    }
  } else if (input && typeof input === "object") {
    for (const [name, value] of Object.entries(input)) {
      entries.push(declaration(name, value));
    }
  }
  return entries.filter(Boolean);
}

function readRules(input) {
  if (typeof input === "string") {
    return parseCss(input);
  }
  const rules = input?.cssRules ?? input?.rules ?? input;
  const items = [];
  for (const rule of Array.from(rules ?? [])) {
    if (typeof rule === "string" || typeof rule?.cssText === "string") {
      for (const item of parseCss(typeof rule === "string" ? rule : rule.cssText)) {
        items.push(item);
      }
      continue;
    }
    const rawHeader = rule?.selectorText ?? rule?.selector ?? rule?.header ?? rule?.prelude;
    const header = typeof rawHeader === "string" ? rawHeader.trim() : "";
    if (!header || (header.startsWith("@") && !GROUP_RULE.test(header))) {
      continue;
    }
    const decls = readDeclarations(rule.style ?? rule.declarations);
    for (const nested of readRules(rule.cssRules ?? rule.rules)) {
      decls.push(nested);
    }
    items.push({ header, items: decls });
  }
  return items;
}

function colorToken(rgba, format = CSS_COLOR) {
  return { rgba, format };
}

function colorAlphaBoundary(fn, body) {
  let split = boundary(body, 0, "/");
  if (split === body.length && /^(?:rgba?|hsla?)$/.test(fn)) {
    split = boundary(body, 0, ",");
    for (let i = 0; i < 2 && split < body.length; i++) {
      split = boundary(body, split + 1, ",");
    }
  }
  return split;
}

function colorWithDynamicAlpha(fn, channels, alpha) {
  const rgba = parseCssColor(fn + "(" + stripComments(channels) + ")");
  return rgba && ["rgb(", colorToken(rgba, SPACE_TRIPLET), " / " + alpha.trim() + ")"];
}

const VALUE_TOKEN = /\/\*[\s\S]*?\*\/|"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|#[\w-]+|[+-]?(?:\d*\.\d+|\d+)(?:e[+-]?\d+)?(?:[\w%-]+)?|(?:[\w\u0080-\uffff-]|\\[^\r\n])+/gi;

function parseValue(value, rgbChannels = false, depth = 0) {
  if (depth === MAX_VALUE_DEPTH) {
    return null;
  }
  if (rgbChannels) {
    const channels = stripComments(value);
    const rgba = parseBareRgbTriplet(channels);
    if (rgba) {
      return [colorToken(rgba, channels.includes(",") ? COMMA_TRIPLET : SPACE_TRIPLET)];
    }
  }
  const parts = [];
  const tokens = new RegExp(VALUE_TOKEN);
  let start = 0;
  let match;
  while ((match = tokens.exec(value))) {
    const word = match[0];
    let end = tokens.lastIndex;
    let replacement;
    if (value[end] === "(" && /^[a-z-]/i.test(word)) {
      const close = boundary(value, end + 1, ")");
      if (close === value.length) {
        return null;
      }
      const body = value.slice(end + 1, close);
      const fn = word.toLowerCase();
      end = close + 1;
      tokens.lastIndex = end;
      if (fn === "light-dark") {
        return null;
      }
      if (fn === "var") {
        const comma = boundary(body, 0, ",");
        const name = stripComments(body.slice(0, comma)).trim();
        if (VARIABLE_NAME.test(name)) {
          const fallbackText = comma < body.length ? body.slice(comma + 1).trim() : undefined;
          const fallback = fallbackText === undefined ? null : parseValue(fallbackText, rgbChannels, depth + 1);
          if (fallbackText !== undefined && !fallback) {
            return null;
          }
          replacement = [{ name, rgbChannels, fallback, fallbackText, original: value.slice(match.index, end) }];
        }
      } else {
        const colorFunction = /^(?:rgba?|hsla?|oklch|oklab)$/.test(fn);
        const rgba = colorFunction ? parseCssColor(fn + "(" + stripComments(body) + ")") : null;
        if (rgba) {
          if (rgba.a !== 0) {
            replacement = [colorToken(rgba)];
          }
        } else if (colorFunction || GRADIENT.test(fn) || fn === "drop-shadow" || fn === "color-mix") {
          const split = colorFunction ? colorAlphaBoundary(fn, body) : body.length;
          const channels = body.slice(0, split);
          const alpha = body.slice(split);
          const alphaParts = alpha ? parseValue(alpha, false, depth + 1) : [];
          if (!alphaParts) {
            return null;
          }
          replacement = alpha ? colorWithDynamicAlpha(fn, channels, alpha.slice(1)) : null;
          if (!replacement) {
            const isRgbChannels = /^rgba?$/.test(fn) && !/^from\s/i.test(stripComments(channels).trimStart());
            const inner = parseValue(channels, isRgbChannels, depth + 1);
            if (!inner) {
              return null;
            }
            replacement = [word + "(", ...inner, ...alphaParts, ")"];
          }
        } else if (fn !== "url" && /light-dark\(/i.test(body) && !parseValue(body, false, depth + 1)) {
          return null;
        }
      }
    } else if (/^[#a-z]/i.test(word)) {
      const rgba = parseCssColor(word);
      if (rgba && rgba.a !== 0) {
        replacement = [colorToken(rgba)];
      }
    }
    if (replacement) {
      parts.push(value.slice(start, match.index));
      for (const part of replacement) {
        parts.push(part);
      }
      start = end;
    }
  }
  parts.push(value.slice(start));
  return parts;
}

function* valueTokens(parts) {
  for (const part of parts ?? []) {
    if (typeof part === "string") {
      continue;
    }
    yield part;
    if (part.name && part.fallback) {
      yield* valueTokens(part.fallback);
    }
  }
}

function collectValues(items, definitions, uses) {
  const pending = [items];
  while (pending.length) {
    for (const item of pending.pop()) {
      if (item.items) {
        pending.push(item.items);
      } else if (!item.role) {
        const name = item.property;
        item.parts = parseValue(item.value);
        if (!definitions.has(name)) {
          definitions.set(name, []);
        }
        definitions.get(name).push(item);
      } else {
        item.parts = parseValue(item.value);
        uses.push(item);
      }
    }
  }
}

function variableKey(name, rgbChannels) {
  return rgbChannels ? "rgb:" + name : name;
}

function variableParts(item, rgbChannels) {
  if (!rgbChannels) {
    return item.parts;
  }
  if (item.rgbParts === undefined) {
    item.rgbParts = parseValue(item.value, true);
  }
  return item.rgbParts;
}

function variableOverrideName(name, rgbChannels, role, variables) {
  const bit = ROLE_BITS[role];
  if (!(variables.get(variableKey(name, rgbChannels)) & bit)) {
    return null;
  }
  // A role can use the same variable for both a whole value and RGB channels.
  const suffix = rgbChannels && (variables.get(name) & bit) ? "-rgb" : "";
  return ROLE_PREFIXES[role] + suffix + name;
}

function buildVariableRoleGraph(uses, definitions, options = {}) {
  const externalUses = options?.externalUses ?? [];
  const inheritedVars = options?.inheritedVars instanceof Map ? options.inheritedVars : null;
  const externalDefs = options?.externalDefs ?? [];

  const allDefs = new Map();
  for (const [name, list] of definitions) {
    allDefs.set(name, list.slice());
  }
  for (const rawItem of externalDefs) {
    const item = rawItem && rawItem.parts !== undefined
      ? rawItem
      : { ...rawItem, parts: parseValue(rawItem?.value ?? "") };
    if (!item || typeof item.property !== "string" || !item.property.startsWith("--")) {
      continue;
    }
    if (!allDefs.has(item.property)) {
      allDefs.set(item.property, []);
    }
    allDefs.get(item.property).push(item);
  }

  const reachable = new Map();
  const active = new Map();
  const parents = new Map();
  const pending = [];
  const colors = [];
  const unresolvedMap = new Map();

  function recordUnresolved(name, role, rgbChannels) {
    const key = variableKey(name, rgbChannels) + "\0" + role;
    if (!unresolvedMap.has(key)) {
      unresolvedMap.set(key, { name, role, rgbChannels: Boolean(rgbChannels) });
    }
  }

  function visitTokens(parts, role, depth, parent) {
    let hasColor = false;
    const bit = ROLE_BITS[role];
    for (const { name, rgba, rgbChannels } of valueTokens(parts)) {
      hasColor ||= Boolean(rgba);
      if (!name || depth > MAX_VAR_DEPTH) {
        continue;
      }
      const key = variableKey(name, rgbChannels);
      if (!allDefs.has(name)) {
        recordUnresolved(name, role, rgbChannels);
        if (inheritedVars && (inheritedVars.get(key) & bit)) {
          hasColor = true;
          colors.push({ key, role });
        }
        continue;
      }
      if (parent) {
        if (!parents.has(key)) {
          parents.set(key, []);
        }
        parents.get(key).push({ key: parent, role });
      }
      const mask = reachable.get(key) ?? 0;
      if (!(mask & bit)) {
        reachable.set(key, mask | bit);
        pending.push({ key, name, rgbChannels, role, depth });
      }
    }
    return hasColor;
  }

  // Breadth-first traversal keeps each role at its shortest distance from a use.
  for (const { parts, role } of uses) {
    visitTokens(parts, role, 1);
  }
  for (const ext of externalUses) {
    if (!ext || typeof ext.name !== "string" || !ROLE_BITS[ext.role]) {
      continue;
    }
    const rgbChannels = Boolean(ext.rgbChannels);
    const key = variableKey(ext.name, rgbChannels);
    if (!allDefs.has(ext.name)) {
      recordUnresolved(ext.name, ext.role, rgbChannels);
      if (inheritedVars && (inheritedVars.get(key) & ROLE_BITS[ext.role])) {
        colors.push({ key, role: ext.role });
      }
      continue;
    }
    const bit = ROLE_BITS[ext.role];
    const mask = reachable.get(key) ?? 0;
    if (!(mask & bit)) {
      reachable.set(key, mask | bit);
      pending.push({ key, name: ext.name, rgbChannels, role: ext.role, depth: 1 });
    }
  }
  for (const { key, name, rgbChannels, role, depth } of pending) {
    let hasColor = false;
    for (const item of allDefs.get(name)) {
      hasColor = visitTokens(variableParts(item, rgbChannels), role, depth + 1, key) || hasColor;
    }
    if (hasColor) {
      colors.push({ key, role });
    }
  }
  // Retain only variants that can reach a color within the depth limit.
  for (const { key, role } of colors) {
    const mask = active.get(key) ?? 0;
    if (mask & ROLE_BITS[role]) {
      continue;
    }
    active.set(key, mask | ROLE_BITS[role]);
    for (const parent of parents.get(key) ?? []) {
      if (parent.role === role) {
        colors.push(parent);
      }
    }
  }
  return { active, unresolvedUses: Array.from(unresolvedMap.values()) };
}

function resolveValue(parts, role, variables) {
  const output = [];
  let changed = false;
  for (const part of parts ?? []) {
    if (typeof part === "string") {
      output.push(part);
    } else if (part.rgba) {
      output.push(part);
      changed = true;
    } else {
      const override = variableOverrideName(part.name, part.rgbChannels, role, variables);
      const fallback = resolveValue(part.fallback, role, variables);
      if (override || fallback) {
        if (override) {
          // An authored definition can still supply the value outside the compiled scopes.
          output.push(`var(${override}, `);
        }
        output.push(`var(${part.name}`);
        if (fallback) {
          output.push(", ");
          for (const piece of fallback) {
            output.push(piece);
          }
        } else if (part.fallbackText !== undefined) {
          output.push(", " + part.fallbackText);
        }
        output.push(override ? "))" : ")");
        changed = true;
      } else {
        output.push(part.original);
      }
    }
  }
  return changed ? output : null;
}

function createTemplate() {
  const colors = [];
  const indices = new Map();
  let slots = 0;
  const template = [];
  return {
    template,
    colors,
    get overflow() { return slots > MAX_SLOTS; },
    declaration(property, parts, role, important) {
      template.push(property + ": ");
      for (const part of parts) {
        if (typeof part === "string") {
          template.push(part);
        } else {
          if (++slots > MAX_SLOTS) {
            return;
          }
          const { rgba, format } = part;
          const key = `${role}:${rgba.r},${rgba.g},${rgba.b},${rgba.a}`;
          let index = indices.get(key);
          if (index === undefined) {
            index = colors.length;
            indices.set(key, index);
            // Each role has its own palette entry even when it shares an authored color.
            colors.push({ role, rgba: { ...rgba }, formats: 0 });
          }
          colors[index].formats |= 1 << format;
          template.push(index * FORMAT_COUNT + format);
        }
      }
      template.push(important ? " !important;\n" : ";\n");
    },
  };
}

function emitRules(items, variables, writer) {
  const { template } = writer;
  const scope = [{ items, index: 0 }];
  while (scope.length && !writer.overflow) {
    const frame = scope.at(-1);
    if (frame.index === frame.items.length) {
      if (frame.start !== undefined) {
        if (template.length === frame.start + 1) {
          template.pop();
        } else {
          template.push("}\n");
        }
      }
      scope.pop();
      continue;
    }
    const item = frame.items[frame.index++];
    if (item.items) {
      scope.push({ items: item.items, index: 0, start: template.length });
      template.push(item.header + " {\n");
    } else if (item.role) {
      const parts = resolveValue(item.parts, item.role, variables);
      if (parts) {
        writer.declaration(item.property, parts, item.role, item.important);
      }
    } else {
      for (const rgbChannels of [false, true]) {
        if (!variables.has(variableKey(item.property, rgbChannels))) {
          continue;
        }
        const value = variableParts(item, rgbChannels);
        for (const role of Object.keys(ROLE_BITS)) {
          const override = variableOverrideName(item.property, rgbChannels, role, variables);
          if (override) {
            // A skipped definition makes references fall back to the authored variable.
            const parts = resolveValue(value, role, variables) ?? [value ? item.value : "initial"];
            writer.declaration(override, parts, role, item.important);
          }
        }
      }
    }
  }
}

function compactTemplate(parts) {
  const template = [];
  let text = "";
  for (const part of parts) {
    if (typeof part === "string") {
      text += part;
    } else {
      template.push(text, part);
      text = "";
    }
  }
  template.push(text);
  return template;
}

// Accept CSS text or a list of rule records with selector, declarations and optional child rules.
// CSSOM rule records can supply cssText. Imports should be collected by the caller.
export function compileRulesetToIR(rulesInput, options = {}) {
  const items = readRules(rulesInput);
  const definitions = new Map();
  const uses = [];
  collectValues(items, definitions, uses);
  const { active: variables, unresolvedUses } = buildVariableRoleGraph(uses, definitions, options);
  const writer = createTemplate();
  writer.template.push("@media not print {\n");
  emitRules(items, variables, writer);
  if (writer.overflow) {
    return { overflow: true };
  }
  writer.template.push("}\n");
  return {
    overflow: false,
    template: compactTemplate(writer.template),
    colors: writer.colors,
    exportedVars: variables,
    unresolvedUses,
  };
}

function renderTemplate({ template, colors }, config, slotCache) {
  if (!colors.length) {
    return template[0];
  }
  const mapper = createColorMapper(config);
  const rendered = new Array(colors.length * FORMAT_COUNT);
  const out = { r: 0, g: 0, b: 0, a: 1 };
  for (let i = 0; i < colors.length; i++) {
    const { role, rgba, formats } = colors[i];
    mapper.mapSlotInto(role, rgba, slotCache, i, out);
    const { r, g, b, a } = out;
    const index = i * FORMAT_COUNT;
    if (formats & (1 << CSS_COLOR)) {
      rendered[index + CSS_COLOR] = a === 1
        ? "#" + HEX_BYTE[r] + HEX_BYTE[g] + HEX_BYTE[b]
        : "rgba(" + r + ", " + g + ", " + b + ", " + a + ")";
    }
    if (formats & (1 << COMMA_TRIPLET)) {
      rendered[index + COMMA_TRIPLET] = r + ", " + g + ", " + b;
    }
    if (formats & (1 << SPACE_TRIPLET)) {
      rendered[index + SPACE_TRIPLET] = r + " " + g + " " + b;
    }
  }
  let css = template[0];
  for (let i = 1; i < template.length; i += 2) {
    css += rendered[template[i]] + template[i + 1];
  }
  return css;
}

export function renderIRToCss(ir, config) {
  if (ir.overflow) {
    return "";
  }
  let slotCache = TEMPLATE_PALETTES.get(ir);
  if (!slotCache) {
    slotCache = new Array(ir.colors.length);
    TEMPLATE_PALETTES.set(ir, slotCache);
  }
  return renderTemplate(ir, config, slotCache);
}

// Return a declaration block body suitable for inserting into a user sheet.
export function transformInlineStyleDeclarations(decls, config, options = {}) {
  const items = readDeclarations(decls);
  const definitions = new Map();
  const uses = [];
  collectValues(items, definitions, uses);
  const inheritedVars = options?.inheritedVars instanceof Map ? options.inheritedVars : null;
  const externalUses = [];
  if (inheritedVars) {
    for (const propName of definitions.keys()) {
      for (const rgbChannels of [false, true]) {
        const mask = inheritedVars.get(variableKey(propName, rgbChannels)) ?? 0;
        if (!mask) {
          continue;
        }
        for (const [role, bit] of Object.entries(ROLE_BITS)) {
          if (mask & bit) {
            externalUses.push({ name: propName, role, rgbChannels });
          }
        }
      }
    }
  }
  const { active: variables } = buildVariableRoleGraph(uses, definitions, {
    externalUses,
    inheritedVars,
  });
  const writer = createTemplate();
  for (const item of items) {
    item.important = true;
  }
  emitRules(items, variables, writer);
  return writer.overflow ? "" : renderTemplate({
    template: compactTemplate(writer.template),
    colors: writer.colors,
  }, config);
}
