// Pure snapshot compaction, keyed diffing, sensitive-field redaction,
// direct input validation, and extract paging helpers for Stratacat Agent v1.2
// (#20, #21, #22, #24, #38, #41, #42, #45).

import { CONTRACT_SENSITIVE_FIELD_PATTERNS } from "./BrandAgentContract.generated.mjs";

const encoder = new TextEncoder();

export const DIRECT_VALUE_INPUT_TYPES = Object.freeze(new Set([
  "date",
  "time",
  "datetime-local",
  "month",
  "week",
  "color",
  "range",
]));

const SENSITIVE_NAME_RE = new RegExp(CONTRACT_SENSITIVE_FIELD_PATTERNS.sensitive_name_regex, "iu");
const CC_NUMBER_RE = new RegExp(CONTRACT_SENSITIVE_FIELD_PATTERNS.cc_number_regex, "iu");
const OTP_FIELD_RE = new RegExp(CONTRACT_SENSITIVE_FIELD_PATTERNS.otp_field_regex, "iu");

/**
 * Classify whether a form control carries sensitive data (#24).
 * Read-side only; never alters submitted DOM values.
 */
export function classifySensitiveField({
  tag = "",
  type = "",
  autocomplete = "",
  name = "",
  id = "",
  ariaLabel = "",
  labels = [],
} = {}) {
  const lowerTag = String(tag ?? "").toLowerCase();
  const lowerType = String(type ?? "").toLowerCase();
  if (lowerTag === "input" && lowerType === "password") {
    return "password";
  }
  const acTokens = String(autocomplete ?? "").toLowerCase().split(/\s+/u).filter(Boolean);
  for (const token of acTokens) {
    if (token === "current-password" || token === "new-password") {
      return "password";
    }
    if (token === "cc-number") {
      return "cc_number";
    }
    if (token.startsWith("cc-")) {
      return "cc_secret";
    }
    if (token === "one-time-code") {
      return "otp";
    }
  }
  const combined = [name, id, ariaLabel, ...(Array.isArray(labels) ? labels : [])]
    .filter(Boolean)
    .join(" ");
  if (!combined) {
    return null;
  }
  if (CC_NUMBER_RE.test(combined)) {
    return "cc_number";
  }
  if (OTP_FIELD_RE.test(combined)) {
    return "otp";
  }
  if (SENSITIVE_NAME_RE.test(combined)) {
    return /passw|pwd/iu.test(combined) ? "password" : "sensitive";
  }
  return null;
}

/**
 * Format a safe compact status marker for sensitive fields (#24).
 */
export function formatRedactedMarker(kind, rawValue) {
  const value = String(rawValue ?? "");
  const filled = value.length > 0;
  if (kind === "password") {
    return filled ? "[password filled]" : "[password empty]";
  }
  if (kind === "cc_number") {
    const digits = value.replace(/\D+/gu, "");
    if (digits.length >= 8) {
      return `[cc-number •••• ${digits.slice(-4)}]`;
    }
    return filled ? "[cc-number filled]" : "[cc-number empty]";
  }
  const label = String(kind || "sensitive").replace(/_/gu, "-");
  return filled ? `[${label} filled]` : `[${label} empty]`;
}

function isValidCalendarDate(year, month, day) {
  if (year < 1 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

function isValidTimeParts(hh, mm, ss = 0) {
  return hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59 && ss >= 0 && ss <= 59;
}

function isoWeeksInYear(year) {
  const jan1Day = new Date(Date.UTC(year, 0, 1)).getUTCDay(); // 0=Sun..4=Thu
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || (year % 400 === 0);
  return (jan1Day === 4 || (isLeap && jan1Day === 3)) ? 53 : 52;
}

/**
 * Validate input value for date/time/datetime-local/month/week/color/range controls (#20).
 */
export function validateDirectInputValue(type, rawValue, { min = null, max = null } = {}) {
  const lower = String(type ?? "").toLowerCase();
  const value = String(rawValue ?? "").trim();

  if (lower === "date") {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(value);
    if (!m || !isValidCalendarDate(Number(m[1]), Number(m[2]), Number(m[3]))) {
      return { ok: false, outcome: "invalid_format", expected: "YYYY-MM-DD", detail: `Invalid date "${value}"; expected YYYY-MM-DD` };
    }
    return { ok: true, normalized: value };
  }
  if (lower === "time") {
    const m = /^(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/u.exec(value);
    if (!m || !isValidTimeParts(Number(m[1]), Number(m[2]), m[3] ? Number(m[3]) : 0)) {
      return { ok: false, outcome: "invalid_format", expected: "HH:MM or HH:MM:SS", detail: `Invalid time "${value}"; expected HH:MM or HH:MM:SS` };
    }
    return { ok: true, normalized: value };
  }
  if (lower === "datetime-local") {
    const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/u.exec(value);
    if (!m || !isValidCalendarDate(Number(m[1]), Number(m[2]), Number(m[3])) ||
        !isValidTimeParts(Number(m[4]), Number(m[5]), m[6] ? Number(m[6]) : 0)) {
      return { ok: false, outcome: "invalid_format", expected: "YYYY-MM-DDTHH:MM", detail: `Invalid datetime-local "${value}"; expected YYYY-MM-DDTHH:MM` };
    }
    const normalized = value.replace(" ", "T");
    return { ok: true, normalized };
  }
  if (lower === "month") {
    const m = /^(\d{4})-(\d{2})$/u.exec(value);
    const month = m ? Number(m[2]) : 0;
    if (!m || Number(m[1]) < 1 || month < 1 || month > 12) {
      return { ok: false, outcome: "invalid_format", expected: "YYYY-MM", detail: `Invalid month "${value}"; expected YYYY-MM` };
    }
    return { ok: true, normalized: value };
  }
  if (lower === "week") {
    const m = /^(\d{4})-W(\d{2})$/u.exec(value);
    const yr = m ? Number(m[1]) : 0;
    const wk = m ? Number(m[2]) : 0;
    const maxWeek = yr >= 1 ? isoWeeksInYear(yr) : 52;
    if (!m || yr < 1 || wk < 1 || wk > maxWeek) {
      return { ok: false, outcome: "invalid_format", expected: "YYYY-Www", detail: `Invalid week "${value}"; expected YYYY-Www (1..${maxWeek} for ${yr || "year"})` };
    }
    return { ok: true, normalized: value };
  }
  if (lower === "color") {
    if (!/^#[0-9a-f]{6}$/iu.test(value)) {
      return { ok: false, outcome: "invalid_format", expected: "#rrggbb", detail: `Invalid color "${value}"; expected #rrggbb` };
    }
    return { ok: true, normalized: value.toLowerCase() };
  }
  if (lower === "range") {
    if (!value || !/^[+-]?(?:\d+\.?\d*|\.\d+)$/u.test(value)) {
      return { ok: false, outcome: "invalid_format", expected: "finite number", detail: `Invalid range value "${value}"; expected a number` };
    }
    const num = Number(value);
    if (!Number.isFinite(num)) {
      return { ok: false, outcome: "invalid_format", expected: "finite number", detail: `Invalid range value "${value}"` };
    }
    const minNum = (min !== null && min !== "" && min !== undefined) ? Number(min) : null;
    const maxNum = (max !== null && max !== "" && max !== undefined) ? Number(max) : null;
    if (minNum !== null && Number.isFinite(minNum) && num < minNum) {
      return { ok: false, outcome: "invalid_format", expected: `number >= ${minNum}`, detail: `Range value ${num} is below min ${minNum}` };
    }
    if (maxNum !== null && Number.isFinite(maxNum) && num > maxNum) {
      return { ok: false, outcome: "invalid_format", expected: `number <= ${maxNum}`, detail: `Range value ${num} exceeds max ${maxNum}` };
    }
    return { ok: true, normalized: String(num) };
  }
  return { ok: true, normalized: value };
}

function isUnnamedGroup(node) {
  return (node.role === "group" || node.role === "generic") && !node.name && !node.text && !node.interactive && !node.editable;
}

function boxIntersectsViewport(box, viewport) {
  if (!box || !viewport) {
    return true;
  }
  const x = Array.isArray(box) ? box[0] : (box.x ?? box.left ?? 0);
  const y = Array.isArray(box) ? box[1] : (box.y ?? box.top ?? 0);
  const w = Array.isArray(box) ? box[2] : (box.width ?? 0);
  const h = Array.isArray(box) ? box[3] : (box.height ?? 0);
  const vw = Number(viewport.width ?? 0);
  const vh = Number(viewport.height ?? 0);
  if (vw <= 0 || vh <= 0) {
    return true;
  }
  return x < vw && (x + w) > 0 && y < vh && (y + h) > 0;
}

/**
 * Prune empty [group]/[generic] wrappers, flatten unnamed wrapper chains by
 * splicing kept descendants directly into their nearest kept ancestor,
 * and apply viewport_only & role filters (#21, #38, #41).
 */
function pruneAndFilterNode(node, { interactiveOnly, viewportOnly, viewport, roleSet, isRoot = false }) {
  if (!node || typeof node !== "object") {
    return [];
  }
  const rawChildren = Array.isArray(node.children) ? node.children : [];
  const children = [];
  for (const child of rawChildren) {
    const kept = pruneAndFilterNode(child, { interactiveOnly, viewportOnly, viewport, roleSet, isRoot: false });
    for (const item of kept) {
      children.push(item);
    }
  }

  const keepSelfByInteractive = !interactiveOnly || node.interactive || node.editable || node.role === "frame" || node.role === "frame-document";
  const keepSelfByViewport = !viewportOnly || !node.box || boxIntersectsViewport(node.box, viewport);
  const keepSelfByRole = !roleSet || roleSet.has(String(node.role ?? "").toLowerCase());
  const selfKept = isRoot || (!isUnnamedGroup(node) && keepSelfByInteractive && keepSelfByViewport && keepSelfByRole);

  if (!selfKept) {
    return children;
  }

  return [{
    ...node,
    children,
  }];
}

function assignPrioritizedBudget(root, maxNodes) {
  // Collect all meaningful nodes in DFS order, then prioritize interactive/editable
  // nodes first so small max_nodes budgets always include form controls (#21).
  const all = [];
  const collect = (node, parent) => {
    if (!node) return;
    all.push({ node, parent, order: all.length });
    for (const child of node.children ?? []) {
      collect(child, node);
    }
  };
  collect(root, null);

  const countMeaningful = all.filter(item => item.order > 0 && !isUnnamedGroup(item.node)).length;
  if (maxNodes === 0) {
    return { tree: { ...root, children: [] }, emitted: 0, total: countMeaningful, omitted: countMeaningful, truncated: countMeaningful > 0 };
  }
  if (!Number.isSafeInteger(maxNodes) || maxNodes < 0 || countMeaningful <= maxNodes) {
    return { tree: root, emitted: countMeaningful, total: countMeaningful, omitted: 0, truncated: false };
  }

  const interactiveItems = [];
  const otherItems = [];
  for (const item of all) {
    if (item.order === 0 || isUnnamedGroup(item.node)) {
      continue;
    }
    if (item.node.interactive || item.node.editable) {
      interactiveItems.push(item);
    } else {
      otherItems.push(item);
    }
  }

  const selected = new Set([root]);
  let emitted = 0;
  for (const item of [...interactiveItems, ...otherItems]) {
    if (emitted >= maxNodes) {
      break;
    }
    selected.add(item.node);
    emitted++;
  }

  // Rebuild tree retaining only selected nodes, splicing descendants of omitted
  // intermediate ancestors directly into the nearest kept ancestor.
  const rebuild = (node, isRoot = false) => {
    if (!node) return [];
    const keptChildren = [];
    for (const child of node.children ?? []) {
      for (const rebuilt of rebuild(child, false)) {
        keptChildren.push(rebuilt);
      }
    }
    if (isRoot || selected.has(node)) {
      return [{ ...node, children: keptChildren }];
    }
    return keptChildren;
  };

  const tree = rebuild(root, true)[0] ?? { ...root, children: [] };
  const omitted = Math.max(0, countMeaningful - emitted);
  return { tree, emitted, total: countMeaningful, omitted, truncated: omitted > 0 };
}

function compactBoxArray(box) {
  if (!box) return undefined;
  if (Array.isArray(box) && box.length === 4) {
    return box;
  }
  return [
    Math.round(Number(box.x ?? box.left ?? 0)),
    Math.round(Number(box.y ?? box.top ?? 0)),
    Math.round(Number(box.width ?? 0)),
    Math.round(Number(box.height ?? 0)),
  ];
}

function projectNode(node, { includeBoxes = false, fieldSet = null }) {
  if (!node || typeof node !== "object") {
    return null;
  }
  const children = Array.isArray(node.children)
    ? node.children.map(c => projectNode(c, { includeBoxes, fieldSet })).filter(Boolean)
    : [];

  let out;
  if (fieldSet) {
    out = {};
    for (const key of fieldSet) {
      if (key === "box") {
        if (includeBoxes && node.box) {
          out.box = compactBoxArray(node.box);
        }
      } else if (node[key] !== undefined) {
        out[key] = node[key];
      }
    }
    if (children.length) {
      out.children = children;
    }
  } else {
    out = { ...node };
    if (includeBoxes && node.box) {
      out.box = compactBoxArray(node.box);
    } else {
      delete out.box;
    }
    out.children = children;
  }
  return out;
}

/**
 * Full Wave 6 post-processing pipeline for snapshot trees (#21, #38, #41).
 */
export function processSnapshotTree(root, {
  interactiveOnly = false,
  viewportOnly = false,
  viewport = null,
  roles = null,
  includeBoxes = false,
  fields = null,
  maxNodes = 2400,
} = {}) {
  if (!root) {
    return { tree: null, emitted: 0, total: 0, omitted: 0, truncated: false };
  }
  const roleSet = Array.isArray(roles) && roles.length
    ? new Set(roles.map(r => String(r ?? "").trim().toLowerCase()).filter(Boolean))
    : null;
  const fieldSet = Array.isArray(fields) && fields.length
    ? new Set(fields.map(f => String(f ?? "").trim()).filter(Boolean))
    : null;

  const pruned = pruneAndFilterNode(root, {
    interactiveOnly: Boolean(interactiveOnly),
    viewportOnly: Boolean(viewportOnly),
    viewport,
    roleSet,
    isRoot: true,
  })[0] ?? { role: root.role ?? "document", name: root.name ?? "", children: [] };

  const budgeted = assignPrioritizedBudget(pruned, maxNodes);
  const projected = projectNode(budgeted.tree, {
    includeBoxes: Boolean(includeBoxes),
    fieldSet,
  });

  return {
    tree: projected,
    emitted: budgeted.emitted,
    total: budgeted.total,
    omitted: budgeted.omitted,
    truncated: budgeted.truncated,
  };
}

/**
 * Format a single snapshot node into a compact text line (#24, #41, #45).
 */
export function formatCompactLine(node) {
  if (!node) {
    return "";
  }
  const name = node.name || node.text;
  const parts = [];
  if (node.ref) {
    parts.push(node.ref);
  }
  parts.push(`[${node.role}]`);
  if (name) {
    parts.push(JSON.stringify(name));
  }
  if (node.redacted_marker) {
    parts.push(node.redacted_marker);
  } else if (node.value != null && !node.value_redacted && node.input_type !== "password" && String(node.value) !== "") {
    parts.push("val=" + JSON.stringify(node.value));
  }
  if (Array.isArray(node.files) && node.files.length) {
    parts.push("files=" + JSON.stringify(node.files));
  }
  for (const flag of ["checked", "disabled", "selected", "expanded"]) {
    if (node[flag]) {
      parts.push(flag);
    }
  }
  if (Array.isArray(node.box) && node.box.length === 4) {
    parts.push(`@[${node.box.join(",")}]`);
  }
  return parts.join(" ");
}

/**
 * Render a pruned tree to compact indented text without empty [group] lines (#41, #38).
 */
export function renderCompactTree(root, { maxBytes = null } = {}) {
  const lines = [];
  const emittedRefLines = new Map();
  let bytes = 0;
  let truncated = false;
  const byteCap = Number.isSafeInteger(maxBytes) && maxBytes > 0 ? maxBytes : Infinity;

  function append(node, depth) {
    if (!node || truncated) {
      return;
    }
    const skipLine = isUnnamedGroup(node);
    const nextDepth = skipLine ? depth : depth + 1;
    if (!skipLine) {
      const formatted = formatCompactLine(node);
      const line = "  ".repeat(depth) + formatted;
      const lineBytes = encoder.encode(line + "\n").byteLength;
      if (bytes + lineBytes > byteCap && lines.length > 0) {
        truncated = true;
        return;
      }
      lines.push(line);
      if (node.ref) {
        emittedRefLines.set(node.ref, formatted);
      }
      bytes += lineBytes;
    }
    for (const child of node.children ?? []) {
      append(child, nextDepth);
      if (truncated) {
        return;
      }
    }
  }

  append(root, 0);
  return {
    compactTree: lines.join("\n"),
    truncated,
    emittedRefs: emittedRefLines.size,
    emittedRefLines,
  };
}

/**
 * Build a Map<ref, compactLine> for O(N) keyed snapshot diffs (#22).
 */
export function flattenRefLines(root) {
  const map = new Map();
  function walk(node) {
    if (!node || typeof node !== "object") {
      return;
    }
    if (node.ref) {
      map.set(node.ref, formatCompactLine(node));
    }
    for (const child of node.children ?? []) {
      walk(child);
    }
  }
  walk(root);
  return map;
}

/**
 * Compute real keyed diff between two ref->line maps (#22).
 */
export function computeKeyedDiff(prevMap, nextMap) {
  const changes = [];
  for (const [ref, nextLine] of nextMap.entries()) {
    if (!prevMap.has(ref)) {
      changes.push({ op: "add", ref, line: nextLine });
    } else if (prevMap.get(ref) !== nextLine) {
      changes.push({ op: "update", ref, line: nextLine });
    }
  }
  for (const [ref, prevLine] of prevMap.entries()) {
    if (!nextMap.has(ref)) {
      changes.push({ op: "remove", ref, line: prevLine });
    }
  }
  return {
    unchanged: changes.length === 0,
    changes,
  };
}

/**
 * Collapse stray whitespace runs in extracted markdown/text (#42).
 */
export function cleanExtractedMarkdown(raw) {
  return String(raw ?? "")
    .replace(/\r\n?/gu, "\n")
    .split("\n")
    .map(line => line.replace(/[ \t]+/gu, " ").trim())
    .join("\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

/**
 * Slice extracted text honoring exact max_chars and offset without silent clamping (#42).
 */
export function sliceExtractText(fullText, { maxChars = 20000, offset = 0 } = {}) {
  const text = String(fullText ?? "");
  const totalChars = text.length;
  const start = Math.max(0, Math.min(totalChars, Number.isInteger(offset) ? offset : 0));
  const cap = Number.isInteger(maxChars) && maxChars >= 1 ? maxChars : 20000;
  const sliced = text.slice(start, start + cap);
  const end = start + sliced.length;
  const truncated = end < totalChars;
  return {
    text: sliced,
    total_chars: totalChars,
    truncated,
    ...(truncated ? { next_offset: end } : {}),
  };
}
