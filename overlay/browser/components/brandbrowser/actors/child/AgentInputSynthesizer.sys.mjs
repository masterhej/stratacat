// Trusted mouse, keyboard, editing, and file-upload synthesis for BrandAgent actors.

import {
  BUTTON_BITS,
  acceleratorModifierName,
  clamp,
  codeForKey,
  compactText,
  describeElement,
  elementBox,
  expectedInsertion,
  fileInput,
  inputFailure,
  inputValue,
  isEditableElement,
  isSensitiveField,
  keyCodeFor,
  modifierBits,
  modifierNames,
  numberOrZero,
  outboundValue,
  setNativeControlValue,
} from "resource:///modules/brandbrowser/actors/child/AgentDomSemantics.sys.mjs";
import {
  DIRECT_VALUE_INPUT_TYPES,
  validateDirectInputValue,
} from "resource:///modules/brandbrowser/core/BrandAgentSnapshot.mjs";
import { clearTimeout, setTimeout } from "resource://gre/modules/Timer.sys.mjs";
import { AgentRefStore } from "resource:///modules/brandbrowser/actors/child/AgentRefStore.sys.mjs";

export class AgentInputSynthesizer {
  constructor(actor, refStore = null) {
    this.actor = actor;
    this.refStore = refStore ?? actor.refStore ?? new AgentRefStore(actor);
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
        this.clearEditableWithKeyboard(tip);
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
    let keyEvents = 0;
    try {
      const tip = this._textInputProcessor();
      if (clear) {
        keyEvents += this.clearEditableWithKeyboard(tip);
      }
      for (let i = 0; i < chars.length; i++) {
        if (!element.isConnected || (targetEpoch && this._leaseEpoch && this._leaseEpoch !== targetEpoch)) {
          return { outcome: "stale_ref", chars_typed: i, key_events: keyEvents, value_after: "" };
        }
        const rawCh = chars[i];
        const keyName = rawCh === "\n" ? "Enter" : rawCh === "\t" ? "Tab" : rawCh;
        const needsShift = keyName.length === 1 && keyName !== keyName.toLowerCase() && keyName === keyName.toUpperCase();
        const modState = this._modifierState(needsShift ? ["Shift"] : []);
        const beforeKey = inputValue(element);
        this._dispatchKey(tip, keyName, modState, "down");
        keyEvents++;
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
        if (delayMs > 0 && i + 1 < chars.length) {
          await new Promise(resolve => this._setTimer(resolve, delayMs));
        }
      }
      await this._nextFrame(this.win);
      return {
        outcome: "done",
        chars_typed: chars.length,
        key_events: keyEvents,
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

  async directUpload({ ref, assets = [], drop = false, expectedSnapshotGen = 0, leaseEpoch = 0 } = {}) {
    const resolved = this.resolveRef(ref, { expectedSnapshotGen, leaseEpoch });
    const target = resolved.element;
    if (!target) {
      return { outcome: "stale_ref" };
    }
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
    if (!fileInput(target)) {
      return { outcome: "not_file_input" };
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

  async releaseInput() {
    // Input release must not disable console capture; console observation is
    // scoped to actor lifetime and is torn down only by didDestroy() (#46).
    this.clearPickerObserver();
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

  dispose() {
    this.clearPickerObserver();
  }
}
