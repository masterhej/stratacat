import assert from "node:assert/strict";
import test from "node:test";
import { createGeckoModuleLoader } from "./_helpers/load_gecko_module.mjs";

const root = "overlay/browser/components/brandbrowser/";
const prefix = "resource:///modules/brandbrowser/";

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
        isSubframeUrlAllowed: () => ({ renderAllowed: true, domAllowed: true }),
      },
    },
  },
  globals: {
    JSWindowActorParent: class {},
    Services: { io: { newURI: spec => ({ spec }) } },
  },
});

const { BrandAgentParent } = parentLoader.load(root + "actors/BrandAgentParent.sys.mjs");

function frameRef(frameIndex, elementIndex) {
  return frameIndex === 0 ? `@e${elementIndex}` : `@f${frameIndex}e${elementIndex}`;
}

function box(x = 10, y = 10, width = 160, height = 32) {
  return { x, y, width, height, left: x, top: y, right: x + width, bottom: y + height };
}

function installQueries(actor, bc) {
  actor.sendQuery = async (name, data = {}) => {
    if (name === "BrandAgent:CaptureSnapshot") {
      const frameIndex = data.frameIndex ?? 0;
      const hostNodes = bc.children.map((child, ordinal) => {
        const ref = frameRef(frameIndex, ordinal + 1);
        return {
          ref,
          frame_index: frameIndex,
          element_index: ordinal + 1,
          tag: "iframe",
          role: "frame",
          name: `frame ${child.id}`,
          interactive: true,
          control: true,
          box: box(10, 20 + ordinal * 90, 240, 80),
          children: [],
          frame_ordinal: ordinal,
          browsing_context_id: child.id,
        };
      });
      const children = [...hostNodes];
      if (!bc.children.length) {
        const elementIndex = hostNodes.length + 1;
        children.push({
          ref: frameRef(frameIndex, elementIndex),
          frame_index: frameIndex,
          element_index: elementIndex,
          tag: "button",
          role: "button",
          name: `action ${bc.id}`,
          interactive: true,
          control: true,
          box: box(20, 20, 120, 28),
          children: [],
        });
      }
      return {
        url: `https://frame${bc.id}.test/`,
        title: `frame ${bc.id}`,
        ready_state: "complete",
        tree: { role: "document", name: `frame ${bc.id}`, children },
        refs_count: children.length,
        nodes_visited: children.length + 1,
        frames: bc.children.map((child, ordinal) => ({
          ordinal,
          ref: frameRef(frameIndex, ordinal + 1),
          box: box(10, 20 + ordinal * 90, 240, 80),
          browsingContextId: child.id,
          browsing_context_id: child.id,
          src: `https://frame${child.id}.test/`,
        })),
        truncated: false,
        browsing_context_id: bc.id,
        inner_window_id: bc.currentWindowGlobal.innerWindowId,
        principal_origin: `https://frame${bc.id}.test`,
        viewport: { width: 800, height: 600, scroll_x: 0, scroll_y: 0, device_pixel_ratio: 1 },
      };
    }
    if (name === "BrandAgent:BindFrameElement") {
      const ordinal = bc.children.findIndex(child => child.id === data.browsingContextId);
      if (ordinal < 0) return { outcome: "stale_ref" };
      const child = bc.children[ordinal];
      return {
        outcome: "ready",
        hostRef: frameRef(data.frameIndex ?? 0, ordinal + 1),
        hostSrc: `https://frame${child.id}.test/`,
        hasSrcdoc: false,
        box: box(10, 20 + ordinal * 90, 240, 80),
      };
    }
    if (name === "BrandAgent:CollectObserveSignals") {
      return {
        outcome: "done",
        url: `https://frame${bc.id}.test/`,
        title: `frame ${bc.id}`,
        ready_state: "complete",
        headings: [],
        textSample: "",
        iframeSrcs: [],
        markers: {},
        otpInputs: [],
        forms: [],
        blockers: [],
        actions: [],
        messages: [],
        errors: [],
        images: [],
      };
    }
    if (name === "BrandAgent:SnapshotMetadata") {
      return {
        url: `https://frame${bc.id}.test/`,
        title: `frame ${bc.id}`,
        viewport: { width: 800, height: 600, scroll_x: 0, scroll_y: 0, device_pixel_ratio: 1 },
      };
    }
    return { outcome: "done" };
  };
}

function createHarness({ nested = false } = {}) {
  const makeFrame = (id, innerWindowId, parent = null, top = null) => {
    const actor = new BrandAgentParent();
    const bc = { id, children: [], parent, top, agentJobOwnerId: 7 };
    const global = {
      innerWindowId,
      documentURI: { spec: `https://frame${id}.test/` },
      documentPrincipal: { origin: `https://frame${id}.test`, isNullPrincipal: false },
      getActor: () => actor,
    };
    bc.currentWindowGlobal = global;
    actor.browsingContext = bc;
    actor.manager = {
      allowed: true,
      innerWindowId,
      documentURI: global.documentURI,
      documentPrincipal: global.documentPrincipal,
    };
    installQueries(actor, bc);
    if (parent) parent.children.push(bc);
    return { actor, bc, global };
  };

  const top = makeFrame(1, 100);
  top.bc.top = top.bc;
  const first = makeFrame(2, 201, top.bc, top.bc);
  const second = nested
    ? makeFrame(3, 301, first.bc, top.bc)
    : makeFrame(3, 301, top.bc, top.bc);
  return { top, first, second };
}

async function compactSnapshot(topActor, diffFromGen = 0) {
  return topActor.captureSnapshot({
    jobOwnerId: 7,
    leaseEpoch: 1,
    interactive_only: true,
    format: "compact",
    max_bytes: 4096,
    ...(diffFromGen ? { diff_from_gen: diffFromGen } : {}),
  });
}

test("N1: consecutive compact diff snapshots keep unchanged iframe refs stable", async () => {
  const { top } = createHarness();
  const base = await compactSnapshot(top.actor);
  assert.ok(base.compact_tree.includes("@f1e1"), base.compact_tree);
  assert.ok(base.compact_tree.includes("@f2e1"), base.compact_tree);
  assert.ok(!base.compact_tree.includes("@f3e"), base.compact_tree);

  const delta = await compactSnapshot(top.actor, base.snapshot_gen);
  assert.equal(delta.unchanged, true);
  assert.equal(delta.changes, undefined);
  assert.equal(delta.diff_from_gen, base.snapshot_gen);
  assert.ok(JSON.stringify(delta).length < 400, JSON.stringify(delta));

  const refs = [...base.compact_tree.matchAll(/@f\d+e\d+/gu)].map(match => match[0]);
  assert.deepEqual(refs, ["@f1e1", "@f2e1"]);
});

test("N1: observe and snapshot share stable frame indices", async () => {
  const { top, first, second } = createHarness();
  const observed = await top.actor.observePage({}, { jobOwnerId: 7, leaseEpoch: 1, snapshotGen: 10 });
  assert.equal(observed.outcome, "done");
  assert.equal(top.actor._frames.get(1)?.browsingContext, first.bc);
  assert.equal(top.actor._frames.get(2)?.browsingContext, second.bc);

  const base = await compactSnapshot(top.actor);
  assert.ok(base.compact_tree.includes("@f1e1"), base.compact_tree);
  assert.ok(base.compact_tree.includes("@f2e1"), base.compact_tree);
  assert.ok(!base.compact_tree.includes("@f3e"), base.compact_tree);

  const delta = await compactSnapshot(top.actor, base.snapshot_gen);
  assert.equal(delta.unchanged, true);
  assert.deepEqual([...top.actor._frames.keys()].sort((a, b) => a - b), [0, 1, 2]);
});

test("N1: iframe navigation mints a fresh monotonic frame index", async () => {
  const { top, first } = createHarness();
  const base = await compactSnapshot(top.actor);
  assert.ok(base.compact_tree.includes("@f1e1"), base.compact_tree);

  first.global.innerWindowId = 202;
  first.actor.manager.innerWindowId = 202;
  const delta = await compactSnapshot(top.actor, base.snapshot_gen);
  assert.equal(delta.unchanged, false);
  assert.ok(delta.changes.some(change => change.op === "remove" && change.ref === "@f1e1"));
  assert.ok(delta.changes.some(change => change.op === "add" && change.ref === "@f3e1"));
  assert.ok(!delta.changes.some(change => change.op === "add" && change.ref === "@f1e1"));
  assert.equal(top.actor._frames.has(1), false);
  assert.equal(top.actor._frames.get(3)?.browsingContext, first.bc);
  assert.equal(top.actor._frames.get(2)?.browsingContext, top.bc.children[1]);
});

test("N1: nested iframes keep stable frame indices across snapshots", async () => {
  const { top } = createHarness({ nested: true });
  const base = await compactSnapshot(top.actor);
  assert.ok(base.compact_tree.includes("@f1e1"), base.compact_tree);
  assert.ok(base.compact_tree.includes("@f2e1"), base.compact_tree);
  assert.ok(!base.compact_tree.includes("@f3e"), base.compact_tree);

  const delta = await compactSnapshot(top.actor, base.snapshot_gen);
  assert.equal(delta.unchanged, true);
  assert.equal(delta.changes, undefined);
  assert.deepEqual([...top.actor._frames.keys()].sort((a, b) => a - b), [0, 1, 2]);
});
