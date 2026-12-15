import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createGeckoModuleLoader } from "./_helpers/load_gecko_module.mjs";
import { classifyActionEffects } from "../../overlay/browser/components/brandbrowser/core/BrandAgentPageClassifier.mjs";
import { TabNetworkRing } from "../../overlay/browser/components/brandbrowser/core/BrandAgentObservers.mjs";

const root = "overlay/browser/components/brandbrowser/";
const prefix = "resource:///modules/brandbrowser/";

const childLoader = createGeckoModuleLoader({
  mocks: {
    [prefix + "actors/child/AgentContentPolicy.sys.mjs"]: { registerContentPolicy() {} },
  },
  globals: {
    JSWindowActorChild: class {},
    Services: { appinfo: { accessibilityEnabled: false } },
  },
});

const { AgentRefStore } = childLoader.load(root + "actors/child/AgentRefStore.sys.mjs");
const { BrandAgentChild } = childLoader.load(root + "actors/BrandAgentChild.sys.mjs");

const parentLoader = createGeckoModuleLoader({
  mocks: {
    [prefix + "BrandCatalog.sys.mjs"]: { BrandCatalog: {} },
    [prefix + "BrandTunnelManager.sys.mjs"]: { BrandTunnelManager: {} },
    [prefix + "BrandAgentFileBroker.sys.mjs"]: { BrandAgentFileBroker: {} },
    [prefix + "BrandFileGuard.sys.mjs"]: {},
    [prefix + "BrandAgentManager.sys.mjs"]: {
      BrandAgentManager: {
        isWindowAuthorized: global => global.allowed !== false,
        isHandoffReadAuthorized: () => true,
        isSubframeUrlAllowed: (global, url) => ({
          renderAllowed: !url.includes("blocked.test"),
          domAllowed: !url.includes("blocked.test"),
        }),
      },
    },
  },
  globals: { JSWindowActorParent: class {}, Services: { io: { newURI: spec => ({ spec }) } } },
});

const { BrandAgentParent } = parentLoader.load(root + "actors/BrandAgentParent.sys.mjs");
const { BrandAgentNavigationAndWait } = parentLoader.load(root + "agent/BrandAgentNavigationAndWait.sys.mjs");

function makeDomFixture(url = "https://site.test/form") {
  const doc = {
    location: { href: url },
    title: "Test Page",
    readyState: "complete",
    querySelectorAll(sel) { return this.documentElement.querySelectorAll(sel); },
    getElementById(id) { return this.querySelectorAll("#" + id)[0] ?? null; },
    addEventListener() {},
    removeEventListener() {},
  };
  const win = {
    document: doc,
    innerWidth: 1024,
    innerHeight: 768,
    getComputedStyle: el => el.style,
  };
  doc.defaultView = win;

  function add(parent, tag, attrs = {}, text = "") {
    const el = {
      nodeType: 1,
      localName: tag,
      ownerDocument: doc,
      parentElement: parent,
      isConnected: true,
      children: [],
      style: { display: "block" },
      attrs,
      id: attrs.id ?? "",
      className: attrs.class ?? "",
      name: attrs.name ?? "",
      href: attrs.href ?? "",
      value: attrs.value ?? "",
      type: attrs.type ?? (tag === "input" ? "text" : tag),
      checked: !!attrs.checked,
      disabled: !!attrs.disabled,
      required: !!attrs.required,
      isContentEditable: !!attrs.contenteditable,
      textContent: text,
      get childNodes() {
        return this.textContent ? [{ nodeType: 3, data: this.textContent }, ...this.children] : this.children;
      },
      get childElementCount() { return this.children.length; },
      getRootNode() { return doc; },
      getAttribute(k) { return this.attrs[k] ?? null; },
      hasAttribute(k) { return Object.hasOwn(this.attrs, k); },
      contains(node) { return node === this || this.children.some(c => c.contains(node)); },
      matches(selector) {
        return selector.split(",").some(part => {
          const sel = part.trim();
          if (sel === ":disabled") return this.disabled;
          if (sel === ":user-invalid") return !!this.userInvalid;
          if (sel.startsWith(".")) return this.className.split(/\s+/u).includes(sel.slice(1));
          if (sel.startsWith("#")) return this.id === sel.slice(1);
          const attr = /^\[([\w-]+)(?:=['"]?([^'"\]]+)['"]?)?\]$/u.exec(sel);
          if (attr) {
            return attr[2] !== undefined ? this.getAttribute(attr[1]) === attr[2] : this.hasAttribute(attr[1]);
          }
          return sel === tag;
        });
      },
      querySelectorAll(sel) {
        return this.children.flatMap(c => [...(c.matches(sel) ? [c] : []), ...c.querySelectorAll(sel)]);
      },
      querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; },
      box: { x: 10, y: 10, width: 120, height: 24 },
      getBoundingClientRect() { return this.box; },
      checkValidity() { return true; },
      reportValidity() { return true; },
    };
    if (parent) parent.children.push(el);
    return el;
  }

  doc.documentElement = add(null, "html");
  doc.body = add(doc.documentElement, "body");
  const child = new BrandAgentChild();
  Object.defineProperty(child, "document", { value: doc, configurable: true });
  Object.defineProperty(child, "contentWindow", { value: win, configurable: true });
  Object.defineProperty(child, "browsingContext", { value: { id: 7, top: { agentJobOwnerId: 1 } }, configurable: true });
  child.consoleObserver = { ensure() {}, dispose() {} };
  return { doc, win, add, child };
}

test("BUG 1 & BUG 7: AgentRefStore never recycles indices, preserves refs on same-session handoff, and resets for a new session", () => {
  const actor = { contentWindow: {} };
  const store = new AgentRefStore(actor);
  store.ensureRefState(1, { minElementIndex: 1, jobOwnerId: 100 });
  const btn = { localName: "button", isConnected: true };
  const link = { localName: "a", isConnected: true };
  const rBtn = store.mintOnDemandRef(btn, 0, 1, 1, 1);
  const rLink = store.mintOnDemandRef(link, 0, 1, 1, 1);
  assert.equal(rBtn, "@e1");
  assert.equal(rLink, "@e2");

  // Same session leaseEpoch bump (human handoff return):
  // Old WeakMap lookup is cleared (security check) until re-observed,
  // but re-minting the same elements preserves their exact @e1 / @e2 refs!
  store.ensureRefState(2, { minElementIndex: 3, jobOwnerId: 100 });
  assert.equal(store.resolveRef("@e1", { leaseEpoch: 2 }).outcome, "stale_ref");
  assert.equal(store.mintOnDemandRef(btn, 0, 2, 3, 2), "@e1");
  assert.equal(store.mintOnDemandRef(link, 0, 2, 3, 2), "@e2");
  const newEl = { localName: "input", isConnected: true };
  assert.equal(store.mintOnDemandRef(newEl, 0, 2, 3, 2), "@e3");

  // Reclaiming a finalized ref never recycles its index.
  store._reclaimFinalizedRef({ elementIndex: 2, ref: "@e2" });
  const anotherEl = { localName: "input", isConnected: true };
  assert.equal(store.mintOnDemandRef(anotherEl, 0, 2, 3, 2), "@e4");

  // New navigation in same tab raises minElementIndex monotonically so old @e1..@e4 never collide.
  const storeAfterNav = new AgentRefStore(actor);
  storeAfterNav.ensureRefState(2, { minElementIndex: 5, jobOwnerId: 100 });
  const navBtn = { localName: "button", isConnected: true };
  assert.equal(storeAfterNav.mintOnDemandRef(navBtn, 0, 2, 5, 2), "@e5");
  assert.equal(storeAfterNav.resolveRef("@e1", { leaseEpoch: 2 }).outcome, "stale_ref");

  // Different jobOwnerId clears preserved elementIds (no cross-session ref identity leak).
  store.ensureRefState(1, { minElementIndex: 5, jobOwnerId: 200 });
  assert.notEqual(store.mintOnDemandRef(btn, 0, 1, 5, 1), "@e1");
});

test("BUG 2: collectNavigationEffects captures server-rendered validation errors and promotes validation_error verdict", () => {
  const { doc, add, child } = makeDomFixture("https://site.test/validate");
  const form = add(doc.body, "form");
  add(form, "label", { for: "phone" }, "Phone");
  add(form, "input", { id: "phone", type: "text", "aria-invalid": "true", "aria-describedby": "phone-err", value: "bad" });
  add(form, "div", { id: "phone-err", class: "err" }, "Use format 555-555-5555");

  const navEff = child.receiveMessage({ name: "BrandAgent:CollectNavigationEffects", data: { leaseEpoch: 1, jobOwnerId: 1 } });
  assert.equal(navEff.outcome, "done");
  assert.equal(navEff.invalid.length, 1);
  assert.equal(navEff.invalid[0].message, "Use format 555-555-5555");
  assert.ok(navEff.errors.some(e => e.includes("Use format 555-555-5555")));

  const classified = classifyActionEffects({
    navigated: true,
    url_changed: false,
    server_validation_error: true,
    invalid: navEff.invalid,
    errors: navEff.errors,
    net: [{ method: "POST", status: 200, path: "/validate" }],
  });
  assert.equal(classified.verdict, "validation_error");
  assert.ok(navEff.errors.some(e => e.includes("Use format 555-555-5555")));
});

test("BUG 10: favicon 404 is kept in effects.net but excluded from synthesized effects.errors", async () => {
  const ring = new TabNetworkRing({ maxEntries: 20 });
  const actor = {
    armEffects: async () => ({ outcome: "done" }),
    collectEffects: async () => ({
      outcome: "done",
      errors: [],
      notices: [],
      invalid: [],
      added: [],
      removed: [],
      changed: [],
      headings: ["Home"],
      textSample: "Home",
    }),
    disarmEffects: async () => ({ outcome: "done" }),
    detectChallenge: async () => ({ challenge: null }),
  };
  const record = {
    id: "t1",
    state: "active",
    leaseEpoch: 1,
    snapshotGen: 1,
    network: ring,
    browser: {
      currentURI: { spec: "https://site.test/home" },
      contentTitle: "Home",
      browsingContext: {
        currentWindowGlobal: {
          innerWindowId: 10,
          getActor: () => actor,
        },
      },
    },
  };
  const session = { id: "s1", jobOwnerId: 1, leaseEpoch: 1, tabs: new Map([["t1", record]]), downloads: new Map(), downloadsGen: 0 };
  const nav = new BrandAgentNavigationAndWait({
    registry: { isLeaseCurrent: () => true },
    dialogsAndAuth: { pendingDialogsForTab: () => [] },
  });
  nav._actorForTab = () => actor;

  const res = await nav._withActionEffects(
    session,
    record,
    { settle: "auto", settle_ms: 80, defaultSettleMs: 80 },
    async () => {
      ring.recordRequestStart({ key: "k1", method: "GET", url: "https://site.test/favicon.ico", type: "icon" });
      ring.recordFinished({ key: "k1", status: 404 });
      ring.recordRequestStart({ key: "k2", method: "POST", url: "https://site.test/api/save", type: "fetch" });
      ring.recordFinished({ key: "k2", status: 200 });
      return { outcome: "done" };
    }
  );
  assert.equal(res.effects.errors, undefined);
  assert.ok(res.effects.net.some(n => n.path === "/favicon.ico" && n.status === 404));
});

test("BUG 8: about:blank cross-origin iframe blocked by AgentContentPolicy is reported in frames.blocked via hostSrc", async () => {
  const topActor = new BrandAgentParent();
  const childActor = new BrandAgentParent();

  const topGlobal = {
    allowed: true,
    innerWindowId: 1,
    documentURI: { spec: "https://site.test/page" },
    getActor: () => topActor,
  };
  const childGlobal = {
    allowed: true, // AgentContentPolicy blocked load -> child sits at about:blank with parent's principal
    innerWindowId: 2,
    documentURI: { spec: "about:blank" },
    documentPrincipal: { isNullPrincipal: false },
    getActor: () => childActor,
  };
  const topBC = { id: 1, currentWindowGlobal: topGlobal, children: [], agentJobOwnerId: 7 };
  topBC.top = topBC;
  const childBC = { id: 2, currentWindowGlobal: childGlobal, children: [], parent: topBC, top: topBC, agentJobOwnerId: 7 };
  topBC.children.push(childBC);

  topActor.manager = topGlobal;
  topActor.browsingContext = topBC;
  childActor.manager = childGlobal;
  childActor.browsingContext = childBC;

  topActor.sendQuery = (msg) => {
    if (msg === "BrandAgent:BindFrameElement") {
      return { outcome: "ready", hostRef: "@e1", hostSrc: "http://blocked.test:8765/embed", hasSrcdoc: false, box: {} };
    }
    return { outcome: "done" };
  };
  childActor.sendQuery = () => {
    assert.fail("blocked about:blank iframe must not be queried");
  };

  const blocked = [];
  const frames = await topActor.discoverChildFrames(topBC, { jobOwnerId: 7, leaseEpoch: 1, snapshotGen: 1, blockedOut: blocked });
  assert.equal(frames.size, 1); // only top frame (0), blocked child excluded
  assert.equal(blocked.length, 1);
  assert.equal(blocked[0].origin, "http://blocked.test:8765");
  assert.equal(blocked[0].reason, "frame_not_allowed");
  assert.equal(blocked[0].ref, "@e1");
});

test("BUG 9: observe adds row context only on duplicate (role, name) actions and leaves unique actions untouched", () => {
  const { doc, add, child } = makeDomFixture("https://site.test/results");
  const ul = add(doc.body, "ul");
  const li1 = add(ul, "li");
  add(li1, "span", {}, "Sunrise Bakery - Roseville, CA");
  add(li1, "a", { href: "https://site.test/claim/1" }, "Claim this listing");
  const li2 = add(ul, "li");
  add(li2, "span", {}, "Sunrise Bakery - Austin, TX");
  add(li2, "a", { href: "https://site.test/claim/2" }, "Claim this listing");
  add(doc.body, "a", { href: "https://site.test/help" }, "Help");

  const obs = child.receiveMessage({ name: "BrandAgent:CollectObserveSignals", data: { leaseEpoch: 1, jobOwnerId: 1 } });
  const claims = obs.actions.filter(a => a.name === "Claim this listing");
  assert.equal(claims.length, 2);
  assert.ok(claims[0].context.includes("Roseville"));
  assert.ok(claims[1].context.includes("Austin"));
  assert.notEqual(claims[0].context, claims[1].context);

  const help = obs.actions.find(a => a.name === "Help");
  assert.equal(help.context, undefined);
});

test("Fast-navigation effects hydrate title from child collectNavigationEffects when parent contentTitle lags", async () => {
  const ring = new TabNetworkRing({ maxEntries: 20 });
  const record = {
    id: "t1",
    state: "active",
    leaseEpoch: 1,
    snapshotGen: 1,
    network: ring,
    browser: {
      currentURI: { spec: "https://site.test/members" },
      contentTitle: "Sign in",
      browsingContext: {
        currentWindowGlobal: {
          innerWindowId: 10,
          getActor: () => actor,
        },
      },
    },
  };
  const actor = {
    armEffects: async () => ({ outcome: "done" }),
    pageState: async () => ({ outcome: "done", ready_state: "interactive" }),
    collectNavigationEffects: async () => ({
      outcome: "done",
      url: "https://site.test/dashboard",
      title: "Dashboard",
      ready_state: "interactive",
      errors: [],
      notices: [],
      invalid: [],
      headings: ["Dashboard"],
      textSample: "Welcome",
    }),
    disarmEffects: async () => ({ outcome: "done" }),
    detectChallenge: async () => ({ challenge: null }),
  };
  const session = { id: "s1", jobOwnerId: 1, leaseEpoch: 1, tabs: new Map([["t1", record]]), downloads: new Map(), downloadsGen: 0 };
  const nav = new BrandAgentNavigationAndWait({
    registry: { isLeaseCurrent: () => true },
    dialogsAndAuth: { pendingDialogsForTab: () => [] },
  });
  nav._actorForTab = () => actor;

  const res = await nav._withActionEffects(
    session,
    record,
    { settle: "auto", settle_ms: 80, defaultSettleMs: 80 },
    async () => {
      // Simulate fast redirect where parent contentTitle hasn't updated yet.
      record.browser.currentURI.spec = "https://site.test/dashboard";
      record.browser.contentTitle = "";
      record.browser.browsingContext.currentWindowGlobal.innerWindowId = 11;
      return { outcome: "done" };
    }
  );
  assert.equal(res.effects.verdict, "navigated");
  assert.equal(res.effects.title, "Dashboard");
  assert.equal(res.delta.title_after, "Dashboard");
});

test("BUG 11c: 0031 GTK SIGTERM patch invokes nsIAppStartup::eForceQuit, guards signal pipe with sTermQuitPending, and restores SIG_DFL", () => {
  const patch = readFileSync(new URL("../../patches/0031-sigterm-graceful-shutdown.patch", import.meta.url), "utf8");
  assert.ok(patch.includes("nsIAppStartup::eForceQuit"), "SIGTERM handler must trigger eForceQuit");
  assert.ok(patch.includes("sTermQuitPending"), "SIGTERM handler must guard non-blocking pipe with atomic flag");
  assert.ok(patch.includes("RestoreDefaultTermSignalHandler"), "SIGTERM handler must restore SIG_DFL once quit starts");
});
