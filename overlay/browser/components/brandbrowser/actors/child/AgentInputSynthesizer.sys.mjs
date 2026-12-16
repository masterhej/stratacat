// Trusted mouse, keyboard, editing, and file-upload synthesis for BrandAgent actors.

import {
  BUTTON_BITS,
  acceleratorModifierName,
  accessibleName,
  clamp,
  codeForKey,
  compactText,
  describeElement,
  elementBox,
  expectedInsertion,
  fileInput,
  inferredRole,
  inputFailure,
  inputValue,
  isEditableElement,
  isElementVisible,
  isSensitiveField,
  keyCodeFor,
  modifierBits,
  modifierNames,
  numberOrZero,
  outboundValue,
  safeComputedStyle,
  setNativeControlValue,
} from "resource:///modules/brandbrowser/actors/child/AgentDomSemantics.sys.mjs";
import { isChallengeOrigin, isElementInsideChallenge } from "resource:///modules/brandbrowser/core/BrandAgentChallenges.mjs";
import {
  DIRECT_VALUE_INPUT_TYPES,
  validateDirectInputValue,
} from "resource:///modules/brandbrowser/core/BrandAgentSnapshot.mjs";
import { clearTimeout, setTimeout } from "resource://gre/modules/Timer.sys.mjs";
import { AgentRefStore } from "resource:///modules/brandbrowser/actors/child/AgentRefStore.sys.mjs";

const EDITORS = ".ProseMirror, .ql-editor, [data-slate-editor], [data-lexical-editor], .ck-editor__editable, .public-DraftEditor-content, .mce-content-body";
const BUTTONS = "button, [role='button'], input[type='button'], input[type='submit']";
const FIELD_BOUNDARY = "body, html, main, form, [role='form'], [role='main']";
const DIALOG = "dialog[open], [role='dialog'], [role='alertdialog'], [aria-modal='true']";

function deepActiveElement(doc) {
  let el = doc?.activeElement;
  while (el?.shadowRoot?.activeElement) {
    el = el.shadowRoot.activeElement;
  }
  return el;
}

function editingHost(element) {
  while (element.isContentEditable && element.parentElement?.isContentEditable) {
    element = element.parentElement;
  }
  return element;
}

function editorMatches(host, text, clear) {
  // innerText preserves paragraph boundaries. Slate may insert zero-width
  // spaces into empty blocks to give the caret somewhere to land.
  const normalize = value => compactText(value.replaceAll("\u200B", ""), Infinity);
  const actual = normalize(host.innerText ?? inputValue(host));
  const expected = normalize(text);
  return clear ? actual === expected : actual.includes(expected);
}

function humanRequired() {
  return {
    outcome: "human_required",
    detail: "Target is inside an active challenge/CAPTCHA widget; request human handoff instead.",
    hint: 'Call request_human_handoff with reason="captcha" instead of interacting with challenge widgets.',
    try: [{ tool: "request_human_handoff", reason: "captcha" }],
  };
}

function sensitiveField(ref) {
  return {
    outcome: "invalid_params",
    detail: "Sensitive fields cannot be set directly; use fill_secret (or fill_secret with source='generate' for new sign-up passwords).",
    hint: "Call fill_secret with a configured secret_ref, local secret source, or {source:'generate', name:'...'} for a new password.",
    try: [{ tool: "fill_secret", ref }],
  };
}

function disabled(element) {
  return element.disabled || element.matches?.(":disabled") || element.getAttribute("aria-disabled") === "true";
}

function unavailable(element, ref, visible = true) {
  return {
    outcome: visible ? "not_interactable" : "not_visible",
    detail: describeElement(element) + (visible ? " is disabled" : " has no visible box"),
    hint: visible ? "Complete any required fields and wait for the control to be enabled." : "Reveal the control and wait for it to become visible.",
    try: ref != null ? [{ action: "wait_for", ref, state: visible ? "enabled" : "visible" }] : [],
  };
}

function relatedElements(element, attributes) {
  const root = element.getRootNode?.() ?? element.ownerDocument;
  const targets = new Set();
  for (const attr of attributes) {
    for (const id of (element.getAttribute(attr) ?? "").split(/\s+/u)) {
      const target = id && (root?.getElementById?.(id) ?? element.ownerDocument?.getElementById?.(id));
      if (target) {
        targets.add(target);
      }
    }
  }
  return [...targets];
}

// Prefer explicit links. Never guess between several sibling controls.
function linkedControl(trigger, selector, depth) {
  const label = trigger.closest?.("label") ?? (trigger.localName === "label" ? trigger : null);
  const control = label?.control ?? (label && relatedElements(label, ["for"])[0]);
  if (control?.matches(selector)) {
    return control;
  }
  const controlled = relatedElements(trigger, ["aria-controls"]).filter(el => el.matches(selector));
  if (controlled.length) {
    return controlled.length === 1 ? controlled[0] : null;
  }
  let node = trigger;
  for (let i = 0; node && i <= depth; i++, node = node.parentElement) {
    if (node.matches?.(FIELD_BOUNDARY)) {
      break;
    }
    const matches = node.querySelectorAll?.(selector);
    if (matches?.length) {
      return matches.length === 1 ? matches[0] : null;
    }
  }
  return null;
}

function dateFormat(element) {
  for (const sample of [element.getAttribute("placeholder"), element.getAttribute("pattern"), element.value]) {
    const hint = String(sample ?? "").toLowerCase().replaceAll("\\/", "/");
    if (/yyyy-mm-dd|\d{4}-\d\d-\d\d|\{4\}-/u.test(hint)) {
      return "iso";
    }
    const firstPart = hint.split("/")[0];
    if (hint.includes("dd/mm/yyyy") || firstPart === "dd" || firstPart.includes("3[01]") || firstPart.includes("[0-3]")) {
      return "dmy";
    }
    const parts = /^(\d\d?)\/(\d\d?)\/\d{4}$/u.exec(hint);
    if (parts) {
      return Number(parts[1]) > 12 ? "dmy" : "mdy";
    }
    if (/mm\/dd\/yyyy|\{2\}\/.*\{4\}/u.test(hint) || firstPart.includes("1[0-2]")) {
      return "mdy";
    }
  }
  return null;
}

function formatDate(iso, format) {
  const [year, month, day] = iso.split("-");
  if (format === "dmy") {
    return [day, month, year].join("/");
  }
  return format === "mdy" ? [month, day, year].join("/") : iso;
}

// Require a full date. A day number alone can occur in two adjacent months.
function calendarDate(label, format) {
  label = compactText(label).replace(/\b(\d{1,2})(?:st|nd|rd|th)\b/giu, "$1");
  const iso = /\b\d{4}-\d\d-\d\d\b/u.exec(label)?.[0];
  if (iso) {
    return iso;
  }
  const parts = /\b(\d{1,2})\/(\d{1,2})\/(\d{4})\b/u.exec(label);
  if (parts) {
    const [, first, second, year] = parts;
    const [day, month] = (format === "dmy" && Number(second) <= 12) || Number(first) > 12 ? [first, second] : [second, first];
    return [year, month.padStart(2, "0"), day.padStart(2, "0")].join("-");
  }
  const full = /\b(?:[a-z]{3,9} \d{1,2}|\d{1,2} [a-z]{3,9}),? \d{4}\b/iu.exec(label);
  if (full) {
    const time = Date.parse(full[0] + " UTC");
    if (Number.isFinite(time)) {
      return new Date(time).toISOString().slice(0, 10);
    }
  }
  return null;
}

const COMBO_POPUP = "[role='listbox'], [role='menu']";

function hasComboPopup(element) {
  return relatedElements(element, ["aria-controls", "aria-owns"]).some(
    node => node.matches(COMBO_POPUP) || Boolean(node.querySelector?.(COMBO_POPUP))
  );
}

function isCombo(element) {
  return inferredRole(element) === "combobox" ||
    ["listbox", "menu"].includes(element.getAttribute("aria-haspopup")) ||
    hasComboPopup(element);
}

function hiddenSelect(select) {
  if (!isElementVisible(select) || select.matches(".select2-hidden-accessible, .sr-only")) {
    return true;
  }
  const { width, height } = elementBox(select);
  const style = safeComputedStyle(select);
  return width <= 1 || height <= 1 || style?.opacity === "0" ||
    Boolean((style?.clip && style.clip !== "auto") || (style?.clipPath && style.clipPath !== "none"));
}

// Compare the option label separately from a field caption and trailing icons.
function displaysOption(display, name) {
  const text = compactText(display).toLowerCase();
  const label = compactText(name).toLowerCase();
  if (!label) {
    return false;
  }
  const start = text.lastIndexOf(label);
  return start >= 0 && (start === 0 || /:\s*$/u.test(text.slice(0, start))) &&
    /^[\s▾▿▼⌄∨×✕✖]*$/u.test(text.slice(start + label.length));
}

function overlayRoot(hit) {
  let positioned = null;
  for (let node = hit; node; node = node.parentElement ?? node.getRootNode?.()?.host) {
    if (node.matches?.(DIALOG)) {
      return node;
    }
    const style = !positioned && safeComputedStyle(node);
    if (["fixed", "sticky"].includes(style?.position) && /^-?\d+$/u.test(style.zIndex)) {
      positioned = node;
    }
  }
  return positioned ?? hit;
}

export class AgentInputSynthesizer {
  constructor(actor, refStore = null) {
    this.actor = actor;
    this.refStore = refStore ?? actor.refStore ?? new AgentRefStore(actor);
    this._popupByTrigger = new WeakMap();
    this._rngState = 0x9e3779b9;
  }

  _nextRand() {
    let x = (this._rngState |= 0);
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this._rngState = x >>> 0;
    return (this._rngState & 0xfffffff) / 0x10000000;
  }

  _isAborted(leaseEpoch = 0) {
    if (this.actor?._aborted) {
      return true;
    }
    const targetEpoch = numberOrZero(leaseEpoch);
    if (targetEpoch && this._leaseEpoch && targetEpoch !== this._leaseEpoch) {
      return true;
    }
    const bc = this.browsingContext;
    if (bc && "agentJobOwnerId" in (bc.top ?? bc)) {
      if (!numberOrZero((bc.top ?? bc).agentJobOwnerId)) {
        return true;
      }
    }
    return false;
  }

  async _cadenceSleep(ms, leaseEpoch = 0) {
    const waitMs = Math.max(1, Math.min(250, Math.round(Number(ms) || 0)));
    if (this._isAborted(leaseEpoch)) return false;
    await new Promise(resolve => this._setTimer(resolve, waitMs));
    return !this._isAborted(leaseEpoch);
  }

  _naturalKeyDelayMs(prevChar, nextChar) {
    // Log-normal around ~85ms median (clamped 32..210ms) with subtle pause after spaces/punctuation.
    const u1 = Math.max(1e-6, this._nextRand());
    const u2 = this._nextRand();
    const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
    let ms = Math.exp(Math.log(85) + 0.32 * z);
    if (prevChar === " " || prevChar === "." || prevChar === ",") {
      ms += 18 + this._nextRand() * 24;
    } else if (prevChar === nextChar) {
      ms *= 0.8;
    }
    return clamp(Math.round(ms), 32, 210);
  }

  async _movePointerNatural(targetX, targetY, { modifiers = 0, buttons = 0, leaseEpoch = 0 } = {}) {
    const startX = this._lastMouseX ?? targetX;
    const startY = this._lastMouseY ?? targetY;
    const dist = Math.hypot(targetX - startX, targetY - startY);
    const steps = dist < 4 ? 1 : clamp(Math.round(3 + Math.log2(dist + 1)), 3, 12);
    const midX = (startX + targetX) / 2 + (this._nextRand() - 0.5) * Math.min(36, dist * 0.12);
    const midY = (startY + targetY) / 2 + (this._nextRand() - 0.5) * Math.min(36, dist * 0.12);
    for (let step = 1; step <= steps; step++) {
      if (this._isAborted(leaseEpoch)) return false;
      const tRaw = step / steps;
      const t = 1 - (1 - tRaw) * (1 - tRaw); // ease-out
      const oneMinus = 1 - t;
      const px = oneMinus * oneMinus * startX + 2 * oneMinus * t * midX + t * t * targetX;
      const py = oneMinus * oneMinus * startY + 2 * oneMinus * t * midY + t * t * targetY;
      this._synthesizeMouse("mousemove", px, py, this._mouseData({ modifiers, buttons }));
      this._lastMouseX = px;
      this._lastMouseY = py;
      if (step < steps) {
        if (!await this._cadenceSleep(8 + this._nextRand() * 10, leaseEpoch)) return false;
      }
    }
    return !this._isAborted(leaseEpoch);
  }

  _setTimer(fn, ms) {
    return (this.actor?._timers?.setTimeout ?? setTimeout)(fn, ms);
  }
  _clearTimer(id) {
    (this.actor?._timers?.clearTimeout ?? clearTimeout)(id);
  }

  get win() { return this.actor.win; }
  get document() { return this.actor.document; }
  get browsingContext() { return this.actor.browsingContext; }
  get innerWindowId() { return this.actor.innerWindowId; }
  get principalOrigin() { return this.actor.principalOrigin; }
  get _leaseEpoch() { return this.refStore.leaseEpoch; }
  get _heldMouseButtons() { return this.actor._heldMouseButtons ?? 0; }
  set _heldMouseButtons(value) { this.actor._heldMouseButtons = value; }
  get _heldModifierKeys() {
    if (!this.actor._heldModifierKeys) {
      this.actor._heldModifierKeys = new Set();
    }
    return this.actor._heldModifierKeys;
  }
  get _lastMouseX() { return this.actor._lastMouseX; }
  set _lastMouseX(value) { this.actor._lastMouseX = value; }
  get _lastMouseY() { return this.actor._lastMouseY; }
  set _lastMouseY(value) { this.actor._lastMouseY = value; }
  get _tip() { return this.actor._tip; }
  set _tip(value) { this.actor._tip = value; }
  get _pickerObserver() { return this.actor._pickerObserver; }
  set _pickerObserver(value) { this.actor._pickerObserver = value; }

  resolveRef(...args) {
    return typeof this.actor.resolveRef === "function"
      ? this.actor.resolveRef(...args)
      : this.refStore.resolveRef(...args);
  }
  sendAsyncMessage(...args) { return this.actor.sendAsyncMessage(...args); }

  _actionTarget(ref, { expectedSnapshotGen, leaseEpoch }, allowFocused = false) {
    const { element, entry } = !ref && allowFocused
      ? { element: deepActiveElement(this.win?.document) }
      : this.resolveRef(ref, { expectedSnapshotGen, leaseEpoch });
    if (!element) {
      return { failure: { outcome: "stale_ref" } };
    }
    // In an out-of-process frame the embedding frameElement may be inaccessible.
    if (isElementInsideChallenge(element) || isChallengeOrigin(element.ownerDocument?.URL)) {
      return { failure: humanRequired() };
    }
    return {
      element, ref, frameIndex: entry?.frameIndex ?? 0,
      expectedSnapshotGen: expectedSnapshotGen || entry?.snapshotGen || 0,
      leaseEpoch: leaseEpoch || this._leaseEpoch || 0,
    };
  }

  _mint(element, { frameIndex, expectedSnapshotGen, leaseEpoch }) {
    if (leaseEpoch && this._leaseEpoch && leaseEpoch !== this._leaseEpoch) {
      return null;
    }
    return this.refStore.mintOnDemandRef(element, frameIndex, expectedSnapshotGen, 0, leaseEpoch);
  }

  async _nextFrame(win) {
    await new Promise((resolve) => {
      let frame;
      const timeout = this._setTimer(() => {
        try {
          if (frame != null) {
            win?.cancelAnimationFrame?.(frame);
          }
        } catch {}
        resolve();
      }, 50);
      try {
        frame = win?.requestAnimationFrame?.(() => {
          this._clearTimer(timeout);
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
    let rect = null;
    let point = useViewportCenter && x == null && y == null
      ? { x: win.innerWidth / 2, y: win.innerHeight / 2 }
      : { x, y };
    if (ref) {
      const target = this._actionTarget(ref, { expectedSnapshotGen, leaseEpoch });
      if (target.failure) {
        return target.failure;
      }
      element = target.element;
      if (!verified) {
        const preRect = elementBox(element);
        const margin = 12;
        const alreadyInView =
          preRect.width > 0 &&
          preRect.height > 0 &&
          preRect.left >= margin &&
          preRect.top >= margin &&
          preRect.right <= Math.max(margin, win.innerWidth - margin) &&
          preRect.bottom <= Math.max(margin, win.innerHeight - margin) &&
          isElementVisible(element);
        if (alreadyInView) {
          rect = preRect;
        } else {
          this.scrollElementIntoView(element);
          await this._nextFrame(win);
          const first = elementBox(element);
          await this._nextFrame(win);
          rect = elementBox(element);
          if (["left", "top", "width", "height"].some(key => first[key] !== rect[key])) {
            await this._nextFrame(win);
            rect = elementBox(element);
          }
        }
        if (!element.isConnected || (target.leaseEpoch && this._leaseEpoch && target.leaseEpoch !== this._leaseEpoch)) {
          return { outcome: "stale_ref" };
        }
        if (isElementInsideChallenge(element)) {
          return humanRequired();
        }
      } else {
        rect = elementBox(element);
      }
      if (rect.width <= 0 || rect.height <= 0 || !isElementVisible(element)) {
        return unavailable(element, ref, false);
      }
      point = {
        x: clamp(rect.left + rect.width / 2, 0, Math.max(0, win.innerWidth - 1)),
        y: clamp(rect.top + rect.height / 2, 0, Math.max(0, win.innerHeight - 1)),
      };
      if (disabled(element)) {
        return unavailable(element, ref);
      }
      if (verified && (point.x !== verified.x || point.y !== verified.y)) {
        return { outcome: "occluded", detail: "target moved during hit testing" };
      }
      const occlusion = this._occlusionInfo(element, point.x, point.y, target);
      if (occlusion) {
        return occlusion;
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
      if (isElementInsideChallenge(hit) || isChallengeOrigin(win.document.URL)) {
        return humanRequired();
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
      rect,
    };
  }

  occlusionDetail(target, x, y) {
    return this._occlusionInfo(target, x, y)?.detail ?? "";
  }

  _occlusionInfo(target, x, y, identity) {
    if (!this.win?.document) {
      return { outcome: "navigated", detail: "document is gone" };
    }
    let candidate = target;
    while (candidate) {
      const root = candidate.getRootNode();
      const hit = root.elementsFromPoint(x, y)[0];
      if (!hit || !(candidate === hit || candidate.contains(hit))) {
        const detail = `${describeElement(hit)} covers ${describeElement(candidate)}`;
        if (!identity) {
          return { detail };
        }
        const overlay = overlayRoot(hit);
        const covering = overlay && {
          ref: this._mint(overlay, identity),
          role: overlay.localName === "dialog" && !overlay.getAttribute("role") ? "dialog" : inferredRole(overlay),
          name: accessibleName(overlay),
        };
        const buttons = Array.from(overlay?.querySelectorAll?.(BUTTONS) ?? []);
        if (overlay?.matches?.(BUTTONS)) {
          buttons.unshift(overlay);
        }
        const dismiss = buttons.find(button =>
          /\b(close|dismiss|reject|accept)\b|^[×✕]$/iu.test(accessibleName(button) || button.value) &&
          isElementVisible(button) && !disabled(button) && !isElementInsideChallenge(button));
        const dismissRef = dismiss ? this._mint(dismiss, identity) : null;
        return {
          outcome: "occluded", x, y, detail,
          covered_by: covering ?? null,
          hint: dismissRef != null ? "Review the covering dialog and its button before retrying." : "Try Escape to dismiss the overlay, then retry.",
          try: dismissRef != null ? [{ action: "click", ref: dismissRef }] : [{ action: "press_key", key: "Escape" }],
        };
      }
      if (isElementInsideChallenge(hit)) {
        return humanRequired();
      }
      candidate = root.host;
    }
    return null;
  }

  _embeddingFrame({ browsingContextId, ref, expectedSnapshotGen, leaseEpoch }) {
    const { element: frame, entry } = this.resolveRef(ref, { expectedSnapshotGen, leaseEpoch });
    const context = frame?.frameLoader?.browsingContext ?? frame?.browsingContext;
    return { frame: context?.id === browsingContextId ? frame : null, frameIndex: entry?.frameIndex };
  }

  projectFrameBox({ box, scrollIntoView = true, allowHandoffRead = false, ...identity }) {
    const { frame } = this._embeddingFrame(identity);
    if (!frame) {
      return { outcome: "stale_ref" };
    }
    if (scrollIntoView && !allowHandoffRead) {
      this.scrollElementIntoView(frame);
    }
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
    const { frame, frameIndex } = this._embeddingFrame(identity);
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
    return this._occlusionInfo(frame, px, py, { ...identity, frameIndex }) ??
      { outcome: "ready", x: px, y: py };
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
      return this._withSynthesizing(() => win.synthesizeMouseEvent(type, x, y, data, options));
    }
    const utils = win?.windowUtils;
    if (utils?.sendMouseEvent) {
      return this._withSynthesizing(() => utils.sendMouseEvent(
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
      ));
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
    const timer = this._setTimer(() => this.clearPickerObserver({ actionId, leaseEpoch }), expiresAt - Date.now());
    this._pickerObserver = { observer, timer, actionId, leaseEpoch, expiresAt };
    return { outcome: "ready" };
  }

  clearPickerObserver(identity) {
    const active = this._pickerObserver;
    if (!active || (identity && (identity.actionId !== active.actionId || identity.leaseEpoch !== active.leaseEpoch))) {
      return;
    }
    this._pickerObserver = null;
    this._clearTimer(active.timer);
    Services.obs.removeObserver(active.observer, "file-input-picker-opening");
  }

  async click({ ref = null, x = null, y = null, button = "left", click_count = 1, clickCount = click_count, modifiers = 0, verifiedStart, expectedSnapshotGen = 0, leaseEpoch = 0, inputProfile = "instant" } = {}) {
    let target = await this.prepareTarget({ ref, x, y, expectedSnapshotGen, leaseEpoch, verified: verifiedStart });
    if (target.outcome != "ready") {
      return target;
    }
    const natural = inputProfile === "natural";
    let clickX = target.x;
    let clickY = target.y;
    if (natural && target.rect && target.rect.width >= 10 && target.rect.height >= 10 && ref) {
      const offX = (this._nextRand() - 0.5) * target.rect.width * 0.35;
      const offY = (this._nextRand() - 0.5) * target.rect.height * 0.35;
      const candX = clamp(target.x + offX, 0, Math.max(0, (this.win?.innerWidth ?? 1) - 1));
      const candY = clamp(target.y + offY, 0, Math.max(0, (this.win?.innerHeight ?? 1) - 1));
      const resolved = this.resolveRef(ref, { expectedSnapshotGen, leaseEpoch });
      if (resolved?.element && !this._occlusionInfo(resolved.element, candX, candY, null)) {
        clickX = candX;
        clickY = candY;
      }
    }
    const count = Math.max(1, Math.min(3, Number(clickCount) || 1));
    const buttons = BUTTON_BITS[String(button).toLowerCase()] ?? 1;
    try {
      if (natural) {
        if (!await this._movePointerNatural(clickX, clickY, { modifiers, buttons: 0, leaseEpoch })) {
          return { outcome: "lease_revoked" };
        }
      } else {
        this._synthesizeMouse("mousemove", clickX, clickY, this._mouseData({ modifiers, buttons: 0 }));
        this._lastMouseX = clickX;
        this._lastMouseY = clickY;
      }
      if (ref) {
        // Moving the pointer can collapse a previously hovered CSS :hover menu
        // and shift the target element; re-resolve before clicking.
        const settled = await this.prepareTarget({ ref, expectedSnapshotGen, leaseEpoch });
        if (settled.outcome != "ready") {
          return settled;
        }
        if (Math.abs(settled.x - target.x) > 1 || Math.abs(settled.y - target.y) > 1) {
          target = settled;
          clickX = settled.x;
          clickY = settled.y;
          this._synthesizeMouse("mousemove", clickX, clickY, this._mouseData({ modifiers, buttons: 0 }));
          this._lastMouseX = clickX;
          this._lastMouseY = clickY;
        }
      }
      for (let iteration = 1; iteration <= count; iteration++) {
        if (natural && this._isAborted(leaseEpoch)) {
          return { outcome: "lease_revoked" };
        }
        this._heldMouseButtons |= buttons;
        try {
          this._synthesizeMouse("mousedown", clickX, clickY, this._mouseData({ button, clickCount: iteration, modifiers, buttons }));
          if (natural) {
            if (!await this._cadenceSleep(18 + this._nextRand() * 26, leaseEpoch)) {
              this._heldMouseButtons &= ~buttons;
              return { outcome: "lease_revoked" };
            }
          }
          this._synthesizeMouse("mouseup", clickX, clickY, this._mouseData({ button, clickCount: iteration, modifiers, buttons: 0 }));
        } finally {
          this._heldMouseButtons &= ~buttons;
        }
      }
      await this._nextFrame(this.win);
      return { outcome: "done", detail: "", x: clickX, y: clickY };
    } catch (ex) {
      return { outcome: "input_failed", detail: ex?.message ?? String(ex) };
    }
  }

  async hover({ ref = null, x = null, y = null, steps = 8, verifiedStart, expectedSnapshotGen = 0, leaseEpoch = 0 } = {}) {
    const target = await this.prepareTarget({ ref, x, y, expectedSnapshotGen, leaseEpoch, verified: verifiedStart });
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
    leaseEpoch = 0,
  } = {}) {
    const from = await this.prepareTarget({ ref: from_ref, x: from_x, y: from_y, expectedSnapshotGen, leaseEpoch, verified: verifiedStart });
    if (from.outcome != "ready") {
      return from;
    }
    const to = await this.prepareTarget({ ref: to_ref, x: to_x, y: to_y, expectedSnapshotGen, leaseEpoch, verified: verifiedEnd });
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

  _scrollMeasurements(ref, x, y, expectedSnapshotGen, deltaX, deltaY, leaseEpoch) {
    const win = this.win;
    let element = null;
    if (ref) {
      element = this.resolveRef(ref, { expectedSnapshotGen, leaseEpoch }).element;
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

  async scroll({ ref = null, x = null, y = null, delta_x = 0, delta_y = 0, deltaX = delta_x, deltaY = delta_y, modifiers = 0, verifiedStart, expectedSnapshotGen, leaseEpoch, useViewportCenter = false, inputProfile = "instant" } = {}) {
    const win = this.win;
    const target = await this.prepareTarget({ ref, x, y, expectedSnapshotGen, leaseEpoch, verified: verifiedStart, useViewportCenter });
    if (target.outcome != "ready") {
      return target;
    }
    const measurement = this._scrollMeasurements(ref, target.x, target.y, expectedSnapshotGen, deltaX, deltaY, leaseEpoch);
    const before = measurement.read();
    try {
      const dx = Number(deltaX) || 0;
      const dy = Number(deltaY) || 0;
      const sendWheel = (sx, sy) => {
        this._withSynthesizing(() => {
          win.windowUtils.sendWheelEvent(
            target.x,
            target.y,
            sx,
            sy,
            0,
            0,
            modifierBits(modifiers, win),
            Math.sign(sx),
            Math.sign(sy),
            0,
          );
        });
      };
      if (inputProfile === "natural" && (Math.abs(dx) >= 60 || Math.abs(dy) >= 60)) {
        const ticks = clamp(Math.round(3 + Math.min(2, Math.hypot(dx, dy) / 300)), 3, 5);
        const weights = Array.from({ length: ticks }, (_, i) => {
          const mid = (ticks - 1) / 2;
          return 1 + 0.4 * (1 - Math.abs(i - mid) / Math.max(1, mid));
        });
        const totalW = weights.reduce((a, b) => a + b, 0);
        let remX = dx;
        let remY = dy;
        for (let i = 0; i < ticks; i++) {
          if (this._isAborted(leaseEpoch)) return { outcome: "lease_revoked" };
          const stepX = i === ticks - 1 ? remX : Math.round((dx * weights[i]) / totalW);
          const stepY = i === ticks - 1 ? remY : Math.round((dy * weights[i]) / totalW);
          remX -= stepX;
          remY -= stepY;
          sendWheel(stepX, stepY);
          if (i < ticks - 1) {
            if (!await this._cadenceSleep(16 + this._nextRand() * 14, leaseEpoch)) {
              return { outcome: "lease_revoked" };
            }
          }
        }
      } else {
        sendWheel(dx, dy);
      }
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
    if (typeof this.actor._textInputProcessorOverride === "function") {
      return this.actor._textInputProcessorOverride();
    }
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

  _withSynthesizing(fn) {
    if (typeof this.actor?.withSynthesizing === "function") {
      return this.actor.withSynthesizing(fn);
    }
    this.actor._synthesizing = true;
    try {
      return fn();
    } finally {
      this.actor._synthesizing = false;
    }
  }

  _dispatchKey(tip, key, modifiers, direction) {
    const event = this._keyboardEvent(key, modifiers);
    return this._withSynthesizing(() => (direction == "down" ? tip.keydown(event) : tip.keyup(event)));
  }

  _commitComposition(tip, text) {
    return this._withSynthesizing(() => tip.commitCompositionWith(text));
  }

  _focusEditable(element) {
    if (!element) {
      return { outcome: "stale_ref" };
    }
    if (!isEditableElement(element)) {
      return { outcome: "not_editable" };
    }
    try {
      element.focus({ preventScroll: true });
    } catch (ex) {
      element.focus?.();
    }
    if (isElementInsideChallenge(deepActiveElement(this.win?.document))) {
      return humanRequired();
    }
    if (element.getRootNode().activeElement !== element) {
      return { outcome: "focus_failed" };
    }
    return { element, outcome: "ready" };
  }

  clearEditableWithKeyboard(tip) {
    let keyEvents = 0;
    const selectAllMod = acceleratorModifierName();
    const modifiers = this._modifierState([selectAllMod]);
    this._heldModifierKeys.add(selectAllMod);
    try {
      this._dispatchKey(tip, selectAllMod, modifiers, "down");
      keyEvents++;
      this._dispatchKey(tip, "a", modifiers, "down");
      keyEvents++;
      this._dispatchKey(tip, "a", modifiers, "up");
      keyEvents++;
    } finally {
      const held = this._heldModifierKeys.size;
      this._releaseModifiers(tip);
      keyEvents += held;
    }
    this._dispatchKey(tip, "Backspace", this._modifierState([]), "down");
    keyEvents++;
    this._dispatchKey(tip, "Backspace", this._modifierState([]), "up");
    keyEvents++;
    return keyEvents;
  }

  async _fillEditor(host, text, clear, sensitive) {
    const focused = this._focusEditable(host);
    if (focused.outcome !== "ready") {
      return focused;
    }
    try {
      const tip = this._textInputProcessor();
      if (clear) {
        this.clearEditableWithKeyboard(tip);
      }
      const lines = text.split(/\r\n?|\n/u);
      for (const [index, line] of lines.entries()) {
        if (index) {
          this._dispatchKey(tip, "Enter", {}, "down");
          this._dispatchKey(tip, "Enter", {}, "up");
        }
        if (line) {
          this._commitComposition(tip, line);
        }
      }
      await this._nextFrame(this.win);
      const matches = editorMatches(host, text, clear);
      return { outcome: matches ? "done" : "value_mismatch", value_after: outboundValue(host, sensitive) };
    } catch (ex) {
      return inputFailure(host, sensitive, ex);
    }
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
    inputProfile = "instant",
  } = {}) {
    const target = this._actionTarget(ref, { expectedSnapshotGen, leaseEpoch });
    if (target.failure) {
      return target.failure;
    }
    const { element } = target;
    const host = editingHost(element);
    const sensitive = isSensitiveField(element) || (host !== element && isSensitiveField(host));
    if (disabled(element) || (host !== element && disabled(host))) {
      return unavailable(element, ref);
    }
    const naturalTyping = inputProfile === "natural" && !sensitive && mode === "auto";
    const sequential = mode === "type" || mode === "press_sequentially" || press_sequentially || naturalTyping;
    text = String(text ?? "");
    // Keep the legacy explicit plain-text setter only for non-Gecko hosts
    // without a text input service. Structured editors always require TIP.
    const plainSetter = mode === "setter" && host === element && !element.childElementCount &&
      !element.matches?.(EDITORS) && !/[\r\n]/u.test(text) &&
      !this.actor._textInputProcessorOverride && !this._tip &&
      (typeof Cc === "undefined" || !Cc["@mozilla.org/text-input-processor;1"]);
    if (element.isContentEditable || element.matches?.(EDITORS)) {
      if (sequential) {
        return this.pressSequentially({ ref, text, clear, delay_ms, expectedSnapshotGen, leaseEpoch, inputProfile });
      }
      if (!plainSetter) {
        return this._fillEditor(host, text, clear, sensitive);
      }
    }
    const tag = element.localName?.toLowerCase() ?? "";
    const inputType = tag === "input" ? (element.getAttribute?.("type") ?? element.type ?? "text").toLowerCase() : "";

    // Date/time/datetime-local/month/week/color/range inputs ignore TIP composition (#20).
    if ((tag === "input" && DIRECT_VALUE_INPUT_TYPES.has(inputType)) || mode === "setter") {
      const focused = this._focusEditable(element);
      if (focused.outcome !== "ready") {
        return focused;
      }
      let normalized = text;
      if (tag === "input" && DIRECT_VALUE_INPUT_TYPES.has(inputType)) {
        if (text !== "" || inputType === "color" || inputType === "range") {
          const check = validateDirectInputValue(inputType, text, {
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
        setNativeControlValue(element, normalized, win);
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

    if (sequential) {
      return this.pressSequentially({
        ref,
        text,
        clear,
        delay_ms,
        expectedSnapshotGen,
        leaseEpoch,
        inputProfile,
      });
    }

    const focused = this._focusEditable(element);
    if (focused.outcome !== "ready") {
      return focused;
    }
    const expected = clear ? text : expectedInsertion(element, text);
    try {
      const tip = this._textInputProcessor();
      if (clear) {
        this.clearEditableWithKeyboard(tip);
      }
      if (text.length) {
        this._commitComposition(tip, text);
      }
      await this._nextFrame(this.win);
      const valueAfter = inputValue(element);
      return {
        outcome: (expected == null ? valueAfter.includes(text) : valueAfter === expected) ? "done" : "value_mismatch",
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
    inputProfile = "instant",
  } = {}) {
    const target = this._actionTarget(ref, { expectedSnapshotGen, leaseEpoch }, true);
    if (target.failure) {
      return target.failure;
    }
    const element = editingHost(target.element);
    if (disabled(target.element) || (element !== target.element && disabled(element))) {
      return unavailable(element, ref);
    }
    const sensitive = isSensitiveField(target.element) || (element !== target.element && isSensitiveField(element));
    const focused = this._focusEditable(element);
    if (focused.outcome !== "ready") {
      return focused;
    }
    const content = String(text ?? "");
    const chars = Array.from(element.isContentEditable ? content.replace(/\r\n?/gu, "\n") : content);
    const delayMs = clamp(Math.floor(Number(delay_ms) || 0), 0, 500);
    const natural = inputProfile === "natural" && !sensitive;
    const targetEpoch = numberOrZero(leaseEpoch || this._leaseEpoch);
    let keyEvents = 0;
    try {
      const tip = this._textInputProcessor();
      if (clear) {
        keyEvents += this.clearEditableWithKeyboard(tip);
      }
      for (let i = 0; i < chars.length; i++) {
        if (this._isAborted(targetEpoch)) {
          return { outcome: "lease_revoked", chars_typed: i, key_events: keyEvents, value_after: "" };
        }
        if (!element.isConnected || (targetEpoch && this._leaseEpoch && this._leaseEpoch !== targetEpoch)) {
          return { outcome: "stale_ref", chars_typed: i, key_events: keyEvents, value_after: "" };
        }
        if (isElementInsideChallenge(element) || isElementInsideChallenge(deepActiveElement(this.win.document))) {
          return humanRequired();
        }
        const rawCh = chars[i];
        const keyName = rawCh === "\n" ? "Enter" : rawCh === "\t" ? "Tab" : rawCh;
        const needsShift = keyName.length === 1 && keyName !== keyName.toLowerCase() && keyName === keyName.toUpperCase();
        const modState = this._modifierState(needsShift ? ["Shift"] : []);
        const beforeKey = inputValue(element);
        this._dispatchKey(tip, keyName, modState, "down");
        keyEvents++;
        if (natural) {
          if (!await this._cadenceSleep(16 + this._nextRand() * 24, targetEpoch)) {
            this._dispatchKey(tip, keyName, modState, "up");
            return { outcome: "lease_revoked", chars_typed: i, key_events: keyEvents, value_after: "" };
          }
        }
        this._dispatchKey(tip, keyName, modState, "up");
        keyEvents++;
        // Trusted input is synchronous in Gecko, but yield one microtask so
        // test doubles and emergency failover handlers can apply the edit.
        await Promise.resolve();
        if (keyName.length === 1 && inputValue(element) === beforeKey) {
          return {
            outcome: "input_failed",
            detail: `keystroke ${i + 1} did not change the target value`,
            chars_typed: i,
            key_events: keyEvents,
            value_after: outboundValue(element, sensitive),
          };
        }
        if (i + 1 < chars.length) {
          const gap = delayMs > 0 ? delayMs : (natural ? this._naturalKeyDelayMs(rawCh, chars[i + 1]) : 0);
          if (gap > 0) {
            if (!await this._cadenceSleep(gap, targetEpoch)) {
              return { outcome: "lease_revoked", chars_typed: i + 1, key_events: keyEvents, value_after: "" };
            }
          }
        }
      }
      await this._nextFrame(this.win);
      return {
        outcome: element.isContentEditable && !editorMatches(element, content, clear) ? "value_mismatch" : "done",
        chars_typed: chars.length,
        key_events: keyEvents,
        value_after: outboundValue(element, sensitive),
      };
    } catch (ex) {
      return inputFailure(element, sensitive, ex);
    }
  }

  async insertText({ ref = null, text = "", expectedSnapshotGen = 0, leaseEpoch = 0 } = {}) {
    const target = this._actionTarget(ref, { expectedSnapshotGen, leaseEpoch }, true);
    if (target.failure) {
      return target.failure;
    }
    const element = editingHost(target.element);
    if (disabled(target.element) || (element !== target.element && disabled(element))) {
      return unavailable(element, ref);
    }
    const sensitive = isSensitiveField(target.element) || (element !== target.element && isSensitiveField(element));
    const focused = this._focusEditable(element);
    if (focused.outcome !== "ready") {
      return focused;
    }
    text = String(text ?? "");
    try {
      const expected = expectedInsertion(element, text);
      const tip = this._textInputProcessor();
      if (text.length) {
        this._commitComposition(tip, text);
      }
      await this._nextFrame(this.win);
      const actual = inputValue(element);
      const matches = expected == null ? actual.includes(text) : actual === expected;
      return { outcome: matches ? "done" : "value_mismatch", value_after: outboundValue(element, sensitive) };
    } catch (ex) {
      return inputFailure(element, sensitive, ex);
    }
  }

  async pressKey({ key, modifiers = [], ref = null, expectedSnapshotGen = 0, leaseEpoch = 0 } = {}) {
    if (ref) {
      const target = this._actionTarget(ref, { expectedSnapshotGen, leaseEpoch });
      if (target.failure) {
        return target.failure;
      }
      try {
        target.element.focus({ preventScroll: true });
      } catch (ex) {}
    }
    if (isElementInsideChallenge(deepActiveElement(this.win?.document)) || isChallengeOrigin(this.win?.document?.URL)) {
      return humanRequired();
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

  async setField({
    ref, text, value, values, label, index, checked, date, clear = true, mode = "auto",
    press_sequentially = false, expectedSnapshotGen = 0, leaseEpoch = 0,
  } = {}) {
    const target = this._actionTarget(ref, { expectedSnapshotGen, leaseEpoch });
    if (target.failure) {
      return target.failure;
    }
    const { element } = target;
    if (isSensitiveField(element) || (element.isContentEditable && isSensitiveField(editingHost(element)))) {
      return sensitiveField(ref);
    }
    if (disabled(element)) {
      return unavailable(element, ref);
    }

    const role = inferredRole(element);
    const type = element.localName === "input" ? element.type : "";
    if (["checkbox", "radio", "switch"].includes(role) || ["checkbox", "radio"].includes(type)) {
      return this._setChecked(target, checked ?? value);
    }

    const content = String(date ?? text ?? value ?? label ?? "");
    if (DIRECT_VALUE_INPUT_TYPES.has(type)) {
      return this.fill({ ref, text: content, expectedSnapshotGen, leaseEpoch });
    }
    if (["text", "search", "tel"].includes(type) && (date != null ||
        (/^\d{4}-\d\d-\d\d$/u.test(content) && dateFormat(element)))) {
      return this._setDate(target, content);
    }

    if (element.localName === "select" || isCombo(element) ||
        (!isEditableElement(element) && !element.matches?.(EDITORS))) {
      const selection = await this._select(target, { value, values, label: label ?? text, index });
      if (selection.outcome !== "not_a_select") {
        return selection;
      }
      return { outcome: "widget_unsupported", detail: "No supported control was found for this ref." };
    }
    return this.fill({ ref, text: content, clear, mode, press_sequentially, expectedSnapshotGen, leaseEpoch });
  }

  async _setChecked(target, checked) {
    const { element, ref, leaseEpoch, expectedSnapshotGen } = target;
    const native = element.localName === "input" && ["checkbox", "radio"].includes(element.type);
    const read = () => {
      if (native) {
        return element.indeterminate ? "mixed" : element.checked;
      }
      const state = element.getAttribute("aria-checked");
      return state === "mixed" ? state : state === "true";
    };
    if (typeof checked !== "boolean") {
      return { outcome: "invalid_params", detail: "Provide a boolean checked state." };
    }
    if (!checked && (inferredRole(element) === "radio" || element.type === "radio")) {
      return { outcome: "widget_unsupported", detail: "Radio buttons cannot be unchecked directly; select another radio in the group." };
    }
    if (read() === checked) {
      return { outcome: "done", changed: false, checked };
    }
    const click = await this.click({ ref, expectedSnapshotGen, leaseEpoch });
    if (click.outcome !== "done") {
      return click;
    }
    const after = read();
    return { outcome: after === checked ? "done" : "value_mismatch", changed: after === checked, checked: after };
  }

  async selectOption({ ref, value, label, index, values, expectedSnapshotGen = 0, leaseEpoch = 0 } = {}) {
    const target = this._actionTarget(ref, { expectedSnapshotGen, leaseEpoch });
    if (target.failure) {
      return target.failure;
    }
    if (isSensitiveField(target.element)) {
      return sensitiveField(ref);
    }
    if (disabled(target.element)) {
      return unavailable(target.element, ref);
    }
    return this._select(target, { value, label, index, values });
  }

  async _select(target, params) {
    const { element, ref } = target;
    if (element.localName === "select") {
      return this._selectNative(element, params);
    }
    if (!isElementVisible(element)) {
      return unavailable(element, ref, false);
    }
    // An explicit popup takes precedence over unrelated controls in a shared form.
    if (hasComboPopup(element)) {
      return this._selectCombo(target, params);
    }
    // A portaled list may not exist until the first click. Only look for
    // directly linked or contained selects when the trigger declares a popup.
    const declaresPopup = ["listbox", "menu"].includes(element.getAttribute("aria-haspopup"));
    const select = linkedControl(element, "select", declaresPopup ? 0 : 3);
    if (select && hiddenSelect(select)) {
      if (isElementInsideChallenge(select)) {
        return humanRequired();
      }
      if (disabled(select)) {
        return unavailable(select, this._mint(select, target));
      }
      return this._selectNative(select, params);
    }
    return isCombo(element) ? this._selectCombo(target, params) : { outcome: "not_a_select" };
  }

  async _selectNative(select, { value, label, index, values }) {
    const requested = new Set(Array.isArray(values) ? values.map(String) : []);
    if (value !== undefined) {
      requested.add(String(value));
    }
    const options = Array.from(select.options);
    const matches = options.filter((option, i) => !disabled(option) &&
      (requested.has(option.value) || i === index || (label !== undefined && option.label === label)));
    if (!matches.length && !(select.multiple && Array.isArray(values) && !values.length)) {
      const available = options
        .filter(option => !disabled(option))
        .filter(option => {
          const lbl = compactText(option.label || option.text);
          const val = String(option.value ?? "");
          if (!lbl && !val) return false;
          return !(val === "" && /^(?:select|choose)\b/iu.test(lbl));
        })
        .map(option => {
          const lbl = compactText(option.label || option.text);
          const val = String(option.value ?? "");
          return val && lbl && val !== lbl ? `${lbl} (${val})` : (lbl || val);
        })
        .slice(0, 25);
      return {
        outcome: "no_matching_option",
        detail: "No enabled option matched.",
        available,
        selected_values: Array.from(select.selectedOptions ?? [], option => option.value),
      };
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
    await this._nextFrame(win);
    const selected = Array.from(select.selectedOptions ?? []);
    const wanted = select.multiple ? matches : matches.slice(0, 1);
    const committed = selected.length === wanted.length && wanted.every((option, i) => selected[i] === option);
    return {
      outcome: committed ? "done" : "value_mismatch",
      selected_values: selected.map(option => option.value),
    };
  }

  // Account for portals and IDs that are only assigned while the popup is open.
  async _openPopup(target, selector) {
    const { element, ref, expectedSnapshotGen, leaseEpoch } = target;
    const stale = () => !element.isConnected || (leaseEpoch && this._leaseEpoch !== leaseEpoch);
    if (stale()) {
      return { failure: { outcome: "stale_ref" } };
    }
    const roots = new Set([element.getRootNode(), element.ownerDocument]);
    const visible = () => Array.from(roots).flatMap(root => Array.from(root?.querySelectorAll?.(selector) ?? []))
      .filter(node => node.isConnected && isElementVisible(node));
    const before = new Set(visible());
    const alreadyExpanded = element.getAttribute("aria-expanded") === "true";
    // A failed match leaves the menu open. Remember which portal this trigger
    // opened so a retry cannot close it or pick an unrelated pre-existing menu.
    const previous = this._popupByTrigger.get(element)?.deref();
    const find = () => {
      const linked = relatedElements(element, ["aria-controls", "aria-owns"]);
      let hasLinkedPopup = false;
      for (const node of linked) {
        const popup = node.matches(selector) ? node : node.querySelector(selector);
        if (popup) {
          hasLinkedPopup = true;
        }
        if (popup?.isConnected && isElementVisible(popup)) {
          return popup;
        }
      }
      const current = visible();
      const opened = current.filter(node => !before.has(node));
      if (!opened.length && current.includes(previous)) {
        return previous;
      }
      if (!opened.length && !hasLinkedPopup && alreadyExpanded && current.length === 1) {
        return current[0];
      }
      return opened.length === 1 ? opened[0] : null;
    };
    let popup = find();
    let didOpen = false;
    if (!popup) {
      didOpen = true;
      const click = await this.click({ ref, expectedSnapshotGen, leaseEpoch });
      if (stale()) {
        return { failure: { outcome: "stale_ref" } };
      }
      if (click.outcome !== "done") {
        return { failure: click };
      }
      popup = find();
    }
    const deadline = Date.now() + 800;
    while (!popup && Date.now() < deadline) {
      await new Promise(resolve => this._setTimer(resolve, Math.min(40, deadline - Date.now())));
      if (stale()) {
        return { failure: { outcome: "stale_ref" } };
      }
      popup = find();
    }
    if (!popup) {
      return { failure: { outcome: "widget_unsupported", detail: "No associated popup became visible." } };
    }
    if (isElementInsideChallenge(popup)) {
      return { failure: humanRequired() };
    }
    this._popupByTrigger.set(element, new WeakRef(popup));
    return { popup, find, didOpen };
  }

  async _dismissPopup(target, popup, find = null) {
    const active = () => {
      const current = find?.() ?? popup;
      return current?.isConnected && isElementVisible(current) ? current : null;
    };
    let openPopup = active();
    if (!openPopup) {
      return;
    }
    const { element, ref, expectedSnapshotGen, leaseEpoch } = target;
    try {
      await this.pressKey({ ref, key: "Escape", expectedSnapshotGen, leaseEpoch });
    } catch {}
    await this._nextFrame(this.win);
    openPopup = active();
    if (!openPopup) {
      return;
    }
    // Dispatch an outside mousedown/mouseup (e.g. React-Select portals listen
    // for document mousedown outside the trigger and listbox) and blur.
    try {
      const win = this.win;
      const box = elementBox(openPopup);
      const triggerBox = elementBox(element);
      const candidates = [
        [2, 2],
        [Math.max(2, (win?.innerWidth ?? 1280) - 4), 2],
        [2, Math.max(2, (win?.innerHeight ?? 800) - 4)],
      ];
      const inside = (b, x, y) => x >= b.left && x <= b.left + b.width && y >= b.top && y <= b.top + b.height;
      const outside = candidates.find(([x, y]) => !inside(box, x, y) && !inside(triggerBox, x, y));
      if (outside) {
        const [ox, oy] = outside;
        this._synthesizeMouse("mousedown", ox, oy, this._mouseData({ button: "left", clickCount: 1, buttons: 1 }));
        this._synthesizeMouse("mouseup", ox, oy, this._mouseData({ button: "left", clickCount: 1, buttons: 0 }));
      }
    } catch {}
    try {
      element.blur?.();
    } catch {}
    await this._nextFrame(this.win);
    openPopup = active();
    if (!openPopup) {
      return;
    }
    // Final fallback: click an explicit Close/Cancel button inside the popup dialog.
    const closeBtn = Array.from(openPopup.querySelectorAll?.(BUTTONS) ?? []).find(btn =>
      /^(?:close|cancel|dismiss)\b|^[×✕]$/iu.test(accessibleName(btn)) &&
      isElementVisible(btn) && !disabled(btn) && !isElementInsideChallenge(btn));
    if (closeBtn) {
      const closeRef = this._mint(closeBtn, target);
      if (closeRef) {
        try {
          await this.click({ ref: closeRef, expectedSnapshotGen, leaseEpoch });
        } catch {}
      }
    }
  }

  async _selectCombo(target, { label, value, values, index }) {
    const { element, ref, expectedSnapshotGen, leaseEpoch } = target;
    if (values && values.length !== 1) {
      return { outcome: "widget_unsupported", detail: "Choose one custom option per action." };
    }
    const query = compactText(label ?? value ?? values?.[0], Infinity);
    if (!query && !Number.isInteger(index)) {
      return { outcome: "invalid_params", detail: "Provide an option label, value, or index." };
    }
    const opened = await this._openPopup(target, COMBO_POPUP);
    if (opened.failure) {
      return opened.failure;
    }
    let { popup } = opened;
    const readOptions = container => Array.from(container?.querySelectorAll?.("[role='option'], [role='menuitem']") ?? [])
      .filter(el => isElementVisible(el) && !disabled(el));
    const readNames = opts => opts.map(el => accessibleName(el) || compactText(el.innerText ?? el.textContent));
    // Capture the unfiltered option list BEFORE typing a search filter so
    // failed lookups still report the real choices even when filtering yields 0 hits.
    const initialNames = readNames(readOptions(popup)).filter(Boolean);
    const search = [element, ...element.querySelectorAll("input"), ...popup.querySelectorAll("input")]
      .find(el => isEditableElement(el) && isElementVisible(el) && !disabled(el));
    const beforeSearchValue = search ? String(search.value ?? "") : "";
    let filteredApplied = false;
    if (search && query) {
      if (isElementInsideChallenge(search)) {
        return humanRequired();
      }
      if (isSensitiveField(search)) {
        return sensitiveField(ref);
      }
      const filtered = await this.fill({
        ref: search === element ? ref : this._mint(search, target), text: query, expectedSnapshotGen, leaseEpoch,
      });
      if (filtered.outcome !== "done") {
        if (opened.didOpen) {
          await this._dismissPopup(target, popup, opened.find);
        }
        return filtered;
      }
      filteredApplied = true;
      popup = opened.find() ?? popup;
      this._popupByTrigger.set(element, new WeakRef(popup));
    }
    const options = readOptions(popup);
    const names = readNames(options);
    const needle = query.toLowerCase();
    let matches = [];
    if (Number.isInteger(index)) {
      if (options[index]) {
        matches = [index];
      }
    } else {
      const folded = names.map(name => name.toLowerCase());
      for (const test of [name => name === needle, name => name.startsWith(needle), name => name.includes(needle)]) {
        matches = folded.flatMap((name, i) => test(name) ? [i] : []);
        if (matches.length) {
          break;
        }
      }
    }
    if (!matches.length) {
      let available = names.filter(Boolean);
      if (!available.length) {
        available = initialNames;
      }
      if (!available.length && filteredApplied && search) {
        try {
          await this.fill({
            ref: search === element ? ref : this._mint(search, target), text: beforeSearchValue, expectedSnapshotGen, leaseEpoch,
          });
          popup = opened.find() ?? popup;
          available = readNames(readOptions(popup)).filter(Boolean);
        } catch {}
      } else if (filteredApplied && search) {
        try {
          await this.fill({
            ref: search === element ? ref : this._mint(search, target), text: beforeSearchValue, expectedSnapshotGen, leaseEpoch,
          });
        } catch {}
      }
      if (opened.didOpen) {
        await this._dismissPopup(target, popup, opened.find);
      }
      return { outcome: "option_not_found", detail: "No enabled option matched.", available: available.slice(0, 25) };
    }
    if (matches.length > 1) {
      const candidates = matches.slice(0, 10).map(i => names[i]);
      if (filteredApplied && search) {
        try {
          await this.fill({
            ref: search === element ? ref : this._mint(search, target), text: beforeSearchValue, expectedSnapshotGen, leaseEpoch,
          });
        } catch {}
      }
      if (opened.didOpen) {
        await this._dismissPopup(target, popup, opened.find);
      }
      return { outcome: "ambiguous_option", detail: "Multiple options matched equally well.", candidates };
    }
    const option = options[matches[0]];
    const name = names[matches[0]];
    const active = () => [element, search].some(node => option.id &&
      node?.getAttribute("aria-activedescendant") === option.id);
    const display = () => {
      const parts = [element.innerText ?? element.textContent, element.getAttribute("aria-valuetext")];
      if (search === element) {
        // React-Select renders its chosen label outside the filter input.
        parts.push(element.parentElement?.innerText, element.parentElement?.parentElement?.innerText);
      }
      return parts.map(part => displaysOption(part, name));
    };
    const before = { value: element.value, active: active(), display: display() };
    // Moving the pointer over an option can highlight it before mousedown.
    // A native change during mousedown can also be a blur of the filter.
    let pressing = false;
    let changed = false;
    const onDown = () => {
      before.active = active();
      pressing = true;
    };
    const onUp = () => { pressing = false; };
    const onChange = event => {
      if (!pressing || !event.isTrusted) {
        changed = true;
      }
    };
    let result;
    try {
      option.addEventListener?.("mousedown", onDown, true);
      option.addEventListener?.("mouseup", onUp, true);
      search?.addEventListener?.("change", onChange, true);
      const optionRef = this._mint(option, target);
      if (!optionRef) {
        return { outcome: "stale_ref" };
      }
      result = await this.click({ ref: optionRef, expectedSnapshotGen, leaseEpoch });
    } finally {
      option.removeEventListener?.("mousedown", onDown, true);
      option.removeEventListener?.("mouseup", onUp, true);
      search?.removeEventListener?.("change", onChange, true);
    }
    if (result.outcome !== "done") {
      return result;
    }
    // Blurring an input can close the popup without committing its filter.
    const valueMatches = (search !== element || before.value !== element.value) &&
      displaysOption(element.value, name);
    const activeCommit = !before.active && active() &&
      (!search || !popup.isConnected || !isElementVisible(popup));
    const committed = option.getAttribute("aria-selected") === "true" ||
      activeCommit || valueMatches || (changed && displaysOption(search?.value, name)) ||
      display().some((matches, i) => matches && (search !== element || !before.display[i]));
    return { outcome: committed ? "done" : "value_mismatch", selected_values: committed ? [name] : [] };
  }

  async _setDate(target, content) {
    const { element, ref, expectedSnapshotGen, leaseEpoch } = target;
    const check = validateDirectInputValue("date", content);
    if (!check.ok) {
      return { outcome: "invalid_format", detail: check.detail, expected: check.expected };
    }
    const iso = check.normalized;
    const format = dateFormat(element);
    if (element.readOnly || element.getAttribute("aria-readonly") === "true") {
      return this._pickCalendarDate(target, iso, format);
    }
    const text = formatDate(iso, format);
    const filled = await this.fill({ ref, text, expectedSnapshotGen, leaseEpoch });
    const matchesDate = () => element.value === text || calendarDate(element.value, format) === iso;
    if (filled.outcome !== "done" && !(filled.outcome === "value_mismatch" && matchesDate())) {
      return filled;
    }
    const escape = await this.pressKey({ ref, key: "Escape", expectedSnapshotGen, leaseEpoch });
    if (escape.outcome !== "done") {
      return escape;
    }
    element.blur();
    await this._nextFrame(this.win);
    return { outcome: matchesDate() ? "done" : "value_mismatch", value_after: outboundValue(element) };
  }

  async _pickCalendarDate(target, iso, format) {
    const opened = await this._openPopup(target, "[role='grid']");
    if (opened.failure) {
      return opened.failure;
    }
    const { element, expectedSnapshotGen, leaseEpoch } = target;
    const targetYear = Number(iso.slice(0, 4));
    const targetMonthNum = Number(iso.slice(5, 7));
    const targetYm = iso.slice(0, 7);
    const monthsDiff = ym => {
      const y = Number(ym.slice(0, 4));
      const m = Number(ym.slice(5, 7));
      return (targetYear - y) * 12 + (targetMonthNum - m);
    };
    const click = node => {
      const nodeRef = this._mint(node, target);
      return nodeRef
        ? this.click({ ref: nodeRef, expectedSnapshotGen, leaseEpoch })
        : Promise.resolve({ outcome: "stale_ref" });
    };
    // Fast trusted click for repeated month/year calendar buttons once the
    // calendar is already visible in viewport, avoiding 6x RAF waits per step.
    const stepClick = async (node, prevYm, readGrid) => {
      if (!node?.isConnected || !isElementVisible(node) || disabled(node)) {
        return { outcome: "not_interactable" };
      }
      if (isElementInsideChallenge(node)) {
        return humanRequired();
      }
      const win = this.win;
      const rect = elementBox(node);
      if (rect.width <= 0 || rect.height <= 0) {
        return click(node);
      }
      const x = clamp(rect.left + rect.width / 2, 0, Math.max(0, (win?.innerWidth ?? 1280) - 1));
      const y = clamp(rect.top + rect.height / 2, 0, Math.max(0, (win?.innerHeight ?? 800) - 1));
      if (this._occlusionInfo(node, x, y)) {
        return click(node);
      }
      try {
        this._synthesizeMouse("mousemove", x, y, this._mouseData({ buttons: 0 }));
        this._synthesizeMouse("mousedown", x, y, this._mouseData({ button: "left", clickCount: 1, buttons: 1 }));
        this._synthesizeMouse("mouseup", x, y, this._mouseData({ button: "left", clickCount: 1, buttons: 0 }));
      } catch {
        return click(node);
      }
      await Promise.resolve();
      const updated = readGrid();
      if (!updated || updated.ym === prevYm) {
        await this._nextFrame(win);
      }
      return { outcome: "done" };
    };
    const findCalendarContainer = grid => {
      let container = grid;
      for (let depth = 0; depth < 3 && container.parentElement; depth++) {
        if (container.matches(DIALOG) || container.parentElement.matches(FIELD_BOUNDARY)) {
          break;
        }
        container = container.parentElement;
      }
      return container;
    };
    const findNavButton = (grid, directionRe, yearOnly) => {
      const test = container => Array.from(container.querySelectorAll(BUTTONS)).find(button => {
        const name = accessibleName(button);
        const isYear = /\byear\b/iu.test(name);
        return directionRe.test(name) && (yearOnly ? isYear : !isYear) && isElementVisible(button) && !disabled(button);
      });
      let container = grid;
      let nav = test(container);
      for (let depth = 0; !nav && depth < 3 && container.parentElement; depth++) {
        if (container.matches(DIALOG) || container.parentElement.matches(FIELD_BOUNDARY)) {
          break;
        }
        container = container.parentElement;
        nav = test(container);
      }
      return nav;
    };
    const readGridState = () => {
      const grid = opened.find() ?? (opened.popup.isConnected && isElementVisible(opened.popup) ? opened.popup : null);
      if (!grid) return null;
      const cells = Array.from(grid.querySelectorAll("[data-date], [aria-label]"))
        .filter(isElementVisible)
        .map(node => ({ node, date: calendarDate(node.getAttribute("data-date"), format) ??
          calendarDate(node.getAttribute("aria-label"), format) }))
        .filter(cell => cell.date);
      const ym = cells.length ? cells[Math.floor(cells.length / 2)].date.slice(0, 7) : "";
      return { grid, cells, ym };
    };
    const failAndClose = async result => {
      if (opened.didOpen) {
        await this._dismissPopup(target, opened.popup, opened.find);
      }
      return result;
    };

    // Fast path: if the calendar provides native year/month <select> dropdowns, use them first.
    const initial = readGridState();
    if (initial?.grid && !isElementInsideChallenge(initial.grid)) {
      const container = findCalendarContainer(initial.grid);
      const selects = Array.from(container.querySelectorAll("select")).filter(s => isElementVisible(s) && !disabled(s));
      for (const sel of selects) {
        const opts = Array.from(sel.options ?? []);
        const yearOpt = opts.find(o => !disabled(o) && (String(o.value).trim() === String(targetYear) || compactText(o.label) === String(targetYear)));
        if (yearOpt && opts.some(o => /^\d{4}$/u.test(String(o.value || o.label).trim()))) {
          await this._selectNative(sel, { value: yearOpt.value });
          await this._nextFrame(this.win);
        }
      }
    }

    const MAX_MOVES = 360;
    let stuckMoves = 0;
    let lastYm = "";
    for (let moves = 0; moves <= MAX_MOVES; moves++) {
      if (leaseEpoch && this._leaseEpoch && this._leaseEpoch !== leaseEpoch) {
        return { outcome: "stale_ref" };
      }
      const state = readGridState();
      if (!state) {
        break;
      }
      const { grid, cells, ym: month } = state;
      if (isElementInsideChallenge(grid)) {
        return humanRequired();
      }
      const match = cells.find(cell => cell.date === iso && !disabled(cell.node));
      if (match) {
        const result = await click(match.node);
        if (result.outcome !== "done") {
          return failAndClose(result);
        }
        const committed = calendarDate(element.value, format) === iso ||
          match.node.getAttribute("aria-selected") === "true";
        if (!committed) {
          return failAndClose({ outcome: "value_mismatch", value_after: outboundValue(element) });
        }
        return { outcome: "done", value_after: outboundValue(element) };
      }
      if (!cells.length || moves === MAX_MOVES || !month) {
        break;
      }
      if (iso.startsWith(month)) {
        break;
      }
      if (moves > 0) {
        const prevDist = lastYm ? Math.abs(monthsDiff(lastYm)) : Infinity;
        const currDist = Math.abs(monthsDiff(month));
        if (month === lastYm || currDist >= prevDist) {
          stuckMoves++;
          if (stuckMoves >= 2) {
            break;
          }
        } else {
          stuckMoves = 0;
        }
      }
      lastYm = month;
      const dist = monthsDiff(month);
      const direction = dist < 0 ? /\bprev(?:ious)?\b/iu : /\bnext\b/iu;
      let nav = Math.abs(dist) >= 12 ? findNavButton(grid, direction, true) : null;
      nav ??= findNavButton(grid, direction, false);
      if (!nav) {
        break;
      }
      const result = await stepClick(nav, month, readGridState);
      if (result.outcome !== "done") {
        return failAndClose(result);
      }
    }
    return failAndClose({
      outcome: "option_not_found",
      detail: `No enabled cell for ${iso} was found in the calendar picker.`,
    });
  }

  _verifiedFileList(fileList) {
    return Array.from(fileList ?? [], file => ({
      name: String(file?.name ?? ""),
      size: numberOrZero(file?.size),
      type: String(file?.type ?? ""),
    }));
  }

  _filesMatchAssets(verified, assets) {
    if (!Array.isArray(assets) || verified.length !== assets.length) {
      return false;
    }
    for (let i = 0; i < assets.length; i++) {
      const asset = assets[i];
      const rawSize = asset?.bytes?.byteLength ?? asset?.bytes?.length ?? asset?.size;
      const expectedSize = rawSize != null ? numberOrZero(rawSize) : null;
      if (verified[i].name !== String(asset?.name ?? "")) {
        return false;
      }
      if (expectedSize !== null && verified[i].size !== expectedSize) {
        return false;
      }
    }
    return true;
  }

  _uploadResultFiles(verified) {
    // Include the canonical {name,size,type} triple first-class, while keeping
    // the older bytes/mime aliases consumed by Wave 6 callers.
    return verified.map(file => ({
      name: file.name,
      size: file.size,
      type: file.type,
      bytes: file.size,
      mime: file.type,
    }));
  }

  _uploadTarget(ref, identity, drop) {
    const target = this._actionTarget(ref, identity);
    if (target.failure) {
      return target;
    }
    if (disabled(target.element)) {
      return { failure: unavailable(target.element, ref) };
    }
    if (drop || fileInput(target.element)) {
      return target;
    }
    const input = isElementVisible(target.element) && linkedControl(target.element, "input[type='file']", 4);
    if (!input) {
      return { failure: {
        outcome: "not_file_input",
        detail: "No file input is linked to the target.",
        hint: "Target a <input type=file> ref, its linked upload button, or pass drop: true for a dropzone.",
        try: [{ action: "upload_file", ref, drop: true }],
      } };
    }
    if (isElementInsideChallenge(input)) {
      return { failure: humanRequired() };
    }
    const inputRef = this._mint(input, target);
    if (disabled(input)) {
      return { failure: unavailable(input, inputRef) };
    }
    return { element: input, ref: inputRef };
  }

  resolveUploadTarget({ ref, expectedSnapshotGen = 0, leaseEpoch = 0 } = {}) {
    const target = this._uploadTarget(ref, { expectedSnapshotGen, leaseEpoch }, false);
    return target.failure ?? {
      outcome: "ready", target_ref: target.ref, is_file_input: true, multiple: !!target.element.multiple,
    };
  }

  async directUpload({ ref, assets = [], drop = false, expectedSnapshotGen = 0, leaseEpoch = 0 } = {}) {
    const resolved = this._uploadTarget(ref, { expectedSnapshotGen, leaseEpoch }, drop);
    if (resolved.failure) {
      return resolved.failure;
    }
    const target = resolved.element;
    const win = this.win;
    const toContentBytes = rawBytes => {
      const src = rawBytes instanceof Uint8Array
        ? rawBytes
        : ArrayBuffer.isView(rawBytes)
          ? new Uint8Array(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength)
          : new Uint8Array(rawBytes ?? []);
      if (typeof Cu !== "undefined" && typeof Cu?.cloneInto === "function" && win) {
        try {
          return Cu.cloneInto(src, win);
        } catch {}
      }
      if (typeof win?.Uint8Array === "function") {
        try {
          const dst = new win.Uint8Array(src.byteLength);
          for (let i = 0; i < src.byteLength; i++) {
            dst[i] = src[i];
          }
          return dst;
        } catch {}
      }
      return src;
    };
    const makeFiles = () => assets.map(asset =>
      new win.File([toContentBytes(asset.bytes)], asset.name, { type: asset.type || "application/octet-stream" }),
    );
    if (drop) {
      try {
        const files = makeFiles();
        const dt = new win.DataTransfer();
        for (const file of files) {
          dt.items.add(file);
        }
        const verified = this._verifiedFileList(dt.files);
        if (!this._filesMatchAssets(verified, assets)) {
          return { outcome: "upload_verify_failed", detail: "drop DataTransfer files did not read back correctly", files: [] };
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
          files: this._uploadResultFiles(verified),
        };
      } catch (ex) {
        return { outcome: "input_failed", detail: ex?.message ?? String(ex) };
      }
    }
    if (typeof target.mozSetFileArray != "function") {
      return { outcome: "unsupported", detail: "mozSetFileArray is unavailable" };
    }
    try {
      const files = makeFiles();
      if (!target.multiple && files.length > 1) {
        return { outcome: "multiple_not_allowed" };
      }
      target.mozSetFileArray(files);
      // Read back target.files immediately after mozSetFileArray (BEFORE page
      // change handlers can consume and reset input.value = "") (#45).
      const verified = this._verifiedFileList(target.files);
      if (!this._filesMatchAssets(verified, assets)) {
        return { outcome: "upload_verify_failed", detail: "target.files did not read back correctly", files: this._uploadResultFiles(verified) };
      }
      target.dispatchEvent(new win.Event("input", { bubbles: true, cancelable: false, composed: true }));
      target.dispatchEvent(new win.Event("change", { bubbles: true, cancelable: false, composed: true }));
      return {
        outcome: "done",
        target_ref: resolved.ref,
        files: this._uploadResultFiles(verified),
      };
    } catch (ex) {
      return { outcome: "input_failed", detail: ex?.message ?? String(ex) };
    }
  }

  async setInputFiles(params = {}) {
    return this.directUpload({ ...params, drop: false });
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

  async releaseInput({ onlyAgentHeld = false, noSyntheticClick = false } = {}) {
    // Input release must not disable console capture on routine release;
    // BrandAgent:Abort tears down console capture explicitly.
    this.clearPickerObserver();
    const win = this.win;
    const result = { outcome: "done" };
    try {
      if (this._heldMouseButtons && win) {
        if (noSyntheticClick) {
          // On live human takeover/abort, never synthesize a stray mouseup click
          // that could activate whatever lies under the human's cursor.
          this._heldMouseButtons = 0;
        } else {
          const x = this._lastMouseX ?? Math.max(0, win.innerWidth / 2);
          const y = this._lastMouseY ?? Math.max(0, win.innerHeight / 2);
          for (const [button, bit] of Object.entries(BUTTON_BITS)) {
            if (this._heldMouseButtons & bit) {
              this._heldMouseButtons &= ~bit;
              this._synthesizeMouse("mouseup", x, y, this._mouseData({ button, buttons: this._heldMouseButtons }));
            }
          }
        }
      }
      this._heldMouseButtons = 0;
      if (this._heldModifierKeys.size) {
        this._releaseModifiers(this._textInputProcessor());
      }
      void onlyAgentHeld;
    } catch (ex) {
      result.outcome = "input_failed";
      result.detail = ex?.message ?? String(ex);
    }
    return result;
  }

  dispose() {
    this.clearPickerObserver();
  }
}
