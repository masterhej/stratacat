// DOM semantics shared by BrandAgent content actors.
// This module intentionally has no sibling-actor dependencies.

import { classifySensitiveField } from "resource:///modules/brandbrowser/core/BrandAgentSnapshot.mjs";

export const MAX_TEXT_LENGTH = 160;
export const MODIFIER_BITS = Object.freeze({
  shift: 1,
  shiftleft: 1,
  shiftright: 1,
  control: 2,
  ctrl: 2,
  controlleft: 2,
  controlright: 2,
  alt: 4,
  altleft: 4,
  altright: 4,
  meta: 8,
  metaleft: 8,
  metaright: 8,
  accel: 0,
});

export const KEY_CODES = Object.freeze({
  Backspace: 8,
  Tab: 9,
  Enter: 13,
  Shift: 16,
  Control: 17,
  Alt: 18,
  Pause: 19,
  CapsLock: 20,
  Escape: 27,
  " ": 32,
  Spacebar: 32,
  PageUp: 33,
  PageDown: 34,
  End: 35,
  Home: 36,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Insert: 45,
  Delete: 46,
});

export const BUTTON_BITS = Object.freeze({
  left: 1,
  middle: 4,
  right: 2,
  back: 8,
  forward: 16,
});

export function numberOrZero(value) {
  const numeric = Number(value ?? 0);
  return Number.isFinite(numeric) ? numeric : 0;
}

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

export function compactText(value, max = MAX_TEXT_LENGTH) {
  const text = String(value ?? "").replace(/\s+/gu, " ").trim();
  return text.length > max ? text.slice(0, max - 1) + "…" : text;
}

export function explicitRole(element) {
  const role = element?.getAttribute?.("role")?.trim().toLowerCase();
  return role ? role.split(/\s+/u)[0] : "";
}

export function inferredRole(element) {
  if (!element) return "generic";
  const explicit = explicitRole(element);
  if (explicit) {
    return explicit;
  }
  const tag = element.localName?.toLowerCase() ?? "";
  if (tag == "a" && element.hasAttribute?.("href")) {
    return "link";
  }
  if (tag == "button") {
    return "button";
  }
  if (tag == "select") {
    return element.multiple ? "listbox" : "combobox";
  }
  if (tag == "textarea") {
    return "textbox";
  }
  if (tag == "option") {
    return "option";
  }
  if (tag == "summary") {
    return "button";
  }
  if (/^h[1-6]$/u.test(tag)) {
    return "heading";
  }
  if (tag == "img") {
    return "img";
  }
  if (tag == "iframe" || tag == "frame") {
    return "frame";
  }
  if (tag == "input") {
    const type = (element.getAttribute?.("type") ?? element.type ?? "text").toLowerCase();
    return {
      button: "button",
      checkbox: "checkbox",
      color: "button",
      date: "textbox",
      "datetime-local": "textbox",
      email: "textbox",
      file: "button",
      image: "button",
      month: "textbox",
      number: "spinbutton",
      password: "textbox",
      radio: "radio",
      range: "slider",
      reset: "button",
      search: "searchbox",
      submit: "button",
      tel: "textbox",
      text: "textbox",
      time: "textbox",
      url: "textbox",
      week: "textbox",
    }[type] ?? "textbox";
  }
  if (tag == "nav") {
    return "navigation";
  }
  if (tag == "main") {
    return "main";
  }
  if (tag == "form") {
    return "form";
  }
  if (tag == "table") {
    return "table";
  }
  if (tag == "ul" || tag == "ol") {
    return "list";
  }
  if (tag == "li") {
    return "listitem";
  }
  return "generic";
}

export function referencedElement(element, id) {
  try {
    const target = element.getRootNode?.()?.getElementById?.(id);
    if (target) return target;
  } catch {}
  try {
    return element.ownerDocument?.getElementById?.(id);
  } catch {
    return null;
  }
}

export function labelsFor(element) {
  const labels = [];
  if (!element) return labels;
  try {
    if (element.labels) {
      for (const label of element.labels) {
        labels.push(label.innerText ?? label.textContent ?? "");
      }
    }
    const aria = element.getAttribute?.("aria-labelledby");
    if (aria) {
      for (const id of aria.split(/\s+/u)) {
        const target = referencedElement(element, id);
        if (target) {
          labels.push(target.innerText ?? target.textContent ?? "");
        }
      }
    }
  } catch (ex) {}
  return labels;
}

export function accessibleName(element) {
  if (!element) return "";
  // Use Gecko's computed name where the accessibility tree is available.
  try {
    const accessible = Services.appinfo.accessibilityEnabled && Cc["@mozilla.org/accessibilityService;1"]
      .getService(Ci.nsIAccessibilityService).getAccessibleFor(element);
    if (accessible?.name) {
      return compactText(accessible.name, 120);
    }
  } catch {}
  const pieces = [
    element.getAttribute?.("aria-label"),
    ...labelsFor(element),
    element.getAttribute?.("alt"),
    element.getAttribute?.("title"),
    element.getAttribute?.("placeholder"),
  ];
  for (const piece of pieces) {
    const text = compactText(piece, 120);
    if (text) {
      return text;
    }
  }
  const tag = element.localName?.toLowerCase() ?? "";
  if (!sensitiveKindFor(element) && (["button", "a", "summary", "option"].includes(tag) || explicitRole(element))) {
    return compactText(safeVisibleText(element, 120, { maxNodes: 160 }), 120);
  }
  return "";
}

export function safeComputedStyle(node) {
  try {
    const view = node?.ownerDocument?.defaultView;
    if (view && typeof view.getComputedStyle === "function") {
      return view.getComputedStyle(node);
    }
  } catch {}
  return node?.style ?? null;
}

export function readableMarkdown(root, refs, limit) {
  let output = "";
  const append = text => { output += text.slice(0, limit - output.length); };
  const newline = () => {
    if (output && !output.endsWith("\n")) {
      append("\n");
    }
  };
  // Traverse iteratively. Inline text stays in its surrounding paragraph.
  let node = root;
  while (node && output.length < limit) {
    let descend = false;
    if (node.nodeType === 3) {
      append(node.data.replace(/\s+/gu, " "));
    } else if (node.nodeType === 1 && !safeMatches(node, "script,style,template,noscript,head") &&
               !hidesSubtree(node, safeComputedStyle(node))) {
      const tag = node.localName;
      if (safeMatches(node, "h1,h2,h3,h4,h5,h6,p,li,br,div,section,tr")) {
        newline();
      }
      if (/^h[1-6]$/u.test(tag)) {
        append("#".repeat(Number(tag[1])) + " ");
      } else if (tag === "li") {
        append("- ");
      } else if ((tag === "td" || tag === "th") && node.cellIndex > 0) {
        append(" | ");
      }
      const ref = refs.get(node);
      if (safeMatches(node, "a[href]")) {
        if (isElementVisible(node)) {
          const text = compactText(safeVisibleText(node, limit) || accessibleName(node), limit);
          append(`[${text}](${node.href})${ref ? " " + ref : ""}`);
        }
      } else if (safeMatches(node, "button,input,textarea,select") || (node.isContentEditable && isSensitiveField(node))) {
        if (isElementVisible(node)) {
          append(`[${inferredRole(node)} ${accessibleName(node)}]${ref ? " " + ref : ""}`);
        }
      } else {
        descend = true;
      }
    }
    if (descend && node.firstChild) {
      node = node.firstChild;
      continue;
    }
    while (node !== root && !node.nextSibling) {
      node = node.parentNode;
      if (safeMatches(node, "p,li,div,section,h1,h2,h3,h4,h5,h6,tr")) {
        newline();
      }
    }
    node = node === root ? null : node.nextSibling;
  }
  return output.trim();
}

export function elementBox(element) {
  try {
    const rect = element.getBoundingClientRect();
    return {
      x: rect.x,
      y: rect.y,
      width: rect.width,
      height: rect.height,
      left: rect.left,
      top: rect.top,
      right: rect.right,
      bottom: rect.bottom,
    };
  } catch (ex) {
    return { x: 0, y: 0, width: 0, height: 0, left: 0, top: 0, right: 0, bottom: 0 };
  }
}

export function safeMatches(element, selector) {
  try {
    return !!element?.matches?.(selector);
  } catch {
    return false;
  }
}

export function hidesSubtree(element, style, { includeInert = false } = {}) {
  const selector = includeInert ? "[hidden], [aria-hidden='true']" : "[hidden], [aria-hidden='true'], [inert]";
  return safeMatches(element, selector) || style?.display === "none" ||
    !!element?.hidden || element?.getAttribute?.("aria-hidden") === "true" || (!includeInert && !!element?.inert);
}

export function hasVisibleBox(style, box) {
  return style?.visibility !== "hidden" && style?.visibility !== "collapse" &&
    box.width > 0 && box.height > 0;
}

export function isElementVisible(element, { includeInert = false } = {}) {
  if (!element) return false;
  const hasView = Boolean(element?.ownerDocument?.defaultView);
  for (let node = element; node; node = node.parentElement ?? node.getRootNode?.()?.host) {
    if (hidesSubtree(node, safeComputedStyle(node), { includeInert })) {
      return false;
    }
  }
  if (!hasView) {
    // Detached DOMParser documents (e.g. fetchPage HTML extraction) have no layout view.
    const style = safeComputedStyle(element);
    return style?.visibility !== "hidden" && style?.visibility !== "collapse";
  }
  return hasVisibleBox(safeComputedStyle(element), elementBox(element));
}

export function isEditableElement(element) {
  const tag = element?.localName?.toLowerCase() ?? "";
  if (element?.isContentEditable) {
    return true;
  }
  if (tag == "textarea") {
    return !element.disabled && !element.readOnly;
  }
  if (tag != "input") {
    return false;
  }
  const type = (element.getAttribute?.("type") ?? element.type ?? "text").toLowerCase();
  return !element.disabled && !element.readOnly && [
    "color",
    "date",
    "datetime-local",
    "email",
    "month",
    "number",
    "password",
    "range",
    "search",
    "tel",
    "text",
    "time",
    "url",
    "week",
  ].includes(type);
}

export function isInteractiveElement(element) {
  return !!element && !element.disabled && hasInteractiveSemantics(element);
}

export function isControlCandidate(element) {
  return !!element && (hasInteractiveSemantics(element) || explicitRole(element) === "listbox");
}

function hasInteractiveSemantics(element) {
  const tag = element.localName?.toLowerCase() ?? "";
  const role = inferredRole(element);
  return (
    (tag == "a" && element.hasAttribute?.("href")) ||
    ["button", "select", "textarea", "summary", "option"].includes(tag) ||
    tag == "input" ||
    element.isContentEditable ||
    element.hasAttribute?.("onclick") ||
    element.hasAttribute?.("tabindex") ||
    ["button", "checkbox", "combobox", "link", "menuitem", "option", "radio", "slider", "spinbutton", "switch", "tab", "textbox"].includes(role)
  );
}

export function isEffectivelyDisabled(element) {
  if (element?.disabled || safeMatches(element, ":disabled") ||
      element?.getAttribute?.("aria-disabled") === "true") {
    return true;
  }
  for (let node = element; node; node = node.parentElement ?? node.getRootNode?.()?.host) {
    if (node.inert || node.hasAttribute?.("inert")) return true;
  }
  return false;
}

function ariaState(element, attr) {
  const value = element?.getAttribute?.(attr);
  if (value === "mixed") return value;
  if (value === "true" || value === "false") return value === "true";
  return undefined;
}

export function ariaCheckedState(element) {
  if (element?.indeterminate) return "mixed";
  const state = ariaState(element, "aria-checked");
  if (state !== undefined) return state;
  if (element?.localName === "input" && ["checkbox", "radio"].includes((element.type || element.getAttribute?.("type"))?.toLowerCase())) {
    return !!element.checked;
  }
  return undefined;
}

export function ariaPressedState(element) {
  return ariaState(element, "aria-pressed");
}

export function hasInvalidMarker(element) {
  return element?.getAttribute?.("aria-invalid") === "true" || safeMatches(element, ":user-invalid");
}

export function isFieldInvalid(element) {
  return hasInvalidMarker(element) || element?.validity?.valid === false;
}

function referencedText(element, attr, max) {
  const ids = element?.getAttribute?.(attr)?.trim();
  if (!ids) return "";
  const parts = [];
  for (const id of ids.split(/\s+/u, 8)) {
    const target = referencedElement(element, id);
    if (target) parts.push(safeVisibleText(target, max, { includeHidden: true, maxNodes: 64 }));
  }
  return compactText(parts.join(" "), max);
}

export function describedByText(element, max = 120) {
  return referencedText(element, "aria-describedby", max);
}

export function errorMessageText(element, max = 160) {
  return referencedText(element, "aria-errormessage", max);
}

export function passiveValidationMessage(element) {
  return errorMessageText(element)
    || compactText(element?.validationMessage)
    || (hasInvalidMarker(element) ? describedByText(element, 160) : "");
}

export function imagePreviewMeta(element) {
  if (!element) return null;
  const box = elementBox(element);
  const src = element.currentSrc || element.src || element.getAttribute?.("src") || "";
  const naturalWidth = numberOrZero(element.naturalWidth);
  return {
    alt: compactText(element.alt ?? element.getAttribute?.("alt")),
    natural_width: naturalWidth,
    natural_height: numberOrZero(element.naturalHeight),
    width: numberOrZero(element.width ?? box.width),
    height: numberOrZero(element.height ?? box.height),
    complete: !!element.complete,
    broken: !!element.complete && !naturalWidth,
    src_scheme: /^[a-z][a-z0-9+.-]*:/iu.exec(src)?.[0].toLowerCase() ?? "",
  };
}

export function classifyControlWidget(element) {
  if (!element) return "native";
  if (fileInput(element)) return "file";
  if (element.localName === "select") return "native";
  if (explicitRole(element) === "combobox" || explicitRole(element) === "listbox") return "aria_combobox";
  if (element.isContentEditable) return "richtext";
  if (["date", "datetime-local", "time", "month", "week"].includes(String(element.type ?? element.getAttribute?.("type") ?? "").toLowerCase())) return "date_picker";
  return "native";
}

export function describeElement(element) {
  if (!element) {
    return "nothing";
  }
  const tag = element.localName?.toLowerCase() ?? element.nodeName?.toLowerCase() ?? "node";
  const id = element.id ? `#${element.id}` : "";
  const classes = typeof element.className == "string" && element.className.trim()
    ? "." + element.className.trim().split(/\s+/u).slice(0, 3).join(".")
    : "";
  return `${tag}${id}${classes}`;
}

export function modifierBits(modifiers, win = null) {
  if (modifiers == null) {
    return 0;
  }
  if (typeof modifiers == "number") {
    return modifiers;
  }
  const names = Array.isArray(modifiers)
    ? modifiers
    : typeof modifiers == "string"
      ? modifiers.split(/[+, \t]+/u)
      : Object.entries(modifiers).filter(([, enabled]) => enabled).map(([name]) => name);
  let bits = 0;
  for (const raw of names) {
    const name = String(raw ?? "").replace(/[\s_-]+/gu, "").toLowerCase();
    if (!name) {
      continue;
    }
    const utilsValue = win?.windowUtils?.[`MODIFIER_${name.toUpperCase()}`];
    bits |= numberOrZero(utilsValue) || (name === "accel" ? (isMacOS() ? 8 : 2) : MODIFIER_BITS[name]) || 0;
  }
  return bits;
}

export function modifierNames(modifiers) {
  const names = Array.isArray(modifiers)
    ? modifiers
    : typeof modifiers == "string"
      ? modifiers.split(/[+, \t]+/u)
      : modifiers && typeof modifiers == "object"
        ? Object.entries(modifiers).filter(([, enabled]) => enabled).map(([name]) => name)
        : [];
  const canonical = [];
  for (const raw of names) {
    const name = String(raw ?? "").toLowerCase();
    if (["ctrl", "control", "controlleft", "controlright"].includes(name) && !canonical.includes("Control")) {
      canonical.push("Control");
    } else if (["shift", "shiftleft", "shiftright"].includes(name) && !canonical.includes("Shift")) {
      canonical.push("Shift");
    } else if (["alt", "altleft", "altright"].includes(name) && !canonical.includes("Alt")) {
      canonical.push("Alt");
    } else if (["meta", "cmd", "command", "metaleft", "metaright"].includes(name) && !canonical.includes("Meta")) {
      canonical.push("Meta");
    }
  }
  return canonical;
}

export function keyCodeFor(key) {
  if (Object.hasOwn(KEY_CODES, key)) {
    return KEY_CODES[key];
  }
  if (typeof key == "string" && /^[A-Za-z0-9]$/u.test(key)) {
    return key.toUpperCase().charCodeAt(0);
  }
  return 0;
}

export function codeForKey(key) {
  if (/^[A-Za-z]$/u.test(key)) {
    return "Key" + key.toUpperCase();
  }
  if (/^\d$/u.test(key)) {
    return "Digit" + key;
  }
  if (key == " ") {
    return "Space";
  }
  if (Array.from(key).length === 1) {
    return "";
  }
  return { Control: "ControlLeft", Shift: "ShiftLeft", Alt: "AltLeft", Meta: "MetaLeft" }[key] ?? key;
}

export function inputValue(element) {
  if (!element) {
    return "";
  }
  if (element.isContentEditable) {
    return element.textContent ?? "";
  }
  return "value" in element ? String(element.value ?? "") : (element.textContent ?? "");
}

const brokerFilledElements = new WeakSet();

export function markBrokerFilled(element) {
  if (element && typeof element === "object") {
    try {
      brokerFilledElements.add(element);
    } catch {}
  }
}

export function isBrokerFilled(element) {
  if (!element || typeof element !== "object") {
    return false;
  }
  try {
    return brokerFilledElements.has(element);
  } catch {
    return false;
  }
}

export function sensitiveKindFor(element) {
  if (!element || element.nodeType !== 1) {
    return null;
  }
  if (isBrokerFilled(element)) {
    return "password";
  }
  const tag = element.localName?.toLowerCase() ?? "";
  if (tag !== "input" && tag !== "textarea" && !element.isContentEditable) {
    return null;
  }
  return classifySensitiveField({
    tag,
    type: tag === "input" ? (element.type || element.getAttribute?.("type") || "text") : "",
    autocomplete: element.getAttribute?.("autocomplete") ?? "",
    name: element.getAttribute?.("name") ?? element.name ?? "",
    id: element.id ?? "",
    ariaLabel: element.getAttribute?.("aria-label") ?? "",
    labels: labelsFor(element),
  });
}

export function isSensitiveField(element) {
  return Boolean(sensitiveKindFor(element));
}

export function safeVisibleText(root, maxChars = 65536, { includeHidden = false, maxNodes = Infinity } = {}) {
  if (!root || root.nodeType !== 1 || isSensitiveField(root)) {
    return "";
  }
  const chunks = [];
  let len = 0;
  const walk = node => {
    if (!node || len >= maxChars || maxNodes-- <= 0) {
      return;
    }
    if (node.nodeType === 3) {
      const s = String(node.data ?? "");
      if (s) {
        const clipped = s.slice(0, maxChars - len);
        chunks.push(clipped);
        len += clipped.length;
      }
      return;
    }
    if (node.nodeType !== 1) {
      return;
    }
    const tag = node.localName?.toLowerCase() ?? "";
    if (["script", "style", "noscript", "template", "head", "svg", "textarea", "input", "select"].includes(tag)) {
      return;
    }
    if (isSensitiveField(node)) {
      return;
    }
    if (!includeHidden) {
      try {
        const style = safeComputedStyle(node);
        if (hidesSubtree(node, style, { includeInert: true })) {
          return;
        }
      } catch {}
    }
    const kids = node.childNodes?.length
      ? node.childNodes
      : (node.children?.length ? node.children : (node.firstChild ? [node.firstChild] : []));
    for (const child of kids) {
      walk(child);
      if (len >= maxChars || maxNodes <= 0) {
        return;
      }
    }
    if (node.shadowRoot?.mode === "open") {
      for (const sc of node.shadowRoot.childNodes ?? node.shadowRoot.children ?? []) {
        walk(sc);
        if (len >= maxChars || maxNodes <= 0) {
          return;
        }
      }
    }
  };
  walk(root);
  return chunks.join(" ").replace(/\s+/gu, " ").trim();
}


export function isMacOS() {
  return globalThis.Services?.appinfo?.OS === "Darwin";
}

export function acceleratorModifierName() {
  return isMacOS() ? "Meta" : "Control";
}

/**
 * Return the deepest visible elements whose own accessible/text content matches
 * needle, traversing light DOM and open shadow roots. Ancestors are suppressed
 * when a descendant is a more specific match.
 */
export function findDeepestTextMatches(root, needle, { visibleOnly = true, includeAccessibleName = true } = {}) {
  const wanted = String(needle ?? "").toLowerCase();
  if (!root || !wanted) {
    return [];
  }
  const scan = node => {
    if (!node || node.nodeType !== 1) {
      return [];
    }
    const childMatches = [];
    const children = [
      ...Array.from(node.children ?? []),
      ...(node.shadowRoot?.mode === "open" ? Array.from(node.shadowRoot.children ?? []) : []),
    ];
    for (const child of children) {
      childMatches.push(...scan(child));
    }
    if (childMatches.length) {
      return childMatches;
    }
    if (visibleOnly && !isElementVisible(node)) {
      return [];
    }
    const text = safeVisibleText(node, 8192, { includeHidden: !visibleOnly }).toLowerCase();
    const accName = includeAccessibleName ? String(accessibleName(node) ?? "").toLowerCase() : "";
    return text.includes(wanted) || accName.includes(wanted) ? [node] : [];
  };
  return scan(root);
}

/** Set a form control value through the native platform setter when available. */
export function setNativeControlValue(element, value, win = element?.ownerDocument?.defaultView) {
  const normalized = String(value ?? "");
  const tag = element?.localName?.toLowerCase() ?? "";
  if ((element?.isContentEditable || element?.getAttribute?.("contenteditable") === "true" || element?.getAttribute?.("contenteditable") === "") &&
      tag !== "input" && tag !== "textarea") {
    element.textContent = normalized;
    return;
  }
  const proto = tag === "textarea"
    ? win?.HTMLTextAreaElement?.prototype
    : tag === "input"
      ? win?.HTMLInputElement?.prototype
      : null;
  const nativeSetter = proto ? Object.getOwnPropertyDescriptor(proto, "value")?.set : null;
  if (nativeSetter) {
    nativeSetter.call(element, normalized);
  } else {
    element.value = normalized;
  }
}

export function outboundValue(element, wasSensitive = false) {
  return wasSensitive || isSensitiveField(element) ? "" : inputValue(element);
}

export function inputFailure(element, wasSensitive, error) {
  if (wasSensitive || isSensitiveField(element)) {
    return { outcome: "input_failed", value_after: "" };
  }
  return { outcome: "input_failed", detail: error?.message ?? String(error), value_after: outboundValue(element) };
}

export function expectedInsertion(element, text) {
  const before = inputValue(element);
  if (element.isContentEditable) {
    return null;
  }
  let start = before.length;
  let end = before.length;
  try {
    start = element.selectionStart ?? before.length;
    end = element.selectionEnd ?? before.length;
  } catch {
    // Input types without a text selection use the end of the value.
  }
  return before.slice(0, start) + text + before.slice(end);
}

export function fileInput(element) {
  return element?.localName?.toLowerCase() == "input" &&
    (element.getAttribute?.("type") ?? element.type ?? "").toLowerCase() == "file";
}
