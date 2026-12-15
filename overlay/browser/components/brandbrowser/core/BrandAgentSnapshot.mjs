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
  return (node.role === "group" || node.role === "generic") && !node.name && !node.text && !isSnapshotControlNode(node);
}

function isSnapshotControlNode(node) {
  return node?.control === true || node?.interactive === true || node?.editable === true;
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

  const keepSelfByInteractive = !interactiveOnly || isSnapshotControlNode(node) || node.role === "frame" || node.role === "frame-document";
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

function prioritizedMeaningfulItems(root) {
  const all = [];
  const collect = (node, parent) => {
    if (!node) return;
    all.push({ node, parent, order: all.length });
    for (const child of node.children ?? []) {
      collect(child, node);
    }
  };
  collect(root, null);
  const interactiveItems = [];
  const otherItems = [];
  for (const item of all) {
    if (item.order === 0 || isUnnamedGroup(item.node)) {
      continue;
    }
    if (isSnapshotControlNode(item.node)) {
      interactiveItems.push(item);
    } else {
      otherItems.push(item);
    }
  }
  return [...interactiveItems, ...otherItems];
}

function rebuildSelectedTree(root, selected) {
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
  return rebuild(root, true)[0] ?? { ...root, children: [] };
}

function assignPrioritizedBudget(root, maxNodes, cursor = 0) {
  // Collect meaningful nodes in DFS order, then prioritize interactive/editable
  // nodes first so small max_nodes budgets always include form controls (#21).
  const orderedItems = prioritizedMeaningfulItems(root);
  const total = orderedItems.length;
  const start = Math.max(0, Math.min(total, Number.isSafeInteger(cursor) ? cursor : 0));
  if (maxNodes === 0 || start >= total) {
    const emitted = 0;
    return {
      tree: { ...root, children: [] },
      emitted,
      total,
      omitted: Math.max(0, total - start),
      truncated: total - start > 0,
      cursor: start,
      nextCursor: total - start > 0 ? start : null,
    };
  }

  const remaining = total - start;
  const limit = !Number.isSafeInteger(maxNodes) || maxNodes < 0
    ? remaining
    : Math.min(maxNodes, remaining);
  const selected = new Set([root]);
  let emitted = 0;
  for (const item of orderedItems.slice(start, start + limit)) {
    selected.add(item.node);
    emitted++;
  }
  const tree = rebuildSelectedTree(root, selected);
  const omitted = Math.max(0, total - start - emitted);
  return {
    tree,
    emitted,
    total,
    omitted,
    truncated: omitted > 0,
    cursor: start,
    nextCursor: omitted > 0 ? start + emitted : null,
  };
}

function serializedEnvelopeBytes(tree, envelopeBase = null) {
  try {
    const serialized = envelopeBase && typeof envelopeBase === "object"
      ? JSON.stringify({ ...envelopeBase, tree })
      : JSON.stringify(tree);
    return encoder.encode(serialized ?? "null").byteLength;
  } catch {
    return Number.MAX_SAFE_INTEGER;
  }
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
 * Full snapshot post-processing pipeline (#21, #38, #41). When max_bytes is
 * supplied the measured size is the full serialized envelope (envelopeBase plus
 * the tree), not merely the tree payload. cursor is a deterministic position in
 * the prioritized meaningful-node stream and next_cursor continues that stream.
 */
export function processSnapshotTree(root, {
  interactiveOnly = false,
  viewportOnly = false,
  viewport = null,
  roles = null,
  includeBoxes = false,
  fields = null,
  maxNodes = 2400,
  maxBytes = null,
  max_bytes = maxBytes,
  cursor = 0,
  envelopeBase = null,
  envelope = null,
} = {}) {
  if (!root) {
    return { tree: null, emitted: 0, total: 0, omitted: 0, truncated: false, cursor: 0 };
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

  const normalizedCursor = Number.isSafeInteger(cursor) && cursor >= 0 ? cursor : 0;
  const byteCap = Number.isSafeInteger(max_bytes) && max_bytes > 0 ? max_bytes : null;
  const envelopeFields = envelopeBase ?? envelope ?? null;
  const projectBudget = budgeted => ({
    budgeted,
    projected: projectNode(budgeted.tree, { includeBoxes: Boolean(includeBoxes), fieldSet }),
  });
  const measure = candidate => serializedEnvelopeBytes(candidate.projected, envelopeFields);

  let nodeLimit = Number.isSafeInteger(maxNodes) && maxNodes >= 0 ? maxNodes : 2400;
  let selected = projectBudget(assignPrioritizedBudget(pruned, nodeLimit, normalizedCursor));
  let envelopeBytes = measure(selected);
  let byteTruncated = false;

  if (byteCap && envelopeBytes > byteCap) {
    byteTruncated = true;
    let low = 0;
    let high = Math.max(0, nodeLimit);
    let best = projectBudget(assignPrioritizedBudget(pruned, 0, normalizedCursor));
    let bestBytes = measure(best);
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      const candidate = projectBudget(assignPrioritizedBudget(pruned, mid, normalizedCursor));
      const bytes = measure(candidate);
      if (bytes <= byteCap) {
        best = candidate;
        bestBytes = bytes;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    selected = best;
    envelopeBytes = bestBytes;
  }

  const budgeted = selected.budgeted;
  const omitted = Math.max(0, budgeted.total - budgeted.cursor - budgeted.emitted);
  const nextCursor = omitted > 0 && budgeted.emitted > 0
    ? budgeted.cursor + budgeted.emitted
    : (omitted > 0 ? budgeted.cursor : null);
  return {
    tree: selected.projected,
    emitted: budgeted.emitted,
    total: budgeted.total,
    omitted,
    truncated: Boolean(budgeted.truncated || byteTruncated || omitted > 0),
    byte_truncated: byteTruncated,
    cursor: normalizedCursor,
    ...(nextCursor != null && omitted > 0 ? { next_cursor: nextCursor } : {}),
    envelope_bytes: envelopeBytes,
    max_bytes: byteCap ?? undefined,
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

  // Sparse control state flags. The order keeps legacy checked/disabled/
  // selected/expanded lines byte-compatible when none of the new fields exist.
  if (node.required) {
    parts.push("required");
  }
  if (node.readonly) {
    parts.push("readonly");
  }
  if (node.invalid) {
    parts.push("invalid");
  }
  const role = String(node.role ?? "").toLowerCase();
  const checkable = role === "checkbox" || role === "radio" || role === "switch";
  if (checkable && node.checked === "mixed") {
    parts.push("mixed");
  } else if (node.checked) {
    parts.push("checked");
  } else if (checkable && node.checked === false) {
    parts.push("unchecked");
  }
  if (node.disabled) {
    parts.push("disabled");
  }
  if (node.selected) {
    parts.push("selected");
  }
  if (node.pressed) {
    parts.push("pressed");
  }
  if (node.expanded) {
    parts.push("expanded");
  } else if (node.expanded === false) {
    parts.push("collapsed");
  }
  if (node.cov) {
    parts.push(`cov=${node.cov}`);
  }
  if (node.offscreen) {
    parts.push("offscreen");
  }
  if (node.upload) {
    parts.push(`upload=${node.upload}`);
  }
  if (node.native) {
    parts.push(`native=${node.native}`);
  }
  if (node.accept !== undefined && node.accept !== null && String(node.accept) !== "") {
    const accept = String(node.accept);
    parts.push(`accept=${/\s/u.test(accept) ? JSON.stringify(accept) : accept}`);
  }
  const numericOptionsCount = value => {
    if (value === undefined || value === null || typeof value === "boolean" || (typeof value === "string" && value.trim() === "")) {
      return null;
    }
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  };
  const optionsCount = numericOptionsCount(node.options_count)
    ?? numericOptionsCount(node.optionsCount)
    ?? (Array.isArray(node.options) ? node.options.length : null);
  if (optionsCount !== null) {
    parts.push(`options=${optionsCount}`);
  }

  if (Array.isArray(node.box) && node.box.length === 4) {
    parts.push(`@[${node.box.join(",")}]`);
  }
  return parts.join(" ");
}

function fieldRole(field) {
  if (field?.role) {
    return String(field.role);
  }
  const tag = String(field?.tag ?? "").toLowerCase();
  const type = String(field?.input_type ?? field?.type ?? "").toLowerCase();
  if (type === "checkbox" || type === "radio" || type === "switch") {
    return type;
  }
  if (tag === "select" || field?.widget === "aria_combobox") {
    return "combobox";
  }
  if (tag === "button" || ["button", "submit", "reset", "file"].includes(type)) {
    return "button";
  }
  if (tag === "textarea" || tag === "input" || field?.editable) {
    return "textbox";
  }
  return "control";
}

function compactFormFieldLine(field) {
  const sensitive = Boolean(field?.sensitive || field?.value_redacted || field?.redacted_marker);
  const node = {
    ref: field?.ref,
    role: fieldRole(field),
    name: field?.label ?? field?.name ?? field?.placeholder,
    value: sensitive ? "" : field?.value,
    value_redacted: sensitive,
    redacted_marker: field?.redacted_marker,
    files: field?.files,
    required: field?.required,
    readonly: field?.readonly,
    invalid: field?.invalid,
    disabled: field?.disabled,
    checked: field?.checked,
    pressed: field?.pressed,
    expanded: field?.expanded,
    cov: field?.cov,
    offscreen: field?.offscreen,
    upload: field?.upload ?? field?.via,
    native: field?.native,
    accept: field?.accept,
    options_count: field?.options_count ?? field?.optionsCount ?? (Array.isArray(field?.options) ? field.options.length : undefined),
    input_type: field?.input_type ?? field?.type,
  };
  const line = formatCompactLine(node);
  const type = String(field?.input_type ?? field?.type ?? "").toLowerCase();
  if (!type || type === String(node.role).toLowerCase() || type === "text") {
    return line;
  }
  return line.replace(`[${node.role}]`, `[${node.role}] type=${type}`);
}

function normalizeFormGroups(formsResult) {
  const rawForms = Array.isArray(formsResult)
    ? formsResult
    : Array.isArray(formsResult?.forms)
      ? formsResult.forms
      : [];
  const grouped = rawForms.some(form => Array.isArray(form?.fields) || Array.isArray(form?.controls));
  if (grouped) {
    return rawForms.map((form, index) => ({
      form: form ?? {},
      index,
      fields: Array.isArray(form?.fields)
        ? form.fields
        : Array.isArray(form?.controls)
          ? form.controls
          : [],
    }));
  }

  const groups = new Map();
  for (const field of rawForms) {
    if (!field || typeof field !== "object") {
      continue;
    }
    const formValue = field.form ?? field.form_ref ?? field.formRef ?? field.form_index ?? field.formIndex ?? "default";
    const key = typeof formValue === "object" && formValue !== null
      ? String(formValue.ref ?? formValue.name ?? "default")
      : String(formValue ?? "default");
    if (!groups.has(key)) {
      const form = typeof formValue === "object" && formValue !== null
        ? formValue
        : key !== "default" && key.startsWith("@")
          ? { ref: key }
          : {};
      groups.set(key, { form, index: groups.size, fields: [] });
    }
    groups.get(key).fields.push(field);
  }
  return Array.from(groups.values());
}

/**
 * Render extracted form data as compact grouped text, targeting roughly fifteen
 * tokens per field while preserving refs and action-critical sparse states.
 */
export function formatCompactForms(formsResult) {
  const groups = normalizeFormGroups(formsResult);
  const lines = [];
  for (const group of groups) {
    const form = group.form ?? {};
    const head = ["form"];
    const formRef = form.ref ?? form.form_ref ?? form.formRef;
    const formName = form.name ?? form.label ?? form.id;
    if (formRef) {
      head.push(String(formRef));
    }
    if (formName) {
      head.push(JSON.stringify(String(formName)));
    }
    head.push(`fields=${group.fields.length}`);
    const submitRef = form.submit_ref ?? form.submitRef ?? form.submit;
    if (submitRef) {
      head.push(`submit=${submitRef}`);
    }
    if (form.submit_disabled === true || form.submitDisabled === true) {
      head.push("submit_disabled");
    }
    lines.push(head.join(" "));
    for (const field of group.fields) {
      lines.push(`  ${compactFormFieldLine(field)}`);
    }
  }
  return lines.join("\n");
}

/**
 * Render a pruned tree to compact indented text without empty [group] lines (#41, #38).
 */
export function renderCompactTree(root, { maxBytes = null } = {}) {
  const lines = [];
  const emittedRefLines = new Map();
  let bytes = 0;
  let truncated = false;
  const byteCap = maxBytes === null || maxBytes === undefined
    ? Infinity
    : Number.isSafeInteger(maxBytes) && maxBytes >= 0
      ? maxBytes
      : Infinity;
  const keyFor = (ref, parentRef, ordinal) => JSON.stringify([String(ref ?? ""), String(parentRef ?? ""), Number(ordinal) || 0]);

  function append(node, depth, parentRef = "", ordinal = 0) {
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
      if (byteCap === 0) {
        truncated = true;
        return;
      }
      lines.push(line);
      if (node.ref) {
        const entry = {
          ref: String(node.ref),
          parent_ref: String(parentRef ?? ""),
          ordinal: Number(ordinal) || 0,
          line: formatted,
        };
        emittedRefLines.set(keyFor(entry.ref, entry.parent_ref, entry.ordinal), entry);
      }
      bytes += lineBytes;
    }
    let childOrdinal = 0;
    for (const child of node.children ?? []) {
      append(child, nextDepth, node.ref ?? parentRef, childOrdinal++);
      if (truncated) {
        return;
      }
    }
  }

  append(root, 0, "", 0);
  return {
    compactTree: lines.join("\n"),
    truncated,
    emittedRefs: emittedRefLines.size,
    emittedRefLines,
  };
}

/**
 * Build a structurally keyed Map for O(N) snapshot diffs (#22). The key is
 * (ref, parent_ref, ordinal); the entry value carries that tuple plus the
 * compact line. Including structure in the key makes moves add/remove pairs
 * instead of false in-place updates and avoids relying on a synthetic document
 * fallback when only unreferenced chrome changed.
 */
export function flattenRefLines(root) {
  const map = new Map();
  const keyFor = (ref, parentRef, ordinal) => JSON.stringify([String(ref ?? ""), String(parentRef ?? ""), Number(ordinal) || 0]);
  function walk(node, parentRef = "", ordinal = 0) {
    if (!node || typeof node !== "object") {
      return;
    }
    if (node.ref) {
      const entry = {
        ref: String(node.ref),
        parent_ref: String(parentRef ?? ""),
        ordinal: Number(ordinal) || 0,
        line: formatCompactLine(node),
      };
      map.set(keyFor(entry.ref, entry.parent_ref, entry.ordinal), entry);
    }
    let childOrdinal = 0;
    for (const child of node.children ?? []) {
      walk(child, node.ref ?? parentRef, childOrdinal++);
    }
  }
  walk(root);
  return map;
}

function normalizedDiffEntry(key, value) {
  if (value && typeof value === "object" && Object.hasOwn(value, "line")) {
    return {
      ref: String(value.ref ?? ""),
      parent_ref: String(value.parent_ref ?? ""),
      ordinal: Number(value.ordinal) || 0,
      line: String(value.line ?? ""),
      key,
    };
  }
  // Backward compatibility for callers that still pass Map<ref,line>.
  return {
    ref: String(key),
    parent_ref: "",
    ordinal: 0,
    line: String(value ?? ""),
    key,
  };
}

function diffPayload(op, entry) {
  return {
    op,
    ref: entry.ref,
    parent_ref: entry.parent_ref,
    ordinal: entry.ordinal,
    line: entry.line,
  };
}

/**
 * Compute a true keyed structural diff between two flattened snapshots (#22).
 * No @document sentinel is emitted: if ref-bearing structure is unchanged,
 * changes is legitimately empty even when unrelated envelope metadata changed.
 */
export function computeKeyedDiff(prevMap, nextMap) {
  const prev = new Map();
  const next = new Map();
  for (const [key, value] of prevMap?.entries?.() ?? []) {
    prev.set(key, normalizedDiffEntry(key, value));
  }
  for (const [key, value] of nextMap?.entries?.() ?? []) {
    next.set(key, normalizedDiffEntry(key, value));
  }

  const changes = [];
  for (const [key, nextEntry] of next.entries()) {
    const prevEntry = prev.get(key);
    if (!prevEntry) {
      changes.push(diffPayload("add", nextEntry));
    } else if (prevEntry.line !== nextEntry.line) {
      changes.push(diffPayload("update", nextEntry));
    }
  }
  for (const [key, prevEntry] of prev.entries()) {
    if (!next.has(key)) {
      changes.push(diffPayload("remove", prevEntry));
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
