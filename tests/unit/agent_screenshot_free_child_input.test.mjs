import test from "node:test";
import assert from "node:assert/strict";
import { loadGeckoModule } from "./_helpers/load_gecko_module.mjs";

const { AgentInputSynthesizer } = loadGeckoModule(
  "overlay/browser/components/brandbrowser/actors/child/AgentInputSynthesizer.sys.mjs",
);

// Use the real ref store, hit tests and synthesis paths. The fake window applies
// edits only at the mouse and text input processor boundaries.
function fixture() {
  const nodes = [];
  const events = [];
  const doc = {
    nodeType: 9,
    getElementById: id => nodes.find(el => el.id === id),
    querySelectorAll: selector => nodes.filter(el => el.matches(selector)),
    elementFromPoint: x => doc.cover ?? nodes.find(el => el.left + 5 === x),
    elementsFromPoint: x => [doc.elementFromPoint(x)],
  };
  const win = doc.defaultView = {
    document: doc, innerWidth: 4096, innerHeight: 800, framesElapsed: 0,
    getComputedStyle: el => el.style,
    requestAnimationFrame(callback) {
      win.framesElapsed++;
      win.animate?.();
      callback();
      return win.framesElapsed;
    },
    synthesizeMouseEvent(type, x) {
      const el = doc.elementFromPoint(x);
      events.push(type);
      el.emit({ type, isTrusted: true });
      el.onMouse?.(type);
      if (type === "mouseup") {
        el.clicks++;
        el.onClick?.();
      }
    },
    Event: class {
      constructor(type, init) { this.type = type; Object.assign(this, init); }
    },
    File: class {
      constructor([bytes], name, { type }) { Object.assign(this, { name, type, size: bytes.length }); }
    },
  };
  win.KeyboardEvent = win.Event;
  const tip = {
    keydown({ key, ctrlKey, metaKey }) {
      events.push(key);
      const el = doc.activeElement;
      if (key === "Backspace") {
        el.isContentEditable ? el.lines = [""] : el.value = "";
      } else if (key === "Enter") {
        el.lines.push("");
      } else if (el.isContentEditable && key.length === 1 && !ctrlKey && !metaKey) {
        el.lines[el.lines.length - 1] += key;
      }
    },
    keyup() {},
    commitCompositionWith(text) {
      events.push(["commit", text]);
      const el = doc.activeElement;
      if (el.isContentEditable) {
        el.lines[el.lines.length - 1] += text;
      } else {
        el.value += text;
      }
      el.onCommit?.(text);
    },
  };
  const synth = new AgentInputSynthesizer({
    win, document: doc, innerWindowId: 30, browsingContext: { id: 2 },
    _textInputProcessorOverride: () => tip,
  });
  const ref = el => synth.refStore.mintOnDemandRef(el, 3, 9, 0, 4);
  const resolve = id => synth.resolveRef(id, { leaseEpoch: 4 }).element;

  function node(localName, attrs = {}, parentElement = null) {
    const listeners = new Map();
    const el = {
      localName, nodeType: 1, parentElement, ownerDocument: doc, isConnected: true,
      id: attrs.id, className: attrs.class ?? "", style: {}, children: [],
      left: nodes.length * 15, width: 10, height: 10, clicks: 0, scrolls: 0,
      type: attrs.type ?? (localName === "input" ? "text" : ""),
      checked: false, disabled: !!attrs.disabled, readOnly: !!attrs.readonly,
      value: attrs.value ?? "", isContentEditable: !!attrs.contenteditable,
      lines: [attrs.text ?? ""],
      get innerText() { return this.lines.join("\n\n"); },
      get textContent() { return this.lines.join(""); },
      get firstChild() { return this.children[0] ?? { nodeType: 3, data: this.innerText }; },
      get childElementCount() { return this.children.length; },
      getRootNode: () => doc,
      getAttribute: key => attrs[key] ?? null,
      setAttribute(key, value) { attrs[key] = value; },
      matches(selectors) {
        return selectors.split(",").some(raw => {
          const selector = raw.trim();
          if (selector === ":disabled") {
            return this.disabled || this.parentElement?.localName === "fieldset" && this.parentElement.disabled;
          }
          if (selector.startsWith(".")) {
            return this.className.split(" ").includes(selector.slice(1));
          }
          const m = /^(\w*)\[([\w-]+)(?:='([^']+)')?\]$/u.exec(selector);
          if (!m) {
            return this.localName === selector;
          }
          return (!m[1] || this.localName === m[1]) && (m[3] ? attrs[m[2]] === m[3] : Object.hasOwn(attrs, m[2]));
        });
      },
      closest(selector) { return this.matches(selector) ? this : parentElement?.closest(selector); },
      contains(other) { return other === this || this.children.some(child => child.contains(other)); },
      querySelectorAll(selector) { return doc.querySelectorAll(selector).filter(n => n !== this && this.contains(n)); },
      querySelector(selector) { return this.querySelectorAll(selector)[0]; },
      getBoundingClientRect() { return { left: this.left, top: 10, width: this.width, height: this.height }; },
      scrollIntoView() { this.scrolls++; },
      focus() { events.push("focus"); doc.activeElement = this; },
      blur() { events.push("blur"); doc.activeElement = null; this.onBlur?.(); },
      addEventListener(type, fn) {
        if (!listeners.has(type)) {
          listeners.set(type, new Set());
        }
        listeners.get(type).add(fn);
      },
      removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
      emit(event) {
        for (const fn of listeners.get(event.type) ?? []) {
          fn(event);
        }
      },
      dispatchEvent(event) { events.push(event.type); this.emit(event); this.onEvent?.(event.type); },
      mozSetFileArray(files) { this.files = files; },
    };
    parentElement?.children.push(el);
    nodes.push(el);
    return el;
  }

  return { synth, win, doc, ref, resolve, node, events };
}

test("challenge descendants and focused controls require handoff before any input", async () => {
  const { node, synth, ref, events, doc } = fixture();
  const field = node("input", {}, node("section", { class: "cf-turnstile" }));
  const id = ref(field);
  for (const action of ["click", "hover", "drag", "fill", "pressSequentially", "insertText",
    "pressKey", "selectOption", "setField", "directUpload"]) {
    const result = await synth[action]({ ref: id, from_ref: id, key: "Enter", text: "x" });
    assert.equal(result.outcome, "human_required", action);
    assert.equal(result.detail, "Target is inside an active challenge/CAPTCHA widget; request human handoff instead.");
    assert.equal(result.try[0].tool, "request_human_handoff");
    assert.equal(result.try[0].reason, "captcha");
    assert.match(result.hint, /reason="captcha"/u);
  }
  doc.activeElement = field;
  assert.equal((await synth.pressKey({ key: "Enter" })).outcome, "human_required");
  const other = ref(node("button"));
  assert.equal((await synth.drag({ from_ref: other, to_ref: id })).outcome, "human_required");
  assert.deepEqual(events, []);
  assert.equal(field.scrolls, 0);
  assert.equal((await synth.click({ ref: other })).outcome, "done");
});

test("focused challenges inside nested open shadow roots block keyboard and redirected focus", async () => {
  const { node, synth, ref, doc, events } = fixture();
  const outer = doc.activeElement = node("section");
  const inner = node("div");
  outer.shadowRoot = { activeElement: inner };
  inner.shadowRoot = { activeElement: node("input", {}, node("altcha-widget")) };
  for (const method of ["insertText", "pressSequentially", "pressKey"]) {
    const result = await synth[method]({ key: "Enter", text: "x" });
    assert.equal(result.outcome, "human_required", method);
    assert.equal(result.try[0].reason, "captcha");
  }
  const redirects = node("input");
  redirects.focus = () => doc.activeElement = outer;
  for (const method of ["insertText", "pressSequentially", "pressKey", "fill"]) {
    const result = await synth[method]({ ref: ref(redirects), key: "Enter", text: "x" });
    assert.equal(result.outcome, "human_required", method);
  }
  assert.deepEqual(events, []);
});

test("coordinate clicks, hovers and drag endpoints cannot target a challenge through a shadow host", async () => {
  const { node, synth, events } = fixture();
  const host = node("div");
  const field = node("button", {}, node("section", { class: "cf-turnstile" }));
  host.shadowRoot = { elementFromPoint: () => field };
  const safe = node("button");
  for (const x of [field.left + 5, host.left + 5]) {
    assert.equal((await synth.click({ x, y: 15 })).outcome, "human_required");
    assert.equal((await synth.hover({ x, y: 15 })).outcome, "human_required");
    const drag = await synth.drag({ from_x: safe.left + 5, from_y: 15, to_x: x, to_y: 15 });
    assert.equal(drag.outcome, "human_required");
  }
  assert.deepEqual(events, []);
});

test("scroll measurements resolve refs with the same lease as the hit test", async () => {
  const { synth, ref, node, win, doc } = fixture();
  doc.scrollingElement = doc.documentElement = node("html");
  win.scrollX = win.scrollY = 0;
  win.windowUtils = { sendWheelEvent: () => win.scrollY++ };
  const identities = [];
  synth.actor.resolveRef = (id, args) => {
    identities.push(args);
    return synth.refStore.resolveRef(id, args);
  };
  const result = await synth.scroll({ ref: ref(node("div")), deltaY: 1, expectedSnapshotGen: 9, leaseEpoch: 4 });
  assert.equal(result.outcome, "done");
  assert.deepEqual(identities.map(args => args.leaseEpoch), [4, 4]);
});

test("geometry waits two frames, allows only one extra for movement, skips verified targets", async () => {
  const { node, ref, synth, win } = fixture();
  const button = node("button");
  const args = { ref: ref(button) };
  assert.equal((await synth.prepareTarget(args)).outcome, "ready");
  assert.equal(win.framesElapsed, 2);
  win.animate = () => button.left += 10;
  const point = await synth.prepareTarget(args);
  assert.equal(win.framesElapsed, 5);
  assert.equal(point.x, 35);
  assert.equal((await synth.prepareTarget({ ...args, verified: point })).outcome, "ready");
  assert.equal(win.framesElapsed, 5);
  button.width = 0;
  const hidden = await synth.prepareTarget(args);
  assert.equal(hidden.outcome, "not_visible");
  assert.equal(hidden.try[0].state, "visible");
  assert.ok(hidden.hint);
});

test("occlusion reports live overlay and visible button refs or Escape without clicking", async () => {
  const { node, ref, resolve, synth, doc, events } = fixture();
  const args = { ref: ref(node("button")) };
  const dialog = node("div", { role: "dialog", "aria-label": "Privacy" });
  doc.cover = node("span", {}, dialog);
  node("button", { text: "Accept", hidden: true }, dialog);
  const close = node("button", { "aria-label": "Dismiss dialog" }, dialog);
  const result = await synth.click(args);
  assert.equal(result.outcome, "occluded");
  assert.equal(result.covered_by.role, "dialog");
  assert.equal(result.covered_by.name, "Privacy");
  assert.match(result.covered_by.ref, /^@f3e/u);
  assert.equal(resolve(result.covered_by.ref), dialog);
  assert.equal(result.try[0].action, "click");
  assert.equal(resolve(result.try[0].ref), close);
  assert.ok(result.hint);
  assert.deepEqual(events, []);
  const banner = node("div");
  banner.style = { position: "sticky", zIndex: "100" };
  doc.cover = node("span", {}, banner);
  const fallback = await synth.prepareTarget(args);
  assert.equal(resolve(fallback.covered_by.ref), banner);
  assert.equal(fallback.try[0].key, "Escape");
});

test("native and alert dialogs take precedence over their sticky headers", async () => {
  for (const [tag, attrs, role] of [["dialog", { open: "" }, "dialog"], ["div", { role: "alertdialog" }, "alertdialog"]]) {
    const { node, doc, synth, ref, resolve } = fixture();
    const dialog = node(tag, attrs);
    const header = node("header", {}, dialog);
    header.style = { position: "sticky", zIndex: "10" };
    doc.cover = node("span", {}, header);
    const close = node("button", { text: "Close" }, dialog);
    const result = await synth.click({ ref: ref(node("button")) });
    assert.equal(result.covered_by.role, role);
    assert.equal(resolve(result.covered_by.ref), dialog);
    assert.equal(resolve(result.try[0].ref), close);
    assert.equal(close.clicks, 0);
  }
});

test("legacy occlusionDetail returns a string and frame hit verification never suggests a null ref", () => {
  const { node, doc, synth, ref, resolve } = fixture();
  const frame = node("iframe");
  frame.browsingContext = { id: 77 };
  frame.clientWidth = frame.clientHeight = 100;
  frame.getBoxQuads = () => [{ p1: { x: 0, y: 0 }, p2: { x: 100, y: 0 }, p4: { x: 0, y: 100 } }];
  const args = { ref: ref(frame), browsingContextId: 77, x: 5, y: 5 };
  assert.equal(synth.occlusionDetail(frame, 5, 5), "");
  doc.cover = node("section", { "aria-modal": "true" });
  const close = node("button", { text: "Close" }, doc.cover);
  assert.equal(synth.occlusionDetail(frame, 5, 5), "section covers iframe");
  assert.equal(synth.refStore.stableRefs.size, 1);
  const mint = synth.refStore.mintOnDemandRef.bind(synth.refStore);
  synth.refStore.mintOnDemandRef = (el, ...args) => el === close ? null : mint(el, ...args);
  const result = synth.verifyFrameHit(args);
  assert.equal(result.outcome, "occluded");
  assert.equal(resolve(result.covered_by.ref), doc.cover);
  assert.equal(result.try[0].action, "press_key");
  assert.equal(result.try[0].key, "Escape");
  synth.actor.win = null;
  assert.equal(synth.occlusionDetail(frame, 5, 5), "document is gone");
});

test("passive frame crop leaves the operator's scroll position intact", () => {
  const { synth, node, ref } = fixture();
  const frame = node("iframe");
  frame.browsingContext = { id: 77 };
  frame.clientWidth = frame.clientHeight = 100;
  frame.getBoxQuads = () => [{ p1: { x: 5, y: 10 }, p2: { x: 105, y: 10 }, p4: { x: 5, y: 110 } }];
  const args = { ref: ref(frame), browsingContextId: 77, box: { x: 4, y: 5, width: 10, height: 10 } };
  for (const extra of [{ scrollIntoView: false }, { allowHandoffRead: true, scrollIntoView: true }]) {
    const result = synth.projectFrameBox({ ...args, ...extra });
    assert.equal(result.box.x, 9);
    assert.equal(result.box.y, 15);
    assert.equal(frame.scrolls, 0);
  }
  synth.projectFrameBox(args);
  assert.equal(frame.scrolls, 1);
});

test("uploads resolve explicit links, descendants and unique nearby file controls without opening a picker", async () => {
  for (const via of ["control", "for", "aria-controls", "child", "ancestor"]) {
    const { node, synth, ref, resolve, events } = fixture();
    const wrapper = node("div");
    const trigger = node(["control", "for"].includes(via) ? "label" : "button", {}, wrapper);
    const input = node("input", { type: "file", id: "upload", hidden: true },
      via === "child" ? trigger : via === "ancestor" ? wrapper : null);
    if (via === "control") {
      trigger.control = input;
    } else if (via === "for" || via === "aria-controls") {
      trigger.setAttribute(via, "upload");
    }
    const args = { ref: ref(trigger), assets: [{ bytes: new Uint8Array([1, 2]), name: "logo.jpg" }] };
    const target = synth.resolveUploadTarget(args);
    assert.equal(target.outcome, "ready", via);
    assert.equal(resolve(target.target_ref), input);
    assert.match(target.target_ref, /^@f3e/u);
    const result = await synth.directUpload(args);
    assert.equal(result.outcome, "done");
    assert.equal(result.target_ref, target.target_ref);
    assert.equal(result.files[0].size, 2);
    assert.equal(input.files[0].name, "logo.jpg");
    assert.deepEqual(events, ["input", "change"]);
  }
});

test("upload resolution and direct upload both reject disabled triggers and disabled file inputs", async () => {
  for (const which of ["native", "aria", "input"]) {
    const { node, ref, synth, events } = fixture();
    const button = node("button", { "aria-controls": "files", "aria-disabled": String(which === "aria") });
    button.disabled = which === "native";
    const input = node("input", { type: "file", id: "files", hidden: true, disabled: which === "input" });
    const args = { ref: ref(button), assets: [{ name: "test", bytes: [1] }] };
    assert.equal(synth.resolveUploadTarget(args).outcome, "not_interactable");
    assert.equal((await synth.directUpload(args)).outcome, "not_interactable");
    assert.equal(input.files, undefined);
    assert.deepEqual(events, []);
  }
});

test("ambiguous upload targets give a drop hint and challenge links refuse upload", async () => {
  const { node, ref, synth, events } = fixture();
  const group = node("div");
  const trigger = node("button", {}, group);
  node("input", { type: "file" }, group);
  node("input", { type: "file" }, group);
  const args = { ref: ref(trigger) };
  const result = await synth.directUpload(args);
  assert.equal(result.outcome, "not_file_input");
  assert.equal(result.try[0].ref, args.ref);
  assert.equal(result.try[0].drop, true);
  assert.match(result.hint, /drop: true/u);
  node("input", { type: "file", id: "file" }, node("altcha-widget"));
  trigger.setAttribute("aria-controls", "file");
  assert.equal((await synth.directUpload(args)).outcome, "human_required");
  assert.deepEqual(events, []);
});

const boundaries = [
  ["body"], ["html"], ["main"], ["form"], ["div", { role: "form" }], ["div", { role: "main" }],
];

test("nearby hidden selects and file inputs in separate fields are never inferred across page or form boundaries", async () => {
  for (const [tag, attrs] of boundaries) {
    const { node, synth, ref, events } = fixture();
    const container = node(tag, attrs);
    const button = node("button", {}, node("div", {}, container));
    const other = node("div", {}, container);
    const file = node("input", { type: "file", hidden: true }, other);
    const select = node("select", { hidden: true }, other);
    select.options = [Object.assign(node("option", { value: "Paris" }, select), { index: 0 })];
    const args = { ref: ref(button) };
    assert.equal(synth.resolveUploadTarget(args).outcome, "not_file_input");
    assert.equal((await synth.directUpload({ ...args, assets: [{ name: "test", bytes: [1] }] })).outcome, "not_file_input");
    assert.equal((await synth.selectOption({ ...args, value: "Paris" })).outcome, "not_a_select");
    assert.equal(file.files, undefined);
    assert.equal(select.selectedIndex, undefined);
    assert.deepEqual(events, []);
  }
});

test("sensitive and disabled controls fail before focus or mutation", async () => {
  const { synth, node, ref, events } = fixture();
  for (const attrs of [{ type: "password" }, { autocomplete: "cc-number" }, { autocomplete: "one-time-code" }]) {
    const id = ref(node("input", attrs));
    const result = await synth.setField({ ref: id, value: "secret" });
    assert.equal(result.outcome, "invalid_params");
    assert.equal(result.try[0].tool, "fill_secret");
    assert.equal(result.try[0].ref, id);
    assert.ok(!JSON.stringify(result).includes('"secret"'));
  }
  for (const field of [node("input", {}, node("fieldset", { disabled: true })), node("button", { "aria-disabled": "true" })]) {
    for (const method of ["setField", "click"]) {
      const result = await synth[method]({ ref: ref(field), value: "hi" });
      assert.equal(result.outcome, "not_interactable");
      assert.equal(result.try[0].state, "enabled");
      assert.ok(result.hint);
    }
  }
  assert.deepEqual(events, []);
});

test("checks, radios and switches are idempotent and check the result of a single click", async () => {
  const { node, ref, synth } = fixture();
  for (const attrs of [{ type: "checkbox" }, { role: "switch" }, { type: "radio" }, { role: "checkbox" }, { role: "radio" }]) {
    const field = node(attrs.type ? "input" : "button", attrs);
    field.setAttribute("aria-checked", "false");
    field.onClick = () => {
      if (attrs.type) {
        field.checked = !field.checked;
      } else {
        field.setAttribute("aria-checked", String(field.getAttribute("aria-checked") !== "true"));
      }
    };
    const set = checked => synth.setField({ ref: ref(field), checked });
    assert.equal((await set(true)).changed, true);
    const again = await set(true);
    assert.equal(again.outcome, "done");
    assert.equal(again.changed, false);
    assert.equal(again.checked, true);
    assert.equal(field.clicks, 1);
    if ((attrs.type ?? attrs.role) === "radio") {
      assert.equal((await set(false)).outcome, "widget_unsupported");
      assert.equal(field.clicks, 1);
    } else {
      assert.equal((await set(false)).checked, false);
      field.onClick = null;
      assert.equal((await set(true)).outcome, "value_mismatch");
      assert.equal(field.clicks, 3);
    }
  }
});

test("native select and linked hidden selects share selection and post-change verification", async () => {
  const { node, ref, synth } = fixture();
  const wrapper = node("div");
  const select = node("select", { id: "city", hidden: true }, wrapper);
  select.options = ["Paris", "Rome", "London"].map((label, index) =>
    Object.assign(node("option", { value: label.toLowerCase() }, select), { index, label }));
  Object.defineProperty(select, "selectedOptions", {
    get: () => select.options.filter(o => select.multiple ? o.selected : o.index === select.selectedIndex),
  });
  const set = (el, params) => synth.setField({ ref: ref(el), ...params });
  assert.equal((await set(select, { value: "rome" })).selected_values[0], "rome");
  const button = node("button", { "aria-controls": "city" });
  const result = await synth.selectOption({ ref: ref(button), label: "Paris" });
  assert.equal(result.outcome, "done");
  assert.equal(select.selectedIndex, 0);
  assert.equal((await set(node("label", { for: "city" }), { index: 2 })).selected_values[0], "london");
  const sibling = node("button", {}, wrapper);
  assert.equal((await set(sibling, { label: "Rome" })).outcome, "done");
  select.onEvent = () => select.selectedIndex = 0;
  assert.equal((await set(sibling, { index: 1 })).outcome, "value_mismatch");
  select.multiple = true;
  assert.deepEqual([...(await set(select, { values: ["rome", "london"] })).selected_values], ["rome", "london"]);
});

test("linked selects include visually hidden Select2 and clipped screen reader controls", async () => {
  for (const props of [
    { className: "select2-hidden-accessible" }, { className: "sr-only" },
    { width: 1 }, { height: 1 }, { style: { clip: "rect(0px, 0px, 0px, 0px)" } },
    { style: { clipPath: "inset(50%)" } },
  ]) {
    const { synth, node, ref } = fixture();
    const trigger = node("button", { "aria-controls": "hidden" });
    const select = Object.assign(node("select", { id: "hidden" }), props);
    const option = Object.assign(node("option", { value: "yes" }, select), { index: 0 });
    select.options = [option];
    select.selectedOptions = [option];
    assert.equal((await synth.selectOption({ ref: ref(trigger), value: "yes" })).outcome, "done");
    assert.equal(select.selectedIndex, 0);
    assert.equal(trigger.clicks, 0);
  }
});

test("native selection tolerates missing selectedOptions without claiming an unverified match", async () => {
  const { synth, node, ref } = fixture();
  const select = node("select");
  select.options = [Object.assign(node("option", { value: "a" }, select), { index: 0 })];
  for (const [value, expected] of [["b", "no_matching_option"], ["a", "value_mismatch"]]) {
    const result = await synth.selectOption({ ref: ref(select), value });
    assert.equal(result.outcome, expected);
    assert.equal(result.selected_values.length, 0);
  }
});

function combo(attrs = { role: "combobox", "aria-controls": "list" }, tag = "button") {
  const dom = fixture();
  const { node, ref } = dom;
  const trigger = node(tag, attrs);
  const menu = attrs["aria-haspopup"] === "menu";
  const popup = node("div", { id: "list", role: menu ? "menu" : "listbox" });
  popup.style.display = "none";
  trigger.onClick = () => popup.style.display = "block";
  const option = (text, extra) => {
    const item = node("div", { role: menu ? "menuitem" : "option", text, ...extra }, popup);
    item.onClick = () => trigger.lines = [text];
    return item;
  };
  return { ...dom, trigger, popup, option, id: ref(trigger) };
}

test("custom option tiers prefer folded exact, then prefix, then substring and support portaled menus", async () => {
  for (const [attrs, label, expected] of [
    [{ role: "combobox", "aria-owns": "list" }, "YoRk", "York"],
    [{ "aria-controls": "list" }, "yorkS", "Yorkshire"],
    [{ "aria-haspopup": "menu" }, "ew y", "New York"],
  ]) {
    const { synth, option, trigger, id, node } = combo(attrs);
    const existing = node("div", { role: "menu" });
    node("div", { role: "menuitem", text: "New York" }, existing);
    for (const name of ["New York", "Yorkshire", "York"]) {
      option(name);
    }
    option(expected, { "aria-disabled": "true" });
    option(expected, { hidden: true });
    const result = await synth.selectOption({ ref: id, label });
    assert.equal(result.outcome, "done");
    assert.equal(trigger.innerText, expected);
  }
});

test("explicit listbox and menu relationships outrank an unrelated hidden select in the same form", async () => {
  for (const attr of ["aria-controls", "aria-owns"]) {
    for (const role of ["listbox", "menu"]) {
      const { synth, node, ref } = fixture();
      const form = node("form");
      const trigger = node("button", { [attr]: "popup" }, form);
      const hidden = node("select", { hidden: true }, form);
      hidden.options = [Object.assign(node("option", { value: "Paris" }, hidden), { index: 0 })];
      const popup = node("div", { id: "popup", role });
      const item = node("div", { role: role === "menu" ? "menuitem" : "option", text: "Paris" }, popup);
      item.onClick = () => trigger.lines = ["Paris"];
      trigger.onClick = () => popup.style.display = "none";
      const result = await synth.setField({ ref: ref(trigger), value: "Paris" });
      assert.equal(result.outcome, "done");
      assert.equal(trigger.clicks, 0);
      assert.equal(item.clicks, 1);
      assert.equal(hidden.selectedIndex, undefined);
    }
  }
});

test("lazy listbox and menu triggers take precedence over an ancestor's hidden select", async () => {
  for (const role of ["menu", "listbox"]) {
    const { node, synth, ref } = fixture();
    const group = node("div");
    const trigger = node("button", { "aria-haspopup": role, "aria-controls": "missing" }, group);
    const hidden = node("select", { hidden: true }, group);
    hidden.options = [Object.assign(node("option", { value: "Paris" }, hidden), { index: 0 })];
    trigger.onClick = () => {
      const popup = node("div", { role });
      const row = node("div", { role: role === "menu" ? "menuitem" : "option", text: "Paris" }, popup);
      row.onClick = () => trigger.lines = ["Paris"];
    };
    assert.equal((await synth.setField({ ref: ref(trigger), value: "Paris" })).outcome, "done");
    assert.equal(trigger.clicks, 1);
    assert.equal(trigger.innerText, "Paris");
    assert.equal(hidden.selectedIndex, undefined);
  }
});

test("retries reuse the trigger's open portal after ties and misses, even without aria-expanded", async () => {
  for (const attrs of [{ role: "combobox" }, { "aria-haspopup": "menu", "aria-expanded": "true" },
    { role: "combobox", "aria-owns": "list" }, { role: "combobox", "aria-controls": "description" }]) {
    const { synth, id, trigger, popup, option, node } = combo(attrs);
    node("div", { id: "description" });
    node("div", { role: "menu" });
    trigger.onClick = () => {
      popup.style.display = popup.style.display === "none" ? "block" : "none";
      if (attrs["aria-expanded"]) {
        trigger.setAttribute("aria-expanded", "true");
      }
    };
    if (attrs["aria-expanded"]) {
      trigger.setAttribute("aria-expanded", "false");
    }
    const row = option("Paris");
    option("Padua");
    const set = label => synth.selectOption({ ref: id, label });
    assert.equal((await set("Pa")).outcome, "ambiguous_option");
    assert.equal((await set("London")).outcome, "option_not_found");
    assert.equal((await set("Paris")).outcome, "done");
    assert.equal(row.clicks, 1);
    assert.equal(trigger.clicks, 1);
  }
});

test("an expanded trigger controlling help text reuses its only visible portal", async () => {
  const { synth, id, trigger, popup, option, node } = combo({
    role: "combobox", "aria-controls": "help", "aria-expanded": "true",
  });
  node("div", { id: "help" });
  popup.style.display = "block";
  trigger.onClick = () => popup.style.display = "none";
  option("Paris");
  assert.equal((await synth.selectOption({ ref: id, label: "Paris" })).outcome, "done");
  assert.equal(trigger.clicks, 0);
});

test("opening a popup abandons a disconnected trigger or replaced lease before selecting", async () => {
  for (const reason of ["disconnected", "lease"]) {
    const { synth, trigger, id, option, popup } = combo();
    const row = option("Paris");
    trigger.onClick = () => {
      setTimeout(() => {
        if (reason === "lease") {
          synth.refStore.ensureRefState(5);
        } else {
          trigger.isConnected = false;
        }
        popup.style.display = "block";
      }, 0);
    };
    const result = await synth.setField({ ref: id, label: "Paris", leaseEpoch: 4 });
    assert.equal(result.outcome, "stale_ref");
    assert.equal(row.clicks, 0);
  }
});

test("an expanding trigger waits for its own delayed portal instead of picking a pre-existing menu", async () => {
  const { synth, id, trigger, popup, option, node } = combo({ role: "combobox" });
  const unrelated = node("div", { role: "menuitem", text: "Paris" }, node("div", { role: "menu" }));
  const row = option("Paris");
  trigger.onClick = () => {
    trigger.setAttribute("aria-expanded", "true");
    setTimeout(() => popup.style.display = "block", 0);
  };
  assert.equal((await synth.setField({ ref: id, label: "Paris" })).outcome, "done");
  assert.equal(row.clicks, 1);
  assert.equal(unrelated.clicks, 0);
});

test("shadow triggers resolve document portals by ID or by newly visible popup", async () => {
  for (const linked of [true, false]) {
    const { synth, trigger, popup, option, id, doc } = combo(linked ? { "aria-controls": "list" } : { role: "combobox" });
    trigger.getRootNode = () => ({
      getElementById: () => null, querySelectorAll: () => [], elementsFromPoint: doc.elementsFromPoint,
    });
    if (linked) {
      popup.style.display = "block";
    }
    option("London");
    assert.equal((await synth.setField({ ref: id, label: "London" })).outcome, "done");
    assert.equal(trigger.clicks, linked ? 0 : 1);
  }
});

test("trigger labels tolerate captions, clear buttons, chevrons and collapsed whitespace", async () => {
  for (const [label, display] of [["France", "France ▾"], ["France", "Country: France"],
    ["Paris", "Paris ×"], ["New York", "New \n   York"]]) {
    const { synth, trigger, option, id } = combo();
    option(label).onClick = () => trigger.lines = [display];
    assert.equal((await synth.setField({ ref: id, label })).outcome, "done");
  }
  const { synth, trigger, option, id } = combo();
  option("C").onClick = () => trigger.lines = ["C++"];
  assert.equal((await synth.setField({ ref: id, label: "C" })).outcome, "value_mismatch");
});

test("searchable comboboxes filter virtual options through TIP and verify aria-selected", async () => {
  for (const tag of ["input", "div"]) {
    const { synth, node, option, id, events, trigger } = combo(undefined, tag);
    const search = tag === "input" ? trigger : node("input", { type: "search" }, trigger);
    search.onCommit = query => {
      if (query === "lon") {
        const item = option("London");
        item.onClick = () => item.setAttribute("aria-selected", "true");
      }
    };
    const result = await synth.setField({ ref: id, value: "lon" });
    assert.equal(result.outcome, "done");
    assert.equal(result.selected_values[0], "London");
    assert.ok(events.includes("Backspace"));
    assert.deepEqual(events.find(Array.isArray), ["commit", "lon"]);
  }
});

test("combobox ties, missing options and failed commits never report success", async () => {
  const { synth, id, option } = combo();
  const items = Array.from({ length: 12 }, (_, i) => option("City " + i));
  const set = label => synth.setField({ ref: id, label });
  const ambiguous = await set("city 1 ");
  assert.equal(ambiguous.outcome, "done");
  const tie = await set("city");
  assert.equal(tie.outcome, "ambiguous_option");
  assert.ok(tie.candidates.includes("City 1"));
  const missing = await set("village");
  assert.equal(missing.outcome, "option_not_found");
  assert.equal(missing.available.length, 12);
  assert.equal(items[1].clicks, 1);
  items[0].onClick = null;
  assert.equal((await set("City 0")).outcome, "value_mismatch");
});

test("closing a searchable popup with unchanged filter text is not a commit", async () => {
  for (const evidence of ["none", "old active", "new active", "selected", "changed value"]) {
    const { synth, trigger, option, id, popup, node } = combo(undefined, "input");
    const item = option("Paris", { id: "fr" });
    trigger.parentElement = node("div", { text: "Paris" });
    if (evidence === "old active") {
      trigger.setAttribute("aria-activedescendant", item.id);
    }
    item.onClick = () => {
      trigger.blur();
      popup.style.display = "none";
      trigger.setAttribute("aria-expanded", "false");
      if (evidence === "new active") {
        trigger.setAttribute("aria-activedescendant", item.id);
      } else if (evidence === "selected") {
        item.setAttribute("aria-selected", "true");
      } else if (evidence === "changed value") {
        trigger.value = "Paris";
      }
    };
    const result = await synth.setField({ ref: id, label: evidence === "changed value" ? "Par" : "Paris" });
    assert.equal(result.outcome, ["none", "old active"].includes(evidence) ? "value_mismatch" : "done", evidence);
  }
});

test("editable options distinguish exact-label change commits from hover and native blur", async () => {
  for (const evidence of ["change", "hover", "blur", "active only"]) {
    const { synth, trigger, option, id, popup } = combo(undefined, "input");
    const item = option("Paris", { id: "fr" });
    item.onMouse = type => {
      if (type === "mousemove" && evidence === "hover") {
        trigger.setAttribute("aria-activedescendant", item.id);
      }
      if (type === "mousedown" && evidence === "blur") {
        trigger.dispatchEvent({ type: "change", isTrusted: true });
        trigger.blur();
      }
    };
    item.onClick = () => {
      if (evidence === "active only") {
        trigger.setAttribute("aria-activedescendant", item.id);
        return;
      }
      popup.style.display = "none";
      if (evidence === "change") {
        trigger.dispatchEvent({ type: "change" });
      }
    };
    const result = await synth.setField({ ref: id, label: "Paris" });
    assert.equal(result.outcome, evidence === "change" ? "done" : "value_mismatch", evidence);
  }
});

test("native dates validate before setting and ordinary fields retain fill semantics", async () => {
  const { synth, node, ref, events } = fixture();
  const date = node("input", { type: "date" });
  const set = value => synth.setField({ ref: ref(date), date: value });
  assert.equal((await set("2026-02-30")).outcome, "invalid_format");
  assert.equal(date.value, "");
  assert.equal((await set("2026-02-28")).outcome, "done");
  assert.equal(date.value, "2026-02-28");
  assert.deepEqual(events.slice(-2), ["input", "change"]);
  for (const tag of ["input", "textarea"]) {
    const plain = node(tag, { value: "A" });
    const result = await synth.setField({ ref: ref(plain), text: "B", clear: false });
    assert.equal(result.outcome, "done");
    assert.equal(plain.value, "AB");
  }
});

test("text dates infer formats, use composition, Escape and blur, then verify", async () => {
  for (const [attrs, expected] of [
    [{ placeholder: "DD/MM/YYYY" }, "28/02/2026"],
    [{ placeholder: "Enter date (DD/MM/YYYY)" }, "28/02/2026"],
    [{ placeholder: "Enter date (MM/DD/YYYY)" }, "02/28/2026"],
    [{ pattern: "\\d{2}/\\d{2}/\\d{4}" }, "02/28/2026"],
    [{ value: "31/01/2023" }, "28/02/2026"],
    [{ placeholder: "YYYY-MM-DD" }, "2026-02-28"],
  ]) {
    const { synth, ref, node, events } = fixture();
    const input = node("input", attrs);
    const args = { ref: ref(input), date: "2026-02-28" };
    assert.equal((await synth.setField(args)).outcome, "done");
    assert.equal(input.value, expected);
    assert.deepEqual(events.find(Array.isArray), ["commit", expected]);
    assert.deepEqual(events.slice(-2), ["Escape", "blur"]);
    input.onBlur = () => input.value = "";
    assert.equal((await synth.setField(args)).outcome, "value_mismatch");
  }
});

test("text dates verify normalized values both during entry and after blur", async () => {
  for (const handler of ["onCommit", "onBlur"]) {
    const { synth, ref, node, events } = fixture();
    const input = node("input", { placeholder: "Date (DD/MM/YYYY)" });
    input[handler] = () => input.value = "8/2/2026";
    const result = await synth.setField({ ref: ref(input), date: "2026-02-08" });
    assert.equal(result.outcome, "done");
    assert.deepEqual(events.find(Array.isArray), ["commit", "08/02/2026"]);
    assert.deepEqual(events.slice(-2), ["Escape", "blur"]);
  }
});

test("already visible grids survive loss of the link during navigation and recognize ordinal dates", async () => {
  for (const depth of [2, 3]) {
    const { node, ref, synth } = fixture();
    const input = node("input", { readonly: true, "aria-controls": "calendar" });
    const calendar = node("section");
    const wrapper = node("div", {}, calendar);
    const grid = node("div", { role: "grid", id: "calendar" }, depth === 2 ? wrapper : node("div", {}, wrapper));
    input.onClick = () => grid.style.display = "none";
    const forward = depth === 2;
    const nav = node("button", { "aria-label": forward ? "Next month" : "Previous month" }, calendar);
    const day = node("button", { "aria-label": forward ? "January 1st, 2026" : "March 3rd, 2026" }, grid);
    nav.onClick = () => {
      input.setAttribute("aria-controls", "");
      day.setAttribute("aria-label", "Saturday, February 28th, 2026");
    };
    day.onClick = () => input.value = "28th February 2026";
    assert.equal((await synth.setField({ ref: ref(input), date: "2026-02-28" })).outcome, "done");
    assert.equal(input.clicks, 0);
    assert.equal(nav.clicks, 1);
    assert.equal(day.clicks, 1);
  }
});

test("readonly calendar uses the linked grid, changes month in either direction and matches full dates", async () => {
  for (const next of [true, false]) {
    const { node, ref, synth } = fixture();
    const input = node("input", { readonly: true, "aria-controls": "calendar", placeholder: "DD/MM/YYYY" });
    const dialog = node("div", { role: "dialog" });
    const grid = node("div", { role: "grid", id: "calendar" }, dialog);
    grid.style.display = "none";
    input.onClick = () => grid.style.display = "block";
    const nav = node("button", { "aria-label": next ? "Next month" : "Previous month" }, dialog);
    const day = node("button", { text: "28", "data-date": next ? "2026-01-28" : "2026-03-28" }, grid);
    nav.onClick = () => {
      day.setAttribute("data-date", next ? "2026-02-28" : "");
      day.setAttribute("aria-label", "Saturday, February 28, 2026");
    };
    day.onClick = () => input.value = "28/02/2026";
    const result = await synth.setField({ ref: ref(input), date: "2026-02-28" });
    assert.equal(result.outcome, "done");
    assert.equal(nav.clicks, 1);
    assert.equal(day.clicks, 1);
  }
});

test("calendar navigation stops before unrelated page controls even with a disabled month button", async () => {
  for (const [tag, attrs] of boundaries) {
    for (const next of [true, false]) {
      const { node, ref, synth, events } = fixture();
      const container = node(tag, attrs, node("div", { role: "dialog" }));
      const input = node("input", { readonly: true, "aria-controls": "cal" });
      const calendar = node("section", {}, container);
      const grid = node("div", { id: "cal", role: "grid" }, calendar);
      node("button", { "data-date": "2026-02-28" }, grid);
      const label = next ? "Next" : "Previous";
      if (next) {
        node("button", { "aria-label": label + " month", disabled: true }, calendar);
      }
      const unrelated = node("button", { text: label }, container);
      const result = await synth.setField({ ref: ref(input), date: next ? "2026-03-28" : "2026-01-28" });
      assert.equal(result.outcome, "option_not_found");
      assert.equal(unrelated.clicks, 0);
      assert.deepEqual(events, []);
    }
  }
});

test("a calendar without format hints recognizes unambiguous day-first dates", async () => {
  const { node, ref, synth } = fixture();
  const input = node("input", { readonly: true, "aria-controls": "cal" });
  const grid = node("div", { id: "cal", role: "grid" });
  const day = node("button", { "aria-label": "28/02/2026" }, grid);
  day.onClick = () => input.value = "28/2/2026";
  assert.equal((await synth.setField({ ref: ref(input), date: "2026-02-28" })).outcome, "done");
  assert.equal(day.clicks, 1);
});

test("calendar navigation stops early on a stuck button without selecting a wrong date", async () => {
  const { node, ref, synth } = fixture();
  const input = node("input", { readonly: true, "aria-controls": "cal" });
  const grid = node("div", { role: "grid", id: "cal" });
  const day = node("button", { "data-date": "2026-01-01" }, grid);
  const next = node("button", { "aria-label": "Next month" }, grid);
  assert.equal((await synth.setField({ ref: ref(input), date: "2030-04-01" })).outcome, "option_not_found");
  assert.ok(next.clicks >= 1 && next.clicks <= 3);
  assert.equal(day.clicks, 0);
});

test("rich editors clear via accelerator and Backspace and commit each paragraph through TIP", async () => {
  for (const attrs of [
    { class: "ProseMirror" }, { class: "ql-editor" }, { "data-slate-editor": "true" },
    { "data-lexical-editor": "true" }, { class: "ck-editor__editable" },
    { class: "public-DraftEditor-content" }, { class: "mce-content-body" }, {},
  ]) {
    for (const method of ["fill", "setField"]) {
      const { node, synth, events, ref, doc } = fixture();
      const editor = node("div", { ...attrs, contenteditable: "true", text: "old" });
      const paragraph = node("p", { contenteditable: "true" }, editor);
      const args = { ref: ref(method === "fill" ? editor : paragraph), text: "One  line\r\n\nTwo", mode: "setter" };
      const result = await synth[method](args);
      assert.equal(result.outcome, "done");
      assert.equal(doc.activeElement, editor);
      assert.deepEqual(events, ["focus", "Control", "a", "Backspace", ["commit", "One  line"], "Enter", "Enter", ["commit", "Two"]]);
      assert.equal(editor.textContent, "One  lineTwo");
      assert.deepEqual(editor.lines, ["One  line", "", "Two"]);
      editor.onCommit = () => editor.lines = ["reverted"];
      assert.equal((await synth[method](args)).outcome, "value_mismatch");
    }
  }
});

test("editor verification ignores zero-width spaces and respects sequential keyboard modes", async () => {
  for (const params of [{}, { mode: "type" }, { press_sequentially: true }, { mode: "press_sequentially" }]) {
    const { node, ref, synth, doc, events } = fixture();
    const host = node("div", { contenteditable: "true", class: "ql-editor" });
    const paragraph = node("p", { contenteditable: "true" }, host);
    host.onCommit = () => host.lines[host.lines.length - 1] += "\u200B";
    const result = await synth.fill({ ref: ref(paragraph), text: "ab\r\ncd", ...params });
    assert.equal(result.outcome, "done");
    assert.equal(doc.activeElement, host);
    if (params.mode || params.press_sequentially) {
      assert.deepEqual(events.slice(-5), ["a", "b", "Enter", "c", "d"]);
      assert.equal(result.chars_typed, 5);
      assert.ok(!events.some(Array.isArray));
    } else {
      assert.deepEqual(host.lines, ["ab\u200B", "cd\u200B"]);
    }
  }
});

test("disabled editing hosts refuse descendant refs before focus or keyboard input", async () => {
  const { synth, node, ref, events } = fixture();
  const host = node("div", { contenteditable: "true", "aria-disabled": "true" });
  const child = node("p", { contenteditable: "true" }, host);
  for (const method of ["fill", "setField", "pressSequentially", "insertText"]) {
    const result = await synth[method]({ ref: ref(child), text: "blocked" });
    assert.equal(result.outcome, "not_interactable");
  }
  assert.deepEqual(events, []);
});

test("focused disabled fields omit unusable wait refs and null fill clears plain and rich text", async () => {
  const { synth, node, doc, ref, events } = fixture();
  doc.activeElement = node("input", { disabled: true });
  for (const method of ["insertText", "pressSequentially"]) {
    const result = await synth[method]({ text: "blocked" });
    assert.equal(result.outcome, "not_interactable");
    assert.equal(result.try.length, 0);
  }
  assert.deepEqual(events, []);
  for (const el of [node("input", { value: "old" }), node("div", { contenteditable: "true", text: "old" })]) {
    const result = await synth.fill({ ref: ref(el), text: null });
    assert.equal(result.outcome, "done");
    assert.equal(result.value_after, "");
  }
  assert.ok(!events.some(Array.isArray));
});

test("insertText targets the editing host and redacts sensitive host or child values", async () => {
  for (const secret of ["host", "child", "neither"]) {
    const { synth, node, ref, doc } = fixture();
    const host = node("div", { contenteditable: "true", id: secret === "host" ? "secret_token" : "bio" });
    const child = node("p", { contenteditable: "true", id: secret === "child" ? "secret_token" : "paragraph" }, host);
    const result = await synth.insertText({ ref: ref(child), text: "added" });
    assert.equal(result.outcome, "done");
    assert.equal(doc.activeElement, host);
    assert.equal(host.textContent, "added");
    assert.equal(result.value_after, secret === "neither" ? "added" : "");
  }
});

test("a sensitive editable host cannot be filled through a descendant ref", async () => {
  const { synth, node, ref, events } = fixture();
  const host = node("div", { contenteditable: "true", id: "secret_token" });
  const child = node("p", { contenteditable: "true" }, host);
  const result = await synth.setField({ ref: ref(child), text: "private" });
  assert.equal(result.outcome, "invalid_params");
  assert.deepEqual(events, []);
});

test("a filter echo alone cannot verify selection and a closed React-Select can expose a sibling label", async () => {
  const { synth, node, id, option, trigger, popup } = combo(undefined, "input");
  const item = option("Paris");
  item.onClick = null;
  const params = { ref: id, label: "Paris" };
  assert.equal((await synth.setField(params)).outcome, "value_mismatch");
  const display = node("div");
  trigger.parentElement = display;
  item.onClick = () => {
    trigger.value = "";
    popup.style.display = "none";
    display.lines = ["Paris"];
  };
  assert.equal((await synth.setField(params)).outcome, "done");
});

test("challenge origins and newly opened challenge popup options cannot receive clicks", async () => {
  const { synth, id, option, trigger, doc } = combo();
  const item = option("Red", { class: "h-captcha" });
  assert.equal((await synth.setField({ ref: id, label: "Red" })).outcome, "human_required");
  assert.equal(item.clicks, 0);
  doc.URL = "https://challenges.cloudflare.com/widget";
  assert.equal((await synth.click({ ref: id })).outcome, "human_required");
  assert.equal(trigger.clicks, 1);
});
