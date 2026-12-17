import assert from "node:assert/strict";
import test from "node:test";
import { createGeckoModuleLoader } from "./_helpers/load_gecko_module.mjs";

const root = "overlay/browser/components/brandbrowser/";
const prefix = "resource:///modules/brandbrowser/";
const loader = createGeckoModuleLoader({
  globals: {
    ChromeUtils: {
      defineESModuleGetters(target, modules) {
        if (modules.BrandWindowController) {
          target.BrandWindowController = { forWindow: win => win?.controller };
        }
      },
    },
  },
  mocks: {
    [prefix + "BrandCatalog.sys.mjs"]: { BrandCatalog: {} },
    [prefix + "BrandTunnelManager.sys.mjs"]: { BrandTunnelManager: {} },
    [prefix + "BrandAgentFileBroker.sys.mjs"]: { BrandAgentFileBroker: {} },
    [prefix + "BrandFileGuard.sys.mjs"]: {},
  },
});
const { BrandAgentNavigationAndWait } = loader.load(root + "agent/BrandAgentNavigationAndWait.sys.mjs");
const { tabLocationURL } = loader.load(root + "agent/BrandAgentTabController.sys.mjs");
const { BrandAgentHandoffService } = loader.load(root + "agent/BrandAgentHandoffService.sys.mjs");
const { TabNetworkRing } = loader.load(root + "core/BrandAgentObservers.mjs");
const form = "https://site.test/captcha";
const thanks = "https://site.test/thanks";
const top = { isTopLevel: true };
const startDocument = 0x20000 | 0x1;
const stopDocument = 0x20000 | 0x10;
const stopWindow = 0x80000 | 0x10;

function fixture() {
  let time = 0;
  const timers = new Set();
  const clock = {
    now: () => time,
    setTimer(fn, ms) {
      const timer = { fn, at: time + ms };
      timers.add(timer);
      return timer;
    },
    clearTimer: timer => timers.delete(timer),
  };
  // Drain actor microtasks before advancing to the next simulated event.
  async function run(promise) {
    let done = false;
    promise.then(() => { done = true; }, () => { done = true; });
    for (let step = 0; step < 100; step++) {
      await new Promise(setImmediate);
      if (done) return promise;
      const next = [...timers].sort((a, b) => a.at - b.at)[0];
      assert.ok(next, "action stalled without a timer");
      timers.delete(next);
      time = next.at;
      next.fn();
    }
    assert.fail("settling did not terminate");
  }
  const messages = [];
  let disarmed = 0;
  let clicks = 0;
  const actor = {
    armEffects: () => ({ outcome: "done", push: true }),
    collectEffects: () => ({ outcome: "done" }),
    pageState: () => ({ ready_state: "interactive" }),
    collectNavigationEffects: () => ({ outcome: "done" }),
    disarmEffects() { disarmed++; },
    sendAsyncMessage(name, data) { messages.push({ name, ...data }); },
  };
  const browser = {
    currentURI: { spec: form },
    contentTitle: "Form",
    browsingContext: {
      agentJobOwnerId: 7,
      currentWindowGlobal: { innerWindowId: 10, getActor: () => actor },
    },
    addProgressListener(listener) { this.listener = listener; },
  };
  const record = {
    browser, id: "tab", url: form, state: "active", ownerSessionId: "s", leaseEpoch: 3,
    network: new TabNetworkRing(), domActivityWaiters: new Set(),
    dialogWaiters: new Set(), activeObservers: new Set(),
  };
  const session = {
    id: "s", jobOwnerId: 7, leaseEpoch: 1, softYield: "hold", tabs: new Map([[record.id, record]]),
  };
  const registry = {
    getSession: () => session,
    findTabByBrowsingContext: () => ({ session, record }),
    isTerminalSession: () => false,
    bumpLeaseEpoch: () => ++record.leaseEpoch,
    isLeaseCurrent: (owner, epoch) => owner === session.jobOwnerId && epoch === record.leaseEpoch,
  };
  const nav = new BrandAgentNavigationAndWait({
    ...clock, registry, dialogsAndAuth: { pendingDialogsForTab: () => [] },
  });
  nav.tabController.attachTabListeners(record);
  nav.tabController.clearTabOverrides = () => {};
  const handoff = new BrandAgentHandoffService({
    ...clock, registry, tabController: nav.tabController, policyEnforcer: {},
  });
  const click = (action = () => {}, opts = { settle_ms: 1500 }) => run(nav._withActionEffects(session, record, opts, () => {
    clicks++;
    action();
    return { outcome: "done" };
  }));
  function checkCleanup() {
    assert.equal(clicks, 1);
    assert.equal(disarmed, 1);
    assert.equal(record.domActivityWaiters.size, 0);
    assert.equal(record.dialogWaiters.size, 0);
    assert.equal(record.activeObservers.size, 0);
    assert.equal(record.network._idleListeners.size, 0);
    assert.equal(nav._activeTimers.size, 0);
    assert.equal(timers.size, 0);
  }
  return { actor, browser, record, session, handoff, messages, clock, click, checkCleanup };
}

test("a commit during the final challenge query replaces old validation and challenge signals", async () => {
  const { actor, record, browser, click, checkCleanup } = fixture();
  actor.collectEffects = () => ({ invalid: [{ message: "Old validation" }] });
  let subscribed;
  actor.detectChallenge = async () => {
    await Promise.resolve();
    subscribed = record.domActivityWaiters.size && record.network._idleListeners.size;
    record.network.recordRequestStart({ key: "get", type: "document", url: thanks });
    browser.currentURI.spec = thanks;
    browser.contentTitle = "Thanks";
    browser.browsingContext.currentWindowGlobal.innerWindowId++;
    return { challenge: { type: "hcaptcha" } };
  };
  const { effects, delta } = await click();
  assert.equal(subscribed, 1);
  assert.equal(effects.verdict, "navigated");
  assert.equal(effects.url, thanks);
  assert.equal(delta.title_after, "Thanks");
  assert.equal(effects.pending_requests, 1);
  assert.equal(effects.invalid, undefined);
  assert.equal(effects.challenge, undefined);
  assert.ok(!record.lastChallenge);
  checkCleanup();
});

test("a commit during the quiet challenge scan waits for readiness and scans the destination", async () => {
  const { actor, browser, click, checkCleanup } = fixture();
  const calls = [];
  const destination = {
    pageState() {
      const state = calls.length === 1 ? "loading" : "interactive";
      calls.push(state);
      return { ready_state: state };
    },
    detectChallenge() {
      calls.push("destination");
      return { challenge: { type: "hcaptcha" } };
    },
  };
  actor.detectChallenge = async () => {
    calls.push("source");
    await Promise.resolve();
    browser.browsingContext.currentWindowGlobal = { innerWindowId: 11, getActor: () => destination };
    browser.listener.onLocationChange(top, null, { spec: thanks });
    return { challenge: null };
  };
  const { effects } = await click();
  assert.deepEqual(calls, ["source", "loading", "interactive", "destination"]);
  assert.equal(effects.verdict, "challenge_appeared");
  assert.equal(effects.challenge.type, "hcaptcha");
  assert.equal(effects.url, thanks);
  checkCleanup();
});

test("a commit in the last poll replaces the pre-launched challenge scan, even at the deadline", async () => {
  for (const commitAt of [1480, 1500]) {
    const { actor, browser, record, clock, click, checkCleanup } = fixture();
    const scans = [];
    actor.detectChallenge = () => {
      scans.push(["source", clock.now()]);
      return { challenge: null };
    };
    const destination = {
      pageState: () => ({ ready_state: "interactive" }),
      detectChallenge() {
        scans.push(["destination", clock.now()]);
        return { challenge: { type: "hcaptcha" } };
      },
    };
    const { effects } = await click(() => {
      browser.listener.onStateChange(top, null, startDocument, 0);
      clock.setTimer(() => {
        browser.browsingContext.currentWindowGlobal = { innerWindowId: 11, getActor: () => destination };
        if (commitAt === 1500) record.lastDocumentHeaders = { "cf-mitigated": "challenge" };
        browser.listener.onLocationChange(top, null, { spec: thanks });
      }, commitAt);
    });
    assert.equal(effects.verdict, "challenge_appeared");
    assert.equal(effects.elapsed_ms, commitAt);
    assert.equal(effects.url, thanks);
    if (commitAt === 1500) {
      assert.deepEqual(scans, [["source", 1460]]);
      assert.equal(effects.challenge.indicator, "cf_mitigated_header");
    } else {
      assert.deepEqual(scans, [["source", 1460], ["destination", commitAt]]);
      assert.equal(effects.challenge.type, "hcaptcha");
    }
    checkCleanup();
  }
});

test("a second commit during destination collection discards the intermediate document", async () => {
  const { actor, browser, click, checkCleanup } = fixture();
  actor.detectChallenge = () => ({ challenge: { type: "hcaptcha" } });
  actor.collectNavigationEffects = async () => {
    await Promise.resolve();
    browser.currentURI.spec = thanks;
    browser.contentTitle = "Thanks";
    return { title: "Intermediate", errors: ["Expired"] };
  };
  const { effects, delta } = await click(() => {
    // A same-URL reload is visible to progress before the new window global.
    browser.listener.onLocationChange(top, null, { spec: form });
  });
  assert.equal(effects.verdict, "navigated");
  assert.equal(delta.url_after, thanks);
  assert.equal(effects.title, "Thanks");
  assert.equal(effects.errors, undefined);
  assert.equal(effects.challenge, undefined);
  checkCleanup();
});

test("a POST 303 gap survives either stop order and waits for GET commit ahead of currentURI", async () => {
  for (const [status, stops] of [
    [0, [stopWindow, stopDocument]],
    [0x804b0003, [stopDocument, stopWindow]], // NS_BINDING_REDIRECTED
  ]) {
    const { browser, record, clock, click, checkCleanup } = fixture();
    const { listener } = browser;
    const { network } = record;
    const { effects } = await click(() => {
      listener.onStateChange(top, null, startDocument, 0);
      network.recordRequestStart({ key: "post", method: "POST", url: form, type: "document" });
      network.recordFinished({ key: "post", status: 303 });
      for (const flags of stops) listener.onStateChange(top, null, flags, status);
      assert.equal(network.inFlightCount, 0);
      clock.setTimer(() => {
        network.recordRequestStart({ key: "get", url: thanks, type: "document" });
        listener.onStateChange(top, null, startDocument, 0);
      }, 320);
      clock.setTimer(() => {
        browser.contentTitle = "Thanks";
        listener.onLocationChange(top, null, { spec: thanks });
      }, 410);
    });
    assert.equal(effects.verdict, "navigated");
    assert.equal(effects.url, thanks);
    assert.equal(effects.net[0].status, 303);
    assert.equal(effects.elapsed_ms, 410);
    checkCleanup();
  }
});

test("a lagging currentURI cannot mask a return to the original URL after stop", () => {
  const { browser, record } = fixture();
  browser.listener.onStateChange(top, null, startDocument, 0);
  browser.listener.onLocationChange(top, null, { spec: thanks });
  assert.equal(tabLocationURL(record), thanks);
  browser.listener.onStateChange(top, null, stopWindow, 0);
  assert.equal(record.url, thanks);
  // No location read between the browser catching up and returning to the form.
  browser.currentURI.spec = thanks;
  browser.currentURI.spec = form;
  assert.equal(tabLocationURL(record), form);
});

test("non-document redirects settle after the normal network idle interval", async () => {
  for (const type of ["fetch", "xhr", "subdocument", "script", "other"]) {
    const { record: { network }, click, checkCleanup } = fixture();
    const { effects } = await click(() => {
      network.recordRequestStart({ key: "first", type });
      network.recordFinished({ key: "first", status: 302 });
      network.recordRequestStart({ key: "next", type });
      network.recordFinished({ key: "next", status: 200 });
    });
    assert.equal(effects.verdict, "nothing_changed", type);
    assert.equal(effects.elapsed_ms, 150, type);
    checkCleanup();
  }
});

test("blocked, terminal and abandoned document redirects release the commit wait", async () => {
  for (const end of ["blocked", "blocked_302", 204, 200, "cancelled", "stopped", "abandoned"]) {
    const { browser, record: { network }, clock, click, checkCleanup } = fixture();
    const { listener } = browser;
    const { effects } = await click(() => {
      if (end === "cancelled") listener.onStateChange(top, null, startDocument, 0);
      network.recordRequestStart({ key: "post", type: "document", method: "POST" });
      network.recordFinished({ key: "post", status: 303 });
      if (end === "abandoned") return;
      if (end === "cancelled" || end === "stopped") {
        if (end === "stopped") listener.onStateChange(top, null, startDocument, 0);
        clock.setTimer(() => {
          listener.onStateChange(top, null, stopDocument, end === "cancelled" ? 0x804b0002 : 0);
        }, 180);
        return;
      }
      if (end === "blocked") {
        network.recordBlocked({ type: "document", url: thanks });
        return;
      }
      network.recordRequestStart({ key: "get", type: "document", url: thanks });
      if (end === "blocked_302") {
        network.recordResponse({ key: "get", status: 302 });
        network.recordBlocked({ key: "get", url: thanks });
      } else {
        network.recordFinished({ key: "get", status: end });
      }
    });
    assert.notEqual(effects.verdict, "pending", String(end));
    assert.ok(effects.elapsed_ms <= (end === "abandoned" ? 250 : 180), String(end));
    checkCleanup();
  }
});

test("background traffic and earlier document redirects neither delay idle nor trigger probes", async () => {
  const { actor, record: { network }, clock, click, checkCleanup } = fixture();
  let probes = 0;
  actor.collectEffects = () => { probes++; return {}; };
  network.recordRequestStart({ key: "old", type: "document" });
  const { effects } = await click(() => {
    clock.setTimer(() => {
      network.recordFinished({ key: "old", status: 302 });
      network.recordRequestStart({ key: "image", type: "image" });
      network.recordFinished({ key: "image", status: 200 });
    }, 80);
  });
  assert.equal(probes, 1);
  assert.equal(effects.elapsed_ms, 100);
  assert.equal(effects.verdict, "nothing_changed");
  assert.equal(effects.net[0].status, 302);
  checkCleanup();
});

test("pruning earlier and background channels during the idle check does not trigger another probe", async () => {
  const { actor, record: { network }, clock, click, checkCleanup } = fixture();
  let probes = 0;
  actor.collectEffects = () => { probes++; return {}; };
  const pruned = [];
  const start = (key, type) => network.recordRequestStart({
    key, type, now: clock.now(), isPending: age => age < 80, onPruned: id => pruned.push(id),
  });
  start("old", "document");
  const { effects } = await click(() => start("background", "image"));
  assert.deepEqual(pruned, ["old", "background"]);
  assert.equal(probes, 1);
  assert.equal(effects.elapsed_ms, 100);
  assert.equal(effects.verdict, "nothing_changed");
  checkCleanup();
});

test("activity during a pushed collectEffects probe immediately samples the new document", async () => {
  const { actor, browser, click, checkCleanup } = fixture();
  actor.collectEffects = async () => {
    await Promise.resolve();
    browser.listener.onLocationChange(top, null, { spec: thanks });
    return { errors: ["old"] };
  };
  const { effects } = await click();
  assert.equal(effects.verdict, "navigated");
  assert.equal(effects.elapsed_ms, 0);
  assert.equal(effects.errors, undefined);
  checkCleanup();
});

test("a complete network burst inside a probe resets the idle interval", async () => {
  const { actor, record, clock, click, checkCleanup } = fixture();
  let probes = 0;
  actor.collectEffects = () => {
    if (++probes > 1) return { notices: ["Saved"] };
    return new Promise(resolve => clock.setTimer(() => {
      record.network.recordRequestStart({ key: "save", type: "fetch" });
      record.network.recordFinished({ key: "save", status: 200 });
      resolve({});
    }, 120));
  };
  const { effects } = await click();
  assert.equal(probes, 2);
  assert.equal(effects.elapsed_ms, 270);
  assert.equal(effects.notices[0], "Saved");
  checkCleanup();
});

test("a stalled probe leaves time to observe a navigation commit", async () => {
  const { actor, browser, clock, click, checkCleanup } = fixture();
  actor.collectEffects = () => new Promise(() => {});
  const { effects } = await click(() => {
    clock.setTimer(() => browser.listener.onLocationChange(top, null, { spec: thanks }), 80);
  });
  assert.equal(effects.verdict, "navigated");
  assert.ok(effects.elapsed_ms >= 80 && effects.elapsed_ms <= 350);
  checkCleanup();
});

test("an uncommitted top-level navigation remains pending until the bounded deadline", async () => {
  const { browser, click, checkCleanup } = fixture();
  const { effects } = await click(() => browser.listener.onStateChange(top, null, startDocument, 0));
  assert.equal(effects.verdict, "pending");
  assert.equal(effects.elapsed_ms, 1500);
  assert.equal(effects.pending_requests, undefined);
  checkCleanup();
});

test("cancellation ends the navigation wait and subframes cannot restart it", async () => {
  const { browser, clock, click, checkCleanup } = fixture();
  const { effects } = await click(() => {
    browser.listener.onStateChange(top, null, startDocument, 0);
    clock.setTimer(() => {
      browser.listener.onStateChange(top, null, stopDocument, 0x804b0002);
      browser.listener.onStateChange({ isTopLevel: false }, null, startDocument, 0);
    }, 180);
  });
  assert.equal(effects.verdict, "nothing_changed");
  assert.equal(effects.elapsed_ms, 180);
  checkCleanup();
});

test("a stale channel is pruned before reporting pending requests", async () => {
  const { record, clock, click, checkCleanup } = fixture();
  const pruned = [];
  const { effects } = await click(() => record.network.recordRequestStart({
    key: "gone", now: clock.now(), isPending: age => age < 200, onPruned: key => pruned.push(key),
  }));
  assert.deepEqual(pruned, ["gone"]);
  assert.equal(effects.verdict, "nothing_changed");
  assert.equal(effects.pending_requests, undefined);
  assert.ok(effects.elapsed_ms < 1500);
  checkCleanup();
});

test("action exceptions and lease revocation remove every effects listener", async () => {
  const failed = fixture();
  await assert.rejects(failed.click(() => { throw new Error("action failed"); }), /action failed/);
  failed.checkCleanup();

  const { record, session, handoff, clock, click, checkCleanup } = fixture();
  const result = await click(() => {
    clock.setTimer(() => handoff.leaseController.revoke(session, { tabs: record }), 50);
  });
  assert.equal(result.outcome, "lease_revoked");
  assert.equal(clock.now(), 50);
  checkCleanup();
});

test("restoreLease keeps only ephemeral tabs active across a synchronous tab switch", () => {
  for (const shared of [false, true]) {
    const { record, browser, session, handoff } = fixture();
    record.sharedByUser = false;
    record.provenance = shared ? "human_shared" : "agent_ephemeral";
    record.tab = { isConnected: true };
    browser._brandAgentKeepAlive = false;
    const switches = [];
    record.window = {
      gBrowser: { selectedTab: record.tab },
      controller: {
        isVisibleInBrand: () => false,
        ensureSelectedTab() {
          switches.push(browser._brandAgentKeepAlive);
          browser.docShellIsActive = browser.renderLayers = false;
        },
      },
    };
    handoff.leaseController.restoreLease(session, record);
    assert.deepEqual(switches, [!shared]);
    assert.equal(browser.docShellIsActive, !shared);
    assert.equal(browser.renderLayers, !shared);
  }
});

test("return rearms the surviving actor, respects shared tabs and ignores old human input", async () => {
  for (const shared of [false, true]) {
    const { record, browser, session, handoff, messages } = fixture();
    record.sharedByUser = shared;
    const oldEpoch = record.leaseEpoch;
    const leases = handoff.leaseController;
    await leases.revoke(session, {
      tabs: record, destination: { ownership: "human", phase: "handoff", state: "handoff" },
    }).cleanup;
    browser.docShellIsActive = browser.renderLayers = false;
    const leaseEpoch = leases.restoreLease(session, record);
    assert.ok(leaseEpoch > oldEpoch);
    assert.equal(browser.docShellIsActive, !shared);
    assert.equal(browser.renderLayers, !shared);
    assert.equal(browser.browsingContext.agentJobOwnerId, session.jobOwnerId);
    assert.equal(messages[0].name, "BrandAgent:Abort");
    assert.deepEqual(messages[1], {
      name: "BrandAgent:LeaseActive", jobOwnerId: 7, leaseEpoch, softYield: "hold",
    });
    const input = epoch => handoff.noteHumanInput(browser.browsingContext, { leaseEpoch: epoch });
    assert.equal(input(oldEpoch).yielded, false);
    assert.equal(record.leaseEpoch, leaseEpoch);
    assert.equal(record.state, "active");
    assert.equal(input(leaseEpoch).yielded, true);
  }
});

test("default settle extends past 1500ms while a top-level POST/303/GET document navigation is in flight", async () => {
  const { actor, browser, record, clock, click, checkCleanup } = fixture();
  const { listener } = browser;
  const { network } = record;
  record.lastChallenge = { type: "recaptcha", indicator: "recaptcha_widget", confidence: 0.95 };
  actor.detectChallenge = () => ({ challenge: record.lastChallenge });
  const destination = {
    pageState: () => ({ ready_state: "complete" }),
    detectChallenge: () => ({ challenge: null }),
    collectNavigationEffects: () => ({ outcome: "done", title: "Thanks" }),
  };
  const { effects } = await click(() => {
    listener.onStateChange(top, null, startDocument, 0);
    network.recordRequestStart({ key: "post", method: "POST", url: form, type: "document" });
    clock.setTimer(() => {
      network.recordFinished({ key: "post", status: 303 });
      network.recordRequestStart({ key: "get", method: "GET", url: thanks, type: "document" });
    }, 20);
    clock.setTimer(() => {
      network.recordFinished({ key: "get", status: 200 });
      browser.browsingContext.currentWindowGlobal = { innerWindowId: 11, getActor: () => destination };
      browser.contentTitle = "Thanks";
      listener.onLocationChange(top, null, { spec: thanks });
    }, 2200);
  }, { defaultSettleMs: 1500 });
  assert.equal(effects.verdict, "navigated");
  assert.equal(effects.url, thanks);
  assert.equal(effects.elapsed_ms, 2200);
  assert.equal(effects.challenge, undefined);
  checkCleanup();
});

test("default settle still caps slow non-document fetch requests at 1500ms", async () => {
  const { record: { network }, click, checkCleanup } = fixture();
  const { effects } = await click(() => {
    network.recordRequestStart({ key: "slow-xhr", method: "POST", url: form, type: "fetch" });
  }, { defaultSettleMs: 1500 });
  assert.equal(effects.verdict, "pending");
  assert.equal(effects.elapsed_ms, 1500);
  assert.equal(effects.pending_requests, 1);
  checkCleanup();
});

test("explicit settle_ms deadline mid-navigation does not misreport an unchanged pre-action challenge as challenge_appeared", async () => {
  const { actor, browser, record, click, checkCleanup } = fixture();
  record.lastChallenge = { type: "recaptcha", indicator: "recaptcha_widget", confidence: 0.95 };
  actor.detectChallenge = () => ({ challenge: record.lastChallenge });
  const { effects } = await click(() => {
    browser.listener.onStateChange(top, null, startDocument, 0);
    record.network.recordRequestStart({ key: "post", method: "POST", url: form, type: "document" });
  }, { settle_ms: 1500, defaultSettleMs: 1500 });
  assert.equal(effects.verdict, "pending");
  assert.equal(effects.elapsed_ms, 1500);
  assert.equal(effects.pending_requests, 1);
  assert.equal(effects.challenge, undefined);
  checkCleanup();
});
