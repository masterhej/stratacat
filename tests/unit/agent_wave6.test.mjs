import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";

import {
  DIRECT_VALUE_INPUT_TYPES,
  classifySensitiveField,
  cleanExtractedMarkdown,
  computeKeyedDiff,
  flattenRefLines,
  formatCompactLine,
  formatRedactedMarker,
  processSnapshotTree,
  renderCompactTree,
  sliceExtractText,
  validateDirectInputValue,
} from "../../overlay/browser/components/brandbrowser/core/BrandAgentSnapshot.mjs";
import {
  formatFrameRef,
  parseFrameRef,
  validateRpcParams,
} from "../../overlay/browser/components/brandbrowser/core/BrandAgentProtocol.mjs";
import * as BrandAgentProtocol from "../../overlay/browser/components/brandbrowser/core/BrandAgentProtocol.mjs";
import * as BrandAgentAllowlist from "../../overlay/browser/components/brandbrowser/core/BrandAgentAllowlist.mjs";
import * as BrandAgentChallenges from "../../overlay/browser/components/brandbrowser/core/BrandAgentChallenges.mjs";
import * as BrandAgentObservers from "../../overlay/browser/components/brandbrowser/core/BrandAgentObservers.mjs";
import * as BrandAgentSnapshot from "../../overlay/browser/components/brandbrowser/core/BrandAgentSnapshot.mjs";
import * as BrandAgentLifecycle from "../../overlay/browser/components/brandbrowser/core/BrandAgentLifecycle.mjs";
import * as BrandAgentAuthLogic from "../../overlay/browser/components/brandbrowser/core/BrandAgentAuthLogic.mjs";
import * as BrandAgentAdminLogic from "../../overlay/browser/components/brandbrowser/core/BrandAgentAdminLogic.mjs";

import { loadGeckoModule as loadGeckoModuleRecursive } from "./_helpers/load_gecko_module.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

function loadGeckoModule(relPath, moduleMap = {}, globals = {}) {
  const defaultGlobals = {
    btoa: str => Buffer.from(str, "binary").toString("base64"),
    setTimeout: (fn, ms) => {
      const t = setTimeout(fn, ms);
      t.unref?.();
      return t;
    },
    clearTimeout,
    Ci: {
      nsIContentPolicy: {
        TYPE_DOCUMENT: 6,
        TYPE_SUBDOCUMENT: 7,
        TYPE_IMAGE: 3,
        TYPE_IMAGESET: 4,
        TYPE_FONT: 14,
        TYPE_MEDIA: 15,
        ACCEPT: 1,
        REJECT_REQUEST: -1,
      },
      nsIPrintSettings: {
        kOutputDestinationFile: 2,
        kOutputFormatPDF: 2,
      },
      nsIPrintSettingsService: {},
      nsIMIMEService: {},
      nsICryptoHash: { SHA256: 4 },
      nsITextInputProcessor: {},
      nsIXULRuntime: { PROCESS_TYPE_DEFAULT: 0 },
    },
    Cc: {},
    ChromeUtils: {
      defineESModuleGetters() {},
      generateQI: () => () => ({}),
    },
    Services: {
      appinfo: { OS: "Linux", processType: 0, accessibilityEnabled: false },
      cpmm: { sharedData: new Map() },
      obs: { addObserver() {}, removeObserver() {}, notifyObservers() {} },
      wm: { getMostRecentBrowserWindow: () => null },
      uuid: { generateUUID: () => ({ toString: () => `{${crypto.randomUUID()}}` }) },
    },
    JSWindowActorChild: class {},
    JSWindowActorParent: class {},
    ...globals,
  };
  return loadGeckoModuleRecursive(path.join(REPO_ROOT, relPath), moduleMap, defaultGlobals);
}

// Lightweight DOM simulator for Child/Parent actor tests.
function createFakeDom({ title = "Fixture", url = "https://acme.example/form", width = 1280, height = 800 } = {}) {
  class FakeEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.bubbles = Boolean(init.bubbles);
      this.cancelable = Boolean(init.cancelable);
      this.composed = Boolean(init.composed);
      Object.assign(this, init);
    }
  }
  class FakeKeyboardEvent extends FakeEvent {
    constructor(_t, init = {}) {
      super("keyboard", init);
    }
  }
  class FakeDragEvent extends FakeEvent {
    constructor(type, init = {}) {
      super(type, init);
      this.dataTransfer = init.dataTransfer ?? null;
    }
  }
  class FakeFile {
    constructor(parts, name, opts = {}) {
      this.name = String(name);
      this.type = String(opts.type ?? "");
      let size = 0;
      for (const p of parts) {
        size += p?.byteLength ?? p?.length ?? 0;
      }
      this.size = size;
    }
  }
  class FakeDataTransfer {
    constructor() {
      this.files = [];
      this.items = {
        add: file => this.files.push(file),
      };
    }
  }

  class FakeElement {
    constructor(tag, attrs = {}, { text = "", box = { x: 10, y: 10, width: 120, height: 28 }, style = {} } = {}) {
      this.nodeType = 1;
      this.localName = tag.toLowerCase();
      this.nodeName = tag.toUpperCase();
      this._attrs = new Map(Object.entries(attrs).map(([k, v]) => [k.toLowerCase(), String(v)]));
      this.children = [];
      this.parentElement = null;
      this.parentNode = null;
      this.isConnected = false;
      this._text = text;
      this._box = box;
      this._style = { display: "block", visibility: "visible", ...style };
      this._listeners = new Map();
      this._value = attrs.value ?? "";
      this.checked = Boolean(attrs.checked);
      this.disabled = Boolean(attrs.disabled);
      this.readOnly = Boolean(attrs.readonly);
      this.required = Boolean(attrs.required);
      this.multiple = Boolean(attrs.multiple);
      this.files = [];
      this.labels = [];
      this.options = [];
      this.selectedOptions = [];
      this.rows = [];
      this.ownerDocument = null;
      this.isContentEditable = Boolean(attrs.contenteditable);
      this.className = attrs.class ?? "";
    }
    get id() { return this._attrs.get("id") ?? ""; }
    get name() { return this._attrs.get("name") ?? ""; }
    get type() { return this.localName === "input" ? (this._attrs.get("type") ?? "text") : this.localName; }
    get href() { return this._attrs.get("href") ?? ""; }
    get value() { return this._value; }
    set value(v) { this._value = String(v ?? ""); }
    get innerText() {
      if (this._text) return this._text;
      return this.children.map(c => c.innerText).filter(Boolean).join(" ");
    }
    get textContent() { return this.innerText; }
    set textContent(v) { this._text = String(v ?? ""); }
    get childElementCount() { return this.children.length; }
    get firstChild() {
      if (this.children.length) return this.children[0];
      if (this._text) return { nodeType: 3, data: this._text, parentNode: this, nextSibling: null };
      return null;
    }
    get nextSibling() {
      if (!this.parentElement) return null;
      const idx = this.parentElement.children.indexOf(this);
      return idx >= 0 ? this.parentElement.children[idx + 1] ?? null : null;
    }
    getAttribute(k) {
      const key = k.toLowerCase();
      return this._attrs.has(key) ? this._attrs.get(key) : null;
    }
    setAttribute(k, v) { this._attrs.set(k.toLowerCase(), String(v)); }
    hasAttribute(k) { return this._attrs.has(k.toLowerCase()); }
    getBoundingClientRect() {
      const b = this._box;
      return { x: b.x, y: b.y, width: b.width, height: b.height, left: b.x, top: b.y, right: b.x + b.width, bottom: b.y + b.height };
    }
    getRootNode() { return this.ownerDocument; }
    focus() { if (this.ownerDocument) this.ownerDocument.activeElement = this; }
    scrollIntoView() {}
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    dispatchEvent(ev) {
      for (const fn of this._listeners.get(ev.type) ?? []) {
        fn(ev);
      }
      return true;
    }
    appendChild(child) {
      child.parentElement = this;
      child.parentNode = this;
      const attach = node => {
        node.ownerDocument = this.ownerDocument;
        node.isConnected = this.isConnected;
        for (const c of node.children) attach(c);
      };
      attach(child);
      this.children.push(child);
      return child;
    }
    remove() {
      if (this.parentElement) {
        const idx = this.parentElement.children.indexOf(this);
        if (idx >= 0) this.parentElement.children.splice(idx, 1);
      }
      const detach = node => {
        node.isConnected = false;
        for (const c of node.children) detach(c);
      };
      detach(this);
    }
    matches(sel) {
      for (const part of sel.split(",").map(s => s.trim())) {
        if (!part) continue;
        if (part === "[hidden]") { if (this.hasAttribute("hidden")) return true; continue; }
        if (part === "[aria-hidden='true']") { if (this.getAttribute("aria-hidden") === "true") return true; continue; }
        if (part === "[inert]") { if (this.hasAttribute("inert")) return true; continue; }
        if (part.startsWith("#")) { if (this.id === part.slice(1)) return true; continue; }
        if (part.startsWith(".")) { if (this.className.split(/\s+/).includes(part.slice(1))) return true; continue; }
        const m = /^([a-z0-9]+)?((?:\[[a-z0-9_-]+(?:\^?=["']?[^"'\]]+["']?)?\])+)?$/iu.exec(part);
        if (m) {
          const [, tag, attrBlock] = m;
          const tagOk = !tag || this.localName === tag.toLowerCase();
          let attrsOk = true;
          if (attrBlock) {
            for (const am of attrBlock.matchAll(/\[([a-z0-9_-]+)(?:(\^?=)["']?([^"'\]]+)["']?)?\]/giu)) {
              const [, attr, op, val] = am;
              const actual = this.getAttribute(attr);
              if (val !== undefined) {
                if (!(op === "^=" ? Boolean(actual && actual.startsWith(val)) : actual === val)) {
                  attrsOk = false;
                  break;
                }
              } else if (!this.hasAttribute(attr)) {
                attrsOk = false;
                break;
              }
            }
          }
          if (tagOk && attrsOk) return true;
        }
      }
      return false;
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = node => {
        for (const c of node.children) {
          if (c.matches(sel)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; }
  }

  class FakeHTMLInputElement extends FakeElement {}
  Object.defineProperty(FakeHTMLInputElement.prototype, "value", {
    get() { return this._value; },
    set(v) { this._value = String(v ?? ""); this._nativeSetterUsed = true; },
    configurable: true,
  });

  const doc = {
    title,
    readyState: "complete",
    cookie: "sid=abc",
    location: { href: url },
    activeElement: null,
    createTreeWalker(root) {
      const list = [];
      const walk = n => {
        for (const c of n.children ?? []) {
          list.push(c);
          walk(c);
        }
      };
      walk(root);
      let idx = -1;
      return {
        nextNode() {
          idx++;
          return list[idx] ?? null;
        },
      };
    },
    querySelectorAll(sel) { return this.documentElement.querySelectorAll(sel); },
    querySelector(sel) { return this.documentElement.querySelector(sel); },
  };
  const win = {
    document: doc,
    innerWidth: width,
    innerHeight: height,
    scrollX: 0,
    scrollY: 0,
    devicePixelRatio: 1,
    NodeFilter: { SHOW_ELEMENT: 1 },
    Event: FakeEvent,
    KeyboardEvent: FakeKeyboardEvent,
    DragEvent: FakeDragEvent,
    File: FakeFile,
    DataTransfer: FakeDataTransfer,
    HTMLInputElement: FakeHTMLInputElement,
    HTMLTextAreaElement: FakeElement,
    getComputedStyle: el => el._style ?? { display: "block", visibility: "visible" },
    requestAnimationFrame: cb => { cb(); return 1; },
    cancelAnimationFrame() {},
  };
  doc.defaultView = win;
  const html = new FakeElement("html", {}, { box: { x: 0, y: 0, width, height } });
  html.ownerDocument = doc;
  html.isConnected = true;
  const body = new FakeElement("body", {}, { box: { x: 0, y: 0, width, height } });
  body.scrollWidth = width;
  body.scrollHeight = 2400;
  html.appendChild(body);
  doc.documentElement = html;
  doc.scrollingElement = body;
  doc.body = body;

  const makeEl = (tag, attrs = {}, opts = {}) => {
    const el = tag.toLowerCase() === "input"
      ? new FakeHTMLInputElement("input", attrs, opts)
      : new FakeElement(tag, attrs, opts);
    el.ownerDocument = doc;
    return el;
  };
  return { win, doc, body, html, makeEl, FakeFile, FakeEvent };
}

function loadChildAndParent() {
  const sharedImports = {
    "resource:///modules/brandbrowser/core/BrandAgentProtocol.mjs": BrandAgentProtocol,
    "resource:///modules/brandbrowser/core/BrandAgentAllowlist.mjs": BrandAgentAllowlist,
    "resource:///modules/brandbrowser/core/BrandAgentChallenges.mjs": BrandAgentChallenges,
    "resource:///modules/brandbrowser/core/BrandAgentObservers.mjs": BrandAgentObservers,
    "resource:///modules/brandbrowser/core/BrandAgentSnapshot.mjs": BrandAgentSnapshot,
    "resource:///modules/brandbrowser/core/BrandAgentAdminLogic.mjs": BrandAgentAdminLogic,
    "resource://gre/modules/Timer.sys.mjs": {
      setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; },
      clearTimeout,
    },
  };
  const { BrandAgentChild } = loadGeckoModule(
    "overlay/browser/components/brandbrowser/actors/BrandAgentChild.sys.mjs",
    sharedImports,
  );
  const { BrandAgentParent } = loadGeckoModule(
    "overlay/browser/components/brandbrowser/actors/BrandAgentParent.sys.mjs",
    {
      ...sharedImports,
      "resource:///modules/brandbrowser/BrandAgentFileBroker.sys.mjs": {
        BrandAgentFileBroker: { notePickerOpening() {} },
      },
      "resource:///modules/brandbrowser/BrandAgentManager.sys.mjs": {
        BrandAgentManager: { isWindowAuthorized: () => true },
      },
    },
  );
  return { BrandAgentChild, BrandAgentParent };
}

test("Wave 6 (#20): direct input validation & native setter fill for date/time/datetime-local/month/week/color/range", async () => {
  assert.equal(DIRECT_VALUE_INPUT_TYPES.size, 7);
  assert.deepEqual(validateDirectInputValue("date", "2026-12-11"), { ok: true, normalized: "2026-12-11" });
  assert.equal(validateDirectInputValue("date", "2026-02-30").outcome, "invalid_format");
  assert.equal(validateDirectInputValue("date", "12/11/2026").outcome, "invalid_format");
  assert.deepEqual(validateDirectInputValue("time", "09:30"), { ok: true, normalized: "09:30" });
  assert.equal(validateDirectInputValue("time", "25:00").outcome, "invalid_format");
  assert.deepEqual(validateDirectInputValue("datetime-local", "2026-12-11 09:30"), { ok: true, normalized: "2026-12-11T09:30" });
  assert.deepEqual(validateDirectInputValue("month", "2026-12"), { ok: true, normalized: "2026-12" });
  assert.equal(validateDirectInputValue("month", "2026-13").outcome, "invalid_format");
  assert.deepEqual(validateDirectInputValue("week", "2026-W50"), { ok: true, normalized: "2026-W50" });
  assert.deepEqual(validateDirectInputValue("color", "#FF00AA"), { ok: true, normalized: "#ff00aa" });
  assert.equal(validateDirectInputValue("color", "red").outcome, "invalid_format");
  assert.deepEqual(validateDirectInputValue("range", "75", { min: "0", max: "100" }), { ok: true, normalized: "75" });
  assert.equal(validateDirectInputValue("range", "150", { min: "0", max: "100" }).outcome, "invalid_format");

  const { BrandAgentChild } = loadChildAndParent();
  const dom = createFakeDom();
  const cases = [
    ["date", "2026-12-11", "not-a-date", {}],
    ["time", "14:45", "99:99", {}],
    ["datetime-local", "2026-12-11T14:45", "2026-02-30T10:00", {}],
    ["month", "2026-12", "2026-00", {}],
    ["week", "2026-W49", "2026-W99", {}],
    ["color", "#1a2b3c", "#zzz", {}],
    ["range", "42", "500", { min: "0", max: "100" }],
  ];
  const inputs = cases.map(([type, , , extra]) => {
    const el = dom.makeEl("input", { type, "aria-label": `Field ${type}`, ...extra });
    dom.body.appendChild(el);
    return el;
  });

  const child = new BrandAgentChild();
  child.contentWindow = dom.win;
  child.browsingContext = { id: 10 };
  child.manager = { innerWindowId: 100 };

  const snap = await child.captureSnapshot({ frameIndex: 0, snapshotGen: 1, leaseEpoch: 1 });
  assert.ok(snap.refs_count >= cases.length);

  for (let i = 0; i < cases.length; i++) {
    const [type, good, bad] = cases[i];
    const el = inputs[i];
    const ref = formatFrameRef(0, child._elementIds.get(el));
    const events = [];
    el.addEventListener("input", () => events.push("input"));
    el.addEventListener("change", () => events.push("change"));

    const badRes = await child.fill({ ref, text: bad, expectedSnapshotGen: 1, leaseEpoch: 1 });
    assert.equal(badRes.outcome, "invalid_format", `${type} bad format`);
    assert.ok(badRes.expected, `${type} includes expected format`);

    const goodRes = await child.fill({ ref, text: good, expectedSnapshotGen: 1, leaseEpoch: 1 });
    assert.equal(goodRes.outcome, "done", `${type} good fill`);
    assert.equal(el.value, good.toLowerCase().startsWith("#") ? good.toLowerCase() : good);
    assert.ok(el._nativeSetterUsed, `${type} used native HTMLInputElement setter`);
    assert.deepEqual(events, ["input", "change"], `${type} dispatched input + change`);
  }
});

test("Wave 6 (#21, #22, #38, #41): stable WeakMap refs, post-compaction max_nodes, keyed diffs <200B, viewport/role/field filters, no empty groups, no duplicate keys", async () => {
  const { BrandAgentChild, BrandAgentParent } = loadChildAndParent();
  const dom = createFakeDom({ width: 1280, height: 800 });

  // Build 40 form controls nested inside wrapper divs (20 in viewport, 20 below fold).
  const controls = [];
  for (let i = 1; i <= 40; i++) {
    const wrap1 = dom.makeEl("div");
    const wrap2 = dom.makeEl("div");
    const y = i <= 20 ? i * 32 : 1200 + i * 32;
    const input = dom.makeEl("input", {
      type: "text",
      id: `field-${i}`,
      "aria-label": i === 1 ? "Business name" : `Field ${i}`,
      value: `val-${i}`,
    }, { box: { x: 20, y, width: 200, height: 24 } });
    wrap2.appendChild(input);
    wrap1.appendChild(wrap2);
    dom.body.appendChild(wrap1);
    controls.push(input);
  }

  const child = new BrandAgentChild();
  child.contentWindow = dom.win;
  child.browsingContext = { id: 1, top: { agentJobOwnerId: 7 }, children: [] };
  child.manager = { innerWindowId: 701 };

  const parent = new BrandAgentParent();
  parent.browsingContext = child.browsingContext;
  parent.manager = child.manager;
  parent.sendQuery = async (name, data) => child.receiveMessage({ name, data });

  // 1. 50-node interactive snapshot must capture ALL 40 form controls with short @e refs and NO empty [group] lines (#21, #41).
  const snap1 = await parent.captureSnapshot({
    jobOwnerId: 7,
    leaseEpoch: 1,
    interactive_only: true,
    max_nodes: 50,
    format: "compact",
  });
  assert.equal(snap1.refs_count, 40, "50-node interactive snapshot includes all 40 controls");
  assert.ok(!("snapshotGen" in snap1), "no duplicate camelCase snapshotGen key (#41)");
  assert.ok(!snap1.compact_tree.includes("[group]"), "no empty [group] lines (#41)");
  assert.ok(snap1.compact_tree.includes("@e"), "uses short @eN top-frame refs (#21)");
  for (const el of controls) {
    const idx = child._elementIds.get(el);
    assert.ok(idx > 0 && idx < 1000, `ref index ${idx} stays compact (< 4 digits)`);
  }

  // 2. Small 5-node snapshot must NOT invalidate earlier refs (#21)!
  const lastControlRef = formatFrameRef(0, child._elementIds.get(controls[39]));
  const tiny = await parent.captureSnapshot({
    jobOwnerId: 7,
    leaseEpoch: 1,
    interactive_only: true,
    max_nodes: 5,
    format: "json",
  });
  assert.equal(tiny.refs_count, 5);
  assert.equal(tiny.truncated, true);
  assert.equal(tiny.omitted, 35);

  // Earlier ref #40 (not emitted in tiny snapshot) MUST still resolve & extractPage must still show its ref!
  const inspected = await parent.inspectRef({ ref: lastControlRef }, { jobOwnerId: 7, leaseEpoch: 1, snapshotGen: tiny.snapshot_gen });
  assert.equal(inspected.outcome, "ready");
  assert.equal(inspected.name, "Field 40");
  // Legacy @f0e<n> alias also resolves seamlessly.
  const legacyRef = `@f0e${child._elementIds.get(controls[39])}`;
  assert.equal(child.resolveRef(legacyRef, { leaseEpoch: 1 }).outcome, "ready");

  const extractedForms = await parent.extractPage({ mode: "forms" }, { jobOwnerId: 7, leaseEpoch: 1, snapshotGen: tiny.snapshot_gen });
  const form40 = extractedForms.forms.find(f => f.label === "Field 40");
  assert.equal(form40?.ref, lastControlRef);

  // 3. Keyed snapshot diffs (#22): unchanged returns < 200 bytes with NO tree; single edit returns 1 update entry.
  const base = await parent.captureSnapshot({ jobOwnerId: 7, leaseEpoch: 1, interactive_only: true, max_nodes: 50, format: "compact" });
  const unchanged = await parent.captureSnapshot({
    jobOwnerId: 7,
    leaseEpoch: 1,
    interactive_only: true,
    max_nodes: 50,
    format: "compact",
    diff_from_gen: base.snapshot_gen,
  });
  assert.equal(unchanged.unchanged, true);
  assert.ok(!("tree" in unchanged) && !("compact_tree" in unchanged));
  assert.ok(JSON.stringify(unchanged).length < 200, `unchanged diff ${JSON.stringify(unchanged).length}B must be < 200B`);

  controls[0].value = "Stratacat Labs";
  const changed = await parent.captureSnapshot({
    jobOwnerId: 7,
    leaseEpoch: 1,
    interactive_only: true,
    max_nodes: 50,
    format: "compact",
    diff_from_gen: unchanged.snapshot_gen,
  });
  assert.equal(changed.unchanged, false);
  assert.ok(!("tree" in changed) && !("compact_tree" in changed));
  assert.equal(changed.changes.length, 1);
  assert.equal(changed.changes[0].op, "update");
  assert.ok(changed.changes[0].line.includes("Stratacat Labs"));

  // 4. Token-efficient output (#38): viewport_only + roles + fields stays < 4 KB, no boxes by default.
  const slim = await parent.captureSnapshot({
    jobOwnerId: 7,
    leaseEpoch: 1,
    viewport_only: true,
    roles: ["textbox", "button", "link", "combobox", "checkbox"],
    fields: ["ref", "role", "name", "value"],
    max_nodes: 50,
    format: "json",
  });
  const slimBytes = Buffer.byteLength(JSON.stringify(slim), "utf8");
  assert.ok(slimBytes < 4096, `40-control viewport snapshot was ${slimBytes}B (must be < 4096B)`);
  assert.equal(slim.refs_count, 20, "viewport_only excludes 20 below-the-fold controls");
  assert.ok(!JSON.stringify(slim.tree).includes('"box"'), "boxes omitted by default (#38)");

  const withBoxes = await parent.captureSnapshot({
    jobOwnerId: 7,
    leaseEpoch: 1,
    viewport_only: true,
    include_boxes: true,
    roles: ["textbox"],
    max_nodes: 5,
    format: "json",
  });
  const firstChild = withBoxes.tree.children[0];
  assert.ok(Array.isArray(firstChild.box) && firstChild.box.length === 4, "include_boxes uses compact [x,y,w,h]");

  // 5. page.find (#38): returns matching ref in < 200 bytes.
  const found = await parent.findElements({ name: "Business name", limit: 5 }, { jobOwnerId: 7, leaseEpoch: 1 });
  assert.equal(found.matches.length, 1);
  assert.equal(found.matches[0].name, "Business name");
  assert.ok(JSON.stringify(found).length < 200, `find result ${JSON.stringify(found).length}B must be < 200B`);

  // 6. Detaching element OR bumping leaseEpoch invalidates ref (#21).
  controls[39].remove();
  assert.equal(child.resolveRef(lastControlRef, { leaseEpoch: 1 }).outcome, "stale_ref");
  const firstRef = formatFrameRef(0, child._elementIds.get(controls[0]));
  assert.equal(child.resolveRef(firstRef, { leaseEpoch: 1 }).outcome, "ready");
  assert.equal(child.resolveRef(firstRef, { leaseEpoch: 2 }).outcome, "stale_ref");
});

test("Wave 6 (#24): sensitive-field redaction covers cc-*, OTP, CVV, tokens, passwords with explicit markers", async () => {
  assert.equal(classifySensitiveField({ tag: "input", type: "password" }), "password");
  assert.equal(classifySensitiveField({ tag: "input", type: "text", autocomplete: "cc-number" }), "cc_number");
  assert.equal(classifySensitiveField({ tag: "input", type: "text", autocomplete: "one-time-code" }), "otp");
  assert.equal(classifySensitiveField({ tag: "input", type: "text", name: "api_key" }), "sensitive");
  assert.equal(formatRedactedMarker("password", "hunter2"), "[password filled]");
  assert.equal(formatRedactedMarker("password", ""), "[password empty]");
  assert.equal(formatRedactedMarker("cc_number", "4111 1111 1111 1234"), "[cc-number •••• 1234]");

  const { BrandAgentChild, BrandAgentParent } = loadChildAndParent();
  const dom = createFakeDom();
  const secrets = [
    ["pw", { type: "password", "aria-label": "Password", value: "SuperSecretPass!" }],
    ["pw-empty", { type: "password", "aria-label": "Empty Password", value: "" }],
    ["cc", { type: "text", autocomplete: "cc-number", "aria-label": "Card", value: "4111111111111111" }],
    ["cvv", { type: "text", name: "card_cvv", "aria-label": "CVV", value: "987" }],
    ["otp", { type: "text", autocomplete: "one-time-code", "aria-label": "OTP", value: "654321" }],
    ["tok", { type: "text", id: "api_token", "aria-label": "API Token", value: "tok_live_99999" }],
  ];
  for (const [, attrs] of secrets) {
    dom.body.appendChild(dom.makeEl("input", attrs));
  }

  const child = new BrandAgentChild();
  child.contentWindow = dom.win;
  child.browsingContext = { id: 1, top: { agentJobOwnerId: 9 }, children: [] };
  child.manager = { innerWindowId: 901 };
  const parent = new BrandAgentParent();
  parent.browsingContext = child.browsingContext;
  parent.manager = child.manager;
  parent.sendQuery = async (name, data) => child.receiveMessage({ name, data });

  const compactSnap = await parent.captureSnapshot({ jobOwnerId: 9, leaseEpoch: 1, format: "compact" });
  const jsonSnap = await parent.captureSnapshot({ jobOwnerId: 9, leaseEpoch: 1, format: "json" });
  const extract = await parent.extractPage({ mode: "forms" }, { jobOwnerId: 9, leaseEpoch: 1 });
  const find = await parent.findElements({ role: "textbox", limit: 20 }, { jobOwnerId: 9, leaseEpoch: 1 });

  const combined = JSON.stringify({ compactSnap, jsonSnap, extract, find });
  for (const rawSecret of ["SuperSecretPass!", "4111111111111111", "987", "654321", "tok_live_99999"]) {
    assert.ok(!combined.includes(rawSecret), `leaked secret ${rawSecret}`);
  }
  assert.ok(compactSnap.compact_tree.includes("[password filled]"));
  assert.ok(compactSnap.compact_tree.includes("[password empty]"));
  assert.ok(compactSnap.compact_tree.includes("[cc-number •••• 1111]"));
  assert.ok(compactSnap.compact_tree.includes("[otp filled]"));
});

test("Wave 6 (#42): extract honors exact max_chars with truncated/total_chars/next_offset, cleans markdown whitespace, supports structured & mode_budgets", async () => {
  assert.equal(cleanExtractedMarkdown("Hello   world \n \n \n\nNext   line  "), "Hello world\n\nNext line");
  const s1 = sliceExtractText("abcdefghij", { maxChars: 4, offset: 0 });
  assert.deepEqual(s1, { text: "abcd", total_chars: 10, truncated: true, next_offset: 4 });
  const s2 = sliceExtractText("abcdefghij", { maxChars: 10, offset: 4 });
  assert.deepEqual(s2, { text: "efghij", total_chars: 10, truncated: false });

  const { BrandAgentChild } = loadChildAndParent();
  const dom = createFakeDom();
  const h1 = dom.makeEl("h1", {}, { text: "Welcome    to   Stratacat" });
  const p = dom.makeEl("p", {}, { text: "A".repeat(250) });
  const ld = dom.makeEl("script", { type: "application/ld+json" }, { text: JSON.stringify({ "@type": "Organization", name: "Cyber Fracture" }) });
  const og = dom.makeEl("meta", { property: "og:title", content: "Stratacat Browser" });
  dom.body.appendChild(h1);
  dom.body.appendChild(p);
  dom.body.appendChild(ld);
  dom.body.appendChild(og);

  const child = new BrandAgentChild();
  child.contentWindow = dom.win;
  child.browsingContext = { id: 1 };
  child.manager = { innerWindowId: 11 };

  const page1 = child.extractPage({ mode: "markdown", max_chars: 100 });
  assert.equal(page1.outcome, "done");
  assert.ok(page1.markdown.length <= 100, `got ${page1.markdown.length} > 100`);
  assert.equal(page1.truncated, true);
  assert.ok(page1.total_chars > 100);
  assert.equal(page1.next_offset, 100);
  assert.ok(!page1.markdown.includes("   "), "collapsed whitespace runs");

  const page2 = child.extractPage({ mode: "markdown", max_chars: 500, offset: page1.next_offset });
  assert.equal(page2.truncated, false);
  assert.equal(page1.markdown.length + page2.markdown.length, page1.total_chars);

  const structured = child.extractPage({ mode: "structured", max_chars: 2000 });
  assert.equal(structured.structured.json_ld[0].name, "Cyber Fracture");
  assert.equal(structured.structured.meta["og:title"], "Stratacat Browser");

  const budgeted = child.extractPage({ mode: "all", mode_budgets: { markdown: 40, text: 30 } });
  assert.ok(budgeted.markdown.length <= 40);
  assert.ok(budgeted.text.length <= 30);
  assert.equal(budgeted.truncated, true);
});

test("Wave 6 (#44): fill({ mode: 'type', delay_ms }) and press_sequentially emit N keydowns + keyups", async () => {
  const { BrandAgentChild } = loadChildAndParent();
  const dom = createFakeDom();
  const otp = dom.makeEl("input", { type: "text", "aria-label": "Code" });
  dom.body.appendChild(otp);

  const child = new BrandAgentChild();
  child.contentWindow = dom.win;
  child.browsingContext = { id: 1 };
  child.manager = { innerWindowId: 12 };

  const keydowns = [];
  const keyups = [];
  child._textInputProcessor = () => ({
    keydown(ev) {
      keydowns.push({ key: ev.key, shift: ev.shiftKey });
      if (ev.key.length === 1 && !ev.ctrlKey) {
        otp.value += ev.key;
      } else if (ev.key === "Backspace") {
        otp.value = "";
      }
    },
    keyup(ev) {
      keyups.push(ev.key);
    },
    commitCompositionWith() {
      throw new Error("should not use composition in mode='type'");
    },
  });

  await child.captureSnapshot({ frameIndex: 0, snapshotGen: 1, leaseEpoch: 1 });
  const ref = formatFrameRef(0, child._elementIds.get(otp));

  const res = await child.fill({ ref, text: "Ab12", clear: false, mode: "type", delay_ms: 1, leaseEpoch: 1 });
  assert.equal(res.outcome, "done");
  assert.equal(res.chars_typed, 4);
  assert.equal(otp.value, "Ab12");
  assert.equal(keydowns.length, 4);
  assert.equal(keyups.length, 4);
  assert.equal(keydowns[0].shift, true);
  assert.equal(keydowns[1].shift, false);

  // press_sequentially boolean alias works identically with clear: true
  keydowns.length = 0;
  keyups.length = 0;
  const res2 = await child.fill({ ref, text: "XY", clear: true, press_sequentially: true, leaseEpoch: 1 });
  assert.equal(res2.outcome, "done");
  assert.equal(otp.value, "XY");
  assert.ok(keydowns.some(k => k.key === "Backspace"));
});

test("Wave 6 (#45): file inputs report attached filenames in snapshot/extract, and drop:true dispatches DataTransfer drop", async () => {
  const { BrandAgentChild, BrandAgentParent } = loadChildAndParent();
  const dom = createFakeDom();
  const fileEl = dom.makeEl("input", { type: "file", "aria-label": "Logo" });
  const dropZone = dom.makeEl("div", { id: "dropzone", role: "button", "aria-label": "Drop Logo Here" });
  dom.body.appendChild(fileEl);
  dom.body.appendChild(dropZone);

  fileEl.mozSetFileArray = files => { fileEl.files = files; };

  const child = new BrandAgentChild();
  child.contentWindow = dom.win;
  child.browsingContext = { id: 1, top: { agentJobOwnerId: 3 }, children: [] };
  child.manager = { innerWindowId: 33 };
  const parent = new BrandAgentParent();
  parent.browsingContext = child.browsingContext;
  parent.manager = child.manager;
  parent.sendQuery = async (name, data) => child.receiveMessage({ name, data });

  await parent.captureSnapshot({ jobOwnerId: 3, leaseEpoch: 1 });
  const fileRef = formatFrameRef(0, child._elementIds.get(fileEl));
  const dropRef = formatFrameRef(0, child._elementIds.get(dropZone));

  const up = await parent.directUpload(
    { ref: fileRef, assets: [{ name: "logo.png", bytes: new Uint8Array([1, 2, 3, 4]), type: "image/png" }] },
    { jobOwnerId: 3, leaseEpoch: 1 },
  );
  assert.equal(up.outcome, "done");
  assert.equal(up.files[0].name, "logo.png");
  assert.equal(up.files[0].bytes, 4);
  assert.equal(up.files[0].mime, "image/png");

  const snapAfter = await parent.captureSnapshot({ jobOwnerId: 3, leaseEpoch: 1, format: "compact" });
  assert.ok(snapAfter.compact_tree.includes('files=["logo.png"]'), "compact snapshot reports attached filename");

  const forms = await parent.extractPage({ mode: "forms" }, { jobOwnerId: 3, leaseEpoch: 1 });
  assert.deepEqual(forms.forms[0].files, ["logo.png"]);

  const dropEvents = [];
  let droppedFile = null;
  for (const evType of ["dragenter", "dragover", "drop"]) {
    dropZone.addEventListener(evType, ev => {
      dropEvents.push(evType);
      if (evType === "drop") droppedFile = ev.dataTransfer?.files?.[0] ?? null;
    });
  }
  const dropped = await parent.directUpload(
    { ref: dropRef, drop: true, assets: [{ name: "banner.webp", bytes: new Uint8Array([9, 8, 7]), type: "image/webp" }] },
    { jobOwnerId: 3, leaseEpoch: 1 },
  );
  assert.equal(dropped.outcome, "done");
  assert.equal(dropped.dropped, true);
  assert.deepEqual(dropEvents, ["dragenter", "dragover", "drop"]);
  assert.equal(droppedFile?.name, "banner.webp");
  assert.equal(droppedFile?.size, 3);
});

test("Wave 6 (#38, #47): full-page JPEG screenshot with max_width & download_root confinement + page.save_pdf", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "stratacat-w6-"));
  try {
    const writtenFiles = new Map();
    const writtenPerms = new Map();
    const IOUtils = {
      async makeDirectory(p, opts = {}) { fs.mkdirSync(p, { recursive: true, mode: opts.permissions ?? 0o700 }); },
      async setPermissions(p, mode) { writtenPerms.set(p, mode); fs.chmodSync(p, mode); },
      async write(p, bytes, opts = {}) {
        if (opts && opts.mode !== undefined && typeof opts.mode !== "string") {
          throw new TypeError(`IOUtils.write mode must be a WriteMode string, got ${typeof opts.mode}`);
        }
        fs.writeFileSync(p, Buffer.from(bytes));
        writtenFiles.set(p, bytes);
      },
      async read(p, opts = {}) {
        const buf = fs.readFileSync(p);
        const start = Number(opts.offset) || 0;
        const end = opts.maxBytes != null ? start + Number(opts.maxBytes) : buf.length;
        const sliced = buf.subarray(start, end);
        return new Uint8Array(sliced.buffer, sliced.byteOffset, sliced.byteLength);
      },
      async move(src, dest) { fs.renameSync(src, dest); writtenFiles.set(dest, writtenFiles.get(src)); },
      async remove(p) { try { fs.unlinkSync(p); } catch {} },
      async stat(p) {
        const st = fs.statSync(p);
        return { type: st.isDirectory() ? "directory" : "regular", size: st.size, permissions: st.mode & 0o777 };
      },
    };
    const PathUtils = {
      join: (...parts) => path.join(...parts),
      parent: p => path.dirname(p),
      filename: p => path.basename(p),
      normalize: p => path.normalize(p),
    };
    let capturedPrintSettings = null;
    const printSettingsService = {
      createNewPrintSettings: () => ({}),
    };

    const { BrandAgentManager } = loadGeckoModule(
      "overlay/browser/components/brandbrowser/BrandAgentManager.sys.mjs",
      {
        "resource://gre/modules/Timer.sys.mjs": {
          setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; },
          clearTimeout,
        },
        "resource:///modules/brandbrowser/BrandCatalog.sys.mjs": {
          BrandCatalog: { getCachedBrand: () => ({ uuid: "brand-1", downloadDir: tmpDir }) },
        },
        "resource:///modules/brandbrowser/core/BrandSchema.mjs": { MIN_USER_CONTEXT_ID: 10 },
        "resource://gre/modules/FileUtils.sys.mjs": {
          FileUtils: {
            File: class {
              constructor(p) { this.path = p; }
              exists() { try { fs.lstatSync(this.path); return true; } catch { return false; } }
              isSymlink() { try { return fs.lstatSync(this.path).isSymbolicLink(); } catch { return false; } }
              normalize() { this.path = fs.existsSync(this.path) ? fs.realpathSync(this.path) : path.resolve(this.path); }
            },
          },
        },
        "resource:///modules/brandbrowser/BrandAgentFileBroker.sys.mjs": { BrandAgentFileBroker: {} },
        "resource:///modules/brandbrowser/BrandTunnelManager.sys.mjs": { BrandTunnelManager: {} },
        "resource:///modules/brandbrowser/BrandFileGuard.sys.mjs": {
          ensureBrandDownloadRoot: async () => tmpDir,
          ensureBrandRoots: async () => ({ uploadRoot: tmpDir, downloadRoot: tmpDir }),
          resolveBrandDownloadRoot: () => tmpDir,
          resolveBrandUploadRoot: () => tmpDir,
        },
        "resource:///modules/brandbrowser/core/BrandAgentLifecycle.mjs": BrandAgentLifecycle,
        "resource:///modules/brandbrowser/core/BrandAgentAuthLogic.mjs": BrandAgentAuthLogic,
        "resource:///modules/brandbrowser/core/BrandAgentObservers.mjs": BrandAgentObservers,
        "resource:///modules/brandbrowser/core/BrandAgentProtocol.mjs": BrandAgentProtocol,
        "resource:///modules/brandbrowser/core/BrandAgentAdminLogic.mjs": BrandAgentAdminLogic,
      },
      {
        IOUtils,
        PathUtils,
        Cc: {
          "@mozilla.org/gfx/printsettings-service;1": { getService: () => printSettingsService },
          "@mozilla.org/mime;1": { getService: () => ({ getTypeFromFile: () => "image/png" }) },
        },
      },
    );

    let drawnRect = null;
    let canvasSize = null;
    let encodedOptions = null;
    const mockCanvas = {
      width: 0,
      height: 0,
      getContext: () => ({ drawImage() {} }),
      async convertToBlob(opts) {
        canvasSize = { width: this.width, height: this.height };
        encodedOptions = opts;
        return {
          type: opts.type,
          async arrayBuffer() { return new Uint8Array([0xff, 0xd8, 0xff, 0xe0]).buffer; },
        };
      },
    };
    const mockWindow = {
      document: { createElementNS: () => mockCanvas },
      DOMRect: class { constructor(x, y, w, h) { this.x = x; this.y = y; this.width = w; this.height = h; } },
    };
    const mockGlobal = {
      browsingContext: { agentJobOwnerId: 5 },
      async drawSnapshot(rect) {
        drawnRect = rect;
        return { width: rect ? rect.width : 1280, height: rect ? rect.height : 800, close() {} };
      },
    };
    const mockBrowsingContext = {
      currentWindowGlobal: mockGlobal,
      async print(settings) {
        capturedPrintSettings = settings;
        fs.writeFileSync(settings.toFileName, Buffer.from("%PDF-1.4\n%stub\n"));
      },
    };
    const mockActor = {
      async scrollDimensions() {
        return { outcome: "ready", width: 1280, height: 3200 };
      },
    };

    const session = { id: "s_w6test", brandUuid: "brand-1", jobOwnerId: 5, leaseEpoch: 1, userContextId: 10, tabs: new Map() };
    const record = { id: "t1", state: "active", snapshotGen: 1, window: mockWindow, browser: { browsingContext: mockBrowsingContext } };
    session.tabs.set("t1", record);
    BrandAgentManager._tab = () => record;
    BrandAgentManager._actorForTab = () => mockActor;
    BrandAgentManager.isWindowAuthorized = () => true;

    // 1. Full-page JPEG screenshot scaled to max_width=640 and saved to download_root
    const shot = await BrandAgentManager.capturePageScreenshot(session, {
      tab_id: "t1",
      full_page: true,
      format: "jpeg",
      quality: 0.7,
      max_width: 640,
      save_to: "download_root",
      filename: "proof.jpg",
    });
    assert.equal(drawnRect.width, 1280);
    assert.equal(drawnRect.height, 3200);
    assert.deepEqual(canvasSize, { width: 640, height: 1600 });
    assert.equal(encodedOptions.type, "image/jpeg");
    assert.equal(encodedOptions.quality, 0.7);
    assert.equal(shot.mime_type, "image/jpeg");
    assert.equal(shot.width, 640);
    assert.equal(shot.height, 1600);
    assert.ok(!("data_base64" in shot), "save_to=download_root omits base64");
    assert.equal(shot.path, path.join(tmpDir, "s_w6test", "proof.jpg"));
    assert.equal(writtenPerms.get(shot.path), 0o600);
    assert.ok(fs.existsSync(shot.path));

    // 2. Path traversal attempts are rejected
    for (const evil of ["../escape.jpg", "/etc/passwd", "sub/../../escape.jpg", "a\\b.jpg"]) {
      await assert.rejects(
        BrandAgentManager.capturePageScreenshot(session, {
          tab_id: "t1",
          save_to: "download_root",
          filename: evil,
        }),
        err => err.agentCode === "path_outside_root",
        `rejected ${evil}`,
      );
    }

    // 3. page.save_pdf saves PDF under download_root/<session_id>/
    const pdf = await BrandAgentManager.savePagePdf(session, {
      tab_id: "t1",
      path_in_download_root: "receipts/order.pdf",
      print_backgrounds: true,
    });
    assert.equal(pdf.ok, true);
    assert.equal(pdf.path, path.join(tmpDir, "s_w6test", "receipts", "order.pdf"));
    assert.ok(pdf.bytes > 0);
    assert.equal(capturedPrintSettings.outputFormat, 2);
    assert.equal(capturedPrintSettings.printBGColors, true);
    assert.equal(writtenPerms.get(pdf.path), 0o600);
    assert.ok(fs.readFileSync(pdf.path, "utf8").startsWith("%PDF-1.4"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Wave 6 protocol validation accepts short @e refs and all Wave 6 params", () => {
  assert.deepEqual(parseFrameRef("@e12"), { frameIndex: 0, elementIndex: 12 });
  assert.deepEqual(parseFrameRef("@f2e7"), { frameIndex: 2, elementIndex: 7 });
  assert.equal(parseFrameRef("e12"), null);
  assert.equal(formatFrameRef(0, 12), "@e12");
  assert.equal(formatFrameRef(2, 7), "@f2e7");

  assert.equal(validateRpcParams("page.snapshot", {
    session_id: "s1", tab_id: "t1", viewport_only: true, include_boxes: false,
    roles: ["textbox", "button"], fields: ["ref", "role", "name"], max_bytes: 4000, max_nodes: 50,
  }).ok, true);
  assert.equal(validateRpcParams("page.find", { session_id: "s1", tab_id: "t1", name: "Submit", limit: 5 }).ok, true);
  assert.equal(validateRpcParams("page.find", { session_id: "s1", tab_id: "t1" }).ok, false);
  assert.equal(validateRpcParams("page.extract", { session_id: "s1", tab_id: "t1", mode: "structured", max_chars: 100, offset: 50 }).ok, true);
  assert.equal(validateRpcParams("page.screenshot", {
    session_id: "s1", tab_id: "t1", full_page: true, format: "jpeg", quality: 0.75, max_width: 800, save_to: "download_root", filename: "shot.jpg",
  }).ok, true);
  assert.equal(validateRpcParams("page.save_pdf", { session_id: "s1", tab_id: "t1", path_in_download_root: "out.pdf" }).ok, true);
  assert.equal(validateRpcParams("input.fill", { session_id: "s1", tab_id: "t1", ref: "@e1", text: "hi", mode: "type", delay_ms: 25 }).ok, true);
  assert.equal(validateRpcParams("file.upload", { session_id: "s1", tab_id: "t1", ref: "@e2", path: "a.png", drop: true }).ok, true);
});

test("Wave 6 review regressions: symlink confinement, sensitive textarea/contenteditable redaction, prototype pollution, ISO week 53, maxNodes=0, optionalNumber max, annotation pass isolation", async () => {
  // #10: ISO week 53 validation (2025 has 52 ISO weeks; 2026 starts on Thu so it has 53)
  assert.equal(validateDirectInputValue("week", "2025-W53").outcome, "invalid_format");
  assert.deepEqual(validateDirectInputValue("week", "2026-W53"), { ok: true, normalized: "2026-W53" });

  // #13: maxNodes === 0 returns empty children with omitted count
  const zero = processSnapshotTree({
    role: "document",
    children: [{ role: "button", name: "Go", interactive: true, ref: "@e1" }],
  }, { maxNodes: 0 });
  assert.equal(zero.emitted, 0);
  assert.equal(zero.omitted, 1);
  assert.equal(zero.truncated, true);
  assert.equal(zero.tree.children.length, 0);

  // #9 & #8: optionalNumber enforces max; page.find rejects whitespace-only filters
  assert.equal(validateRpcParams("page.screenshot", { session_id: "s1", tab_id: "t1", quality: 2.5 }).ok, false);
  assert.equal(validateRpcParams("input.fill", { session_id: "s1", tab_id: "t1", ref: "@e1", text: "a", delay_ms: 999 }).ok, false);
  assert.equal(validateRpcParams("page.find", { session_id: "s1", tab_id: "t1", text: "   " }).ok, false);
  assert.equal(validateRpcParams("input.fill", { session_id: "s1", tab_id: "t1", ref: "@e1", text: "a", mode: "replace" }).ok, false);

  // #2 & #3 & #5 & #6 & #10: sensitive textarea/contenteditable redaction, prototype pollution, snapshotGen=0 isolation, cache epoch invalidation, contenteditable setter
  const { BrandAgentChild, BrandAgentParent } = loadChildAndParent();
  const dom = createFakeDom();
  const ta = dom.makeEl("textarea", { name: "api_key" }, { text: "sk_live_secret_textarea" });
  ta.value = "sk_live_secret_textarea";
  const ce = dom.makeEl("div", { id: "secret_token", contenteditable: "true" }, { text: "ce_super_secret_val" });
  const cePlain = dom.makeEl("div", { id: "bio", contenteditable: "true", "aria-label": "Bio" }, { text: "initial" });
  const scope = dom.makeEl("div", { itemscope: "", itemtype: "https://schema.org/Thing" });
  const evilProp = dom.makeEl("span", { itemprop: "__proto__", content: "polluted" });
  scope.appendChild(evilProp);
  dom.body.appendChild(ta);
  dom.body.appendChild(ce);
  dom.body.appendChild(cePlain);
  dom.body.appendChild(scope);

  const child = new BrandAgentChild();
  child.contentWindow = dom.win;
  child.browsingContext = { id: 1, top: { agentJobOwnerId: 11 }, children: [] };
  child.manager = { innerWindowId: 1101 };
  const parent = new BrandAgentParent();
  parent.browsingContext = child.browsingContext;
  parent.manager = child.manager;
  parent.sendQuery = async (name, data) => child.receiveMessage({ name, data });

  // #5: collectAnnotations (snapshotGen=0) must NOT write to _stableRefs
  await parent.collectAnnotations({ jobOwnerId: 11, leaseEpoch: 1 });
  assert.equal(child._stableRefs.size, 0, "snapshotGen=0 annotation pass must not pollute _stableRefs");

  // #2: sensitive textarea & contenteditable values must NOT leak in JSON, compact, inspect, find, or markdown extract
  const snapJson = await parent.captureSnapshot({ jobOwnerId: 11, leaseEpoch: 1, format: "json" });
  const snapCompact = await parent.captureSnapshot({ jobOwnerId: 11, leaseEpoch: 1, format: "compact" });
  const taRef = formatFrameRef(0, child._elementIds.get(ta));
  const ceRef = formatFrameRef(0, child._elementIds.get(ce));
  const cePlainRef = formatFrameRef(0, child._elementIds.get(cePlain));
  const inspTa = await parent.inspectRef({ ref: taRef }, { jobOwnerId: 11, leaseEpoch: 1 });
  const inspCe = await parent.inspectRef({ ref: ceRef }, { jobOwnerId: 11, leaseEpoch: 1 });
  const findAll = await parent.findElements({ selector: "textarea, #secret_token", limit: 10 }, { jobOwnerId: 11, leaseEpoch: 1 });
  const findOracle = await parent.findElements({ text: "sk_live_secret" }, { jobOwnerId: 11, leaseEpoch: 1 });
  const md = child.extractPage({ mode: "markdown", max_chars: 5000 });
  const combined = JSON.stringify({ snapJson, snapCompact, inspTa, inspCe, findAll, md });
  assert.ok(!combined.includes("sk_live_secret_textarea"), "sensitive textarea leaked");
  assert.ok(!combined.includes("ce_super_secret_val"), "sensitive contenteditable leaked");
  assert.equal(findOracle.matches.length, 0, "find must not act as text oracle against sensitive controls");

  // #3: prototype pollution blocked in extractStructuredData
  const structured = child.extractPage({ mode: "structured", max_chars: 2000 });
  assert.equal(({}).polluted, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(structured.structured.microdata[0].props, "__proto__"), false);

  // #6: _snapshotCache cleared on leaseEpoch change
  const epochSnap = await parent.captureSnapshot({ jobOwnerId: 11, leaseEpoch: 2, diff_from_gen: snapCompact.snapshot_gen, format: "compact" });
  assert.equal(epochSnap.diff_cache_miss, true, "leaseEpoch bump must clear _snapshotCache");

  // #10: mode === "setter" works on contenteditable without throwing TypeError
  const cePlainRef2 = formatFrameRef(0, child._elementIds.get(cePlain));
  const ceFill = await child.fill({ ref: cePlainRef2, text: "updated bio", mode: "setter", leaseEpoch: 2 });
  assert.equal(ceFill.outcome, "done");
  assert.equal(cePlain.textContent, "updated bio");

  // #1 & #4: symlink escape on leaf and intermediate dir + savePagePdf authorization TOCTOU
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "stratacat-w6-sym-"));
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "stratacat-w6-out-"));
  try {
    const outsideFile = path.join(outsideDir, "victim.txt");
    fs.writeFileSync(outsideFile, "untouched");
    const sessDir = path.join(tmpRoot, "s_sym");
    fs.mkdirSync(sessDir, { recursive: true });
    fs.symlinkSync(outsideFile, path.join(sessDir, "evil.png"));
    fs.symlinkSync(outsideDir, path.join(sessDir, "linkdir"));

    const IOUtils = {
      async makeDirectory(p, opts = {}) { fs.mkdirSync(p, { recursive: true, mode: opts.permissions ?? 0o700 }); },
      async setPermissions(p, mode) { fs.chmodSync(p, mode); },
      async write(p, bytes) { fs.writeFileSync(p, Buffer.from(bytes)); },
      async read(p, opts = {}) {
        const buf = fs.readFileSync(p);
        const sliced = opts.maxBytes != null ? buf.subarray(0, opts.maxBytes) : buf;
        return new Uint8Array(sliced.buffer, sliced.byteOffset, sliced.byteLength);
      },
      async move(s, d) { fs.renameSync(s, d); },
      async remove(p) { try { fs.unlinkSync(p); } catch {} },
      async stat(p) { const st = fs.statSync(p); return { type: st.isDirectory() ? "directory" : "regular", size: st.size, permissions: st.mode & 0o777 }; },
    };
    const { BrandAgentManager } = loadGeckoModule(
      "overlay/browser/components/brandbrowser/BrandAgentManager.sys.mjs",
      {
        "resource://gre/modules/Timer.sys.mjs": { setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; }, clearTimeout },
        "resource:///modules/brandbrowser/BrandCatalog.sys.mjs": { BrandCatalog: { getCachedBrand: () => ({ uuid: "b1", downloadDir: tmpRoot }) } },
        "resource:///modules/brandbrowser/core/BrandSchema.mjs": { MIN_USER_CONTEXT_ID: 10 },
        "resource://gre/modules/FileUtils.sys.mjs": {
          FileUtils: {
            File: class {
              constructor(p) { this.path = p; }
              exists() { try { fs.lstatSync(this.path); return true; } catch { return false; } }
              isSymlink() { try { return fs.lstatSync(this.path).isSymbolicLink(); } catch { return false; } }
              normalize() { this.path = fs.existsSync(this.path) ? fs.realpathSync(this.path) : path.resolve(this.path); }
            },
          },
        },
        "resource:///modules/brandbrowser/BrandAgentFileBroker.sys.mjs": { BrandAgentFileBroker: {} },
        "resource:///modules/brandbrowser/BrandTunnelManager.sys.mjs": { BrandTunnelManager: {} },
        "resource:///modules/brandbrowser/BrandFileGuard.sys.mjs": {
          ensureBrandDownloadRoot: async () => tmpRoot,
          ensureBrandRoots: async () => ({ uploadRoot: tmpRoot, downloadRoot: tmpRoot }),
          resolveBrandDownloadRoot: () => tmpRoot,
          resolveBrandUploadRoot: () => tmpRoot,
        },
        "resource:///modules/brandbrowser/core/BrandAgentLifecycle.mjs": BrandAgentLifecycle,
        "resource:///modules/brandbrowser/core/BrandAgentAuthLogic.mjs": BrandAgentAuthLogic,
        "resource:///modules/brandbrowser/core/BrandAgentObservers.mjs": BrandAgentObservers,
        "resource:///modules/brandbrowser/core/BrandAgentProtocol.mjs": BrandAgentProtocol,
        "resource:///modules/brandbrowser/core/BrandAgentAdminLogic.mjs": BrandAgentAdminLogic,
      },
      {
        IOUtils,
        PathUtils: {
          join: (...p) => path.join(...p),
          parent: p => path.dirname(p),
          filename: p => path.basename(p),
          normalize: p => path.normalize(p),
        },
        Cc: {},
      },
    );
    const sess = { id: "s_sym", brandUuid: "b1", jobOwnerId: 1, leaseEpoch: 1 };
    await assert.rejects(
      BrandAgentManager._resolveConfinedArtifactPath(sess, "evil.png", "default.png"),
      err => err.agentCode === "path_outside_root",
      "leaf symlink rejected",
    );
    await assert.rejects(
      BrandAgentManager._resolveConfinedArtifactPath(sess, "linkdir/sub/escape.pdf", "default.pdf"),
      err => err.agentCode === "path_outside_root",
      "intermediate dir symlink rejected BEFORE creating subdir",
    );
    assert.equal(fs.existsSync(path.join(outsideDir, "sub")), false, "must not create directories inside symlink target");
    assert.equal(fs.readFileSync(outsideFile, "utf8"), "untouched");
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test("Phase R1b (#4, #47): savePagePdf %PDF/nonzero validation, handoff element-crop & >16384px truncated screenshot, upload_root in every upload error + tab leaseEpoch", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "stratacat-r1b-w6-"));
  const uploadRoot = path.join(tmpDir, "uploads");
  const downloadRoot = path.join(tmpDir, "downloads");
  fs.mkdirSync(uploadRoot, { recursive: true });
  fs.mkdirSync(downloadRoot, { recursive: true });
  try {
    const IOUtils = {
      async makeDirectory(p, opts = {}) { fs.mkdirSync(p, { recursive: true, mode: opts.permissions ?? 0o700 }); },
      async setPermissions(p, mode) { fs.chmodSync(p, mode); },
      async write(p, bytes, opts = {}) {
        if (opts && opts.mode !== undefined && typeof opts.mode !== "string") {
          throw new TypeError("IOUtils.write mode must be a WriteMode string");
        }
        fs.writeFileSync(p, Buffer.from(bytes));
      },
      async read(p, opts = {}) {
        const buf = fs.readFileSync(p);
        const start = Number(opts.offset) || 0;
        const end = opts.maxBytes != null ? start + Number(opts.maxBytes) : buf.length;
        const sliced = buf.subarray(start, end);
        return new Uint8Array(sliced.buffer, sliced.byteOffset, sliced.byteLength);
      },
      async move(src, dest) { fs.renameSync(src, dest); },
      async remove(p) { try { fs.unlinkSync(p); } catch {} },
      async stat(p) {
        const st = fs.statSync(p);
        return { type: st.isDirectory() ? "directory" : "regular", size: st.size, permissions: st.mode & 0o777 };
      },
    };
    const PathUtils = {
      join: (...parts) => path.join(...parts),
      parent: p => path.dirname(p),
      filename: p => path.basename(p),
      normalize: p => path.normalize(p),
    };

    let printPayload = Buffer.from("%PDF-1.7\n%ok\n");
    let skipPrintWrite = false;
    let armedGrant = null;
    const BrandAgentFileBroker = {
      async init() {},
      setLeaseValidator() {},
      cancelChooserGrants() {},
      async cleanupSession() {},
      async shutdown() {},
      makeActionId: () => "act-1",
      armChooserGrant(grant) { armedGrant = grant; return grant; },
      async stageFile(_session, filePath) {
        if (String(filePath).includes("outside")) {
          const err = new Error("File is outside brand upload root");
          err.agentCode = "path_outside_root";
          throw err;
        }
        return { asset_id: "a1", name: "photo.jpg", path: path.join(uploadRoot, "photo.jpg"), size: 12, sha256: "0".repeat(64) };
      },
      async removeAsset() {},
    };
    const brand = {
      uuid: "b-r1b",
      name: "R1b Brand",
      slug: "r1b-brand",
      userContextId: 15,
      agentAllowed: true,
      allowedOrigins: ["https://acme.example"],
      frameOrigins: [],
      allowKnownEmbeds: true,
      downloadDir: downloadRoot,
      uploadDir: uploadRoot,
      route: { type: "direct" },
    };

    const { BrandAgentManager } = loadGeckoModule(
      "overlay/browser/components/brandbrowser/BrandAgentManager.sys.mjs",
      {
        "resource://gre/modules/Timer.sys.mjs": { setTimeout: (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return t; }, clearTimeout },
        "resource:///modules/brandbrowser/BrandCatalog.sys.mjs": {
          BrandCatalog: {
            async init() {},
            getCachedBrand: u => (u === brand.uuid ? brand : null),
            getCachedBrands: () => [brand],
            isDeletionPendingCached: () => false,
            registerStatusProvider: () => () => {},
            subscribe: () => () => {},
            notifyListeners() {},
          },
        },
        "resource:///modules/brandbrowser/core/BrandSchema.mjs": { MIN_USER_CONTEXT_ID: 10 },
        "resource://gre/modules/FileUtils.sys.mjs": {
          FileUtils: {
            File: class {
              constructor(p) { this.path = p; }
              exists() { try { fs.lstatSync(this.path); return true; } catch { return false; } }
              isSymlink() { try { return fs.lstatSync(this.path).isSymbolicLink(); } catch { return false; } }
              normalize() { this.path = fs.existsSync(this.path) ? fs.realpathSync(this.path) : path.resolve(this.path); }
            },
          },
        },
        "resource:///modules/brandbrowser/BrandAgentFileBroker.sys.mjs": { BrandAgentFileBroker },
        "resource:///modules/brandbrowser/BrandTunnelManager.sys.mjs": { BrandTunnelManager: { getTunnelStatus: () => "connected" } },
        "resource:///modules/brandbrowser/BrandFileGuard.sys.mjs": {
          ensureBrandDownloadRoot: async () => downloadRoot,
          ensureBrandRoots: async () => ({ uploadRoot, downloadRoot }),
          resolveBrandDownloadRoot: () => downloadRoot,
          resolveBrandUploadRoot: () => uploadRoot,
        },
        "resource:///modules/brandbrowser/core/BrandAgentLifecycle.mjs": BrandAgentLifecycle,
        "resource:///modules/brandbrowser/core/BrandAgentAuthLogic.mjs": BrandAgentAuthLogic,
        "resource:///modules/brandbrowser/core/BrandAgentObservers.mjs": BrandAgentObservers,
        "resource:///modules/brandbrowser/core/BrandAgentProtocol.mjs": BrandAgentProtocol,
        "resource:///modules/brandbrowser/core/BrandAgentAdminLogic.mjs": BrandAgentAdminLogic,
      },
      {
        IOUtils,
        PathUtils,
        Services: {
          appinfo: { OS: "Linux" },
          ppmm: { sharedData: Object.assign(new Map(), { flush() {} }) },
          obs: { addObserver() {}, removeObserver() {}, notifyObservers() {} },
          wm: { getMostRecentBrowserWindow: () => null, getEnumerator: () => [] },
          uuid: { generateUUID: () => ({ toString: () => `{${crypto.randomUUID()}}` }) },
        },
        Cc: {
          "@mozilla.org/gfx/printsettings-service;1": { getService: () => ({ createNewPrintSettings: () => ({}) }) },
          "@mozilla.org/mime;1": { getService: () => ({ getTypeFromFile: () => "image/jpeg" }) },
        },
      },
    );
    try {
      const started = await BrandAgentManager.startSession({ brand: brand.name });
      const session = BrandAgentManager._sessions.get(started.session_id);
      const mockCanvas = {
        width: 0,
        height: 0,
        getContext: () => ({ drawImage() {} }),
        async convertToBlob(opts) {
          return { type: opts.type, async arrayBuffer() { return new Uint8Array([0x89, 0x50, 0x4e, 0x47]).buffer; } };
        },
      };
      const mockWin = {
        document: { createElementNS: () => mockCanvas },
        DOMRect: class { constructor(x, y, w, h) { this.x = x; this.y = y; this.width = w; this.height = h; } },
      };
      const mockGlobal = {
        browsingContext: { agentJobOwnerId: session.jobOwnerId },
        documentPrincipal: { isSystemPrincipal: false, originAttributes: { userContextId: brand.userContextId, privateBrowsingId: 0 } },
        documentURI: { spec: "https://acme.example/page" },
        async drawSnapshot(rect) { return { width: rect ? rect.width : 1280, height: rect ? rect.height : 800, close() {} }; },
      };
      const mockBC = {
        id: 77,
        agentJobOwnerId: session.jobOwnerId,
        currentWindowGlobal: mockGlobal,
        async print(settings) {
          if (!skipPrintWrite) fs.writeFileSync(settings.toFileName, printPayload);
        },
      };
      const record = {
        id: "t1",
        state: "active",
        ownerSessionId: session.id,
        leaseEpoch: 7,
        snapshotGen: 1,
        window: mockWin,
        tab: { closing: false, linkedBrowser: { isConnected: true, browsingContext: mockBC } },
        browser: { isConnected: true, browsingContext: mockBC, currentURI: { spec: "https://acme.example/page" } },
        actionQueue: new BrandAgentLifecycle.TabActionQueue(),
        dialogWaiters: new Set(),
        promptBlockedWaiters: new Set(),
        activeObservers: new Set(),
      };
      session.tabs.set("t1", record);
      BrandAgentManager._tabsById.set("t1", record);
      let inspectScrollArg = null;
      BrandAgentManager._actorForTab = () => ({
        async scrollDimensions() { return { outcome: "ready", width: 1280, height: 22000 }; },
        async inspectRef(p) {
          inspectScrollArg = p.scrollIntoView;
          return {
            outcome: "ready",
            box: { x: 10, y: 20, width: 120, height: 40 },
            is_file_input: false,
            browsing_context_id: 77,
            inner_window_id: 9,
            principal_origin: "https://acme.example",
          };
        },
        async performInput() { return { outcome: "done" }; },
      });
      BrandAgentManager.isWindowAuthorized = () => true;

      // 1. savePagePdf rejects missing, 0-byte, and non-%PDF outputs with pdf_unavailable (#47)
      skipPrintWrite = true;
      await assert.rejects(
        BrandAgentManager.savePagePdf(session, { tab_id: "t1", path_in_download_root: "missing.pdf" }),
        err => err.agentCode === "pdf_unavailable",
      );
      skipPrintWrite = false;
      printPayload = Buffer.alloc(0);
      await assert.rejects(
        BrandAgentManager.savePagePdf(session, { tab_id: "t1", path_in_download_root: "empty.pdf" }),
        err => err.agentCode === "pdf_unavailable",
      );
      printPayload = Buffer.from("<html>not a pdf</html>");
      await assert.rejects(
        BrandAgentManager.savePagePdf(session, { tab_id: "t1", path_in_download_root: "html.pdf" }),
        err => err.agentCode === "pdf_unavailable",
      );
      printPayload = Buffer.from("%PDF-1.7\nvalid\n");
      const validPdf = await BrandAgentManager.savePagePdf(session, { tab_id: "t1", path_in_download_root: "good.pdf" });
      assert.equal(validPdf.ok, true);
      assert.equal(validPdf.bytes, printPayload.length);

      // 2. Full-page screenshot exceeding 16384px sets truncated: true
      const tallShot = await BrandAgentManager.capturePageScreenshot(session, { tab_id: "t1", full_page: true });
      assert.equal(tallShot.truncated, true);
      assert.equal(tallShot.height, 16384);

      // 3. Element-crop screenshot (ref) works during handoff without mutating human scroll
      record.state = "handoff";
      session.status = "handoff";
      mockGlobal.browsingContext.agentJobOwnerId = 0;
      const cropDuringHandoff = await BrandAgentManager.dispatch("page.screenshot", {
        session_id: session.id, tab_id: "t1", ref: "@e1",
      });
      assert.equal(cropDuringHandoff.width, 120);
      assert.equal(cropDuringHandoff.height, 40);
      assert.equal(inspectScrollArg, false, "element-crop during handoff must not scroll human viewport");
      record.state = "active";
      session.status = "active";
      mockGlobal.browsingContext.agentJobOwnerId = session.jobOwnerId;

      // 4. file.stage & file.upload errors ALWAYS include upload_root (#4); chooser grant receives record.leaseEpoch
      await assert.rejects(
        BrandAgentManager.dispatch("file.stage", { session_id: session.id, path: "/outside/secret.txt" }),
        err => err.agentCode === "path_outside_root" && err.agentData?.upload_root === uploadRoot,
      );
      await assert.rejects(
        BrandAgentManager.dispatch("file.upload", { session_id: session.id, tab_id: "t1", ref: "@e1", asset_ids: ["missing-asset"] }),
        err => err.agentCode === "asset_not_found" && err.agentData?.upload_root === uploadRoot,
      );
      const uploaded = await BrandAgentManager.dispatch("file.upload", {
        session_id: session.id, tab_id: "t1", ref: "@e1", path: path.join(uploadRoot, "photo.jpg"),
      });
      assert.equal(uploaded.outcome, "done");
      assert.equal(armedGrant?.leaseEpoch, 7, "chooser grant must pass record.leaseEpoch");
    } finally {
      await BrandAgentManager.shutdown();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
