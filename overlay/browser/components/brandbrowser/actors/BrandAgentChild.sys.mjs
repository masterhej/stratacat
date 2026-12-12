import {
  formatFrameRef,
  isNavigationAllowed,
  isOriginAllowed,
  isSubframeAllowed,
  parseFrameRef,
} from "resource:///modules/brandbrowser/core/BrandAgentProtocol.mjs";
import { detectChallengeInDocument } from "resource:///modules/brandbrowser/core/BrandAgentChallenges.mjs";
import { formatBlockAttribution } from "resource:///modules/brandbrowser/core/BrandAgentObservers.mjs";
import {
  DIRECT_VALUE_INPUT_TYPES,
  classifySensitiveField,
  cleanExtractedMarkdown,
  formatRedactedMarker,
  sliceExtractText,
  validateDirectInputValue,
} from "resource:///modules/brandbrowser/core/BrandAgentSnapshot.mjs";
import {
  scrubSensitiveStringsFromValue,
  truncateEvalResult,
} from "resource:///modules/brandbrowser/core/BrandAgentAdminLogic.mjs";
import { clearTimeout, setTimeout } from "resource://gre/modules/Timer.sys.mjs";

let contentPolicyRegistered = false;

const cp = Ci.nsIContentPolicy;
const mediaTypes = new Set([cp.TYPE_MEDIA, cp.TYPE_FONT, cp.TYPE_IMAGESET, cp.TYPE_IMAGE]);

export function agentContentLoadDecision(uri, info, sharedData = Services.cpmm.sharedData) {
  const type = info?.externalContentPolicyType;
  const isTopDoc = type === cp.TYPE_DOCUMENT;
  const isSubDoc = type === cp.TYPE_SUBDOCUMENT;
  const documentLoad = isTopDoc || isSubDoc;
  if (!info || (!documentLoad && !mediaTypes.has(type))) {
    return cp.ACCEPT;
  }
  const top = (info.targetBrowsingContext ?? info.frameBrowsingContext ?? info.browsingContext)?.top;
  if (!top?.agentJobOwnerId) {
    return cp.ACCEPT;
  }
  const lease = sharedData.get("BrandBrowser:AgentPolicies")?.get(top.agentJobOwnerId);
  if (documentLoad) {
    const now = Date.now();
    if (!lease || now >= lease.expiresAt) {
      return cp.REJECT_REQUEST;
    }
    const sharedOrigin = lease.sharedOrigins?.get?.(top.id);
    const policy = {
      navigateAllow: lease.origins ?? [],
      frameAllow: lease.frameAllow ?? [],
      allowKnownEmbeds: lease.allowKnownEmbeds !== false,
      extraOrigins: lease.extraOrigins ?? [],
      extraOriginsExpiresAt: lease.extraOriginsExpiresAt ?? null,
      sharedOrigins: sharedOrigin ? [sharedOrigin] : [],
    };
    const allowed = isSubDoc
      ? isSubframeAllowed(uri?.spec, policy, now)
      : isNavigationAllowed(uri?.spec, policy, now);
    return allowed ? cp.ACCEPT : cp.REJECT_REQUEST;
  }
  return lease?.blockMediaBrowsers?.has(top.browserId ?? top.id) ? cp.REJECT_REQUEST : cp.ACCEPT;
}

function registerContentPolicy() {
  if (contentPolicyRegistered || Services.appinfo.processType === Ci.nsIXULRuntime.PROCESS_TYPE_DEFAULT) {
    return;
  }
  const policy = {
    QueryInterface: ChromeUtils.generateQI(["nsIContentPolicy"]),
    shouldLoad(uri, info) {
      return agentContentLoadDecision(uri, info);
    },
    shouldProcess(uri, info) {
      return this.shouldLoad(uri, info);
    },
  };
  const contract = "@brandbrowser/agent-content-navigation-policy;1";
  Components.manager.QueryInterface(Ci.nsIComponentRegistrar).registerFactory(
    Components.ID("{392abdce-e857-4a26-b49b-d7c8fe4fd24f}"),
    "Brand Agent Content Navigation Policy", contract, { createInstance: iid => policy.QueryInterface(iid) }
  );
  Services.catMan.addCategoryEntry("content-policy", contract, contract, false, true);
  contentPolicyRegistered = true;
}

const MAX_TEXT_LENGTH = 160;
const MODIFIER_BITS = Object.freeze({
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
  accel: globalThis.Services?.appinfo?.OS === "Darwin" ? 8 : 2,
});

const KEY_CODES = Object.freeze({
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

const BUTTON_BITS = Object.freeze({
  left: 1,
  middle: 4,
  right: 2,
  back: 8,
  forward: 16,
});

function numberOrZero(value) {
  const numeric = Number(value ?? 0);
  return Number.isFinite(numeric) ? numeric : 0;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function compactText(value, max = MAX_TEXT_LENGTH) {
  const text = String(value ?? "").replace(/\s+/gu, " ").trim();
  return text.length > max ? text.slice(0, max - 1) + "…" : text;
}

function explicitRole(element) {
  const role = element.getAttribute?.("role")?.trim().toLowerCase();
  return role ? role.split(/\s+/u)[0] : "";
}

function inferredRole(element) {
  const explicit = explicitRole(element);
  if (explicit) {
    return explicit;
  }
  const tag = element.localName?.toLowerCase() ?? "";
  if (tag == "a" && element.hasAttribute("href")) {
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
    const type = (element.getAttribute("type") ?? "text").toLowerCase();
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

function labelsFor(element) {
  const labels = [];
  try {
    if (element.labels) {
      for (const label of element.labels) {
        labels.push(label.innerText ?? label.textContent ?? "");
      }
    }
    const aria = element.getAttribute?.("aria-labelledby");
    if (aria) {
      for (const id of aria.split(/\s+/u)) {
        const root = element.getRootNode();
        const target = root?.getElementById?.(id) ?? element.ownerDocument?.getElementById?.(id);
        if (target) {
          labels.push(target.innerText ?? target.textContent ?? "");
        }
      }
    }
  } catch (ex) {}
  return labels;
}

function accessibleName(element) {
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
  if (["button", "a", "summary", "option"].includes(tag) || explicitRole(element)) {
    return compactText(element.innerText ?? element.textContent ?? "", 120);
  }
  return "";
}

function readableMarkdown(root, refs, limit) {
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
    } else if (node.nodeType === 1 && !node.matches("script,style,template,noscript,head") &&
               !hidesSubtree(node, node.ownerDocument.defaultView.getComputedStyle(node))) {
      const tag = node.localName;
      if (node.matches("h1,h2,h3,h4,h5,h6,p,li,br,div,section,tr")) {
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
      if (node.matches("a[href]")) {
        if (isElementVisible(node)) {
          const text = compactText(node.innerText || accessibleName(node), limit);
          append(`[${text}](${node.href})${ref ? " " + ref : ""}`);
        }
      } else if (node.matches("button,input,textarea,select") || (node.isContentEditable && isSensitiveField(node))) {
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
      if (node.matches?.("p,li,div,section,h1,h2,h3,h4,h5,h6,tr")) {
        newline();
      }
    }
    node = node === root ? null : node.nextSibling;
  }
  return output.trim();
}

function elementBox(element) {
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

function hidesSubtree(element, style) {
  return element.matches("[hidden], [aria-hidden='true'], [inert]") || style.display === "none";
}

function hasVisibleBox(style, box) {
  return style.visibility !== "hidden" && style.visibility !== "collapse" &&
    box.width > 0 && box.height > 0;
}

function isElementVisible(element) {
  for (let node = element; node; node = node.parentElement ?? node.getRootNode().host) {
    if (hidesSubtree(node, node.ownerDocument.defaultView.getComputedStyle(node))) {
      return false;
    }
  }
  return hasVisibleBox(element.ownerDocument.defaultView.getComputedStyle(element), elementBox(element));
}

function isEditableElement(element) {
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
  const type = (element.getAttribute("type") ?? "text").toLowerCase();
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

function isInteractiveElement(element) {
  if (!element || element.disabled) {
    return false;
  }
  const tag = element.localName?.toLowerCase() ?? "";
  const role = inferredRole(element);
  return (
    (tag == "a" && element.hasAttribute("href")) ||
    ["button", "select", "textarea", "summary", "option"].includes(tag) ||
    tag == "input" ||
    element.isContentEditable ||
    element.hasAttribute("onclick") ||
    element.hasAttribute("tabindex") ||
    ["button", "checkbox", "combobox", "link", "menuitem", "option", "radio", "slider", "spinbutton", "switch", "tab", "textbox"].includes(role)
  );
}

function describeElement(element) {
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

function modifierBits(modifiers, win = null) {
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
    bits |= numberOrZero(utilsValue) || MODIFIER_BITS[name] || 0;
  }
  return bits;
}

function modifierNames(modifiers) {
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

function keyCodeFor(key) {
  if (Object.hasOwn(KEY_CODES, key)) {
    return KEY_CODES[key];
  }
  if (typeof key == "string" && /^[A-Za-z0-9]$/u.test(key)) {
    return key.toUpperCase().charCodeAt(0);
  }
  return 0;
}

function codeForKey(key) {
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

function inputValue(element) {
  if (!element) {
    return "";
  }
  if (element.isContentEditable) {
    return element.textContent ?? "";
  }
  return "value" in element ? String(element.value ?? "") : (element.textContent ?? "");
}

function sensitiveKindFor(element) {
  if (!element || element.nodeType !== 1) {
    return null;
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

function isSensitiveField(element) {
  return Boolean(sensitiveKindFor(element));
}

function safeVisibleText(root, maxChars = 65536) {
  if (!root || root.nodeType !== 1 || isSensitiveField(root)) {
    return "";
  }
  const chunks = [];
  let len = 0;
  const walk = node => {
    if (!node || len >= maxChars) {
      return;
    }
    if (node.nodeType === 3) {
      const s = String(node.data ?? "");
      if (s) {
        chunks.push(s.slice(0, maxChars - len));
        len += s.length;
      }
      return;
    }
    if (node.nodeType !== 1) {
      return;
    }
    const tag = node.localName?.toLowerCase() ?? "";
    if (["script", "style", "noscript", "template", "head", "textarea", "input", "select"].includes(tag)) {
      return;
    }
    if (isSensitiveField(node)) {
      return;
    }
    try {
      const style = node.ownerDocument?.defaultView?.getComputedStyle?.(node);
      if (style && hidesSubtree(node, style)) {
        return;
      }
    } catch {}
    const kids = node.childNodes?.length
      ? Array.from(node.childNodes)
      : (node.children?.length ? Array.from(node.children) : (node.firstChild ? [node.firstChild] : []));
    for (const child of kids) {
      walk(child);
      if (len >= maxChars) {
        return;
      }
    }
    if (node.shadowRoot?.mode === "open") {
      for (const sc of Array.from(node.shadowRoot.children ?? [])) {
        walk(sc);
        if (len >= maxChars) {
          return;
        }
      }
    }
  };
  walk(root);
  return chunks.join(" ").replace(/\s+/gu, " ").trim();
}

function ensureRefState(actor, leaseEpoch = 0) {
  if (!actor._refs) {
    actor._refs = new Map();
  }
  if (!actor._stableRefs) {
    actor._stableRefs = new Map();
  }
  if (!actor._elementIds) {
    actor._elementIds = new WeakMap();
  }
  if (!actor._usedElementIndices) {
    actor._usedElementIndices = new Set();
  }
  if (!Number.isSafeInteger(actor._nextLocalElementIndex) || actor._nextLocalElementIndex < 1) {
    actor._nextLocalElementIndex = 1;
  }
  if (actor._refRegistry === undefined) {
    actor._refRegistry = typeof FinalizationRegistry === "function"
      ? new FinalizationRegistry(refKey => {
          const entry = actor._stableRefs?.get(refKey);
          if (entry && !entry.weak?.deref?.()) {
            actor._stableRefs.delete(refKey);
          }
        })
      : null;
  }
  const epoch = numberOrZero(leaseEpoch);
  if (epoch > 0) {
    if (actor._leaseEpoch && actor._leaseEpoch !== epoch) {
      actor._refs.clear();
      actor._stableRefs.clear();
      actor._elementIds = new WeakMap();
      actor._usedElementIndices.clear();
      actor._nextLocalElementIndex = 1;
    }
    actor._leaseEpoch = epoch;
  }
}

const UNSAFE_PROP_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function extractStructuredData(doc, root, maxChars) {
  const jsonLd = [];
  const meta = Object.create(null);
  const microdata = [];
  let remaining = Math.max(1, maxChars);
  const take = value => {
    const text = String(value ?? "").slice(0, remaining);
    remaining = Math.max(0, remaining - Math.max(1, text.length));
    return text;
  };
  const setSafe = (target, rawKey, rawVal) => {
    const safeKey = take(rawKey);
    if (!safeKey || UNSAFE_PROP_KEYS.has(safeKey)) {
      return;
    }
    Object.defineProperty(target, safeKey, {
      value: take(rawVal),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  };
  try {
    for (const script of Array.from(doc?.querySelectorAll?.('script[type="application/ld+json"]') ?? [])) {
      if (!remaining) break;
      const raw = String(script.textContent ?? "").trim();
      if (!raw) continue;
      try {
        const parsed = JSON.parse(raw);
        const serialized = JSON.stringify(parsed);
        if (serialized.length <= remaining) {
          remaining -= serialized.length;
          jsonLd.push(parsed);
        } else {
          jsonLd.push({ truncated: true, preview: take(serialized) });
        }
      } catch {
        jsonLd.push({ raw: take(raw) });
      }
    }
  } catch {}
  try {
    for (const el of Array.from(doc?.querySelectorAll?.('meta[property^="og:"], meta[name^="twitter:"], meta[name="description"]') ?? [])) {
      if (!remaining) break;
      const key = el.getAttribute("property") || el.getAttribute("name");
      const content = el.getAttribute("content");
      if (key && content) {
        setSafe(meta, key, content);
      }
    }
    const canonical = doc?.querySelector?.('link[rel="canonical"]')?.getAttribute?.("href");
    if (canonical && remaining) {
      setSafe(meta, "canonical", canonical);
    }
  } catch {}
  try {
    for (const scope of Array.from((root ?? doc)?.querySelectorAll?.("[itemscope][itemtype]") ?? [])) {
      if (!remaining) break;
      const props = Object.create(null);
      const item = { type: take(scope.getAttribute("itemtype")), props };
      for (const prop of Array.from(scope.querySelectorAll?.("[itemprop]") ?? [])) {
        if (!remaining) break;
        const propName = prop.getAttribute("itemprop");
        const val = prop.getAttribute("content") ?? prop.getAttribute("href") ?? prop.innerText ?? prop.textContent ?? "";
        if (propName) {
          setSafe(props, propName, compactText(val, 240));
        }
      }
      microdata.push({ type: item.type, props: { ...props } });
    }
  } catch {}
  return {
    data: { json_ld: jsonLd, meta: { ...meta }, microdata },
    truncated: remaining === 0,
  };
}

function outboundValue(element, wasSensitive = false) {
  return wasSensitive || isSensitiveField(element) ? "" : inputValue(element);
}

function inputFailure(element, wasSensitive, error) {
  if (wasSensitive || isSensitiveField(element)) {
    return { outcome: "input_failed", value_after: "" };
  }
  return { outcome: "input_failed", detail: error?.message ?? String(error), value_after: outboundValue(element) };
}

function expectedInsertion(element, text) {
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

function fileInput(element) {
  return element?.localName?.toLowerCase() == "input" &&
    (element.getAttribute("type") ?? "").toLowerCase() == "file";
}

export class BrandAgentChild extends JSWindowActorChild {
  constructor() {
    super();
    this._refs = new Map();
    this._stableRefs = new Map();
    this._elementIds = new WeakMap();
    this._usedElementIndices = new Set();
    this._nextLocalElementIndex = 1;
    this._leaseEpoch = 0;
    this._refRegistry = undefined;
    this._heldMouseButtons = 0;
    this._heldModifierKeys = new Set();
    this._consoleCaptureActive = false;
    this._consoleObserver = null;
    this._onWindowError = null;
    this._onUnhandledRejection = null;
  }

  handleEvent(event) {
    // A live document may be adopted without another DOMWindowCreated event.
    registerContentPolicy();
    this._ensureConsoleCapture();
    if (
      event?.type === "DOMContentLoaded" &&
      this.browsingContext &&
      this.browsingContext === this.browsingContext.top &&
      numberOrZero(this.browsingContext.agentJobOwnerId) > 0
    ) {
      try {
        this.sendAsyncMessage("BrandAgent:DOMContentLoaded", {
          url: this.win?.document?.location?.href ?? "",
          title: this.win?.document?.title ?? "",
        });
      } catch {}
    }
  }

  _ensureConsoleCapture() {
    if (this._consoleCaptureActive) {
      return;
    }
    const owner = numberOrZero(this.browsingContext?.top?.agentJobOwnerId);
    if (!owner) {
      return;
    }
    const win = this.win;
    const innerId = this.innerWindowId;
    if (!win || !innerId) {
      return;
    }
    this._consoleCaptureActive = true;
    const formatArg = arg => {
      if (typeof arg === "string") {
        return arg;
      }
      if (arg === null || arg === undefined || typeof arg !== "object") {
        return String(arg);
      }
      try {
        return JSON.stringify(arg);
      } catch {
        try {
          return String(arg);
        } catch {
          return "[object]";
        }
      }
    };
    const emitConsole = payload => {
      try {
        this.sendAsyncMessage("BrandAgent:ConsoleEvent", payload);
      } catch {}
    };
    this._consoleObserver = subject => {
      try {
        if (!numberOrZero(this.browsingContext?.top?.agentJobOwnerId)) {
          this._teardownConsoleCapture();
          return;
        }
        const msg = subject?.wrappedJSObject ?? subject;
        if (!msg || numberOrZero(msg.innerID) !== this.innerWindowId) {
          return;
        }
        const args = Array.isArray(msg.arguments)
          ? msg.arguments
          : msg.arguments
            ? Array.from(msg.arguments)
            : [];
        const text = args.map(formatArg).join(" ");
        emitConsole({
          level: String(msg.level ?? "log"),
          text,
          source: String(msg.filename ?? ""),
          line: numberOrZero(msg.lineNumber),
          column: numberOrZero(msg.columnNumber),
          timestamp: Number(msg.timeStamp) || Date.now(),
        });
      } catch {}
    };
    try {
      Services.obs.addObserver(this._consoleObserver, "console-api-log-event");
    } catch {}
    this._onWindowError = event => {
      try {
        if (!numberOrZero(this.browsingContext?.top?.agentJobOwnerId)) {
          this._teardownConsoleCapture();
          return;
        }
        emitConsole({
          level: "error",
          text: String(event?.message ?? event?.error?.message ?? "Uncaught error"),
          source: String(event?.filename ?? ""),
          line: numberOrZero(event?.lineno),
          column: numberOrZero(event?.colno),
          timestamp: Date.now(),
          stack: String(event?.error?.stack ?? ""),
        });
      } catch {}
    };
    this._onUnhandledRejection = event => {
      try {
        if (!numberOrZero(this.browsingContext?.top?.agentJobOwnerId)) {
          this._teardownConsoleCapture();
          return;
        }
        const reason = event?.reason;
        const text = typeof reason?.message === "string"
          ? reason.message
          : formatArg(reason ?? "Unhandled promise rejection");
        emitConsole({
          level: "error",
          text: `UnhandledRejection: ${text}`,
          source: String(win?.document?.location?.href ?? ""),
          line: 0,
          column: 0,
          timestamp: Date.now(),
          stack: String(reason?.stack ?? ""),
        });
      } catch {}
    };
    try {
      win.addEventListener("error", this._onWindowError, true);
      win.addEventListener("unhandledrejection", this._onUnhandledRejection, true);
    } catch {}
  }

  _teardownConsoleCapture() {
    if (!this._consoleCaptureActive) {
      return;
    }
    this._consoleCaptureActive = false;
    if (this._consoleObserver) {
      try {
        Services.obs.removeObserver(this._consoleObserver, "console-api-log-event");
      } catch {}
      this._consoleObserver = null;
    }
    try {
      const win = this.win;
      if (win && this._onWindowError) {
        win.removeEventListener("error", this._onWindowError, true);
      }
      if (win && this._onUnhandledRejection) {
        win.removeEventListener("unhandledrejection", this._onUnhandledRejection, true);
      }
    } catch {}
    this._onWindowError = null;
    this._onUnhandledRejection = null;
  }

  get win() {
    return this.contentWindow ?? this.document?.defaultView ?? null;
  }

  get innerWindowId() {
    return numberOrZero(
      this.manager?.innerWindowId ??
        this.win?.windowGlobalChild?.innerWindowId ??
        this.browsingContext?.id,
    );
  }

  get principalOrigin() {
    try {
      return String(this.win?.document?.nodePrincipal?.origin ?? "");
    } catch (ex) {
      return "";
    }
  }

  receiveMessage(message) {
    const args = message.data ?? {};
    if (!args.jobOwnerId || this.browsingContext?.top?.agentJobOwnerId !== args.jobOwnerId) {
      return { outcome: "lease_revoked" };
    }
    if (args.leaseEpoch) {
      ensureRefState(this, args.leaseEpoch);
    }
    registerContentPolicy();
    this._ensureConsoleCapture();
    switch (message.name) {
      case "BrandAgent:CaptureSnapshot":
        return this.captureSnapshot(args);
      case "BrandAgent:ExtractPage":
        return this.extractPage(args);
      case "BrandAgent:CancelFetch":
        this._fetchController?.abort();
        return { outcome: "done" };
      case "BrandAgent:FetchPage":
        return this.fetchPage(args);
      case "BrandAgent:SnapshotMetadata":
        return this.snapshotMetadata();
      case "BrandAgent:ArmPickerObserver":
        return this.armPickerObserver(args);
      case "BrandAgent:ClearPickerObserver":
        this.clearPickerObserver(args);
        return { outcome: "done" };
      case "BrandAgent:PrepareTarget":
        return this.prepareTarget(args);
      case "BrandAgent:VerifyFrameHit":
        return this.verifyFrameHit(args);
      case "BrandAgent:ProjectFrameBox":
        return this.projectFrameBox(args);
      case "BrandAgent:Click":
        return this.click(args);
      case "BrandAgent:Hover":
        return this.hover(args);
      case "BrandAgent:Drag":
        return this.drag(args);
      case "BrandAgent:Scroll":
        return this.scroll(args);
      case "BrandAgent:Fill":
        return this.fill(args);
      case "BrandAgent:PressSequentially":
        return this.pressSequentially(args);
      case "BrandAgent:InsertText":
        return this.insertText(args);
      case "BrandAgent:PressKey":
        return this.pressKey(args);
      case "BrandAgent:SelectOption":
        return this.selectOption(args);
      case "BrandAgent:DirectUpload":
        return this.directUpload(args);
      case "BrandAgent:InspectRef":
        return this.inspectRef(args);
      case "BrandAgent:PageState":
        return this.pageState(args);
      case "BrandAgent:DetectChallenge":
        return { outcome: "ready", challenge: detectChallengeInDocument(this.win?.document) };
      case "BrandAgent:MatchSelector":
        return this.matchSelector(args);
      case "BrandAgent:FindElements":
        return this.findElements(args);
      case "BrandAgent:ScrollDimensions":
        return this.scrollDimensions();
      case "BrandAgent:EvaluateScript":
        return this.evaluateScript(args);
      case "BrandAgent:InspectSecretTarget":
        return this.inspectSecretTarget(args);
      case "BrandAgent:FillSecretValue":
        return this.fillSecretValue(args);
      case "BrandAgent:BindFrameElement":
        return this.bindFrameElement(args);
      case "BrandAgent:ReleaseInput":
        return this.releaseInput(args);
      default:
        return undefined;
    }
  }

  _refFor(element, frameIndex, elementIndex, snapshotGen, refs, leaseEpoch = 0) {
    ensureRefState(this, leaseEpoch);
    const ref = formatFrameRef(frameIndex, elementIndex);
    if (!refs) {
      return ref;
    }
    const entry = {
      weak: new WeakRef(element),
      innerWindowId: this.innerWindowId,
      snapshotGen,
      frameIndex,
      elementIndex,
      leaseEpoch: numberOrZero(leaseEpoch || this._leaseEpoch),
    };
    refs.set(ref, entry);
    if (!this._stableRefs.has(ref)) {
      try {
        this._refRegistry?.register(element, ref);
      } catch {}
    }
    this._stableRefs.set(ref, entry);
    return ref;
  }

  resolveRef(ref, { expectedSnapshotGen = 0, leaseEpoch = 0 } = {}) {
    ensureRefState(this, leaseEpoch);
    const raw = String(ref ?? "");
    const parsed = parseFrameRef(raw);
    const canonical = parsed ? formatFrameRef(parsed.frameIndex, parsed.elementIndex) : raw;
    const entry =
      this._stableRefs.get(canonical) ??
      this._stableRefs.get(raw) ??
      this._refs.get(expectedSnapshotGen)?.get(canonical) ??
      this._refs.get(expectedSnapshotGen)?.get(raw) ??
      null;
    const element = entry?.weak?.deref?.() ?? null;
    const targetEpoch = numberOrZero(leaseEpoch || this._leaseEpoch);
    if (
      !entry ||
      !element ||
      !element.isConnected ||
      entry.innerWindowId !== this.innerWindowId ||
      (targetEpoch && entry.leaseEpoch && entry.leaseEpoch !== targetEpoch)
    ) {
      if (entry && (!element || !element.isConnected || entry.innerWindowId !== this.innerWindowId)) {
        this._stableRefs.delete(canonical);
      }
      return { element: null, outcome: "stale_ref" };
    }
    return { element, entry, outcome: "ready" };
  }

  extractPage({
    scope_ref,
    expectedSnapshotGen = 0,
    leaseEpoch = 0,
    mode = "markdown",
    max_chars = 20000,
    offset = 0,
    mode_budgets = null,
  } = {}) {
    ensureRefState(this, leaseEpoch);
    const doc = this.win?.document;
    const root = scope_ref
      ? this.resolveRef(scope_ref, { expectedSnapshotGen, leaseEpoch }).element
      : doc?.body ?? doc?.documentElement;
    if (!root) {
      return { outcome: scope_ref ? "stale_ref" : "navigated" };
    }
    const cookieNames = [];
    try {
      for (const pair of doc.cookie.split(";")) {
        const separator = pair.indexOf("=");
        if (separator > 0) {
          const name = pair.slice(0, separator).trim();
          if (name) {
            cookieNames.push(name);
          }
        }
      }
    } catch {
      // Sandboxed documents may have no cookie access.
    }
    const result = {
      outcome: "done",
      url: doc.location.href,
      title: doc.title,
      cookie_names: [...new Set(cookieNames)],
    };
    const refs = new WeakMap();
    for (const [ref, entry] of this._stableRefs ?? []) {
      const element = entry?.weak?.deref?.();
      if (element && element.isConnected && entry.innerWindowId === this.innerWindowId) {
        refs.set(element, ref);
      }
    }
    for (const [ref, entry] of this._refs?.get?.(expectedSnapshotGen) ?? []) {
      const element = entry?.weak?.deref?.();
      if (element && !refs.has(element)) {
        refs.set(element, ref);
      }
    }

    const requestedMaxChars = Number.isInteger(max_chars) && max_chars >= 1 ? max_chars : 20000;
    const requestedOffset = Number.isInteger(offset) && offset >= 0 ? offset : 0;
    const modes = mode === "all"
      ? (mode_budgets && typeof mode_budgets === "object"
          ? Object.keys(mode_budgets).filter(k => ["markdown", "text", "links", "forms", "tables", "structured"].includes(k))
          : ["markdown", "text", "links", "forms", "tables"])
      : [mode];
    if (!modes.length) {
      modes.push("markdown", "text", "links", "forms", "tables");
    }

    const perModeLimit = kind => {
      if (mode === "all" && mode_budgets && Number.isInteger(mode_budgets[kind]) && mode_budgets[kind] >= 1) {
        return mode_budgets[kind];
      }
      return Math.max(1, Math.floor(requestedMaxChars / modes.length));
    };

    const MAX_CAPTURE_CEILING = 500000;
    let anyTruncated = false;
    let totalChars = 0;
    let nextOffset = undefined;

    for (const kind of modes) {
      const limit = perModeLimit(kind);
      if (kind === "text") {
        const raw = String(root.innerText ?? root.textContent ?? "");
        const full = raw.length > MAX_CAPTURE_CEILING ? raw.slice(0, MAX_CAPTURE_CEILING) : raw;
        const sliced = sliceExtractText(full, { maxChars: limit, offset: mode === "text" ? requestedOffset : 0 });
        result.text = sliced.text;
        totalChars += sliced.total_chars;
        if (sliced.truncated || raw.length > MAX_CAPTURE_CEILING) {
          anyTruncated = true;
          if (mode === "text" && sliced.next_offset != null) {
            nextOffset = sliced.next_offset;
          }
        }
        continue;
      }
      if (kind === "markdown") {
        const rawMd = readableMarkdown(root, refs, MAX_CAPTURE_CEILING);
        const cleaned = cleanExtractedMarkdown(rawMd);
        const sliced = sliceExtractText(cleaned, { maxChars: limit, offset: mode === "markdown" ? requestedOffset : 0 });
        result.markdown = sliced.text;
        totalChars += sliced.total_chars;
        if (sliced.truncated || rawMd.length >= MAX_CAPTURE_CEILING) {
          anyTruncated = true;
          if (mode === "markdown" && sliced.next_offset != null) {
            nextOffset = sliced.next_offset;
          }
        }
        continue;
      }
      if (kind === "structured") {
        const extracted = extractStructuredData(doc, root, limit);
        result.structured = extracted.data;
        const serializedLen = JSON.stringify(extracted.data).length;
        totalChars += serializedLen;
        if (extracted.truncated) {
          anyTruncated = true;
        }
        continue;
      }

      let remaining = limit;
      let kindTruncated = false;
      const take = value => {
        const str = String(value ?? "");
        if (str.length > remaining) {
          kindTruncated = true;
        }
        const text = str.slice(0, remaining);
        remaining = Math.max(0, remaining - Math.max(1, text.length));
        return text;
      };
      const selector = { links: "a[href]", forms: "input,textarea,select,button", tables: "table" }[kind];
      const entries = result[kind] = [];
      const matches = doc.createTreeWalker(root, this.win.NodeFilter.SHOW_ELEMENT);
      for (let el = root; el; el = matches.nextNode()) {
        if (!el.matches(selector) || !isElementVisible(el)) {
          continue;
        }
        if (!remaining) {
          kindTruncated = true;
          break;
        }
        if (kind === "links") {
          entries.push({ text: take(el.innerText || accessibleName(el)), href: take(el.href) });
        } else if (kind === "forms") {
          const options = [];
          const field = {
            ref: refs.get(el) ?? null,
            tag: el.localName,
            label: take(accessibleName(el)),
            type: take(el.type),
            name: take(el.name),
            value: take(outboundValue(el)),
            checked: !!el.checked,
            options,
          };
          if (fileInput(el)) {
            field.files = Array.from(el.files ?? [], f => take(f.name)).filter(Boolean);
          }
          for (const option of el.options ?? []) {
            if (!remaining) {
              kindTruncated = true;
              break;
            }
            options.push({ label: take(option.label), value: take(option.value), selected: option.selected });
          }
          entries.push(field);
        } else {
          const rows = [];
          entries.push({ caption: take(el.caption?.innerText), rows });
          for (const row of el.rows ?? []) {
            if (!remaining) {
              kindTruncated = true;
              break;
            }
            remaining--;
            const cells = [];
            for (const cell of row.cells) {
              if (!remaining) {
                kindTruncated = true;
                break;
              }
              cells.push(take(cell.innerText));
            }
            rows.push(cells);
          }
        }
      }
      totalChars += JSON.stringify(entries).length;
      if (kindTruncated) {
        anyTruncated = true;
      }
    }

    result.total_chars = totalChars;
    result.truncated = anyTruncated;
    if (nextOffset != null) {
      result.next_offset = nextOffset;
    }
    return result;
  }

  async fetchPage({ url, method = "GET", headers = {}, body, cache = "default",
    response_type = "text", format = "extracted", mode = null, max_bytes = 262144,
    timeout_ms = null, allowedOrigins, expiresAt, userContextId }) {
    if (!isOriginAllowed(url, allowedOrigins) || !/^https?:\/\//iu.test(url)) {
      const blocked = formatBlockAttribution({ url, stage: "fetch" });
      return { outcome: "blocked", ...blocked, blocked };
    }
    const win = this.win;
    const attrs = win?.document?.nodePrincipal?.originAttributes;
    if (!attrs || attrs.userContextId !== userContextId || attrs.privateBrowsingId || Date.now() >= expiresAt) {
      return { outcome: "lease_revoked" };
    }
    const controller = this._fetchController = new win.AbortController();
    const maxBudget = Math.max(1, expiresAt - Date.now());
    const effectiveTimeout = timeout_ms != null
      ? Math.max(1, Math.min(maxBudget, Number(timeout_ms) || maxBudget))
      : maxBudget;
    const timer = setTimeout(() => controller.abort(), effectiveTimeout);
    try {
      // Construct the request in this content global. Gecko supplies its principal,
      // origin attributes, cache partition, and cookie jar.
      const response = await win.fetch(url, {
        method, headers: Object.entries(headers), body, cache, credentials: "include",
        mode: "cors", redirect: "manual", signal: controller.signal,
      });
      if (response.type === "opaqueredirect" || response.redirected ||
          [301, 302, 303, 307, 308].includes(response.status) ||
          !isOriginAllowed(response.url, allowedOrigins) || !/^https?:\/\//iu.test(response.url)) {
        let targetUrl = response.url || url;
        const loc = response.headers?.get?.("location");
        if (loc) {
          try {
            targetUrl = new URL(loc, url).href;
          } catch {
            targetUrl = loc;
          }
        }
        const isRedirect = response.type === "opaqueredirect" || response.redirected ||
          [301, 302, 303, 307, 308].includes(response.status);
        const stage = isRedirect ? "redirect" : "fetch";
        const reason = response.type === "opaqueredirect" && !loc ? "redirect_blocked" : null;
        const blocked = formatBlockAttribution({ url: targetUrl, reason, stage });
        return { outcome: "blocked", ...blocked, blocked };
      }
      const headerList = response.headers ? [...response.headers] : [];
      const contentType = response.headers?.get?.("content-type") ??
        headerList.find(([name]) => /^content-type$/iu.test(name))?.[1] ?? "";
      const isRaw = format === "raw" || mode === "raw";
      const result = {
        outcome: "done", status: response.status, status_text: response.statusText, ok: response.ok,
        url: response.url, content_type: contentType,
        headers: Object.fromEntries(headerList.filter(([name]) =>
          !/^set-cookie2?$/iu.test(name))), body: null, json: null, truncated: false,
      };
      if (response_type === "headers_only" || !response.body) {
        return result;
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const chunks = [];
      let remaining = clamp(max_bytes, 1, 2097152);
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        chunks.push(decoder.decode(value.subarray(0, remaining), { stream: true }));
        remaining -= value.byteLength;
        if (remaining < 0) {
          result.truncated = true;
          break;
        }
      }
      chunks.push(decoder.decode());
      result.body = chunks.join("");
      if ((response_type === "json" || (isRaw && /\bjson\b/iu.test(contentType))) && !result.truncated) {
        try {
          result.json = JSON.parse(result.body);
        } catch {
          if (response_type === "json") {
            result.outcome = "invalid_json";
          }
        }
      }
      return result;
    } catch (error) {
      return { outcome: controller.signal.aborted ? "timeout" : "fetch_failed", detail: error.message };
    } finally {
      clearTimeout(timer);
      controller.abort();
      this._fetchController = null;
    }
  }

  snapshotMetadata() {
    const win = this.win;
    return {
      url: win.document.location.href,
      title: win.document.title,
      viewport: {
        width: win.innerWidth,
        height: win.innerHeight,
        scroll_x: win.scrollX,
        scroll_y: win.scrollY,
        device_pixel_ratio: win.devicePixelRatio,
      },
    };
  }

  async captureSnapshot({
    frameIndex = 0,
    firstElementIndex = 1,
    snapshotGen = 1,
    previousGen = 0,
    leaseEpoch = 0,
    scopeRef = null,
    interactive_only = false,
    interactiveOnly = interactive_only,
    maxNodes = 2400,
    maxDepth = 16,
  } = {}) {
    ensureRefState(this, leaseEpoch);
    const win = this.win;
    const document = win?.document ?? this.document;
    if (!document) {
      return {
        url: "about:blank",
        title: "",
        tree: null,
        refs_count: 0,
        nodes_visited: 0,
        frames: [],
        truncated: false,
      };
    }
    const root = scopeRef
      ? this.resolveRef(scopeRef, { expectedSnapshotGen: previousGen, leaseEpoch }).element
      : document.documentElement;
    if (scopeRef && (!root || !isElementVisible(root))) {
      return { outcome: "stale_ref" };
    }
    // Generation zero is the read-only screenshot annotation pass.
    // Stable WeakRef bindings in _stableRefs persist across snapshots until the
    // element detaches, the document navigates, or leaseEpoch changes (#21).
    const refs = snapshotGen ? new Map() : null;
    if (refs) {
      for (const gen of this._refs.keys()) {
        if (gen !== previousGen) {
          this._refs.delete(gen);
        }
      }
      this._refs.set(snapshotGen, refs);
    }
    const state = {
      scopeElement: scopeRef ? root : null,
      nextElementIndex: Math.max(this._nextLocalElementIndex, Number(firstElementIndex) || 1),
      nodes: 0,
      refs,
      leaseEpoch: numberOrZero(leaseEpoch || this._leaseEpoch),
      maxNodes,
      maxDepth: Math.max(1, Number(maxDepth) || 16),
      truncated: maxNodes === 0,
      frames: [],
      frameOrdinal: 0,
    };
    const serializeChildren = (node, depth) => {
      const children = [];
      if (!node || state.nodes >= state.maxNodes) {
        state.truncated ||= state.nodes >= state.maxNodes;
        return children;
      }
      const pushNodes = (list) => {
        for (const child of Array.from(list ?? [])) {
          if (state.nodes >= state.maxNodes) {
            state.truncated = true;
            break;
          }
          const serialized = this._serializeElement(child, depth, {
            frameIndex,
            snapshotGen,
            interactiveOnly,
            state,
            serializeChildren,
          });
          if (serialized) {
            children.push(serialized);
          }
        }
      };
      if (node.shadowRoot?.mode === "open") {
        pushNodes(node.shadowRoot.children);
      }
      pushNodes(node.children);
      return children;
    };

    const roots = [];
    if (root && maxNodes > 0) {
      const serialized = this._serializeElement(root, 0, {
        frameIndex,
        snapshotGen,
        interactiveOnly,
        state,
        serializeChildren,
      });
      if (serialized) {
        roots.push(serialized);
      }
    }

    const challenge = detectChallengeInDocument(document);
    return {
      ...this.snapshotMetadata(),
      ready_state: document.readyState,
      tree: scopeRef ? roots[0] ?? null : {
        role: "document",
        name: document.title ?? "",
        children: roots,
      },
      refs_count: refs?.size ?? 0,
      nodes_visited: state.nodes,
      frames: state.frames,
      truncated: state.truncated,
      ...(challenge ? { challenge } : {}),
      browsing_context_id: this.browsingContext.id,
      inner_window_id: this.innerWindowId,
      principal_origin: this.principalOrigin,
    };
  }

  _serializeElement(element, depth, context) {
    const { frameIndex, snapshotGen, interactiveOnly, state, serializeChildren } = context;
    if (!element || element.nodeType != 1 || depth > state.maxDepth) {
      if (depth > state.maxDepth) {
        state.truncated = true;
      }
      return null;
    }
    const tag = element.localName?.toLowerCase() ?? "";
    if (["script", "style", "noscript", "template", "meta", "link", "base"].includes(tag)) {
      return null;
    }
    state.nodes++;
    const style = element.ownerDocument.defaultView.getComputedStyle(element);
    if (hidesSubtree(element, style)) {
      return null;
    }
    const children = serializeChildren(element, depth + 1);
    const box = elementBox(element);
    if (!hasVisibleBox(style, box)) {
      return children.length ? { role: "group", name: "", children, depth } : null;
    }
    const role = inferredRole(element);
    const interactive = isInteractiveElement(element);
    const isFrame = tag === "iframe" || tag === "frame";
    const sensitiveKind = sensitiveKindFor(element);
    const text = sensitiveKind
      ? ""
      : compactText(
          !element.childElementCount || interactive || explicitRole(element) || ["button", "a", "summary", "option", "label"].includes(tag)
            ? element.innerText ?? element.textContent ?? ""
            : "",
        );
    const meaningful =
      interactive || text || role !== "generic" ||
      explicitRole(element) ||
      ["form", "img", "input", "select", "textarea", "iframe", "frame", "details", "label"].includes(tag) ||
      children.length > 0;
    if (!meaningful && element !== state.scopeElement) {
      return children.length
        ? { role: "group", name: "", children, depth }
        : null;
    }
    if (interactiveOnly && element !== state.scopeElement && !interactive && !isEditableElement(element) && !isFrame) {
      return children.length
        ? { role: "group", name: "", children, depth }
        : null;
    }

    ensureRefState(this, state.leaseEpoch);
    let elementIndex = this._elementIds.get(element);
    if (elementIndex === undefined) {
      while (this._usedElementIndices.has(state.nextElementIndex)) {
        state.nextElementIndex++;
      }
      elementIndex = state.nextElementIndex++;
      if (state.refs) {
        this._elementIds.set(element, elementIndex);
        this._usedElementIndices.add(elementIndex);
        this._nextLocalElementIndex = Math.max(this._nextLocalElementIndex, elementIndex + 1);
      }
    } else if (state.refs) {
      this._usedElementIndices.add(elementIndex);
    }
    const ref = this._refFor(element, frameIndex, elementIndex, snapshotGen, state.refs, state.leaseEpoch);
    const type = tag == "input" ? (element.getAttribute("type") ?? "text").toLowerCase() : "";
    const node = {
      ref,
      frame_index: frameIndex,
      element_index: elementIndex,
      tag,
      role,
      name: accessibleName(element),
      labels: labelsFor(element).map(label => compactText(label)),
      text,
      depth,
      interactive,
      editable: isEditableElement(element),
      disabled: !!element.disabled || element.getAttribute("aria-disabled") == "true",
      hidden: false,
      box,
      children,
    };
    if (element.id) {
      node.id = String(element.id);
    }
    if (element.getAttribute("data-testid")) {
      node.test_id = element.getAttribute("data-testid");
    }
    if (tag == "a" && element.getAttribute("href")) {
      node.href = element.href;
    }
    if (tag == "input" || tag == "textarea" || tag == "select") {
      node.input_type = type;
      if (sensitiveKind) {
        node.value_redacted = true;
        node.value = "";
        node.redacted_marker = formatRedactedMarker(sensitiveKind, inputValue(element));
      } else if (tag === "input" && type === "file") {
        node.value = "";
        node.files = Array.from(element.files ?? [], f => f.name).filter(Boolean);
      } else {
        node.value = tag == "select"
          ? Array.from(element.selectedOptions ?? [], option => option.value)
          : inputValue(element);
      }
      node.checked = !!element.checked;
      node.placeholder = element.getAttribute("placeholder") ?? "";
      node.required = !!element.required;
      node.readonly = !!element.readOnly;
      node.multiple = !!element.multiple;
    }
    if (element.isContentEditable) {
      if (sensitiveKind) {
        node.value_redacted = true;
        node.value = "";
        node.redacted_marker = formatRedactedMarker(sensitiveKind, inputValue(element));
      } else {
        node.value = outboundValue(element);
      }
    }
    if (element.getAttribute("aria-expanded") != null) {
      node.expanded = element.getAttribute("aria-expanded") == "true";
    } else if (tag == "details") {
      node.expanded = !!element.open;
    }
    if (element.getAttribute("aria-selected") != null) {
      node.selected = element.getAttribute("aria-selected") == "true";
    } else if (tag == "option") {
      node.selected = !!element.selected;
    }
    if (isFrame) {
      const ordinal = state.frameOrdinal++;
      let browsingContextId = 0;
      try {
        browsingContextId = numberOrZero(
          element.frameLoader?.browsingContext?.id ?? element.browsingContext?.id,
        );
      } catch (ex) {}
      node.frame_ordinal = ordinal;
      node.browsing_context_id = browsingContextId;
      state.frames.push({
        ordinal,
        ref,
        box,
        browsingContextId,
        browsing_context_id: browsingContextId,
      });
    }
    return node;
  }

  async _nextFrame(win) {
    await new Promise((resolve) => {
      let frame;
      const timeout = setTimeout(() => {
        try {
          if (frame != null) {
            win?.cancelAnimationFrame?.(frame);
          }
        } catch {}
        resolve();
      }, 50);
      try {
        frame = win?.requestAnimationFrame?.(() => {
          clearTimeout(timeout);
          resolve();
        });
      } catch {
        // A closing window can reject animation callbacks. Keep the timeout.
      }
    });
  }

  scrollElementIntoView(element) {
    try {
      element.scrollIntoView({ behavior: "instant", block: "center", inline: "center" });
    } catch (ex) {
      try {
        element.scrollIntoView(false);
      } catch (ignored) {}
    }
  }

  async prepareTarget({ ref = null, x = null, y = null, expectedSnapshotGen = 0, leaseEpoch = 0, verified = null, useViewportCenter = false } = {}) {
    const win = this.win;
    if (!win) {
      return { outcome: "navigated", detail: "content window is gone" };
    }
    let element = null;
    let point = useViewportCenter && x == null && y == null
      ? { x: win.innerWidth / 2, y: win.innerHeight / 2 }
      : { x, y };
    if (ref) {
      const resolved = this.resolveRef(ref, { expectedSnapshotGen, leaseEpoch });
      if (!resolved.element) {
        return { outcome: "stale_ref" };
      }
      element = resolved.element;
      if (!verified) {
        this.scrollElementIntoView(element);
        await this._nextFrame(win);
      }
      const rect = element.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) {
        return { outcome: "not_visible", detail: `${describeElement(element)} has no visible box` };
      }
      point = {
        x: clamp(rect.left + rect.width / 2, 0, Math.max(0, win.innerWidth - 1)),
        y: clamp(rect.top + rect.height / 2, 0, Math.max(0, win.innerHeight - 1)),
      };
      if (element.disabled || element.getAttribute("aria-disabled") == "true") {
        return { outcome: "not_interactable", detail: `${describeElement(element)} is disabled` };
      }
      if (verified && (point.x !== verified.x || point.y !== verified.y)) {
        return { outcome: "occluded", detail: "target moved during hit testing" };
      }
      const occlusion = this.occlusionDetail(element, point.x, point.y);
      if (occlusion) {
        return { outcome: "occluded", detail: occlusion, x: point.x, y: point.y };
      }
    } else if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) {
      return { outcome: "invalid_target", detail: "missing ref or coordinates" };
    } else {
      point.x = clamp(point.x, 0, Math.max(0, win.innerWidth - 1));
      point.y = clamp(point.y, 0, Math.max(0, win.innerHeight - 1));
      let hit = win.document.elementFromPoint(point.x, point.y);
      while (hit?.shadowRoot) {
        const inner = hit.shadowRoot.elementFromPoint(point.x, point.y);
        if (!inner || inner === hit) {
          break;
        }
        hit = inner;
      }
      if (hit?.localName === "iframe" || hit?.localName === "frame") {
        return { outcome: "occluded", detail: "target a reference inside the frame" };
      }
    }
    return {
      outcome: "ready",
      x: point.x,
      y: point.y,
      browsing_context_id: this.browsingContext.id,
      inner_window_id: this.innerWindowId,
      principal_origin: this.principalOrigin,
      is_file_input: fileInput(element),
      multiple: !!element?.multiple,
      tag: element?.localName?.toLowerCase() ?? "",
      rect: element ? elementBox(element) : null,
    };
  }

  occlusionDetail(target, x, y) {
    const document = this.win?.document;
    if (!document) {
      return "document is gone";
    }
    let candidate = target;
    while (candidate) {
      const root = candidate.getRootNode();
      const hit = root.elementsFromPoint(x, y)[0];
      if (!hit || !(candidate === hit || candidate.contains(hit))) {
        return `${describeElement(hit)} covers ${describeElement(candidate)}`;
      }
      candidate = root.host;
    }
    return "";
  }

  _embeddingFrame({ browsingContextId, ref, expectedSnapshotGen }) {
    const frame = this.resolveRef(ref, { expectedSnapshotGen }).element;
    const context = frame?.frameLoader?.browsingContext ?? frame?.browsingContext;
    return context?.id === browsingContextId ? frame : null;
  }

  projectFrameBox({ box, ...identity }) {
    const frame = this._embeddingFrame(identity);
    if (!frame) {
      return { outcome: "stale_ref" };
    }
    this.scrollElementIntoView(frame);
    const [quad] = frame.getBoxQuads({ box: "content" });
    const width = frame.clientWidth;
    const height = frame.clientHeight;
    const left = Math.max(0, box.x);
    const top = Math.max(0, box.y);
    const right = Math.min(width, box.x + box.width);
    const bottom = Math.min(height, box.y + box.height);
    if (!quad || right <= left || bottom <= top) {
      return { outcome: "not_visible" };
    }
    const points = [[left, top], [right, top], [right, bottom], [left, bottom]]
      .map(([x, y]) => ({
        x: quad.p1.x + x / width * (quad.p2.x - quad.p1.x) + y / height * (quad.p4.x - quad.p1.x),
        y: quad.p1.y + x / width * (quad.p2.y - quad.p1.y) + y / height * (quad.p4.y - quad.p1.y),
      }));
    const xs = points.map(point => point.x);
    const ys = points.map(point => point.y);
    const x = Math.min(...xs);
    const y = Math.min(...ys);
    return { outcome: "ready", box: { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y } };
  }

  verifyFrameHit({ x, y, ...identity }) {
    const frame = this._embeddingFrame(identity);
    if (!frame) {
      return { outcome: "stale_ref", detail: "embedding frame changed" };
    }
    this.scrollElementIntoView(frame);
    const [quad] = frame.getBoxQuads({ box: "content" });
    const u = x / frame.clientWidth;
    const v = y / frame.clientHeight;
    if (!quad || !(u >= 0 && v >= 0 && u < 1 && v < 1)) {
      return { outcome: "occluded", detail: "target clipped by embedding frame" };
    }
    // Transform a viewport point into the embedding document's coordinates.
    const px = quad.p1.x + u * (quad.p2.x - quad.p1.x) + v * (quad.p4.x - quad.p1.x);
    const py = quad.p1.y + u * (quad.p2.y - quad.p1.y) + v * (quad.p4.y - quad.p1.y);
    const detail = this.occlusionDetail(frame, px, py);
    return detail ? { outcome: "occluded", detail } : { outcome: "ready", x: px, y: py };
  }

  _mouseData({
    button = "left",
    clickCount = 0,
    modifiers = 0,
    buttons = undefined,
  } = {}) {
    const win = this.win;
    const buttonNumber = typeof button == "number"
      ? button
      : { left: 0, middle: 1, right: 2, back: 3, forward: 4 }[String(button).toLowerCase()] ?? 0;
    return {
      button: buttonNumber,
      buttons: buttons ?? (buttonNumber == 0 ? 1 : buttonNumber == 1 ? 4 : buttonNumber == 2 ? 2 : 0),
      clickCount,
      inputSource: win?.MouseEvent?.MOZ_SOURCE_MOUSE ?? 1,
      modifiers: modifierBits(modifiers, win),
    };
  }

  _synthesizeMouse(type, x, y, data = {}) {
    const win = this.win;
    const options = {
      isDOMEventSynthesized: true,
      isWidgetEventSynthesized: false,
      isAsyncEnabled: false,
      toWindow: true,
    };
    if (typeof win?.synthesizeMouseEvent == "function") {
      return win.synthesizeMouseEvent(type, x, y, data, options);
    }
    const utils = win?.windowUtils;
    if (utils?.sendMouseEvent) {
      return utils.sendMouseEvent(
        type,
        x,
        y,
        data.button ?? 0,
        data.clickCount ?? 0,
        data.modifiers ?? 0,
        false,
        0,
        data.inputSource ?? 1,
        true,
      );
    }
    throw new Error("Trusted mouse synthesis is unavailable");
  }

  armPickerObserver({ actionId, leaseEpoch, expiresAt }) {
    this.clearPickerObserver();
    if (!actionId || !leaseEpoch || !(expiresAt > Date.now())) {
      return { outcome: "chooser_cancelled" };
    }
    const observer = input => {
      if (input?.ownerDocument !== this.document || !fileInput(input)) {
        return;
      }
      this.clearPickerObserver();
      if (Date.now() < expiresAt) {
        this.sendAsyncMessage("BrandAgent:PickerOpening", { actionId, leaseEpoch });
      }
    };
    Services.obs.addObserver(observer, "file-input-picker-opening");
    const timer = setTimeout(() => this.clearPickerObserver({ actionId, leaseEpoch }), expiresAt - Date.now());
    this._pickerObserver = { observer, timer, actionId, leaseEpoch, expiresAt };
    return { outcome: "ready" };
  }

  clearPickerObserver(identity) {
    const active = this._pickerObserver;
    if (!active || (identity && (identity.actionId !== active.actionId || identity.leaseEpoch !== active.leaseEpoch))) {
      return;
    }
    this._pickerObserver = null;
    clearTimeout(active.timer);
    Services.obs.removeObserver(active.observer, "file-input-picker-opening");
  }

  didDestroy() {
    this._fetchController?.abort();
    this.clearPickerObserver();
    this._teardownConsoleCapture();
  }

  async click({ ref = null, x = null, y = null, button = "left", click_count = 1, clickCount = click_count, modifiers = 0, verifiedStart, expectedSnapshotGen = 0 } = {}) {
    let target = await this.prepareTarget({ ref, x, y, expectedSnapshotGen, verified: verifiedStart });
    if (target.outcome != "ready") {
      return target;
    }
    const count = Math.max(1, Math.min(3, Number(clickCount) || 1));
    const buttons = BUTTON_BITS[String(button).toLowerCase()] ?? 1;
    try {
      this._synthesizeMouse("mousemove", target.x, target.y, this._mouseData({ modifiers, buttons: 0 }));
      this._lastMouseX = target.x;
      this._lastMouseY = target.y;
      if (ref) {
        // Moving the pointer can collapse a previously hovered CSS :hover menu
        // and shift the target element; re-resolve before clicking.
        const settled = await this.prepareTarget({ ref, expectedSnapshotGen });
        if (settled.outcome != "ready") {
          return settled;
        }
        if (Math.abs(settled.x - target.x) > 1 || Math.abs(settled.y - target.y) > 1) {
          target = settled;
          this._synthesizeMouse("mousemove", target.x, target.y, this._mouseData({ modifiers, buttons: 0 }));
          this._lastMouseX = target.x;
          this._lastMouseY = target.y;
        }
      }
      for (let iteration = 1; iteration <= count; iteration++) {
        this._heldMouseButtons |= buttons;
        try {
          this._synthesizeMouse("mousedown", target.x, target.y, this._mouseData({ button, clickCount: iteration, modifiers, buttons }));
          this._synthesizeMouse("mouseup", target.x, target.y, this._mouseData({ button, clickCount: iteration, modifiers, buttons: 0 }));
        } finally {
          this._heldMouseButtons &= ~buttons;
        }
      }
      await this._nextFrame(this.win);
      return { outcome: "done", detail: "", x: target.x, y: target.y };
    } catch (ex) {
      return { outcome: "input_failed", detail: ex?.message ?? String(ex) };
    }
  }

  async hover({ ref = null, x = null, y = null, steps = 8, verifiedStart, expectedSnapshotGen = 0 } = {}) {
    const target = await this.prepareTarget({ ref, x, y, expectedSnapshotGen, verified: verifiedStart });
    if (target.outcome != "ready") {
      return target;
    }
    try {
      const count = clamp(Math.floor(Number(steps)) || 1, 1, 256);
      const startX = this._lastMouseX ?? target.x;
      const startY = this._lastMouseY ?? target.y;
      for (let step = 1; step <= count; step++) {
        const px = startX + ((target.x - startX) * step) / count;
        const py = startY + ((target.y - startY) * step) / count;
        this._synthesizeMouse("mousemove", px, py, this._mouseData({ buttons: this._heldMouseButtons }));
      }
      this._lastMouseX = target.x;
      this._lastMouseY = target.y;
      return { outcome: "done", x: target.x, y: target.y };
    } catch (ex) {
      return { outcome: "input_failed", detail: ex?.message ?? String(ex) };
    }
  }

  async drag({
    from_ref = null,
    from_x = null,
    from_y = null,
    to_ref = null,
    to_x = null,
    to_y = null,
    steps = 12,
    verifiedStart, verifiedEnd,
    button = "left",
    modifiers = 0,
    expectedSnapshotGen = 0,
  } = {}) {
    const from = await this.prepareTarget({ ref: from_ref, x: from_x, y: from_y, expectedSnapshotGen, verified: verifiedStart });
    if (from.outcome != "ready") {
      return from;
    }
    const to = await this.prepareTarget({ ref: to_ref, x: to_x, y: to_y, expectedSnapshotGen, verified: verifiedEnd });
    if (to.outcome != "ready") {
      return to;
    }
    const buttons = BUTTON_BITS[String(button).toLowerCase()] ?? 1;
    const count = clamp(Math.floor(Number(steps)) || 1, 1, 256);
    try {
      this._synthesizeMouse("mousemove", from.x, from.y, this._mouseData({ modifiers, buttons: 0 }));
      this._heldMouseButtons |= buttons;
      this._synthesizeMouse("mousedown", from.x, from.y, this._mouseData({ button, clickCount: 1, modifiers, buttons }));
      for (let step = 1; step <= count; step++) {
        const x = from.x + ((to.x - from.x) * step) / count;
        const y = from.y + ((to.y - from.y) * step) / count;
        this._synthesizeMouse("mousemove", x, y, this._mouseData({ modifiers, buttons }));
      }
      this._synthesizeMouse("mouseup", to.x, to.y, this._mouseData({ button, clickCount: 1, modifiers, buttons: 0 }));
      this._heldMouseButtons &= ~buttons;
      return { outcome: "done", x: to.x, y: to.y };
    } catch (ex) {
      await this.releaseInput();
      return { outcome: "input_failed", detail: ex?.message ?? String(ex) };
    } finally {
      this._heldMouseButtons &= ~buttons;
    }
  }

  _scrollMeasurements(ref, x, y, expectedSnapshotGen, deltaX, deltaY) {
    const win = this.win;
    let element = null;
    if (ref) {
      element = this.resolveRef(ref, { expectedSnapshotGen }).element;
    }
    let container = element ?? win.document.elementFromPoint(x, y);
    while (container && container != win.document.documentElement) {
      const style = win.getComputedStyle(container);
      const scrollsX = deltaX && /^(auto|scroll)$/u.test(style.overflowX) && container.scrollWidth > container.clientWidth;
      const scrollsY = deltaY && /^(auto|scroll)$/u.test(style.overflowY) && container.scrollHeight > container.clientHeight;
      if (scrollsX || scrollsY) {
        break;
      }
      container = container.parentElement ?? container.getRootNode()?.host;
    }
    if (!container || container == win.document.documentElement) {
      container = win.document.scrollingElement ?? win.document.documentElement;
    }
    const read = () => ({
      x: container == win.document.scrollingElement ? win.scrollX : container.scrollLeft,
      y: container == win.document.scrollingElement ? win.scrollY : container.scrollTop,
    });
    return { container, read };
  }

  async scroll({ ref = null, x = null, y = null, delta_x = 0, delta_y = 0, deltaX = delta_x, deltaY = delta_y, modifiers = 0, verifiedStart, expectedSnapshotGen, useViewportCenter = false } = {}) {
    const win = this.win;
    const target = await this.prepareTarget({ ref, x, y, expectedSnapshotGen, verified: verifiedStart, useViewportCenter });
    if (target.outcome != "ready") {
      return target;
    }
    const measurement = this._scrollMeasurements(ref, target.x, target.y, expectedSnapshotGen, deltaX, deltaY);
    const before = measurement.read();
    try {
      win.windowUtils.sendWheelEvent(
        target.x,
        target.y,
        Number(deltaX) || 0,
        Number(deltaY) || 0,
        0,
        0,
        modifierBits(modifiers, win),
        Math.sign(Number(deltaX) || 0),
        Math.sign(Number(deltaY) || 0),
        0,
      );
      await this._nextFrame(win);
      const after = measurement.read();
      return {
        outcome: before.x != after.x || before.y != after.y ? "done" : "not_scrolled",
        scrolled_container: measurement.container == win.document.scrollingElement ? "document" : describeElement(measurement.container),
        scroll_before: before,
        scroll_after: after,
      };
    } catch (ex) {
      return { outcome: "input_failed", detail: ex?.message ?? String(ex), scroll_before: before, scroll_after: measurement.read() };
    }
  }

  _textInputProcessor() {
    const win = this.win;
    const tip = this._tip ??= Cc["@mozilla.org/text-input-processor;1"].createInstance(Ci.nsITextInputProcessor);
    if (!tip.beginInputTransactionForTests(win)) {
      throw new Error("Unable to begin a trusted input transaction");
    }
    return tip;
  }

  _keyboardEvent(key, modifiers = {}) {
    const win = this.win;
    const init = {
      key,
      code: codeForKey(key),
      keyCode: keyCodeFor(key),
      bubbles: true,
      cancelable: true,
      ctrlKey: !!modifiers.ctrlKey || !!modifiers.Control,
      shiftKey: !!modifiers.shiftKey || !!modifiers.Shift,
      altKey: !!modifiers.altKey || !!modifiers.Alt,
      metaKey: !!modifiers.metaKey || !!modifiers.Meta,
    };
    return new win.KeyboardEvent("", init);
  }

  _modifierState(names, extra = {}) {
    return {
      Control: names.includes("Control"),
      Shift: names.includes("Shift"),
      Alt: names.includes("Alt"),
      Meta: names.includes("Meta"),
      ctrlKey: names.includes("Control"),
      shiftKey: names.includes("Shift"),
      altKey: names.includes("Alt"),
      metaKey: names.includes("Meta"),
      ...extra,
    };
  }

  _dispatchKey(tip, key, modifiers, direction) {
    const event = this._keyboardEvent(key, modifiers);
    return direction == "down" ? tip.keydown(event) : tip.keyup(event);
  }

  _focusEditable(element) {
    if (!element) {
      return { element: null, outcome: "stale_ref" };
    }
    if (!isEditableElement(element)) {
      return { element, outcome: "not_editable" };
    }
    try {
      element.focus({ preventScroll: true });
    } catch (ex) {
      element.focus?.();
    }
    if (element.getRootNode().activeElement !== element) {
      return { element, outcome: "focus_failed" };
    }
    return { element, outcome: "ready" };
  }

  async fill({
    ref,
    text = "",
    clear = true,
    mode = "auto",
    delay_ms = 0,
    press_sequentially = false,
    expectedSnapshotGen = 0,
    leaseEpoch = 0,
  } = {}) {
    const resolved = this.resolveRef(ref, { expectedSnapshotGen, leaseEpoch });
    if (!resolved.element) {
      return { outcome: "stale_ref" };
    }
    const sensitive = isSensitiveField(resolved.element);
    const element = resolved.element;
    const tag = element.localName?.toLowerCase() ?? "";
    const inputType = tag === "input" ? (element.getAttribute?.("type") ?? element.type ?? "text").toLowerCase() : "";

    // Date/time/datetime-local/month/week/color/range inputs ignore TIP composition (#20).
    if ((tag === "input" && DIRECT_VALUE_INPUT_TYPES.has(inputType)) || mode === "setter") {
      const focused = this._focusEditable(element);
      if (focused.outcome !== "ready") {
        return { outcome: focused.outcome };
      }
      const strValue = String(text ?? "");
      let normalized = strValue;
      if (tag === "input" && DIRECT_VALUE_INPUT_TYPES.has(inputType)) {
        if (strValue !== "" || inputType === "color" || inputType === "range") {
          const check = validateDirectInputValue(inputType, strValue, {
            min: element.getAttribute?.("min"),
            max: element.getAttribute?.("max"),
          });
          if (!check.ok) {
            return {
              outcome: "invalid_format",
              expected: check.expected,
              detail: check.detail,
              value_after: outboundValue(element, sensitive),
            };
          }
          normalized = check.normalized;
        }
      }
      try {
        const win = this.win;
        if (element.isContentEditable && tag !== "input" && tag !== "textarea") {
          element.textContent = normalized;
        } else {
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
        element.dispatchEvent(new win.Event("input", { bubbles: true, cancelable: false, composed: true }));
        element.dispatchEvent(new win.Event("change", { bubbles: true, cancelable: false, composed: true }));
        await this._nextFrame(win);
        const valueAfter = inputValue(element);
        const matches = inputType === "range"
          ? Number(valueAfter) === Number(normalized)
          : valueAfter === normalized;
        return {
          outcome: matches ? "done" : "value_mismatch",
          value_after: outboundValue(element, sensitive),
        };
      } catch (ex) {
        return inputFailure(element, sensitive, ex);
      }
    }

    if (mode === "type" || press_sequentially) {
      return this.pressSequentially({
        ref,
        text,
        clear,
        delay_ms,
        expectedSnapshotGen,
        leaseEpoch,
      });
    }

    const focused = this._focusEditable(element);
    if (focused.outcome !== "ready") {
      return { outcome: focused.outcome };
    }
    const expected = clear ? String(text) : expectedInsertion(element, String(text));
    try {
      const tip = this._textInputProcessor();
      if (clear) {
        const selectAllMod = globalThis.Services?.appinfo?.OS === "Darwin" ? "Meta" : "Control";
        const modifiers = this._modifierState([selectAllMod]);
        this._heldModifierKeys.add(selectAllMod);
        try {
          this._dispatchKey(tip, selectAllMod, modifiers, "down");
          this._dispatchKey(tip, "a", modifiers, "down");
          this._dispatchKey(tip, "a", modifiers, "up");
        } finally {
          this._releaseModifiers(tip);
        }
        this._dispatchKey(tip, "Backspace", this._modifierState([]), "down");
        this._dispatchKey(tip, "Backspace", this._modifierState([]), "up");
      }
      if (String(text).length) {
        tip.commitCompositionWith(String(text));
      }
      await this._nextFrame(this.win);
      const valueAfter = inputValue(element);
      return {
        outcome: (expected == null ? valueAfter.includes(String(text)) : valueAfter === expected) ? "done" : "value_mismatch",
        value_after: outboundValue(element, sensitive),
      };
    } catch (ex) {
      return inputFailure(element, sensitive, ex);
    }
  }

  async pressSequentially({
    ref = null,
    text = "",
    clear = false,
    delay_ms = 0,
    expectedSnapshotGen = 0,
    leaseEpoch = 0,
  } = {}) {
    let element = null;
    if (ref) {
      const resolved = this.resolveRef(ref, { expectedSnapshotGen, leaseEpoch });
      if (!resolved.element) {
        return { outcome: "stale_ref" };
      }
      element = resolved.element;
    } else {
      element = this.win?.document?.activeElement;
    }
    const sensitive = isSensitiveField(element);
    const focused = this._focusEditable(element);
    if (focused.outcome !== "ready") {
      return { outcome: focused.outcome };
    }
    const chars = Array.from(String(text ?? ""));
    const delayMs = clamp(Math.floor(Number(delay_ms) || 0), 0, 500);
    const targetEpoch = numberOrZero(leaseEpoch || this._leaseEpoch);
    try {
      const tip = this._textInputProcessor();
      if (clear) {
        const selectAllMod = globalThis.Services?.appinfo?.OS === "Darwin" ? "Meta" : "Control";
        const modifiers = this._modifierState([selectAllMod]);
        this._heldModifierKeys.add(selectAllMod);
        try {
          this._dispatchKey(tip, selectAllMod, modifiers, "down");
          this._dispatchKey(tip, "a", modifiers, "down");
          this._dispatchKey(tip, "a", modifiers, "up");
        } finally {
          this._releaseModifiers(tip);
        }
        this._dispatchKey(tip, "Backspace", this._modifierState([]), "down");
        this._dispatchKey(tip, "Backspace", this._modifierState([]), "up");
      }
      for (let i = 0; i < chars.length; i++) {
        if (!element.isConnected || (targetEpoch && this._leaseEpoch && this._leaseEpoch !== targetEpoch)) {
          return { outcome: "stale_ref", chars_typed: i, value_after: "" };
        }
        const rawCh = chars[i];
        const keyName = rawCh === "\n" ? "Enter" : rawCh === "\t" ? "Tab" : rawCh;
        const needsShift = keyName.length === 1 && keyName !== keyName.toLowerCase() && keyName === keyName.toUpperCase();
        const modState = this._modifierState(needsShift ? ["Shift"] : []);
        this._dispatchKey(tip, keyName, modState, "down");
        this._dispatchKey(tip, keyName, modState, "up");
        if (delayMs > 0 && i + 1 < chars.length) {
          await new Promise(resolve => setTimeout(resolve, delayMs));
        }
      }
      await this._nextFrame(this.win);
      return {
        outcome: "done",
        chars_typed: chars.length,
        value_after: outboundValue(element, sensitive),
      };
    } catch (ex) {
      return inputFailure(element, sensitive, ex);
    }
  }

  async insertText({ ref = null, text = "", expectedSnapshotGen = 0, leaseEpoch = 0 } = {}) {
    let element = null;
    if (ref) {
      const resolved = this.resolveRef(ref, { expectedSnapshotGen, leaseEpoch });
      if (!resolved.element) {
        return { outcome: "stale_ref" };
      }
      element = resolved.element;
    } else {
      element = this.win?.document?.activeElement;
    }
    const sensitive = isSensitiveField(element);
    const focused = this._focusEditable(element);
    if (focused.outcome != "ready") {
      return { outcome: focused.outcome == "not_editable" ? "not_editable" : focused.outcome };
    }
    try {
      const expected = expectedInsertion(element, String(text));
      const tip = this._textInputProcessor();
      if (text.length) {
        tip.commitCompositionWith(text);
      }
      await this._nextFrame(this.win);
      const actual = inputValue(element);
      const matches = expected == null ? actual.includes(String(text)) : actual === expected;
      return { outcome: matches ? "done" : "value_mismatch", value_after: outboundValue(element, sensitive) };
    } catch (ex) {
      return inputFailure(element, sensitive, ex);
    }
  }

  async pressKey({ key, modifiers = [], ref = null, expectedSnapshotGen = 0, leaseEpoch = 0 } = {}) {
    if (ref) {
      const resolved = this.resolveRef(ref, { expectedSnapshotGen, leaseEpoch });
      if (!resolved.element) {
        return { outcome: "stale_ref" };
      }
      try {
        resolved.element.focus({ preventScroll: true });
      } catch (ex) {}
    }
    try {
      const tip = this._textInputProcessor();
      const chord = String(key).split("+");
      const names = modifierNames(modifiers);
      if (chord.length > 1 && chord.at(-1) && chord.slice(0, -1).every(part => modifierNames(part).length)) {
        key = chord.pop();
        for (const modifier of modifierNames(chord)) {
          if (!names.includes(modifier)) {
            names.push(modifier);
          }
        }
      }
      try {
        for (const modifier of names) {
          this._heldModifierKeys.add(modifier);
          this._dispatchKey(tip, modifier, this._modifierState(names), "down");
        }
        const state = this._modifierState(names);
        this._dispatchKey(tip, String(key), state, "down");
        this._dispatchKey(tip, String(key), state, "up");
      } finally {
        this._releaseModifiers(tip);
      }
      await this._nextFrame(this.win);
      return { outcome: "done" };
    } catch (ex) {
      return { outcome: "input_failed", detail: ex?.message ?? String(ex) };
    }
  }

  async selectOption({ ref, value, label, index, values, expectedSnapshotGen = 0, leaseEpoch = 0 } = {}) {
    const resolved = this.resolveRef(ref, { expectedSnapshotGen, leaseEpoch });
    const select = resolved.element;
    if (!select) {
      return { outcome: "stale_ref" };
    }
    if (select.localName?.toLowerCase() != "select") {
      return { outcome: "not_a_select" };
    }
    if (select.matches(":disabled")) {
      return { outcome: "not_interactable", detail: "select is disabled" };
    }
    const requested = new Set(Array.isArray(values) ? values.map(String) : []);
    if (value !== undefined) {
      requested.add(String(value));
    }
    const options = Array.from(select.options);
    const matches = options.filter((option, i) => !option.matches(":disabled") &&
      (requested.has(option.value) || i === index || (label !== undefined && option.label === label)));
    if (!matches.length && !(select.multiple && Array.isArray(values) && !values.length)) {
      return { outcome: "no_matching_option", selected_values: Array.from(select.selectedOptions, option => option.value) };
    }
    if (select.multiple) {
      for (const option of options) {
        option.selected = matches.includes(option);
      }
    } else {
      select.selectedIndex = matches[0].index;
    }
    const win = this.win;
    select.dispatchEvent(new win.Event("input", { bubbles: true, cancelable: false, composed: true }));
    select.dispatchEvent(new win.Event("change", { bubbles: true, cancelable: false, composed: true }));
    return {
      outcome: "done",
      selected_values: Array.from(select.selectedOptions ?? []).map((option) => option.value),
    };
  }

  async directUpload({ ref, assets = [], drop = false, expectedSnapshotGen = 0, leaseEpoch = 0 } = {}) {
    const resolved = this.resolveRef(ref, { expectedSnapshotGen, leaseEpoch });
    const target = resolved.element;
    if (!target) {
      return { outcome: "stale_ref" };
    }
    const win = this.win;
    const toContentBytes = rawBytes => {
      try {
        return typeof win?.Uint8Array === "function" ? new win.Uint8Array(rawBytes) : rawBytes;
      } catch {
        return rawBytes;
      }
    };
    if (drop) {
      try {
        const files = [];
        for (const asset of assets) {
          files.push(new win.File([toContentBytes(asset.bytes)], asset.name, { type: asset.type || "application/octet-stream" }));
        }
        const dt = new win.DataTransfer();
        for (const file of files) {
          dt.items.add(file);
        }
        const DragEv = win.DragEvent ?? win.Event;
        for (const evType of ["dragenter", "dragover", "drop"]) {
          const ev = new DragEv(evType, {
            bubbles: true,
            cancelable: true,
            composed: true,
            dataTransfer: dt,
          });
          if (!ev.dataTransfer) {
            try {
              Object.defineProperty(ev, "dataTransfer", { value: dt });
            } catch {}
          }
          target.dispatchEvent(ev);
        }
        await this._nextFrame(win);
        return {
          outcome: "done",
          dropped: true,
          files: files.map(file => ({
            name: file.name,
            bytes: file.size,
            size: file.size,
            mime: file.type,
            type: file.type,
          })),
        };
      } catch (ex) {
        return { outcome: "input_failed", detail: ex?.message ?? String(ex) };
      }
    }
    if (!fileInput(target)) {
      return { outcome: "not_file_input" };
    }
    if (typeof target.mozSetFileArray != "function") {
      return { outcome: "unsupported", detail: "mozSetFileArray is unavailable" };
    }
    try {
      const files = [];
      for (const asset of assets) {
        const file = new win.File([toContentBytes(asset.bytes)], asset.name, { type: asset.type || "application/octet-stream" });
        files.push(file);
      }
      if (!target.multiple && files.length > 1) {
        return { outcome: "multiple_not_allowed" };
      }
      target.mozSetFileArray(files);
      target.dispatchEvent(new win.Event("input", { bubbles: true, cancelable: false, composed: true }));
      target.dispatchEvent(new win.Event("change", { bubbles: true, cancelable: false, composed: true }));
      return {
        outcome: "done",
        files: Array.from(target.files ?? []).map((file) => ({
          name: file.name,
          bytes: file.size,
          size: file.size,
          mime: file.type,
          type: file.type,
        })),
      };
    } catch (ex) {
      return { outcome: "input_failed", detail: ex?.message ?? String(ex) };
    }
  }

  inspectRef({ ref, scrollIntoView = false, expectedSnapshotGen = 0, leaseEpoch = 0 } = {}) {
    const resolved = this.resolveRef(ref, { expectedSnapshotGen, leaseEpoch });
    const element = resolved.element;
    if (!element) {
      return { outcome: "stale_ref" };
    }
    if (scrollIntoView) {
      this.scrollElementIntoView(element);
    }
    const sensitiveKind = sensitiveKindFor(element);
    return {
      outcome: "ready",
      tag: element.localName?.toLowerCase() ?? "",
      role: inferredRole(element),
      name: accessibleName(element),
      text: sensitiveKind ? "" : compactText(element.innerText ?? element.textContent ?? ""),
      value: outboundValue(element, Boolean(sensitiveKind)),
      ...(sensitiveKind ? { value_redacted: true, redacted_marker: formatRedactedMarker(sensitiveKind, inputValue(element)) } : {}),
      checked: !!element.checked,
      disabled: !!element.disabled,
      visible: isElementVisible(element),
      interactive: isInteractiveElement(element),
      editable: isEditableElement(element),
      is_file_input: fileInput(element),
      multiple: !!element?.multiple,
      box: elementBox(element),
      browsing_context_id: this.browsingContext.id,
      inner_window_id: this.innerWindowId,
      principal_origin: this.principalOrigin,
    };
  }

  pageState({ ref = null, expectedSnapshotGen = 0, leaseEpoch = 0 } = {}) {
    const document = this.win?.document;
    const state = {
      outcome: "ready",
      url: document?.location?.href ?? "",
      title: document?.title ?? "",
      ready_state: document?.readyState ?? "uninitialized",
      text: compactText(document?.body?.innerText ?? "", 20000),
      browsing_context_id: this.browsingContext.id,
      inner_window_id: this.innerWindowId,
    };
    if (ref) {
      state.element = this.inspectRef({ ref, expectedSnapshotGen, leaseEpoch });
    }
    return state;
  }

  _walkElements(root, visit) {
    if (!root) {
      return false;
    }
    const stack = [root];
    while (stack.length) {
      const node = stack.pop();
      if (!node) {
        continue;
      }
      if (node.nodeType === 1 && visit(node) === true) {
        return true;
      }
      const children = node.children ? Array.from(node.children) : [];
      for (let i = children.length - 1; i >= 0; i--) {
        stack.push(children[i]);
      }
      if (node.shadowRoot?.mode === "open") {
        const shadowChildren = Array.from(node.shadowRoot.children ?? []);
        for (let i = shadowChildren.length - 1; i >= 0; i--) {
          stack.push(shadowChildren[i]);
        }
      }
    }
    return false;
  }

  _mintOnDemandRef(element, frameIndex = 0, expectedSnapshotGen = 0, firstElementIndex = 0, leaseEpoch = 0) {
    ensureRefState(this, leaseEpoch);
    let elementIndex = this._elementIds.get(element);
    if (elementIndex === undefined) {
      let candidate = Math.max(this._nextLocalElementIndex, Number(firstElementIndex) || 1);
      const genMap = this._refs.get(expectedSnapshotGen);
      while (
        this._usedElementIndices.has(candidate) ||
        this._stableRefs.has(formatFrameRef(frameIndex, candidate)) ||
        genMap?.has(formatFrameRef(frameIndex, candidate))
      ) {
        candidate++;
      }
      elementIndex = candidate;
      this._nextLocalElementIndex = candidate + 1;
      this._elementIds.set(element, elementIndex);
    }
    this._usedElementIndices.add(elementIndex);
    let genMap = this._refs.get(expectedSnapshotGen);
    if (!genMap) {
      genMap = new Map();
      this._refs.set(expectedSnapshotGen, genMap);
    }
    return this._refFor(element, frameIndex, elementIndex, expectedSnapshotGen, genMap, leaseEpoch);
  }

  async evaluateScript({
    expression = "",
    args = null,
    world = "isolated",
    timeout_ms = 5000,
    max_result_bytes = 20000,
    expectedSnapshotGen = 0,
    leaseEpoch = 0,
  } = {}) {
    ensureRefState(this, leaseEpoch);
    const win = this.win;
    const doc = win?.document;
    if (!win || !doc) {
      return { outcome: "navigated", detail: "document unavailable" };
    }
    const expr = String(expression ?? "").trim();
    if (!expr) {
      return { outcome: "invalid_params", detail: "expression is required" };
    }
    let resolvedEl = null;
    if (args && typeof args === "object" && args.ref) {
      const resolved = this.resolveRef(args.ref, { expectedSnapshotGen, leaseEpoch });
      if (!resolved.element) {
        return { outcome: "stale_ref" };
      }
      resolvedEl = resolved.element;
    }

    const collectSensitiveSecrets = () => {
      const secrets = [];
      try {
        this._walkElements(doc.documentElement ?? doc.body, el => {
          if (sensitiveKindFor(el)) {
            const val = inputValue(el);
            if (val && val.length >= 3) {
              secrets.push(val);
            }
          }
          return false;
        });
      } catch {}
      return secrets;
    };

    // Snapshot sensitive field values BEFORE evaluation so an expression cannot
    // read el.value, clear el.value = "", and evade post-eval scrubbing.
    const preSecrets = collectSensitiveSecrets();

    const timeoutMs = clamp(Math.floor(Number(timeout_ms) || 5000), 50, 30000);
    const usePageWorld = world === "page";
    let timer = null;
    try {
      const execPromise = (async () => {
        // Serialize inside the unprivileged sandbox/content realm so untrusted
        // page getters and Proxy traps never execute inside chrome code.
        const safeSerializeSnippet = `
          const __scVal = await (async function(args, el) {
            return (
${expr}
            );
          })(__stratacatArgs, __stratacatEl);
          const __scSeen = new WeakSet();
          const __scJson = JSON.stringify(__scVal, (k, v) => {
            if (typeof v === "bigint") return v.toString();
            if (typeof v === "object" && v !== null) {
              if (__scSeen.has(v)) return "[Circular]";
              __scSeen.add(v);
            }
            return v;
          });
          return __scJson === undefined ? "null" : __scJson;
        `;
        if (typeof Cu !== "undefined" && typeof Cu?.Sandbox === "function" && typeof Cu?.evalInSandbox === "function") {
          const principal = doc.nodePrincipal ?? win;
          const sandbox = Cu.Sandbox(principal, {
            sandboxPrototype: usePageWorld ? (win.wrappedJSObject ?? win) : win,
            wantXrays: !usePageWorld,
            wantComponents: false,
            wantExportHelpers: false,
          });
          sandbox.__stratacatArgs = Cu.cloneInto(args ?? {}, sandbox);
          sandbox.__stratacatEl = resolvedEl ? (usePageWorld ? (resolvedEl.wrappedJSObject ?? resolvedEl) : resolvedEl) : null;
          const wrappedCode = `(async () => { ${safeSerializeSnippet} })()`;
          const jsonText = await Cu.evalInSandbox(wrappedCode, sandbox, "latest", "stratacat-agent-eval", 1);
          return typeof jsonText === "string" ? JSON.parse(jsonText) : null;
        }
        // Fallback for pure Node/VM unit tests without XPCOM Cu.Sandbox.
        const targetWin = usePageWorld ? (win.wrappedJSObject ?? win) : win;
        const fn = new Function(
          "window",
          "document",
          "__stratacatArgs",
          "__stratacatEl",
          `return (async () => { ${safeSerializeSnippet} })();`,
        );
        const jsonText = await fn(targetWin, targetWin.document, args ?? {}, resolvedEl);
        return typeof jsonText === "string" ? JSON.parse(jsonText) : null;
      })();

      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
          const err = new Error(`Evaluation timed out after ${timeoutMs}ms`);
          err.isEvalTimeout = true;
          reject(err);
        }, timeoutMs);
      });

      const rawValue = await Promise.race([execPromise, timeoutPromise]);
      const secrets = Array.from(new Set([...preSecrets, ...collectSensitiveSecrets()]));
      const scrubbed = scrubSensitiveStringsFromValue(rawValue, secrets);
      const bounded = truncateEvalResult(scrubbed, max_result_bytes);
      return {
        outcome: "done",
        value: bounded.value,
        truncated: Boolean(bounded.truncated),
      };
    } catch (ex) {
      if (ex?.isEvalTimeout) {
        return { outcome: "timeout", detail: ex.message };
      }
      const secrets = Array.from(new Set([...preSecrets, ...collectSensitiveSecrets()]));
      const safeDetail = scrubSensitiveStringsFromValue(String(ex?.message ?? ex), secrets);
      return { outcome: "eval_failed", detail: String(safeDetail).slice(0, 500) };
    } finally {
      if (timer != null) {
        clearTimeout(timer);
      }
    }
  }

  _strictDocumentOrigin(win, doc) {
    const principal = doc?.nodePrincipal;
    if (principal) {
      if (principal.isNullPrincipal) {
        return "";
      }
      const pOrigin = String(principal.originNoSuffix ?? "");
      if (!pOrigin || pOrigin === "null" || !/^https?:\/\//iu.test(pOrigin)) {
        return "";
      }
      return pOrigin;
    }
    try {
      const origin = new URL(String(win?.location?.href ?? "")).origin;
      return /^https?:\/\//iu.test(origin) ? origin : "";
    } catch {
      return "";
    }
  }

  inspectSecretTarget({ ref = "", expectedSnapshotGen = 0, leaseEpoch = 0 } = {}) {
    ensureRefState(this, leaseEpoch);
    const win = this.win;
    const doc = win?.document;
    if (!win || !doc) {
      return { outcome: "navigated", detail: "document unavailable" };
    }
    const resolved = this.resolveRef(ref, { expectedSnapshotGen, leaseEpoch });
    const el = resolved.element;
    if (!el || el.isConnected === false) {
      return { outcome: "stale_ref" };
    }
    const tag = String(el.localName ?? "").toLowerCase();
    const rawType = tag === "input" ? String(el.getAttribute?.("type") ?? el.type ?? "text").toLowerCase() : tag;
    const blockedInputTypes = new Set(["file", "hidden", "submit", "button", "reset", "image", "checkbox", "radio"]);
    const isContentEditable = Boolean(el.isContentEditable || el.getAttribute?.("contenteditable") === "true" || el.getAttribute?.("contenteditable") === "");
    const fillable = (tag === "input" && !blockedInputTypes.has(rawType)) || tag === "textarea" || isContentEditable;
    if (!fillable || el.disabled || el.readOnly) {
      return {
        outcome: "secret_target_invalid",
        detail: `Target ref ${ref} (${rawType || tag}) is not a writable text/credential field`,
      };
    }
    const origin = this._strictDocumentOrigin(win, doc);
    if (!origin) {
      return {
        outcome: "secret_target_invalid",
        detail: "Secret injection requires a non-opaque http:// or https:// document principal",
      };
    }
    const innerWindowId = numberOrZero(this.innerWindowId);
    if (!innerWindowId) {
      return {
        outcome: "secret_target_invalid",
        detail: "Target window does not have a valid innerWindowId",
      };
    }
    return {
      outcome: "ready",
      origin,
      url: String(win.location?.href ?? ""),
      input_type: isContentEditable ? "contenteditable" : rawType,
      is_sensitive: Boolean(sensitiveKindFor(el)),
      inner_window_id: innerWindowId,
    };
  }

  async fillSecretValue({
    ref = "",
    field = "password",
    secret_value = "",
    expected_origin = "",
    expected_inner_window_id = 0,
    submit = false,
    expectedSnapshotGen = 0,
    leaseEpoch = 0,
  } = {}) {
    ensureRefState(this, leaseEpoch);
    const win = this.win;
    const doc = win?.document;
    if (!win || !doc) {
      return { outcome: "navigated", detail: "document unavailable" };
    }
    const currentInnerWindowId = numberOrZero(this.innerWindowId);
    const expectedWinId = numberOrZero(expected_inner_window_id);
    if (!expectedWinId || !currentInnerWindowId || expectedWinId !== currentInnerWindowId) {
      return { outcome: "secret_target_invalid", detail: "Target window changed or lacks valid innerWindowId" };
    }
    const currentOrigin = this._strictDocumentOrigin(win, doc);
    if (!expected_origin || !currentOrigin || currentOrigin !== expected_origin) {
      return {
        outcome: "secret_origin_mismatch",
        detail: "Document origin changed or became opaque before secret could be filled",
      };
    }
    const inspected = this.inspectSecretTarget({ ref, expectedSnapshotGen, leaseEpoch });
    if (inspected.outcome !== "ready") {
      return inspected;
    }
    if (String(field || "password") === "password" && !inspected.is_sensitive && inspected.input_type !== "password") {
      return {
        outcome: "secret_target_invalid",
        detail: "Password secrets can only be injected into password or sensitive credential inputs",
      };
    }
    const resolved = this.resolveRef(ref, { expectedSnapshotGen, leaseEpoch });
    const el = resolved.element;
    const valueStr = String(secret_value ?? "");
    try {
      const tag = String(el.localName ?? "").toLowerCase();
      el.focus?.();
      if ((el.isContentEditable || el.getAttribute?.("contenteditable") === "true" || el.getAttribute?.("contenteditable") === "") &&
          tag !== "input" && tag !== "textarea") {
        el.textContent = valueStr;
      } else {
        const proto = tag === "textarea"
          ? win?.HTMLTextAreaElement?.prototype
          : tag === "input"
            ? win?.HTMLInputElement?.prototype
            : null;
        const nativeSetter = proto ? Object.getOwnPropertyDescriptor(proto, "value")?.set : null;
        if (nativeSetter) {
          nativeSetter.call(el, valueStr);
        } else {
          el.value = valueStr;
        }
      }
      const InputEv = win.InputEvent ?? win.Event;
      el.dispatchEvent?.(new InputEv("input", { bubbles: true, cancelable: false, composed: true }));
      el.dispatchEvent?.(new win.Event("change", { bubbles: true, cancelable: false, composed: true }));
      if (submit) {
        try {
          if (typeof this.pressKey === "function") {
            await this.pressKey({ ref, key: "Enter", expectedSnapshotGen, leaseEpoch });
          } else {
            el.form?.requestSubmit?.();
          }
        } catch {}
      }
      // NEVER include secret_value or any substring of it in the return payload (#12).
      return {
        outcome: "filled",
        length: valueStr.length,
        field_type: inspected.input_type,
      };
    } catch {
      return {
        outcome: "input_failed",
        detail: "Failed to fill secret value into target field",
      };
    }
  }

  scrollDimensions() {
    const win = this.win;
    const doc = win?.document;
    const se = doc?.scrollingElement ?? doc?.documentElement;
    const body = doc?.body;
    const width = Math.max(
      numberOrZero(win?.innerWidth),
      numberOrZero(se?.scrollWidth),
      numberOrZero(body?.scrollWidth),
    );
    const height = Math.max(
      numberOrZero(win?.innerHeight),
      numberOrZero(se?.scrollHeight),
      numberOrZero(body?.scrollHeight),
    );
    return {
      outcome: "ready",
      width,
      height,
      viewport_width: numberOrZero(win?.innerWidth),
      viewport_height: numberOrZero(win?.innerHeight),
      scroll_x: numberOrZero(win?.scrollX),
      scroll_y: numberOrZero(win?.scrollY),
    };
  }

  findElements({
    text = null,
    role = null,
    name = null,
    selector = null,
    limit = 10,
    frameIndex = 0,
    expectedSnapshotGen = 0,
    leaseEpoch = 0,
  } = {}) {
    ensureRefState(this, leaseEpoch);
    const doc = this.win?.document;
    if (!doc) {
      return { outcome: "navigated", matches: [] };
    }
    const maxMatches = clamp(Math.floor(Number(limit) || 10), 1, 100);
    const wantedRole = role != null && String(role).trim() ? String(role).trim().toLowerCase() : null;
    const wantedName = name != null && String(name).trim() ? String(name).trim().toLowerCase() : null;
    const wantedText = text != null && String(text).trim() ? String(text).trim().toLowerCase() : null;
    const wantedSelector = selector != null && String(selector).trim() ? String(selector).trim() : null;
    if (!wantedRole && !wantedName && !wantedText && !wantedSelector) {
      return { outcome: "ready", matches: [] };
    }
    const textOnly = Boolean(wantedText && !wantedRole && !wantedName && !wantedSelector);

    const matches = [];
    this._walkElements(doc.documentElement ?? doc.body, el => {
      if (matches.length >= maxMatches) {
        return true;
      }
      const tag = el.localName?.toLowerCase() ?? "";
      if (["script", "style", "noscript", "template", "meta", "link", "base", "html", "head"].includes(tag)) {
        return false;
      }
      if (!isElementVisible(el)) {
        return false;
      }
      if (wantedSelector) {
        try {
          if (typeof el.matches !== "function" || !el.matches(wantedSelector)) {
            return false;
          }
        } catch {
          return false;
        }
      }
      const elRole = inferredRole(el);
      if (wantedRole && elRole !== wantedRole) {
        return false;
      }
      const sensitiveKind = sensitiveKindFor(el);
      const accName = accessibleName(el);
      if (wantedName) {
        const hay = `${accName} ${el.getAttribute?.("placeholder") ?? ""} ${el.getAttribute?.("title") ?? ""}`.toLowerCase();
        if (!hay.includes(wantedName)) {
          return false;
        }
      }
      if (wantedText) {
        const ownText = sensitiveKind ? "" : safeVisibleText(el, 8192).toLowerCase();
        if (!ownText.includes(wantedText) && !accName.toLowerCase().includes(wantedText)) {
          return false;
        }
        if (textOnly && !sensitiveKind) {
          const subChildren = [
            ...Array.from(el.children ?? []),
            ...(el.shadowRoot?.mode === "open" ? Array.from(el.shadowRoot.children ?? []) : []),
          ];
          for (const child of subChildren) {
            if (sensitiveKindFor(child)) {
              continue;
            }
            const childText = safeVisibleText(child, 8192).toLowerCase();
            if (childText.includes(wantedText) && isElementVisible(child)) {
              return false;
            }
          }
        }
      }
      const ref = this._mintOnDemandRef(el, frameIndex, expectedSnapshotGen, 1, leaseEpoch);
      const item = {
        ref,
        role: elRole,
        name: sensitiveKind ? accName : (accName || compactText(safeVisibleText(el, 256), 80)),
        tag,
        interactive: isInteractiveElement(el),
      };
      if (sensitiveKind) {
        item.redacted_marker = formatRedactedMarker(sensitiveKind, inputValue(el));
      } else if (tag === "input" && (el.getAttribute("type") ?? "").toLowerCase() === "file") {
        const fileNames = Array.from(el.files ?? [], f => f.name).filter(Boolean);
        if (fileNames.length) {
          item.files = fileNames;
        }
      }
      matches.push(item);
      return false;
    });

    return { outcome: "ready", matches };
  }

  bindFrameElement({ browsingContextId = 0, frameIndex = 0, expectedSnapshotGen = 0, firstElementIndex = 0, leaseEpoch = 0 } = {}) {
    const doc = this.win?.document;
    const targetId = numberOrZero(browsingContextId);
    if (!doc || !targetId) {
      return { outcome: "not_found" };
    }
    let found = null;
    this._walkElements(doc.documentElement ?? doc.body, el => {
      const tag = el.localName?.toLowerCase();
      if (tag !== "iframe" && tag !== "frame") {
        return false;
      }
      let bcId = 0;
      try {
        bcId = numberOrZero(el.frameLoader?.browsingContext?.id ?? el.browsingContext?.id);
      } catch {}
      if (bcId === targetId) {
        found = el;
        return true;
      }
      return false;
    });
    if (!found) {
      return { outcome: "not_found" };
    }
    const hostRef = this._mintOnDemandRef(found, frameIndex, expectedSnapshotGen, firstElementIndex, leaseEpoch);
    return {
      outcome: "ready",
      hostRef,
      box: elementBox(found),
      inner_window_id: this.innerWindowId,
      principal_origin: this.principalOrigin,
    };
  }

  matchSelector({
    selector = null,
    text = null,
    in_ref = null,
    state = null,
    value = null,
    frameIndex = 0,
    expectedSnapshotGen = 0,
    firstElementIndex = 0,
    leaseEpoch = 0,
  } = {}) {
    const doc = this.win?.document;
    if (!doc) {
      return { outcome: "navigated", matched: false };
    }
    let scopeRoot = doc.documentElement ?? doc.body;
    if (in_ref && in_ref !== "body") {
      const resolved = this.resolveRef(in_ref, { expectedSnapshotGen, leaseEpoch });
      if (!resolved.element) {
        return { outcome: "stale_ref", matched: false };
      }
      scopeRoot = resolved.element;
    } else if (in_ref === "body" && doc.body) {
      scopeRoot = doc.body;
    }

    const baseResult = {
      outcome: "ready",
      url: doc.location?.href ?? "",
      title: doc.title ?? "",
      ready_state: doc.readyState ?? "uninitialized",
    };

    if (!selector && text != null) {
      const needle = String(text);
      const haystack = String(scopeRoot?.innerText ?? scopeRoot?.textContent ?? "");
      if (haystack.includes(needle)) {
        return { ...baseResult, matched: true, ref: in_ref && in_ref !== "body" ? in_ref : null };
      }
      return { ...baseResult, matched: false };
    }

    const raw = String(selector ?? "").trim();
    if (!raw) {
      return { ...baseResult, matched: false };
    }

    let matcher;
    if (/^text=/iu.test(raw)) {
      const needle = raw.slice(5).trim().replace(/^["']|["']$/gu, "").toLowerCase();
      matcher = el => {
        const ownText = String(el.innerText ?? el.textContent ?? "").toLowerCase();
        const accName = String(accessibleName(el) ?? "").toLowerCase();
        if (!ownText.includes(needle) && !accName.includes(needle)) {
          return false;
        }
        // Prefer the deepest matching element across light DOM and open shadow DOM.
        const subChildren = [
          ...Array.from(el.children ?? []),
          ...(el.shadowRoot?.mode === "open" ? Array.from(el.shadowRoot.children ?? []) : []),
        ];
        for (const child of subChildren) {
          const childText = String(child.innerText ?? child.textContent ?? "").toLowerCase();
          if (childText.includes(needle) && isElementVisible(child)) {
            return false;
          }
        }
        return true;
      };
    } else if (/^role=/iu.test(raw)) {
      const roleSpec = raw.slice(5).trim();
      const roleMatch = /^([a-z0-9_-]+)(?:\[\s*name\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\]]*))\s*\])?$/iu.exec(roleSpec);
      if (!roleMatch) {
        return { ...baseResult, matched: false, detail: "invalid role selector" };
      }
      const wantedRole = roleMatch[1].toLowerCase();
      const wantedName = (roleMatch[2] ?? roleMatch[3] ?? roleMatch[4] ?? "").trim().toLowerCase();
      matcher = el => {
        if (inferredRole(el) !== wantedRole) {
          return false;
        }
        if (!wantedName) {
          return true;
        }
        const acc = String(accessibleName(el) ?? "").toLowerCase();
        const txt = String(el.innerText ?? el.textContent ?? "").toLowerCase();
        return acc.includes(wantedName) || txt.includes(wantedName);
      };
    } else {
      matcher = el => {
        try {
          return typeof el.matches === "function" && el.matches(raw);
        } catch {
          return false;
        }
      };
    }

    const matches = [];
    this._walkElements(scopeRoot, el => {
      if (matcher(el)) {
        matches.push(el);
      }
      return false;
    });

    const desiredState = state || "visible";
    if (desiredState === "detached") {
      return { ...baseResult, matched: matches.length === 0 };
    }
    if (desiredState === "hidden") {
      const anyVisible = matches.some(el => isElementVisible(el));
      return { ...baseResult, matched: !anyVisible };
    }

    for (const el of matches) {
      if (desiredState === "visible" && !isElementVisible(el)) {
        continue;
      }
      if (desiredState === "enabled" && (el.disabled || el.getAttribute?.("aria-disabled") === "true")) {
        continue;
      }
      if (desiredState === "disabled" && !(el.disabled || el.getAttribute?.("aria-disabled") === "true")) {
        continue;
      }
      if (desiredState === "checked" && !el.checked) {
        continue;
      }
      if (desiredState === "editable" && !isEditableElement(el)) {
        continue;
      }
      if (value != null && inputValue(el) !== String(value)) {
        continue;
      }
      const ref = this._mintOnDemandRef(el, frameIndex, expectedSnapshotGen, firstElementIndex, leaseEpoch);
      return { ...baseResult, matched: true, ref };
    }
    return { ...baseResult, matched: false };
  }

  _releaseModifiers(tip) {
    let failure;
    for (const modifier of Array.from(this._heldModifierKeys).reverse()) {
      try {
        this._dispatchKey(tip, modifier, this._modifierState([]), "up");
        this._heldModifierKeys.delete(modifier);
      } catch (error) {
        failure = error;
      }
    }
    if (failure) {
      throw failure;
    }
  }

  async releaseInput() {
    this.clearPickerObserver();
    this._teardownConsoleCapture();
    const win = this.win;
    const result = { outcome: "done" };
    try {
      if (this._heldMouseButtons && win) {
        const x = this._lastMouseX ?? Math.max(0, win.innerWidth / 2);
        const y = this._lastMouseY ?? Math.max(0, win.innerHeight / 2);
        for (const [button, bit] of Object.entries(BUTTON_BITS)) {
          if (this._heldMouseButtons & bit) {
            this._heldMouseButtons &= ~bit;
            this._synthesizeMouse("mouseup", x, y, this._mouseData({ button, buttons: this._heldMouseButtons }));
          }
        }
      }
      this._heldMouseButtons = 0;
      if (this._heldModifierKeys.size) {
        this._releaseModifiers(this._textInputProcessor());
      }
    } catch (ex) {
      result.outcome = "input_failed";
      result.detail = ex?.message ?? String(ex);
    }
    return result;
  }
}
