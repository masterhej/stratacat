import assert from "node:assert/strict";
import test from "node:test";
import { createGeckoModuleLoader } from "./_helpers/load_gecko_module.mjs";
import { classifyPage, classifyActionEffects } from "../../overlay/browser/components/brandbrowser/core/BrandAgentPageClassifier.mjs";
import { formatCompactLine } from "../../overlay/browser/components/brandbrowser/core/BrandAgentSnapshot.mjs";

const actors = "overlay/browser/components/brandbrowser/actors/";
const loader = createGeckoModuleLoader({
  mocks: {
    "resource:///modules/brandbrowser/actors/child/AgentContentPolicy.sys.mjs": { registerContentPolicy() {} },
  },
  globals: {
    JSWindowActorChild: class {},
    Services: { appinfo: { accessibilityEnabled: false } },
  },
});
const { BrandAgentChild } = loader.load(actors + "BrandAgentChild.sys.mjs");
const semantics = loader.load(actors + "child/AgentDomSemantics.sys.mjs");

function fixture() {
  const listeners = new Map();
  const doc = {
    location: { href: "https://example.org/edit" }, title: "Edit", readyState: "complete",
    querySelectorAll(selector) { return this.documentElement.querySelectorAll(selector); },
    getElementById(id) { return this.querySelectorAll("#" + id)[0]; },
    addEventListener(type, fn, capture) {
      assert.equal(capture, true);
      listeners.set(type, fn);
    },
    removeEventListener(type, fn, capture) {
      assert.equal(capture, true);
      assert.equal(listeners.get(type), fn);
      listeners.delete(type);
    },
  };
  const win = {
    document: doc, innerWidth: 900, innerHeight: 600,
    getComputedStyle: el => el.style,
    MutationObserver: class {
      constructor(callback) { this.callback = callback; win.observer = this; }
      observe(root, options) { assert.equal(root, doc.documentElement); this.options = options; }
      takeRecords() { return this.pending?.splice(0) ?? []; }
      disconnect() { this.disconnected = true; }
    },
  };
  doc.defaultView = win;

  function add(parent, tag, attrs = {}, text = "") {
    const el = {
      nodeType: 1, localName: tag, ownerDocument: doc, parentElement: parent, isConnected: true,
      children: [], style: { display: "block" }, attrs,
      id: attrs.id ?? "", className: attrs.class ?? "", name: attrs.name ?? "",
      value: attrs.value ?? "", type: attrs.type ?? (tag === "input" ? "text" : tag),
      checked: !!attrs.checked, disabled: !!attrs.disabled, required: !!attrs.required,
      isContentEditable: !!attrs.contenteditable, textContent: text,
      get childNodes() { return this.textContent ? [{ nodeType: 3, data: this.textContent }, ...this.children] : this.children; },
      get childElementCount() { return this.children.length; },
      getRootNode() { return this.root ?? this.parentElement?.getRootNode() ?? doc; },
      getAttribute(key) { return this.attrs[key] ?? null; },
      hasAttribute(key) { return Object.hasOwn(this.attrs, key); },
      contains(node) { return node === this || this.children.some(child => child.contains(node)); },
      matches(selector) {
        return selector.split(",").some(part => {
          const sel = part.trim();
          if (sel === ":disabled") return this.disabled || this.parentElement?.localName === "fieldset" && this.parentElement.disabled;
          if (sel === ":user-invalid") return !!this.userInvalid;
          if (sel.startsWith(".")) return this.className.split(/\s+/u).includes(sel.slice(1));
          if (sel.startsWith("#")) return this.id === sel.slice(1);
          const exact = /^\[([\w-]+)='([^']+)'\]$/u.exec(sel);
          if (exact) return this.getAttribute(exact[1]) === exact[2];
          return sel === tag || sel.startsWith("[") && this.hasAttribute(sel.slice(1, -1));
        });
      },
      querySelectorAll(selector) {
        return this.children.flatMap(child => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]);
      },
      box: { x: 12, y: 10, width: 100, height: 20 },
      getBoundingClientRect() { return this.box; },
      checkValidity: () => assert.fail("active validation"),
      reportValidity: () => assert.fail("active validation"),
      focus: () => assert.fail("focus during read"),
      scrollIntoView: () => assert.fail("scroll during read"),
    };
    parent?.children.push(el);
    return el;
  }
  doc.documentElement = add(null, "html");
  const body = doc.body = add(doc.documentElement, "body");
  const child = new BrandAgentChild();
  child.contentWindow = win;
  child.browsingContext = { id: 7, top: { agentJobOwnerId: 17 } };
  child.consoleObserver = { ensure() {}, dispose() {} };
  const query = (name, args = {}) => child.receiveMessage({
    name: "BrandAgent:" + name, data: { jobOwnerId: 17, leaseEpoch: 1, ...args },
  });
  const resolve = ref => child.resolveRef(ref, { leaseEpoch: 1 }).element;
  return { child, doc, win, body, add, query, resolve, listeners };
}

function flatten(node) {
  return [node, ...(node.children ?? []).flatMap(flatten)];
}

test("disabled controls remain discoverable, ARIA and passive native validation stay distinct", async () => {
  const { query, add, body } = fixture();
  const disabled = add(body, "button", { disabled: true, id: "save" }, "Save");
  assert.equal(semantics.isInteractiveElement(disabled), false);
  assert.equal(semantics.isControlCandidate(disabled), true);
  const set = add(body, "fieldset", { disabled: true });
  add(set, "input", { id: "field", type: "date", min: "2025-01-01" });
  const inert = add(body, "div", { inert: true });
  assert.equal(semantics.isEffectivelyDisabled(add(inert, "button")), true);
  add(body, "p", { id: "hint" }, "Pick one");
  add(body, "p", { id: "error", hidden: true }, "Required");
  add(body, "div", {
    role: "checkbox", id: "mixed", "aria-checked": "mixed", "aria-disabled": "true",
    "aria-required": "true", "aria-readonly": "true", "aria-invalid": "true",
    "aria-errormessage": "error", "aria-describedby": "hint",
  });
  add(body, "button", {
    id: "toggle", "aria-pressed": "false", "aria-expanded": "false",
    "aria-busy": "true", "aria-haspopup": "listbox", "aria-controls": "list",
  });
  const native = add(body, "input", { type: "checkbox", id: "check" });
  native.indeterminate = true;
  native.validity = { valid: false };
  native.validationMessage = "Check here";
  add(body, "input", { id: "user" }).userInvalid = true;
  const nodes = flatten((await query("CaptureSnapshot", { interactive_only: true })).tree);
  const get = id => nodes.find(node => node.id === id);
  for (const id of ["save", "field", "mixed"]) {
    assert.equal(get(id).control, true);
    assert.equal(get(id).disabled, true);
  }
  assert.equal(get("field").min, "2025-01-01");
  assert.equal(get("mixed").checked, "mixed");
  assert.equal(get("mixed").required, true);
  assert.equal(get("mixed").readonly, true);
  assert.equal(get("mixed").validation_message, "Required");
  assert.equal(get("mixed").described_by, "Pick one");
  assert.equal(get("check").validation_message, "Check here");
  assert.equal(get("check").checked, "mixed");
  assert.equal(get("user").invalid, true);
  assert.equal(get("toggle").pressed, false);
  assert.equal(get("toggle").expanded, false);
  assert.equal(get("toggle").busy, true);
  assert.equal(get("toggle").haspopup, "listbox");
  assert.equal(get("toggle").controls, "list");
});

test("passive center hits use one dialog root, actionable close ref and offscreen flags", async () => {
  const { query, add, body, doc, resolve, child } = fixture();
  for (let i = 0; i < 150; i++) add(body, "button", { id: "item" + i });
  add(body, "button", { id: "below" }).box.y = 750;
  const dialog = add(body, "section", { role: "dialog", "aria-label": "Newsletter" });
  const close = add(dialog, "button", {}, "Close");
  const cover = add(dialog, "span");
  let hits = 0;
  doc.elementFromPoint = () => { hits++; return cover; };
  await query("CaptureSnapshot", { snapshotGen: 0, interactive_only: true });
  assert.equal(child._stableRefs.size, 0);
  hits = 0;
  const snap = await query("CaptureSnapshot", { interactive_only: true });
  assert.equal(hits, 128);
  assert.equal(snap.blockers.length, 1);
  const [blocker] = snap.blockers;
  assert.equal(resolve(blocker.ref), dialog);
  assert.equal(resolve(blocker.dismiss_ref), close);
  const nodes = flatten(snap.tree);
  assert.equal(nodes.find(n => n.id === "below").offscreen, true);
  const item = nodes.find(n => n.id === "item0");
  assert.equal(item.cov, blocker.ref);
  assert.match(formatCompactLine(item), /cov=@e\d+/u);
});

test("hidden controls link through labels, ARIA and dropzones before pruning, or remain unlinked", async () => {
  const { query, add, body, resolve } = fixture();
  const hidden = add(body, "div", { hidden: true });
  const file = add(hidden, "input", { id: "source", type: "file", accept: "image/*" });
  const label = add(body, "label", { id: "upload", for: "source" }, "Upload");
  const select = add(hidden, "select", { id: "native" });
  add(body, "div", { id: "custom", role: "combobox", "aria-controls": "native" });
  const drop = add(body, "div", { class: "dropzone", id: "drop" }, "Drop files");
  const nested = add(drop, "input", { type: "file", hidden: true });
  const orphan = add(body, "input", { type: "file", hidden: true });
  const snap = await query("CaptureSnapshot", { interactive_only: true });
  const get = id => flatten(snap.tree).find(node => node.id === id);
  assert.equal(resolve(get("upload").upload), file);
  assert.equal(resolve(get("custom").native), select);
  assert.equal(resolve(get("drop").upload), nested);
  assert.equal(get("drop").name, "Drop files");
  assert.equal(get("drop").text, "Drop files");
  assert.equal(snap.hidden_controls.length, 1);
  assert.equal(resolve(snap.hidden_controls[0].ref), orphan);
  const { forms } = query("ExtractPage", { mode: "forms" });
  assert.equal(resolve(forms.find(field => field.accept).via), label);
  const actions = query("CollectObserveSignals").actions;
  assert.equal(resolve(actions.find(a => a.ref === get("upload").ref).upload), file);
  assert.equal(resolve(actions.find(a => a.native).native), select);
  assert.equal(actions.find(a => a.ref === get("drop").ref).name, "Drop files");
});

test("compact forms mint frame-qualified refs without a snapshot, group radios and limit option reads", async () => {
  const { add, body, query, resolve } = fixture();
  const form = add(body, "form", { name: "Order" });
  add(form, "input", { type: "radio", name: "size", value: "S" });
  const chosen = add(form, "input", { type: "radio", name: "size", value: "L", checked: true });
  const select = add(form, "select", { name: "country" });
  let reads = 0;
  select.options = new Proxy({ length: 9000 }, {
    get(target, key) {
      if (key === "length") return target.length;
      assert.ok(++reads <= 30, "read options beyond the preview");
      return { value: key, label: "Choice " + key, selected: key === "1", disabled: key === "2" };
    },
  });
  const submit = add(form, "button", { disabled: true }, "Submit");
  const host = add(form, "div");
  const editor = add(null, "div", { contenteditable: "true" });
  host.shadowRoot = editor.root = { mode: "open", children: [editor], host };
  add(body, "input", { type: "password", value: "topsecret" });
  const jsonResult = query("ExtractPage", { mode: "forms", format: "json", frameIndex: 2, expectedSnapshotGen: 3 });
  const [order, other] = jsonResult.forms;
  assert.equal(resolve(order.ref), form);
  assert.equal(order.name, "Order");
  assert.equal(resolve(order.submit_ref), submit);
  assert.equal(order.submit_disabled, true);
  const radios = order.fields.find(f => f.role === "radiogroup");
  assert.equal(radios.options.length, 2);
  assert.equal(radios.value, "L");
  assert.equal(resolve(radios.options[1].ref), chosen);
  assert.equal(resolve(order.fields.find(f => f.widget === "richtext").ref), editor);
  const field = order.fields.find(f => f.tag === "select");
  assert.equal(field.options_count, 9000);
  assert.equal(field.options.length, 30);
  assert.equal(field.options[2].disabled, true);
  assert.equal(other.fields[0].value_redacted, true);
  assert.doesNotMatch(JSON.stringify(jsonResult), /topsecret/u);
  reads = 0;
  const compactResult = query("ExtractPage", { mode: "forms", format: "compact", frameIndex: 2, expectedSnapshotGen: 3 });
  assert.equal(compactResult.forms, undefined);
  assert.equal(compactResult.compact_forms, undefined);
  assert.match(compactResult.forms_compact, /form @f2e\d+ "Order".*submit_disabled/u);
  assert.match(compactResult.forms_compact, /options=9000/u);
  assert.ok(JSON.stringify(compactResult).length < JSON.stringify(jsonResult).length);
  for (const f of [...order.fields, ...other.fields]) assert.ok(resolve(f.ref));
  reads = 0;
  const snapshot = await query("CaptureSnapshot", { frameIndex: 2 });
  assert.equal(flatten(snapshot.tree).find(n => n.tag === "select").options_preview.length, 6);
  assert.equal(reads, 6);
});

test("observe supplies classifier signals, vendor choices, form counts, and scheme-only previews", async () => {
  const { add, query, resolve, body } = fixture();
  const banner = add(body, "section", { id: "onetrust-banner-sdk" });
  const accept = add(banner, "button", { id: "onetrust-accept-btn-handler" }, "Yes");
  const reject = add(banner, "button", { id: "onetrust-reject-all-handler" }, "No");
  const dismiss = add(banner, "button", { class: "onetrust-close-btn-handler" });
  const form = add(body, "form", { name: "Login" });
  add(form, "input", { type: "password", value: "passphrase", required: true });
  add(form, "input", { autocomplete: "one-time-code", "aria-invalid": "true", required: true });
  const submit = add(form, "button", { "aria-disabled": "true" }, "Go");
  add(body, "div", { role: "alert" }, "Rejected passphrase");
  add(body, "div", { class: "grecaptcha-badge" });
  add(body, "iframe", { src: "https://example.org/frame" });
  const img = add(body, "img", { alt: "Receipt", src: "https://example.org/file?signature=secret" });
  Object.assign(img, { naturalWidth: 320, naturalHeight: 180, complete: true });
  add(body, "img", { alt: "" });
  for (let i = 0; i < 8; i++) add(body, "h2", {}, "Heading " + i);
  const signals = query("CollectObserveSignals", { max_actions: 2 });
  assert.equal(signals.actions.length, 2);
  assert.equal(signals.headings.length, 5);
  assert.equal(signals.otpInputs.length, 1);
  assert.equal(signals.markers.recaptchaPassive, true);
  assert.equal(signals.iframeSrcs.length, 1);
  assert.equal(signals.consent.vendor, "onetrust");
  assert.ok(resolve(signals.consent.accept_ref) === accept);
  assert.equal(resolve(signals.consent.reject_ref), reject);
  assert.equal(resolve(classifyPage(signals).consent_refs.close), dismiss);
  assert.equal(signals.forms[0].fields_count, 2);
  assert.equal(signals.forms[0].required_count, 2);
  assert.equal(signals.forms[0].filled_count, 1);
  assert.equal(signals.forms[0].invalid_count, 1);
  assert.equal(resolve(signals.forms[0].submit_ref), submit);
  assert.equal(signals.forms[0].submit_disabled, true);
  assert.equal(signals.images.length, 1);
  assert.equal(signals.images[0].natural_width, 320);
  assert.equal(signals.images[0].src_scheme, "https:");
  assert.equal(signals.images[0].broken, false);
  assert.match(signals.messages[0], /Rejected/u);
  assert.doesNotMatch(JSON.stringify([signals, await query("CaptureSnapshot")]), /passphrase|signature/u);
  assert.equal(query("CollectObserveSignals", { include_images: false }).images, undefined);
  assert.equal(query("CollectObserveSignals", { scope_ref: "@e999" }).outcome, "stale_ref");
});

test("observe timing budget keeps medium forms through layout flush and enforces ceiling", () => {
  const build = () => {
    const state = fixture();
    const form = state.add(state.body, "form", { name: "Listing" });
    for (let i = 0; i < 10; i++) {
      const row = state.add(form, "div");
      state.add(row, "label", {}, "Field " + i);
      state.add(row, "input", { name: "field" + i, value: "value" + i });
    }
    const submit = state.add(form, "button", {}, "Submit listing");
    return { ...state, submit };
  };
  const withClock = (times, fn) => {
    const originalNow = Date.now;
    let index = 0;
    Date.now = () => times[Math.min(index++, times.length - 1)];
    try {
      return fn();
    } finally {
      Date.now = originalNow;
    }
  };

  const complete = build();
  const signals = withClock([0, 25, 50, 75], () => complete.query("CollectObserveSignals"));
  assert.equal(signals.forms[0].fields_count, 10);
  assert.equal(complete.resolve(signals.forms[0].submit_ref), complete.submit);

  const discoveryCapped = build();
  const capped = withClock([0, 45, 50], () => discoveryCapped.query("CollectObserveSignals"));
  assert.equal(capped.forms[0].fields_count, 10);
  assert.equal(capped.forms[0].submit_ref, undefined);

  const expired = build();
  const truncated = withClock([0, 20, 125, 150], () => expired.query("CollectObserveSignals"));
  assert.equal(truncated.forms[0].fields_count, 10);
  assert.equal(truncated.forms[0].submit_ref, undefined);
});

test("effects capture invalid events, queued live regions and opened controls, cap churn and clean up", () => {
  const { add, query, resolve, body, listeners, win, child } = fixture();
  const pw = add(body, "input", { type: "password", value: "secret123" });
  const field = add(body, "input", { "aria-label": "Phone" });
  field.validationMessage = "Bad secret123";
  query("ArmEffects");
  const observer = win.observer;
  assert.equal(observer.options.subtree, true);
  assert.equal(observer.options.childList, true);
  assert.equal(observer.options.attributes, true);
  assert.ok(observer.options.attributeFilter.includes("aria-invalid"));
  listeners.get("invalid")({ target: field });
  pw.value = "";
  const toast = add(body, "div", { class: "toast" }, "Saved secret123");
  const dialog = add(body, "section", { role: "dialog" });
  const first = add(dialog, "button", {}, "Continue secret123");
  for (let i = 0; i < 22; i++) add(dialog, "button");
  const alert = add(body, "div", { role: "alert" }, "Error secret123");
  observer.callback([{ target: body, addedNodes: [toast, dialog] }]);
  observer.pending = [{ target: alert, addedNodes: [{ nodeType: 3 }] }];
  const effects = query("CollectEffects");
  assert.equal(effects.mutation_count, 2);
  assert.equal(resolve(effects.invalid[0].ref), field);
  assert.match(effects.invalid[0].message, /Bad/u);
  assert.match(effects.notices[0], /Saved/u);
  assert.match(effects.errors[0], /Error/u);
  assert.equal(effects.opened.length, 15);
  assert.equal(resolve(effects.opened[0].ref), first);
  assert.equal(classifyActionEffects(effects).verdict, "dialog_opened");
  assert.doesNotMatch(JSON.stringify(effects), /secret123/u);
  observer.callback(Array(5100).fill({ target: body, attributeName: "class" }));
  const churn = query("CollectEffects");
  assert.equal(churn.mutation_count, 5000);
  assert.equal(churn.dom_churn, "high");
  assert.ok(churn.lastMutationAt >= effects.lastMutationAt);
  query("DisarmEffects");
  assert.ok(observer.disconnected);
  assert.equal(listeners.size, 0);
  assert.equal(query("CollectEffects").armed, false);
  query("ArmEffects");
  child.domSnapshotAndExtract.dispose();
  assert.ok(win.observer.disconnected);
  query("ArmEffects");
  child.didDestroy();
  assert.ok(win.observer.disconnected);
  assert.equal(listeners.size, 0);
});

test("effects keep negated alerts in errors and move success alerts to notices", () => {
  const { add, body, query, win } = fixture();
  query("ArmEffects");
  const observer = win.observer;
  const failure = add(body, "div", { role: "alert" }, "Could not be saved");
  const success = add(body, "div", { role: "alert" }, "Profile created");
  observer.callback([{ target: body, addedNodes: [failure, success] }]);
  const effects = query("CollectEffects");
  assert.ok(effects.errors.includes("Could not be saved"));
  assert.ok(!effects.notices.includes("Could not be saved"));
  assert.ok(effects.notices.includes("Profile created"));
  assert.ok(!effects.errors.includes("Profile created"));
});

test("actor routes field and upload resolution only for the active owner", () => {
  const { child, query } = fixture();
  child.inputSynthesizer = {
    setField: args => args.text,
    resolveUploadTarget: args => args.ref,
  };
  assert.equal(query("SetField", { text: "abc" }), "abc");
  assert.equal(query("ResolveUploadTarget", { ref: "@e7" }), "@e7");
  assert.equal(query("SetField", { jobOwnerId: 3 }).outcome, "lease_revoked");
});

test("generic consent, fixed overlay, bounded reads and scoped scrubbing", async () => {
  const { add, body, query, resolve, doc } = fixture();
  add(body, "input", { autocomplete: "cc-number", value: "4111111111111111" });
  const zone = add(body, "section", { id: "zone" });
  const field = add(zone, "input", { required: true });
  const panel = add(zone, "aside", {}, "We use cookies");
  panel.style = { position: "fixed", zIndex: "99" };
  panel.box = { x: 0, y: 0, width: 900, height: 400 };
  const accept = add(panel, "button", {}, "Accept all");
  const reject = add(panel, "button", {}, "Reject all");
  doc.elementFromPoint = () => accept;
  add(zone, "span", { role: "status" }, "Card 4111111111111111");
  add(zone, "span", { hidden: true, role: "alert" }, "Hidden");
  for (let i = 0; i < 12; i++) {
    add(zone, "img", { alt: "Upload " + i, src: "blob:https://example.org/123?key=private" });
    add(zone, "div", { role: "status" }, "Message " + i);
  }
  const scope = flatten((await query("CaptureSnapshot")).tree).find(n => n.id === "zone");
  const signals = query("CollectObserveSignals", { scope_ref: scope.ref });
  assert.equal(resolve(signals.actions[0].ref), field);
  assert.equal(resolve(signals.actions[0].cov), panel);
  assert.equal(signals.blockers.length, 1);
  assert.equal(signals.consent.vendor, "generic");
  assert.ok(resolve(signals.consent.accept_ref) === accept);
  assert.equal(resolve(signals.consent.reject_ref), reject);
  assert.equal(signals.images.length, 10);
  assert.equal(signals.images[0].src_scheme, "blob:");
  assert.equal(signals.messages.length, 10);
  assert.doesNotMatch(JSON.stringify(signals), /4111111111111111|Hidden|private/u);
});

test("partial form budgets preserve complete fields and avoid active validity calls", () => {
  const { add, body, query } = fixture();
  const form = add(body, "form");
  for (let i = 0; i < 40; i++) add(form, "input", { name: "item" + i });
  const result = query("ExtractPage", { mode: "forms", max_chars: 800 });
  assert.equal(result.truncated, true);
  assert.ok(result.forms[0].fields.length > 0);
  assert.ok(JSON.stringify(result.forms).length <= 800);
});

test("effects include nested live updates, newly invalid ARIA fields and menus, and reset on rearm", () => {
  const { add, body, query, win, resolve, listeners } = fixture();
  const region = add(body, "div", { "aria-live": "polite" });
  const nested = add(region, "span");
  const combobox = add(body, "div", { role: "combobox", "aria-controls": " missing  menu\tmore " });
  const menu = add(body, "div", { id: "menu", role: "menu" });
  const option = add(menu, "div", { role: "menuitem" }, "First");
  const more = add(body, "div", { id: "more", role: "listbox", tabindex: "0" });
  const second = add(more, "div", { role: "option" }, "Second");
  query("ArmEffects");
  nested.textContent = "Updated";
  combobox.attrs["aria-invalid"] = "true";
  combobox.attrs["aria-expanded"] = "true";
  const observer = win.observer;
  observer.callback([
    { target: nested, addedNodes: nested.childNodes },
    { target: combobox, attributeName: "aria-invalid" },
    { target: combobox, attributeName: "aria-expanded" },
  ]);
  const result = query("CollectEffects");
  assert.equal(result.notices[0], "Updated");
  assert.equal(resolve(result.invalid[0].ref), combobox);
  assert.equal(resolve(result.opened[0].ref), option);
  assert.equal(resolve(result.opened[1].ref), second);
  assert.equal(result.dialog_opened, false);
  query("ArmEffects");
  assert.ok(observer.disconnected);
  assert.equal(query("CollectEffects").mutation_count, 0);
  assert.equal(query("CollectEffects", { leaseEpoch: 2 }).outcome, "lease_revoked");
  assert.equal(listeners.size, 0);
});

test("ordinary fields do not consume the secret budget and protocol values survive scrubbing", async () => {
  const { add, body, query, doc, resolve, win } = fixture();
  doc.title = "Profile";
  doc.nodePrincipal = { origin: "https://example.org" };
  const form = add(body, "form", { name: "Settings" });
  const submit = add(form, "button", { type: "SUBMIT", disabled: true }, "Save");
  const pw = add(form, "input", { type: "password", value: "password" });
  const banner = add(body, "div", { id: "onetrust-banner-sdk" });
  const accept = add(banner, "button", { id: "onetrust-accept-btn-handler" }, "Accept");
  add(body, "img", { alt: "Photo", src: "https://example.org/img?signature=secret" });
  add(body, "div", { role: "alert" }, "Rejected password and hiddenKey");
  for (const value of ["complete", "button", "native", "input", "disabled", "cookie_banner",
    "onetrust", "https:", "done", "high", "@e1"]) {
    add(body, "input", { type: "password", value });
  }
  for (let i = 0; i < 550; i++) add(body, "input", { type: "checkbox" });
  add(body, "input", { type: "password", value: "hiddenKey" });
  const snap = await query("CaptureSnapshot", { maxNodes: 24 });
  assert.equal(snap.title, "Profile");
  assert.equal(snap.principal_origin, doc.nodePrincipal.origin);
  const field = flatten(snap.tree).find(node => node.input_type === "password");
  assert.equal(field.tag, "input");
  assert.ok(resolve(field.ref) === pw);
  assert.equal(field.redacted_marker, "[password filled]");
  const signals = query("CollectObserveSignals");
  assert.equal(signals.outcome, "done");
  assert.equal(signals.ready_state, "complete");
  assert.equal(signals.consent.kind, "cookie_banner");
  assert.equal(signals.consent.vendor, "onetrust");
  assert.ok(resolve(signals.consent.accept_ref) === accept);
  assert.equal(signals.errors[0], "Rejected [redacted] and [redacted]");
  assert.equal(signals.images[0].src_scheme, "https:");
  assert.ok(signals.actions.find(a => a.name === "Save").flags.includes("disabled"));
  const [group] = query("ExtractPage", { mode: "forms", format: "json" }).forms;
  assert.ok(resolve(group.submit_ref) === submit);
  assert.equal(group.fields[0].role, "button");
  assert.equal(group.fields[0].widget, "native");
  assert.equal(group.fields[1].type, "password");
  const compact = query("ExtractPage", { mode: "forms", format: "compact" });
  assert.equal(compact.forms, undefined);
  assert.match(compact.forms_compact, /\[password filled\]/u);
  query("ArmEffects");
  win.observer.callback(Array(5000).fill({ target: body, attributeName: "class" }));
  assert.equal(query("CollectEffects").dom_churn, "high");
  query("DisarmEffects");
});

test("real secret overflow fails closed for page content while keeping routable refs and enums", async () => {
  const { add, body, query, resolve } = fixture();
  const button = add(body, "button", {}, "Sensitive echo");
  for (let i = 0; i < 513; i++) add(body, "input", { type: "password" });
  const snap = await query("CaptureSnapshot", { maxNodes: 3 });
  const node = flatten(snap.tree).find(n => n.tag === "button");
  assert.equal(node.name, "[redacted]");
  assert.equal(node.role, "button");
  assert.equal(resolve(node.ref), button);
  assert.equal(snap.ready_state, "complete");
});

test("invalid effects require an explicit marker or event and use the latest connected validation text", () => {
  const { add, body, query, resolve, win, listeners, child } = fixture();
  query("ArmEffects");
  const untouched = add(body, "input", { required: true });
  untouched.validity = { valid: false };
  const explicit = add(body, "input");
  explicit.userInvalid = true;
  const detached = add(body, "input");
  const reported = add(body, "input");
  const fallback = add(body, "input");
  reported.validationMessage = "Original";
  fallback.validationMessage = "Captured";
  for (const target of [reported, fallback, detached]) listeners.get("invalid")({ target });
  win.observer.callback([{ target: body, addedNodes: [untouched, explicit] }, { target: untouched, attributeName: "class" }]);
  detached.isConnected = false;
  reported.validationMessage = "Correct the address";
  fallback.validationMessage = "";
  const { invalid } = query("CollectEffects");
  assert.equal(invalid.length, 3);
  assert.ok(invalid.some(item => resolve(item.ref) === explicit));
  assert.equal(invalid.find(item => resolve(item.ref) === reported).message, "Correct the address");
  assert.equal(invalid.find(item => resolve(item.ref) === fallback).message, "Captured");
  assert.equal(child._elementIds.has(detached), false);
  assert.equal(child._elementIds.has(untouched), false);
  query("DisarmEffects");
});

test("menus and popovers expose controls but only connected modals produce a dialog verdict", () => {
  const { add, body, query, resolve, win, child } = fixture();
  query("ArmEffects");
  const roots = [
    add(body, "div", { role: "menu" }), add(body, "div", { role: "listbox" }),
    add(body, "div", { popover: "" }), add(body, "nav", { class: "menu" }),
  ];
  const choices = roots.map(root => add(root, "button", {}, "Choose"));
  const detached = add(body, "dialog", { open: true });
  const stale = add(detached, "button");
  const removed = add(roots[0], "button");
  const gone = add(body, "div", { role: "alert" }, "Gone");
  win.observer.callback([{ target: body, addedNodes: [...roots, detached, gone, add(body, "dialog")] }]);
  detached.isConnected = gone.isConnected = removed.isConnected = false;
  const effects = query("CollectEffects");
  assert.equal(effects.dialog_opened, false);
  assert.notEqual(classifyActionEffects(effects).verdict, "dialog_opened");
  assert.equal(effects.opened.length, choices.length);
  effects.opened.forEach(({ ref }, i) => assert.equal(resolve(ref), choices[i]));
  assert.equal(effects.errors.length, 0);
  assert.equal(child._elementIds.has(removed) || child._elementIds.has(stale), false);
  for (const attrs of [{ role: "alertdialog" }, { "aria-modal": "true" }, { class: "modal" }, { open: true }]) {
    query("ArmEffects");
    const dialog = add(body, attrs.open ? "dialog" : "section", attrs);
    win.observer.callback([{ target: body, addedNodes: [dialog] }]);
    assert.equal(query("CollectEffects").dialog_opened, true);
  }
  query("DisarmEffects");
});

test("body.modal-open leaves the opened budget for controls in the real dialog", () => {
  const { add, body, win, query, resolve } = fixture();
  for (let i = 0; i < 18; i++) add(body, "button", {}, "Background");
  query("ArmEffects");
  body.className = "modal-open";
  const dialog = add(body, "section", { role: "dialog", tabindex: "-1" });
  const close = add(dialog, "button", {}, "Close");
  win.observer.callback([
    { target: body, attributeName: "class" },
    { target: body, addedNodes: [dialog] },
  ]);
  const result = query("CollectEffects");
  assert.equal(result.dialog_opened, true);
  assert.equal(result.opened.length, 1);
  assert.equal(resolve(result.opened[0].ref), close);
  query("DisarmEffects");
});

test("button.open-modal, page roots and utility classes do not announce popups", () => {
  const { add, body, doc, win, query } = fixture();
  query("ArmEffects");
  const button = add(body, "button", { class: "open-modal" }, "Launch");
  win.observer.callback([{ target: body, addedNodes: [button] }]);
  assert.equal(query("CollectEffects").dialog_opened, false);
  doc.documentElement.className = "modal";
  body.className = "menu";
  const main = add(body, "main", { class: "modal" });
  const controls = [
    add(main, "button", { class: "modal" }),
    add(main, "div", { role: "button", class: "menu" }),
    add(main, "div", { class: "modal-closed menu-open menu-toggle open-modal" }),
  ];
  for (const el of controls) add(el, "span", { tabindex: "0" });
  win.observer.callback([
    { target: doc.documentElement, attributeName: "class" },
    { target: body, attributeName: "class" },
    { target: body, addedNodes: [main] },
  ]);
  const effects = query("CollectEffects");
  assert.equal(effects.dialog_opened, false);
  assert.equal(effects.opened.length, 0);
  query("DisarmEffects");
});

test("dead Gecko wrappers cannot prevent independent cleanup and secret erasure", () => {
  const { add, body, child, doc, query, win } = fixture();
  add(body, "input", { type: "password", value: "erase-me" });
  const dom = child.domSnapshotAndExtract;
  const dead = () => { throw new TypeError("can't access dead object"); };
  let disconnects = 0;
  let removals = 0;
  doc.removeEventListener = () => { removals++; dead(); };
  for (const operation of ["disarm", "rearm", "collect", "navigate", "dispose"]) {
    if (!dom._effects) query("ArmEffects");
    const { secrets, observer } = dom._effects;
    assert.ok(secrets.size);
    observer.disconnect = () => { disconnects++; dead(); };
    if (operation === "disarm") assert.equal(query("DisarmEffects").outcome, "done");
    if (operation === "rearm") assert.equal(query("ArmEffects").outcome, "done");
    if (operation === "collect") {
      observer.takeRecords = dead;
      assert.equal(query("CollectEffects").outcome, "navigated");
    }
    if (operation === "navigate") {
      win.document = null;
      assert.equal(query("CollectEffects").outcome, "navigated");
      win.document = doc;
    }
    if (operation === "dispose") dom.dispose();
    assert.equal(secrets.size, 0);
    if (operation !== "rearm") assert.equal(dom._effects, null);
  }
  assert.equal(disconnects, 5);
  assert.equal(removals, 5);
  doc.addEventListener = dead;
  assert.equal(query("ArmEffects").outcome, "navigated");
  assert.ok(win.observer.disconnected);
  assert.equal(dom._effects, null);
});

test("effects process the last budgeted addition and detect a dialog after the opened list fills", () => {
  const { add, body, query, win } = fixture();
  query("ArmEffects");
  const addedNodes = Array.from({ length: 511 }, () => add(body, "span"));
  addedNodes.push(add(body, "div", { role: "status" }, "Last"));
  addedNodes.push(add(body, "div", { role: "status" }, "Over budget"));
  win.observer.callback([{ target: body, addedNodes }]);
  const menu = add(body, "nav", { role: "menu" });
  for (let i = 0; i < 16; i++) add(menu, "button");
  win.observer.callback([{ target: body, addedNodes: [menu, add(body, "dialog", { open: true })] }]);
  const effects = query("CollectEffects");
  assert.deepEqual([...effects.notices], ["Last"]);
  assert.equal(effects.opened.length, 15);
  assert.equal(effects.dialog_opened, true);
  query("DisarmEffects");
});

test("interactive classes are not messages unless an explicit live region announces text", () => {
  const { add, body, win, query } = fixture();
  query("ArmEffects");
  const addedNodes = [
    add(body, "button", { class: "btn-danger" }, "Delete"),
    add(body, "button", { class: "btn-success" }, "Save"),
    add(body, "div", { role: "button", id: "toast-action" }, "Open"),
    ...["a", "input", "select", "textarea", "label", "form"].map(tag => add(body, tag, { class: "error" }, "Ignore")),
  ];
  win.observer.callback([{ target: body, addedNodes }]);
  assert.equal(query("CollectObserveSignals").messages.length, 0);
  const empty = query("CollectEffects");
  assert.equal(empty.errors.length + empty.notices.length, 0);
  win.observer.callback([{ target: body, addedNodes: [
    add(body, "button", { role: "status", class: "btn-danger" }, "Working"),
    add(body, "label", { role: "alert" }, "Missing"),
    add(body, "a", { "aria-live": "polite" }, "Updated"),
  ] }]);
  const live = query("CollectEffects");
  assert.deepEqual([...live.errors], ["Missing"]);
  assert.deepEqual([...live.notices], ["Working", "Updated"]);
  query("DisarmEffects");
});

test("late vendor, challenge, frame, live and modal portals survive the general walk limit", () => {
  const { body, add, query, resolve } = fixture();
  const app = add(body, "div", { id: "app" });
  add(app, "button", {}, "Accept");
  const generic = add(app, "aside", { class: "banner" }, "Accept cookies");
  add(generic, "button", {}, "Accept");
  add(app, "div", { id: "onetrust-banner-sdk", hidden: true });
  for (let i = 0; i < 1100; i++) add(app, "span");
  const portal = add(body, "section", { class: "didomi-popup-container" });
  const choice = add(portal, "button", { id: "didomi-notice-agree-button" }, "Yes");
  add(body, "div", { class: "h-captcha" });
  add(body, "iframe", { src: "https://example.org/late" });
  add(body, "div", { "aria-live": "polite" }, "Updated late");
  add(body, "div", { role: "alert" }, "Failed late");
  const modal = add(body, "div", { role: "dialog" });
  modal.box = { x: 0, y: 0, width: 900, height: 400 };
  const close = add(modal, "button", {}, "Close");
  const result = query("CollectObserveSignals");
  assert.equal(result.consent.vendor, "didomi");
  assert.ok(resolve(result.consent.ref) === portal);
  assert.ok(resolve(result.consent.accept_ref) === choice);
  assert.equal(result.markers.hcaptcha, true);
  assert.deepEqual([...result.iframeSrcs], ["https://example.org/late"]);
  assert.ok(result.messages.includes("Updated late"));
  assert.ok(result.errors.includes("Failed late"));
  assert.ok(resolve(result.modal.ref) === modal);
  assert.ok(resolve(result.modal.dismiss_ref) === close);
  const label = classifyPage(result).kinds.find(kind => kind.kind === "modal_blocking");
  assert.deepEqual(label.refs, [result.modal.ref, result.modal.dismiss_ref]);
});

test("skipped consent scripts do not exhaust the vendor probe before a late Cookiebot dialog", () => {
  const { body, add, query, resolve } = fixture();
  for (let i = 0; i < 64; i++) add(body, "script", { "data-cookieconsent": "marketing" });
  for (let i = 0; i < 1024; i++) add(body, "span");
  const dialog = add(body, "div", { id: "CybotCookiebotDialog" });
  const accept = add(dialog, "button", { id: "CybotCookiebotDialogBodyButtonAccept" }, "OK");
  const { consent } = query("CollectObserveSignals");
  assert.equal(consent.vendor, "cookiebot");
  assert.ok(resolve(consent.ref) === dialog);
  assert.ok(resolve(consent.accept_ref) === accept);
});

test("consent ignores outer app wrappers, invisible banners and non-rendered subtrees", () => {
  const { body, add, query, resolve } = fixture();
  const app = add(body, "div", { id: "app" });
  add(app, "button", {}, "Accept");
  add(app, "p", {}, "Read our cookies policy");
  add(app, "aside", { id: "onetrust-banner-sdk", hidden: true });
  for (const tag of ["script", "style", "noscript", "template", "svg"]) {
    const ignored = add(app, tag);
    add(ignored, "h1", {}, "Ignored");
    add(ignored, "button", {}, "Ignored");
    add(ignored, "div", { id: "onetrust-banner-sdk" });
    add(ignored, "div", { role: "alert" }, "Ignored");
    add(ignored, "div", { class: "h-captcha" });
  }
  const signals = query("CollectObserveSignals");
  assert.equal(signals.consent, undefined);
  assert.equal(signals.actions.length, 1);
  assert.equal(signals.messages.length + signals.headings.length, 0);
  assert.equal(signals.markers.hcaptcha, undefined);
  assert.doesNotMatch(signals.textSample, /Ignored/u);
  const leaf = add(app, "div", {}, "We use cookies");
  const accept = add(leaf, "button", {}, "Accept");
  const { consent } = query("CollectObserveSignals");
  assert.equal(consent.vendor, "generic");
  assert.equal(resolve(consent.ref), leaf);
  assert.equal(resolve(consent.accept_ref), accept);
});

test("inert controls retain visible labels, upload inputs and uppercase submit ownership", async () => {
  const { add, body, query, resolve } = fixture();
  const form = add(body, "form");
  const submit = add(form, "button", { inert: true, type: "SUBMIT" }, "Save");
  const area = add(form, "div", { inert: true });
  const file = add(area, "input", { type: "file" });
  const snap = await query("CaptureSnapshot", { interactive_only: true });
  const controls = flatten(snap.tree).filter(n => n.control);
  assert.equal(controls.length, 2);
  assert.ok(controls.every(n => n.disabled));
  assert.equal(controls[0].name, "Save");
  assert.equal(controls[0].text, "Save");
  assert.equal(resolve(controls[1].ref), file);
  assert.equal(snap.hidden_controls.length, 0);
  const result = query("CollectObserveSignals");
  assert.equal(resolve(result.forms[0].submit_ref), submit);
  assert.equal(result.forms[0].submit_disabled, true);
  assert.equal(result.actions[0].name, "Save");
  assert.ok(result.actions[0].flags.includes("disabled"));
  const [group] = query("ExtractPage", { mode: "forms" }).forms;
  assert.equal(resolve(group.submit_ref), submit);
  assert.equal(group.fields.length, 2);
  assert.equal(group.fields[1].via, undefined);
});

test("uppercase input button types preserve submit refs and field counts", () => {
  const { add, body, query, resolve } = fixture();
  for (const type of ["SUBMIT", "IMAGE"]) {
    const form = add(body, "form");
    add(form, "input", { type: "BUTTON" });
    add(form, "input", { type: "RESET" });
    add(form, "input", { type, disabled: true });
    add(form, "input", { value: "actual field" });
  }
  const summaries = query("CollectObserveSignals").forms;
  const groups = query("ExtractPage", { mode: "forms" }).forms;
  assert.equal(summaries.length, 2);
  summaries.forEach((summary, i) => {
    assert.equal(summary.fields_count, 1);
    assert.equal(summary.filled_count, 1);
    assert.equal(summary.submit_disabled, true);
    assert.equal(resolve(summary.submit_ref), body.children[i].children[2]);
    assert.equal(groups[i].submit_ref, summary.submit_ref);
  });
});

test("negative and nonnumeric z-index layers are ignored and shadow controls do not occlude themselves", async () => {
  const { add, body, query, resolve, doc } = fixture();
  for (const zIndex of ["-1", "auto", "", "oops"]) {
    const bg = add(body, "div");
    bg.box = { x: 0, y: 0, width: 900, height: 600 };
    bg.style = { position: "fixed", zIndex };
  }
  const overlay = add(body, "div");
  overlay.style = { position: "sticky", zIndex: "0" };
  overlay.box = { x: 0, y: 0, width: 900, height: 400 };
  const cover = add(overlay, "span");
  const host = add(overlay, "div");
  const button = add(null, "button", {}, "Close");
  host.shadowRoot = button.root = { mode: "open", children: [button], host };
  add(body, "div").shadowRoot = { mode: "open" };
  doc.elementFromPoint = () => cover;
  const signals = query("CollectObserveSignals");
  assert.equal(signals.blockers.length, 1);
  assert.equal(resolve(signals.blockers[0].ref), overlay);
  assert.equal(signals.actions[0].cov, undefined);
  const snap = await query("CaptureSnapshot");
  assert.equal(snap.blockers.length, 0);
  assert.equal(flatten(snap.tree).find(n => n.name === "Close" && n.control).cov, undefined);
});

test("small snapshots bound discovery separately from serialized and retained nodes", async () => {
  const { add, body, query } = fixture();
  let inspected = 0;
  for (let i = 0; i < 300; i++) {
    const div = add(body, "div", { hidden: true });
    const has = div.hasAttribute;
    div.hasAttribute = function(key) {
      if (key === "aria-controls") inspected++;
      return has.call(this, key);
    };
  }
  const snap = await query("CaptureSnapshot", { maxNodes: 3 });
  assert.equal(snap.nodes_visited, 3);
  assert.ok(inspected > 0 && inspected < 32);
  inspected = 0;
  await query("CaptureSnapshot", { maxNodes: 0 });
  assert.equal(inspected, 0);
});

test("guarded selectors, missing elements and cross-root ARIA references keep passive reads usable", async () => {
  const { add, query, body, doc } = fixture();
  for (const name of ["ariaCheckedState", "ariaPressedState", "isEffectivelyDisabled", "isControlCandidate",
    "isFieldInvalid", "passiveValidationMessage", "describedByText", "errorMessageText", "imagePreviewMeta",
    "classifyControlWidget", "accessibleName", "isElementVisible"]) {
    assert.doesNotThrow(() => semantics[name](null), name);
  }
  add(body, "p", { id: "hint" }, "Help");
  add(body, "p", { id: "err" }, "Bad");
  const input = add(body, "input", { "aria-labelledby": "hint", "aria-describedby": "hint", "aria-errormessage": "err" });
  input.root = { getElementById: () => null };
  assert.equal(semantics.accessibleName(input), "Help");
  assert.equal(semantics.describedByText(input), "Help");
  assert.equal(semantics.errorMessageText(input), "Bad");
  input.attrs["aria-describedby"] = "  \t ";
  input.attrs["aria-errormessage"] = " ";
  assert.equal(semantics.describedByText(input), "");
  assert.equal(semantics.errorMessageText(input), "");
  input.matches = () => { throw new Error("unsupported selector"); };
  input.closest = input.matches;
  input.validity = { valid: false };
  assert.equal(semantics.isFieldInvalid(input), true);
  assert.equal(semantics.isEffectivelyDisabled(input), false);
  const banner = add(body, "section", { id: "onetrust-banner-sdk" });
  add(banner, "button", {}, "Accept").matches = input.matches;
  doc.querySelectorAll = () => { throw new Error("selector unavailable"); };
  const signals = query("CollectObserveSignals");
  assert.equal(signals.consent.vendor, "onetrust");
  assert.ok(signals.consent.accept_ref);
  assert.equal(signals.actions.length, 2);
  assert.equal((await query("CaptureSnapshot")).ready_state, "complete");
});
