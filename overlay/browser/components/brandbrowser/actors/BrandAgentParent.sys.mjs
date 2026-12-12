import {
  parseFrameRef,
} from "resource:///modules/brandbrowser/core/BrandAgentProtocol.mjs";
import {
  computeKeyedDiff,
  flattenRefLines,
  formatCompactLine,
  processSnapshotTree,
  renderCompactTree,
} from "resource:///modules/brandbrowser/core/BrandAgentSnapshot.mjs";

import { BrandAgentFileBroker } from "resource:///modules/brandbrowser/BrandAgentFileBroker.sys.mjs";
import { BrandAgentManager } from "resource:///modules/brandbrowser/BrandAgentManager.sys.mjs";

const DEFAULT_MAX_NODES = 400;
const SNAPSHOT_DIFF_CACHE_LIMIT = 4;
const snapshotTextEncoder = new TextEncoder();

function numberOrZero(value) {
  const numeric = Number(value ?? 0);
  return Number.isFinite(numeric) ? numeric : 0;
}

function cloneBox(box = {}) {
  return {
    x: numberOrZero(box.x ?? box.left),
    y: numberOrZero(box.y ?? box.top),
    width: numberOrZero(box.width),
    height: numberOrZero(box.height),
    left: numberOrZero(box.left ?? box.x),
    top: numberOrZero(box.top ?? box.y),
    right: numberOrZero(box.right ?? numberOrZero(box.x ?? box.left) + numberOrZero(box.width)),
    bottom: numberOrZero(box.bottom ?? numberOrZero(box.y ?? box.top) + numberOrZero(box.height)),
  };
}

function translatedBox(box, dx, dy) {
  const source = cloneBox(box);
  return {
    x: source.x + dx,
    y: source.y + dy,
    width: source.width,
    height: source.height,
    left: source.left + dx,
    top: source.top + dy,
    right: source.right + dx,
    bottom: source.bottom + dy,
  };
}

function intersectBox(a, b) {
  if (!a) {
    return b ? cloneBox(b) : null;
  }
  if (!b) {
    return cloneBox(a);
  }
  const left = Math.max(a.left, b.left);
  const top = Math.max(a.top, b.top);
  const right = Math.min(a.right, b.right);
  const bottom = Math.min(a.bottom, b.bottom);
  return {
    x: left,
    y: top,
    width: Math.max(0, right - left),
    height: Math.max(0, bottom - top),
    left,
    top,
    right: Math.max(left, right),
    bottom: Math.max(top, bottom),
  };
}

function boxesIntersect(a, b) {
  if (!a || !b) {
    return true;
  }
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

function transformNode(node, dx, dy, clip = null) {
  if (!node || typeof node != "object") {
    return node;
  }
  const copy = { ...node };
  if (node.box) {
    copy.box = translatedBox(node.box, dx, dy);
    if (node.interactive && !boxesIntersect(copy.box, clip)) {
      copy.clipped = true;
    }
  }
  copy.children = Array.isArray(node.children)
    ? node.children.map((child) => transformNode(child, dx, dy, clip)).filter(Boolean)
    : [];
  return copy;
}

function visitNodes(node, callback) {
  if (!node || typeof node != "object") {
    return false;
  }
  if (callback(node)) {
    return true;
  }
  for (const child of Array.isArray(node.children) ? node.children : []) {
    if (visitNodes(child, callback)) {
      return true;
    }
  }
  return false;
}

function stableSerialize(value) {
  if (Array.isArray(value)) {
    return "[" + value.map(stableSerialize).join(",") + "]";
  }
  if (value && typeof value == "object") {
    return "{" + Object.keys(value).sort().map((key) =>
      JSON.stringify(key) + ":" + stableSerialize(value[key]),
    ).join(",") + "}";
  }
  return JSON.stringify(value);
}

function cacheSnapshotEntry(parent, snapshotGen, entry) {
  if (!parent._snapshotCache) {
    parent._snapshotCache = new Map();
  }
  parent._snapshotCache.delete(snapshotGen);
  parent._snapshotCache.set(snapshotGen, entry);
  while (parent._snapshotCache.size > SNAPSHOT_DIFF_CACHE_LIMIT) {
    const oldestKey = parent._snapshotCache.keys().next().value;
    parent._snapshotCache.delete(oldestKey);
  }
}

function countRefs(node) {
  let count = 0;
  visitNodes(node, (candidate) => {
    if (candidate.ref) {
      count++;
    }
    return false;
  });
  return count;
}

function errorOutcome(outcome, detail = "") {
  const error = new Error(detail || outcome);
  error.outcome = outcome;
  return error;
}

export class BrandAgentParent extends JSWindowActorParent {
  constructor() {
    super();
    this._frames = new Map();
    this._snapshotGen = 0;
    this._lastSnapshotHash = "";
    this._lastSnapshotGen = 0;
    this._snapshotCache = new Map();
  }

  get topBrowsingContext() {
    try {
      return this.browsingContext?.top ?? this.browsingContext ?? null;
    } catch (ex) {
      return null;
    }
  }

  get agentJobOwnerId() {
    try {
      return numberOrZero(this.topBrowsingContext?.agentJobOwnerId);
    } catch (ex) {
      return 0;
    }
  }

  _assertAgentContext(context = {}) {
    const owner = this.agentJobOwnerId;
    if (!owner || (context.jobOwnerId && owner !== numberOrZero(context.jobOwnerId))) {
      throw errorOutcome("lease_revoked", "The browsing context is not leased to this agent job");
    }
    return owner;
  }

  receiveMessage({ name, data }) {
    if (name === "BrandAgent:PickerOpening" && BrandAgentManager.isWindowAuthorized(this.manager)) {
      BrandAgentFileBroker.notePickerOpening({
        jobOwnerId: this.agentJobOwnerId,
        leaseEpoch: data.leaseEpoch,
        actionId: data.actionId,
        browsingContextId: this.browsingContext.id,
        innerWindowId: this.manager.innerWindowId,
        principalOrigin: this.manager.documentPrincipal.origin,
      });
      return;
    }
    if (name === "BrandAgent:ConsoleEvent" && BrandAgentManager.isWindowAuthorized(this.manager)) {
      BrandAgentManager.noteConsoleEvent?.(this.browsingContext, data);
      return;
    }
    if (name === "BrandAgent:DOMContentLoaded" && BrandAgentManager.isWindowAuthorized(this.manager)) {
      BrandAgentManager.noteDomContentLoaded?.(this.browsingContext, data);
    }
  }

  async _query(command, args = {}) {
    try {
      if (!["ReleaseInput", "ClearPickerObserver", "CancelFetch"].includes(command) && !BrandAgentManager.isWindowAuthorized(this.manager)) {
        return { outcome: "lease_revoked", detail: "Document is outside this lease" };
      }
      return await this.sendQuery(`BrandAgent:${command}`, { ...args, jobOwnerId: this.agentJobOwnerId });
    } catch (ex) {
      return { outcome: args.ref || args.scope_ref ? "stale_ref" : "navigated", detail: ex?.message ?? String(ex) };
    }
  }

  async captureSnapshot({
    jobOwnerId = 0,
    leaseEpoch = 0,
    scope_ref = null,
    interactive_only = false,
    viewport_only = false,
    roles = null,
    fields = null,
    include_boxes = false,
    diff_from_gen = 0,
    max_nodes = DEFAULT_MAX_NODES,
    maxNodes = max_nodes,
    max_bytes = 24576,
    format = "json",
    pending_dialogs = [],
  } = {}) {
    this._assertAgentContext({ jobOwnerId, leaseEpoch });
    const scopeFrame = scope_ref && this._frameForRef(scope_ref);
    if (scope_ref && !scopeFrame?.actor) {
      return { outcome: "stale_ref" };
    }
    const snapshotGen = ++this._snapshotGen;
    const frames = new Map();
    let collected;
    try {
      collected = await this._collectTree(snapshotGen, frames, interactive_only, maxNodes, scopeFrame, scope_ref, leaseEpoch);
      if (scopeFrame && scopeFrame.actor !== this) {
        const metadata = await this._query("SnapshotMetadata");
        if (metadata.outcome) {
          return metadata;
        }
        Object.assign(collected, metadata);
      }
    } catch (error) {
      if (scope_ref && error.outcome) {
        return { outcome: error.outcome };
      }
      throw error;
    }
    for (const { actor } of frames.values()) {
      actor._frames = frames;
    }

    if (leaseEpoch && this._cacheLeaseEpoch && this._cacheLeaseEpoch !== leaseEpoch) {
      this._snapshotCache?.clear?.();
    }
    if (leaseEpoch) {
      this._cacheLeaseEpoch = leaseEpoch;
    }

    const effectiveMaxNodes = Number.isSafeInteger(maxNodes) && maxNodes >= 0 ? Math.min(maxNodes, 3000) : DEFAULT_MAX_NODES;
    let processed = processSnapshotTree(collected?.tree ?? null, {
      interactiveOnly: Boolean(interactive_only),
      viewportOnly: Boolean(viewport_only),
      viewport: collected?.viewport ?? null,
      roles: Array.isArray(roles) ? roles : null,
      includeBoxes: Boolean(include_boxes),
      fields: Array.isArray(fields) ? fields : null,
      maxNodes: effectiveMaxNodes,
    });
    const byteCap = Number.isSafeInteger(max_bytes) && max_bytes > 0 ? max_bytes : null;
    let byteTruncated = false;
    let compact = null;

    if (format === "compact") {
      compact = renderCompactTree(processed.tree, { maxBytes: byteCap });
    } else if (byteCap && processed.tree) {
      let currentLimit = effectiveMaxNodes;
      for (let attempt = 0; attempt < 12; attempt++) {
        const serializedBytes = snapshotTextEncoder.encode(JSON.stringify(processed.tree)).byteLength;
        if (serializedBytes <= byteCap || currentLimit <= 1) {
          if (serializedBytes > byteCap) {
            byteTruncated = true;
          }
          break;
        }
        byteTruncated = true;
        currentLimit = Math.max(1, Math.floor(currentLimit / 2));
        processed = processSnapshotTree(collected?.tree ?? null, {
          interactiveOnly: Boolean(interactive_only),
          viewportOnly: Boolean(viewport_only),
          viewport: collected?.viewport ?? null,
          roles: Array.isArray(roles) ? roles : null,
          includeBoxes: Boolean(include_boxes),
          fields: Array.isArray(fields) ? fields : null,
          maxNodes: currentLimit,
        });
      }
    }

    const refLines = compact ? compact.emittedRefLines : flattenRefLines(processed.tree);
    const refsCount = compact ? compact.emittedRefs : countRefs(processed.tree);
    const hash = compact ? compact.compactTree : stableSerialize(processed.tree);
    const pendingDialogs = Array.isArray(pending_dialogs) ? pending_dialogs : [];

    const requestedDiffGen = Number(diff_from_gen) || 0;
    const prevEntry = requestedDiffGen > 0 ? this._snapshotCache?.get?.(requestedDiffGen) ?? null : null;
    cacheSnapshotEntry(this, snapshotGen, { hash, refLines });
    this._lastSnapshotHash = hash;
    this._lastSnapshotGen = snapshotGen;

    if (prevEntry) {
      const diff = computeKeyedDiff(prevEntry.refLines, refLines);
      if (diff.unchanged && prevEntry.hash === hash) {
        return {
          snapshot_gen: snapshotGen,
          diff_from_gen: requestedDiffGen,
          unchanged: true,
          refs_count: refsCount,
          ...(pendingDialogs.length ? { pending_dialogs: pendingDialogs } : {}),
          ...(collected?.challenge ? { challenge: collected.challenge } : {}),
        };
      }
      const changes = diff.changes.length
        ? diff.changes
        : [{ op: "update", ref: "@document", line: formatCompactLine(processed.tree) }];
      return {
        snapshot_gen: snapshotGen,
        diff_from_gen: requestedDiffGen,
        unchanged: false,
        changes,
        refs_count: refsCount,
        url: collected?.url ?? "",
        title: collected?.title ?? "",
        ...(pendingDialogs.length ? { pending_dialogs: pendingDialogs } : {}),
        ...(collected?.challenge ? { challenge: collected.challenge } : {}),
      };
    }

    if (format === "compact") {
      return {
        snapshot_gen: snapshotGen,
        url: collected?.url ?? "",
        title: collected?.title ?? "",
        compact_tree: compact.compactTree,
        refs_count: refsCount,
        omitted: processed.omitted,
        pending_dialogs: pendingDialogs,
        truncated: Boolean(processed.truncated || collected?.truncated || compact.truncated),
        ...(collected?.challenge ? { challenge: collected.challenge } : {}),
        ...(requestedDiffGen > 0 ? { diff_cache_miss: true } : {}),
        viewport: collected?.viewport ?? null,
      };
    }

    return {
      snapshot_gen: snapshotGen,
      url: collected?.url ?? "",
      title: collected?.title ?? "",
      tree: processed.tree,
      refs_count: refsCount,
      omitted: processed.omitted,
      pending_dialogs: pendingDialogs,
      truncated: Boolean(processed.truncated || collected?.truncated || byteTruncated),
      ...(collected?.challenge ? { challenge: collected.challenge } : {}),
      ...(requestedDiffGen > 0 ? { diff_cache_miss: true } : {}),
      viewport: collected?.viewport ?? null,
    };
  }

  async collectAnnotations(context) {
    this._assertAgentContext(context);
    const { tree } = await this._collectTree(0, new Map(), true, 2400, null, null, context?.leaseEpoch ?? 0);
    const annotations = [];
    visitNodes(tree, node => {
      if (node.ref && node.interactive && node.box && !node.clipped) {
        annotations.push(node);
      }
      return false;
    });
    return annotations;
  }

  _collectTree(snapshotGen, frames, interactiveOnly, maxNodes, scopeFrame = null, scopeRef = null, leaseEpoch = 0) {
    const budget = Number.isSafeInteger(maxNodes)
      ? Math.max(0, Math.min(maxNodes, 3000))
      : DEFAULT_MAX_NODES;
    // Traverse beyond max_nodes so wrapper divs don't starve interactive controls
    // before post-compaction prioritization in processSnapshotTree (#21).
    const traversalBudget = budget === 0 ? 0 : Math.min(12000, Math.max(budget * 10, 2400));
    // Ancestor bindings still identify the embedding frames for hit testing.
    let ancestor = scopeFrame;
    while (ancestor?.parentFrameIndex != null) {
      const parent = this._frames.get(ancestor.parentFrameIndex);
      if (!parent || ancestor.browsingContext.parent !== parent.browsingContext) {
        throw errorOutcome("stale_ref");
      }
      if (!BrandAgentManager.isWindowAuthorized(parent.actor.manager)) {
        throw errorOutcome("lease_revoked", "Embedding document is outside this lease");
      }
      frames.set(parent.frameIndex, parent);
      ancestor = parent;
    }
    const frameIndex = scopeFrame?.frameIndex ?? 0;
    return (scopeFrame?.actor ?? this)._collectSnapshotFrame({
      frameIndex,
      scopeFrame,
      scopeRef,
      snapshotGen,
      leaseEpoch,
      parentInfo: null,
      frameMeta: null,
      clip: null,
      interactiveOnly,
      counter: { nextFrameIndex: frameIndex + 1, remaining: traversalBudget, previousGen: this._lastSnapshotGen },
      frames,
    });
  }

  async _collectSnapshotFrame({
    frameIndex,
    scopeFrame,
    scopeRef,
    snapshotGen,
    leaseEpoch = 0,
    parentInfo,
    frameMeta,
    clip,
    interactiveOnly,
    counter,
    frames,
  }) {
    const browsingContext = this.browsingContext;
    const localOffset = parentInfo && frameMeta
      ? {
          x: parentInfo.rootOffset.x + numberOrZero(frameMeta.box?.x ?? frameMeta.box?.left),
          y: parentInfo.rootOffset.y + numberOrZero(frameMeta.box?.y ?? frameMeta.box?.top),
        }
      : { x: 0, y: 0 };
    const frameBoxRoot = parentInfo && frameMeta
      ? {
          x: localOffset.x,
          y: localOffset.y,
          left: localOffset.x,
          top: localOffset.y,
          width: numberOrZero(frameMeta.box?.width),
          height: numberOrZero(frameMeta.box?.height),
          right: localOffset.x + numberOrZero(frameMeta.box?.width),
          bottom: localOffset.y + numberOrZero(frameMeta.box?.height),
        }
      : null;
    const ownClip = clip && frameBoxRoot ? intersectBox(clip, frameBoxRoot) : (frameBoxRoot ?? clip);
    const info = scopeFrame ? { ...scopeFrame, snapshotGen } : {
      frameIndex,
      actor: this,
      browsingContext,
      browsingContextId: browsingContext?.id ?? 0,
      parentFrameIndex: parentInfo?.frameIndex ?? null,
      snapshotGen,
      hostRef: frameMeta?.ref ?? null,
      frameBoxRoot,
      rootOffset: localOffset,
      clip: ownClip,
      innerWindowId: 0,
      principalOrigin: "",
    };
    frames.set(frameIndex, info);
    const maxNodes = counter.remaining;
    const local = await this._query("CaptureSnapshot", {
      firstElementIndex: 1,
      frameIndex,
      snapshotGen,
      previousGen: counter.previousGen,
      leaseEpoch,
      scopeRef,
      interactive_only: interactiveOnly,
      maxNodes,
    });
    if (local.outcome) {
      throw errorOutcome(local.outcome, local.detail);
    }
    counter.remaining -= local.nodes_visited;
    info.innerWindowId = numberOrZero(local.inner_window_id);
    info.principalOrigin = String(local.principal_origin ?? "");
    const tree = transformNode(local.tree, info.rootOffset.x, info.rootOffset.y, info.clip);
    let refsCount = numberOrZero(local.refs_count);
    let truncated = !!local.truncated;
    let childChallenge = null;
    const childContexts = Array.from(browsingContext?.children ?? []);
    const frameDescriptors = Array.isArray(local.frames) ? [...local.frames] : [];
    const usedDescriptors = new Set();

    for (const childContext of childContexts) {
      let descriptorIndex = frameDescriptors.findIndex((descriptor, index) =>
        !usedDescriptors.has(index) &&
        numberOrZero(descriptor.browsingContextId ?? descriptor.browsing_context_id) === numberOrZero(childContext.id) &&
        numberOrZero(childContext.id) !== 0,
      );
      if (counter.remaining <= 0) {
        truncated = true;
        break;
      }
      const descriptor = descriptorIndex >= 0 ? frameDescriptors[descriptorIndex] : null;
      if (descriptorIndex >= 0) {
        usedDescriptors.add(descriptorIndex);
      }
      if (!descriptor) {
        continue;
      }
      let childActor = null;
      try {
        childActor = childContext.currentWindowGlobal?.getActor?.("BrandAgent") ?? null;
      } catch (ex) {}
      if (!childActor || !BrandAgentManager.isWindowAuthorized(childActor.manager)) {
        truncated = true;
        continue;
      }
      const childFrameIndex = counter.nextFrameIndex++;
      try {
        const childCollected = await childActor._collectSnapshotFrame({
          frameIndex: childFrameIndex,
          snapshotGen,
          leaseEpoch,
          parentInfo: info,
          frameMeta: descriptor,
          clip: info.clip,
          interactiveOnly,
          counter,
          frames,
        });
        refsCount += numberOrZero(childCollected?.refs_count);
        truncated ||= !!childCollected?.truncated;
        if (!childChallenge && childCollected?.challenge) {
          childChallenge = childCollected.challenge;
        }
        this._attachFrameTree(tree, descriptor, childCollected?.tree);
      } catch (ex) {
        truncated = true;
      }
    }

    return {
      tree,
      refs_count: refsCount,
      truncated,
      challenge: local.challenge ?? childChallenge ?? null,
      url: local.url ?? "",
      title: local.title ?? "",
      viewport: local.viewport ?? null,
    };
  }

  _attachFrameTree(tree, descriptor, childTree) {
    if (!tree || !childTree) {
      return;
    }
    const ordinal = descriptor.ordinal;
    let host = null;
    visitNodes(tree, (node) => {
      if (node.frame_ordinal === ordinal || node.ref == descriptor.ref) {
        host = node;
        return true;
      }
      return false;
    });
    const frameNode = {
      role: "frame-document",
      name: childTree.name ?? "",
      frame_ordinal: ordinal,
      children: Array.isArray(childTree.children) ? childTree.children : [childTree],
    };
    if (host) {
      host.children = Array.isArray(host.children) ? host.children : [];
      host.children.push(frameNode);
    } else {
      tree.children = Array.isArray(tree.children) ? tree.children : [];
      tree.children.push(frameNode);
    }
  }

  _frameForRef(ref) {
    const parsed = parseFrameRef(ref);
    if (!parsed) {
      return null;
    }
    if (parsed.frameIndex == 0 && !this._frames.has(0)) {
      const info = {
        frameIndex: 0,
        actor: this,
        browsingContext: this.browsingContext,
        rootOffset: { x: 0, y: 0 },
        parentFrameIndex: null,
      };
      this._frames.set(0, info);
    }
    return this._frames.get(parsed.frameIndex) ?? null;
  }

  _targetFrame(params = {}) {
    const ref = params.ref ?? params.from_ref ?? null;
    if (!ref) {
      if (!this._frames.has(0)) {
        this._frames.set(0, {
          frameIndex: 0,
          actor: this,
          browsingContext: this.browsingContext,
          rootOffset: { x: 0, y: 0 },
          parentFrameIndex: null,
        });
      }
      return this._frames.get(0);
    }
    return this._frameForRef(ref);
  }

  async performInput(action, params = {}, context = {}) {
    try {
      this._assertAgentContext(context);
    } catch (ex) {
      return { outcome: "lease_revoked", detail: ex?.message ?? String(ex) };
    }
    const frameInfo = action === "drag"
      ? this._targetFrame({ ref: params.from_ref ?? params.to_ref })
      : this._targetFrame(params);
    if (!frameInfo?.actor) {
      return { outcome: "stale_ref", detail: "target frame is no longer available" };
    }
    if (action === "drag" && params.to_ref) {
      const endFrame = this._frameForRef(params.to_ref);
      if (!endFrame?.actor) {
        return { outcome: "stale_ref", detail: "destination frame is no longer available" };
      }
      if (frameInfo !== endFrame) {
        return { outcome: "cross_frame_drag" };
      }
    }
    return frameInfo.actor._performLocalInput(action, params, context, frameInfo);
  }

  async _performLocalInput(action, params = {}, context = {}, frameInfo = null) {
    frameInfo ??= this._frames.get(params.frame_index ?? 0) ?? null;
    const mouseActions = new Set(["click", "hover", "drag", "scroll"]);
    const command = {
      click: "Click",
      hover: "Hover",
      drag: "Drag",
      scroll: "Scroll",
      fill: "Fill",
      press_sequentially: "PressSequentially",
      insert_text: "InsertText",
      press_key: "PressKey",
      select_option: "SelectOption",
    }[action];
    if (!command) {
      return { outcome: "unsupported", detail: `unsupported input action ${action}` };
    }

    const localParams = {
      ...params,
      expectedSnapshotGen: context.snapshotGen ?? 0,
      leaseEpoch: context.leaseEpoch ?? 0,
    };
    if (action === "scroll" && params.ref == null && params.x == null && params.y == null) {
      localParams.useViewportCenter = true;
    }
    if (mouseActions.has(action)) {
      const prepareArgs = action == "drag"
        ? { ref: params.from_ref ?? null, x: params.from_x, y: params.from_y, expectedSnapshotGen: context.snapshotGen ?? 0, leaseEpoch: context.leaseEpoch ?? 0 }
        : { ref: params.ref ?? null, x: params.x, y: params.y, useViewportCenter: localParams.useViewportCenter, expectedSnapshotGen: context.snapshotGen ?? 0, leaseEpoch: context.leaseEpoch ?? 0 };
      const prepared = await this._query("PrepareTarget", prepareArgs);
      if (prepared.outcome != "ready") {
        return prepared;
      }
      const chain = await this._verifyAncestorHitChain(frameInfo, prepared.x, prepared.y, context.leaseEpoch ?? 0);
      if (chain.outcome != "ready") {
        return chain;
      }
      if (action == "drag") {
        const end = await this._query("PrepareTarget", {
          ref: params.to_ref ?? null,
          x: params.to_x,
          y: params.to_y,
          expectedSnapshotGen: context.snapshotGen ?? 0,
          leaseEpoch: context.leaseEpoch ?? 0,
        });
        if (end.outcome != "ready") {
          return end;
        }
        const endChain = await this._verifyAncestorHitChain(frameInfo, end.x, end.y, context.leaseEpoch ?? 0);
        if (endChain.outcome != "ready") {
          return endChain;
        }
        localParams.verifiedEnd = { x: end.x, y: end.y };
      }
      localParams.verifiedStart = { x: prepared.x, y: prepared.y };
    }
    const grant = context.chooserGrant;
    if (grant) {
      const identity = { actionId: grant.actionId, leaseEpoch: context.leaseEpoch, expiresAt: grant.expiresAt };
      try {
        const armed = await this._query("ArmPickerObserver", identity);
        if (armed.outcome !== "ready") {
          return armed;
        }
        const clicked = await this._query(command, localParams);
        if (clicked.outcome !== "done") {
          return clicked;
        }
        return await grant.consumed ? clicked : { outcome: "chooser_cancelled", files: [] };
      } finally {
        await this._query("ClearPickerObserver", identity);
      }
    }
    const result = await this._query(command, localParams);
    if (result?.outcome == "stale_ref") {
      return { outcome: "stale_ref" };
    }
    return result ?? { outcome: "input_failed", detail: "no response from content actor" };
  }

  async _verifyAncestorHitChain(frameInfo, x, y, leaseEpoch = 0) {
    if (!frameInfo) {
      return { outcome: "ready" };
    }
    let current = frameInfo;
    while (current?.parentFrameIndex != null) {
      const parentInfo = this._frames.get(current.parentFrameIndex);
      if (!parentInfo?.actor || current.browsingContext.parent !== parentInfo.browsingContext) {
        return { outcome: "stale_ref", detail: "ancestor frame changed" };
      }
      const verification = await parentInfo.actor._query("VerifyFrameHit", {
        browsingContextId: current.browsingContextId,
        ref: current.hostRef,
        expectedSnapshotGen: parentInfo.snapshotGen,
        leaseEpoch,
        x, y,
      });
      if (verification?.outcome !== "ready") {
        return verification ?? { outcome: "stale_ref" };
      }
      x = verification.x;
      y = verification.y;
      current = parentInfo;
    }
    return { outcome: "ready" };
  }

  async inspectRef(params = {}, context = {}) {
    try {
      this._assertAgentContext(context);
    } catch (ex) {
      return { outcome: "lease_revoked", detail: ex?.message ?? String(ex) };
    }
    const frameInfo = this._targetFrame(params);
    if (!frameInfo?.actor) {
      return { outcome: "stale_ref" };
    }
    const result = await frameInfo.actor._query("InspectRef", {
      ...params,
      expectedSnapshotGen: context.snapshotGen ?? 0,
      leaseEpoch: context.leaseEpoch ?? 0,
    });
    if (result.box && params.scrollIntoView) {
      let current = frameInfo;
      while (current.parentFrameIndex != null) {
        const parent = this._frames.get(current.parentFrameIndex);
        if (!parent || current.browsingContext.parent !== parent.browsingContext) {
          return { outcome: "stale_ref" };
        }
        const projected = await parent.actor._query("ProjectFrameBox", {
          browsingContextId: current.browsingContextId,
          ref: current.hostRef,
          expectedSnapshotGen: parent.snapshotGen,
          leaseEpoch: context.leaseEpoch ?? 0,
          box: result.box,
        });
        if (projected.outcome !== "ready") {
          return projected;
        }
        result.box = projected.box;
        current = parent;
      }
    } else if (result.box) {
      result.box = translatedBox(result.box, frameInfo.rootOffset.x, frameInfo.rootOffset.y);
    }
    return result;
  }

  async extractPage(params, context) {
    try {
      this._assertAgentContext(context);
    } catch {
      return { outcome: "lease_revoked" };
    }
    let actor = this;
    if (params.scope_ref) {
      const frame = this._frameForRef(params.scope_ref);
      if (!frame?.actor || (frame.innerWindowId &&
          frame.browsingContext.currentWindowGlobal?.innerWindowId !== frame.innerWindowId)) {
        return { outcome: "stale_ref" };
      }
      actor = frame.actor;
    }
    return actor._query("ExtractPage", {
      ...params,
      expectedSnapshotGen: context.snapshotGen ?? 0,
      leaseEpoch: context.leaseEpoch ?? 0,
    });
  }

  async fetchPage(params, context) {
    try {
      this._assertAgentContext(context);
    } catch {
      return { outcome: "lease_revoked" };
    }
    return this._query("FetchPage", {
      ...params, allowedOrigins: context.allowedOrigins,
      expiresAt: context.expiresAt, userContextId: context.userContextId,
    });
  }

  async cancelFetch(context) {
    try {
      this._assertAgentContext(context);
    } catch {
      return { outcome: "lease_revoked" };
    }
    return this._query("CancelFetch");
  }

  async pageState(params = {}, context = {}) {
    try {
      this._assertAgentContext(context);
    } catch (ex) {
      return { outcome: "lease_revoked", detail: ex?.message ?? String(ex) };
    }
    const frameInfo = this._targetFrame(params);
    if (!frameInfo?.actor || (params.ref && frameInfo.innerWindowId &&
        frameInfo.browsingContext.currentWindowGlobal?.innerWindowId !== frameInfo.innerWindowId)) {
      return { outcome: "stale_ref" };
    }
    return frameInfo.actor._query("PageState", {
      ...params,
      expectedSnapshotGen: context.snapshotGen ?? 0,
      leaseEpoch: context.leaseEpoch ?? 0,
    });
  }

  async matchSelector(params = {}, context = {}) {
    try {
      this._assertAgentContext(context);
    } catch (ex) {
      return { outcome: "lease_revoked", matched: false, detail: ex?.message ?? String(ex) };
    }
    const snapshotGen = context.snapshotGen ?? 0;
    // If in_ref targets a specific frame, evaluate directly in that frame.
    if (params.in_ref && params.in_ref !== "body") {
      const frameInfo = this._frameForRef(params.in_ref);
      if (!frameInfo?.actor) {
        return { outcome: "stale_ref", matched: false };
      }
      return frameInfo.actor._query("MatchSelector", {
        ...params,
        frameIndex: frameInfo.frameIndex,
        expectedSnapshotGen: snapshotGen,
        leaseEpoch: context.leaseEpoch ?? 0,
      });
    }

    // Ensure top frame is registered at index 0.
    if (!this._frames.has(0)) {
      this._frames.set(0, {
        frameIndex: 0,
        actor: this,
        browsingContext: this.browsingContext,
        browsingContextId: this.browsingContext?.id ?? 0,
        snapshotGen,
        hostRef: null,
        rootOffset: { x: 0, y: 0 },
        parentFrameIndex: null,
      });
    }

    const candidates = [{ frameIndex: 0, actor: this }];
    const seenContexts = new Set([this.browsingContext]);
    let nextFrameIndex = Math.max(1, ...Array.from(this._frames.keys()).map(k => Number(k) + 1));

    const enqueueChildren = async (bc, parentIdx, parentActor) => {
      for (const child of Array.from(bc?.children ?? [])) {
        if (!child || seenContexts.has(child)) {
          continue;
        }
        seenContexts.add(child);
        let childActor = null;
        try {
          childActor = child.currentWindowGlobal?.getActor?.("BrandAgent") ?? null;
        } catch {}
        if (!childActor || !BrandAgentManager.isWindowAuthorized(childActor.manager)) {
          continue;
        }
        let existingIdx = null;
        for (const [idx, info] of this._frames.entries()) {
          if (info.browsingContext === child && info.actor === childActor && info.hostRef) {
            existingIdx = idx;
            break;
          }
        }
        let idx = existingIdx;
        if (idx == null) {
          const parentInfo = this._frames.get(parentIdx);
          const bound = await parentActor._query("BindFrameElement", {
            browsingContextId: child.id ?? 0,
            frameIndex: parentIdx,
            expectedSnapshotGen: parentInfo?.snapshotGen ?? snapshotGen,
            firstElementIndex: 1,
            leaseEpoch: context.leaseEpoch ?? 0,
          });
          if (bound?.outcome !== "ready" || !bound.hostRef) {
            continue;
          }
          idx = nextFrameIndex++;
          const parentOffset = parentInfo?.rootOffset ?? { x: 0, y: 0 };
          const localOffset = {
            x: parentOffset.x + numberOrZero(bound.box?.x ?? bound.box?.left),
            y: parentOffset.y + numberOrZero(bound.box?.y ?? bound.box?.top),
          };
          this._frames.set(idx, {
            frameIndex: idx,
            actor: childActor,
            browsingContext: child,
            browsingContextId: child.id ?? 0,
            parentFrameIndex: parentIdx,
            snapshotGen,
            hostRef: bound.hostRef,
            rootOffset: localOffset,
            innerWindowId: numberOrZero(child.currentWindowGlobal?.innerWindowId),
            principalOrigin: String(child.currentWindowGlobal?.documentPrincipal?.origin ?? ""),
          });
        }
        childActor._frames = this._frames;
        candidates.push({ frameIndex: idx, actor: childActor });
        await enqueueChildren(child, idx, childActor);
      }
    };
    await enqueueChildren(this.browsingContext, 0, this);

    const negState = params.state === "hidden" || params.state === "detached";
    let lastMeta = { outcome: "ready", matched: false, url: "", title: "", ready_state: "" };
    for (const candidate of candidates) {
      const res = await candidate.actor._query("MatchSelector", {
        ...params,
        frameIndex: candidate.frameIndex,
        expectedSnapshotGen: snapshotGen,
        firstElementIndex: 1,
        leaseEpoch: context.leaseEpoch ?? 0,
      });
      if (candidate.frameIndex === 0 && res?.outcome === "ready") {
        lastMeta = res;
      }
      if (res?.outcome !== "ready") {
        continue;
      }
      if (negState) {
        if (!res.matched) {
          return { ...lastMeta, matched: false };
        }
      } else if (res.matched) {
        return res;
      }
    }
    return negState ? { ...lastMeta, matched: true } : lastMeta;
  }

  async findElements(params = {}, context = {}) {
    try {
      this._assertAgentContext(context);
    } catch (ex) {
      return { outcome: "lease_revoked", matches: [], detail: ex?.message ?? String(ex) };
    }
    const snapshotGen = context.snapshotGen ?? 0;
    const leaseEpoch = context.leaseEpoch ?? 0;
    const limit = Math.max(1, Math.min(100, Math.floor(Number(params.limit) || 10)));

    if (!this._frames.has(0)) {
      this._frames.set(0, {
        frameIndex: 0,
        actor: this,
        browsingContext: this.browsingContext,
        browsingContextId: this.browsingContext?.id ?? 0,
        snapshotGen,
        hostRef: null,
        rootOffset: { x: 0, y: 0 },
        parentFrameIndex: null,
      });
    }

    const candidates = [{ frameIndex: 0, actor: this }];
    const seenContexts = new Set([this.browsingContext]);
    let nextFrameIndex = Math.max(1, ...Array.from(this._frames.keys()).map(k => Number(k) + 1));

    const enqueueChildren = async (bc, parentIdx, parentActor) => {
      for (const child of Array.from(bc?.children ?? [])) {
        if (!child || seenContexts.has(child)) {
          continue;
        }
        seenContexts.add(child);
        let childActor = null;
        try {
          childActor = child.currentWindowGlobal?.getActor?.("BrandAgent") ?? null;
        } catch {}
        if (!childActor || !BrandAgentManager.isWindowAuthorized(childActor.manager)) {
          continue;
        }
        let existingIdx = null;
        for (const [idx, info] of this._frames.entries()) {
          if (info.browsingContext === child && info.actor === childActor && info.hostRef) {
            existingIdx = idx;
            break;
          }
        }
        let idx = existingIdx;
        if (idx == null) {
          const parentInfo = this._frames.get(parentIdx);
          const bound = await parentActor._query("BindFrameElement", {
            browsingContextId: child.id ?? 0,
            frameIndex: parentIdx,
            expectedSnapshotGen: parentInfo?.snapshotGen ?? snapshotGen,
            firstElementIndex: 1,
            leaseEpoch,
          });
          if (bound?.outcome !== "ready" || !bound.hostRef) {
            continue;
          }
          idx = nextFrameIndex++;
          const parentOffset = parentInfo?.rootOffset ?? { x: 0, y: 0 };
          this._frames.set(idx, {
            frameIndex: idx,
            actor: childActor,
            browsingContext: child,
            browsingContextId: child.id ?? 0,
            parentFrameIndex: parentIdx,
            snapshotGen,
            hostRef: bound.hostRef,
            rootOffset: {
              x: parentOffset.x + numberOrZero(bound.box?.x ?? bound.box?.left),
              y: parentOffset.y + numberOrZero(bound.box?.y ?? bound.box?.top),
            },
            innerWindowId: numberOrZero(child.currentWindowGlobal?.innerWindowId),
            principalOrigin: String(child.currentWindowGlobal?.documentPrincipal?.origin ?? ""),
          });
        }
        childActor._frames = this._frames;
        candidates.push({ frameIndex: idx, actor: childActor });
        await enqueueChildren(child, idx, childActor);
      }
    };
    await enqueueChildren(this.browsingContext, 0, this);

    const allMatches = [];
    for (const candidate of candidates) {
      const remaining = limit - allMatches.length;
      if (remaining <= 0) {
        break;
      }
      const res = await candidate.actor._query("FindElements", {
        ...params,
        limit: remaining,
        frameIndex: candidate.frameIndex,
        expectedSnapshotGen: snapshotGen,
        leaseEpoch,
      });
      if (candidate.frameIndex === 0 && res?.outcome === "lease_revoked") {
        return { outcome: "lease_revoked", detail: res.detail ?? "lease revoked" };
      }
      if (res?.outcome === "ready" && Array.isArray(res.matches)) {
        for (const item of res.matches) {
          allMatches.push(item);
          if (allMatches.length >= limit) {
            break;
          }
        }
      }
    }
    return { matches: allMatches };
  }

  async scrollDimensions(context = {}) {
    try {
      this._assertAgentContext(context);
      return await this._query("ScrollDimensions", {});
    } catch (ex) {
      return { outcome: "lease_revoked", detail: ex?.message ?? String(ex) };
    }
  }

  async evaluateScript(params = {}, context = {}) {
    try {
      this._assertAgentContext(context);
    } catch (ex) {
      return { outcome: "lease_revoked", detail: ex?.message ?? String(ex) };
    }
    let actor = this;
    const frameRef = params.frame_ref ?? params.args?.ref ?? null;
    if (frameRef) {
      const frame = this._frameForRef(frameRef);
      if (!frame?.actor || (frame.innerWindowId &&
          frame.browsingContext.currentWindowGlobal?.innerWindowId !== frame.innerWindowId)) {
        return { outcome: "stale_ref" };
      }
      actor = frame.actor;
    }
    return actor._query("EvaluateScript", {
      expression: params.expression,
      args: params.args ?? null,
      world: params.world ?? "isolated",
      timeout_ms: params.timeout_ms ?? 5000,
      max_result_bytes: params.max_result_bytes ?? 20000,
      expectedSnapshotGen: context.snapshotGen ?? 0,
      leaseEpoch: context.leaseEpoch ?? 0,
    });
  }

  async inspectSecretTarget(params = {}, context = {}) {
    try {
      this._assertAgentContext(context);
    } catch (ex) {
      return { outcome: "lease_revoked", detail: ex?.message ?? String(ex) };
    }
    const frameInfo = this._targetFrame(params);
    if (!frameInfo?.actor) {
      return { outcome: "stale_ref" };
    }
    return frameInfo.actor._query("InspectSecretTarget", {
      ref: params.ref,
      expectedSnapshotGen: context.snapshotGen ?? 0,
      leaseEpoch: context.leaseEpoch ?? 0,
    });
  }

  async fillSecretValue(params = {}, context = {}) {
    try {
      this._assertAgentContext(context);
    } catch (ex) {
      return { outcome: "lease_revoked", detail: ex?.message ?? String(ex) };
    }
    const frameInfo = this._targetFrame(params);
    if (!frameInfo?.actor) {
      return { outcome: "stale_ref" };
    }
    return frameInfo.actor._query("FillSecretValue", {
      ref: params.ref,
      field: params.field ?? "password",
      secret_value: params.secret_value,
      expected_origin: params.expected_origin,
      expected_inner_window_id: params.expected_inner_window_id ?? 0,
      submit: Boolean(params.submit),
      expectedSnapshotGen: context.snapshotGen ?? 0,
      leaseEpoch: context.leaseEpoch ?? 0,
    });
  }

  async detectChallenge(context = {}) {
    try {
      this._assertAgentContext(context);
      return await this._query("DetectChallenge", {});
    } catch {
      return { outcome: "ready", challenge: null };
    }
  }

  async directUpload(params = {}, context = {}) {
    try {
      this._assertAgentContext(context);
    } catch (ex) {
      return { outcome: "lease_revoked", detail: ex?.message ?? String(ex) };
    }
    const frameInfo = this._targetFrame(params);
    if (!frameInfo?.actor) {
      return { outcome: "stale_ref" };
    }
    return frameInfo.actor._query("DirectUpload", {
      ...params,
      expectedSnapshotGen: context.snapshotGen ?? 0,
      leaseEpoch: context.leaseEpoch ?? 0,
    });
  }

  async releaseInput(context = {}) {
    const results = [];
    const actors = new Set([this, ...Array.from(this._frames.values(), (frame) => frame.actor)].filter(Boolean));
    for (const actor of actors) {
      try {
        actor._assertAgentContext?.(context);
        results.push(await actor._query("ReleaseInput", {}));
      } catch (ex) {
        results.push({ outcome: "input_failed", detail: ex?.message ?? String(ex) });
      }
    }
    return results.every((result) => !result?.outcome || result.outcome == "done")
      ? { outcome: "done" }
      : { outcome: "input_failed", detail: "one or more frames did not release input cleanly" };
  }
}
