import {
  parseFrameRef,
} from "resource:///modules/brandbrowser/core/BrandAgentProtocol.mjs";
import {
  computeKeyedDiff,
  flattenRefLines,
  formatCompactForms,
  processSnapshotTree,
  renderCompactTree,
} from "resource:///modules/brandbrowser/core/BrandAgentSnapshot.mjs";

import {
  detectChallengeFromFrames,
  detectChallengeFromSignals,
} from "resource:///modules/brandbrowser/core/BrandAgentChallenges.mjs";
import { BrandAgentFileBroker } from "resource:///modules/brandbrowser/BrandAgentFileBroker.sys.mjs";
import { BrandAgentManager } from "resource:///modules/brandbrowser/BrandAgentManager.sys.mjs";

const DEFAULT_MAX_NODES = 400;
const SNAPSHOT_DIFF_CACHE_LIMIT = 4;
const snapshotTextEncoder = new TextEncoder();
const refCountersByTopBC = new WeakMap();

function refCountersFor(topBC, fallback) {
  if (topBC && typeof topBC === "object") {
    let counters = refCountersByTopBC.get(topBC);
    if (!counters) {
      counters = { nextElementIndex: 1, nextFrameIndex: 1, frameIndices: new Map() };
      refCountersByTopBC.set(topBC, counters);
    }
    if (!(counters.frameIndices instanceof Map)) {
      counters.frameIndices = new Map();
    }
    return counters;
  }
  if (fallback && typeof fallback === "object" && !(fallback.frameIndices instanceof Map)) {
    fallback.frameIndices = new Map();
  }
  return fallback;
}

function appendLimited(target, items, limit) {
  if (Array.isArray(items) && target.length < limit) {
    target.push(...items.slice(0, limit - target.length));
  }
}

function serializedBytes(value) {
  return snapshotTextEncoder.encode(JSON.stringify(value)).byteLength;
}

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


function isExpectedActorLookupError(error) {
  const text = `${error?.name ?? ""} ${error?.message ?? error ?? ""}`;
  return /InvalidStateError|cannot send at the moment|ActorDestroyed|NoSuchActor|dead object|actor.*(?:destroy|gone|missing)|not[_ ]initialized|not available|browsing context.*(?:closed|destroyed)|NS_ERROR_DOM_INVALID_STATE_ERR|NS_ERROR_NOT_INITIALIZED|NS_ERROR_NOT_AVAILABLE|NS_ERROR_ILLEGAL_VALUE/iu.test(text);
}

class ImmutableFrameMap extends Map {
  constructor(entries = []) {
    super();
    for (const [key, value] of entries instanceof Map ? entries.entries() : entries) {
      const frozenValue = value && typeof value === "object"
        ? Object.freeze({
            ...value,
            rootOffset: value.rootOffset ? Object.freeze({ ...value.rootOffset }) : value.rootOffset,
            frameBoxRoot: value.frameBoxRoot ? Object.freeze({ ...value.frameBoxRoot }) : value.frameBoxRoot,
            clip: value.clip ? Object.freeze({ ...value.clip }) : value.clip,
          })
        : value;
      super.set(key, frozenValue);
    }
    Object.freeze(this);
  }
  set() { throw new TypeError("discovered frame Map is immutable"); }
  delete() { throw new TypeError("discovered frame Map is immutable"); }
  clear() { throw new TypeError("discovered frame Map is immutable"); }
}

export class BrandAgentParent extends JSWindowActorParent {
  constructor() {
    super();
    this._frames = new Map();
    this._snapshotGen = 0;
    this._lastSnapshotHash = "";
    this._lastSnapshotGen = 0;
    this._snapshotCache = new Map();
    this._fallbackRefCounters = { nextElementIndex: 1, nextFrameIndex: 1, frameIndices: new Map() };
  }

  _refCounters() {
    return refCountersFor(this.topBrowsingContext, this._fallbackRefCounters);
  }

  _stableFrameIndex(childContext, childActor, refCounters, usedFrameIndices, seedFrames) {
    const browsingContextId = numberOrZero(childContext?.id);
    const innerWindowId = numberOrZero(childContext?.currentWindowGlobal?.innerWindowId);
    const identityKey = browsingContextId > 0 && innerWindowId > 0
      ? `${browsingContextId}:${innerWindowId}`
      : null;
    const used = usedFrameIndices instanceof Set ? usedFrameIndices : new Set();
    let frameIndex = null;

    if (identityKey && refCounters.frameIndices?.has(identityKey)) {
      const mapped = Number(refCounters.frameIndices.get(identityKey));
      if (Number.isSafeInteger(mapped) && mapped > 0 && !used.has(mapped)) {
        frameIndex = mapped;
      }
    }

    if (frameIndex == null) {
      for (const [idx, info] of seedFrames?.entries?.() ?? []) {
        const numericIndex = Number(idx);
        if (!Number.isSafeInteger(numericIndex) || numericIndex <= 0 || used.has(numericIndex)) {
          continue;
        }
        if (info?.browsingContext !== childContext || info?.actor !== childActor) {
          continue;
        }
        const seededInnerWindowId = numberOrZero(info.innerWindowId);
        if (seededInnerWindowId && seededInnerWindowId !== innerWindowId) {
          continue;
        }
        frameIndex = numericIndex;
        break;
      }
    }

    if (frameIndex == null) {
      let next = Math.max(1, numberOrZero(refCounters.nextFrameIndex));
      while (used.has(next)) {
        next++;
      }
      frameIndex = next;
    }
    refCounters.nextFrameIndex = Math.max(numberOrZero(refCounters.nextFrameIndex), frameIndex + 1);
    if (identityKey) {
      refCounters.frameIndices.set(identityKey, frameIndex);
    }
    return frameIndex;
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


  _describeBlockedFrame(childContext, descriptor = null, { reason = null, hint = null } = {}) {
    const global = childContext?.currentWindowGlobal;
    const docSpec = global?.documentURI?.spec || "";
    const spec = (docSpec && docSpec !== "about:blank") ? docSpec : (descriptor?.src || descriptor?.hostSrc || docSpec || "");
    const sandboxed = spec === "about:srcdoc" && global?.documentPrincipal?.isNullPrincipal;
    let origin = sandboxed ? "null" : "opaque";
    let sanitizedUrl = null;
    try {
      const url = new URL(spec);
      if (url.protocol === "https:" || url.protocol === "http:") {
        origin = url.origin;
        sanitizedUrl = origin + url.pathname;
        // Keep only the passive badge signal for internal challenge detection.
        const path = url.pathname.toLowerCase();
        if (path.includes("/recaptcha") && path.includes("/anchor") &&
            url.searchParams.get("size")?.toLowerCase() === "invisible") {
          sanitizedUrl += "?size=invisible";
        }
      }
    } catch {}
    const effectiveReason = reason ?? (sandboxed ? "sandboxed_srcdoc" : "origin_not_allowed");
    const effectiveHint = hint ?? (effectiveReason === "frame_not_allowed"
      ? "Add origin to frame_allow and navigate_allow via brand policy."
      : "Add origin to navigate_allow via brand policy (frame_allow permits rendering only).");
    return {
      ref: descriptor?.ref ?? descriptor?.hostRef ?? "",
      origin,
      reason: effectiveReason,
      hint: effectiveHint,
      sanitizedUrl,
    };
  }

  _blockedSubframePolicy(childContext, hostSrc, hasSrcdoc = false) {
    if (hasSrcdoc || !/^https?:\/\//iu.test(String(hostSrc ?? ""))) {
      return null;
    }
    const docSpec = String(childContext?.currentWindowGlobal?.documentURI?.spec ?? "");
    if (docSpec && docSpec !== "about:blank" && !docSpec.startsWith("about:neterror")) {
      return null;
    }
    if (typeof BrandAgentManager.isSubframeUrlAllowed !== "function") {
      return null;
    }
    const policy = BrandAgentManager.isSubframeUrlAllowed(this.manager, hostSrc);
    if (!policy) return null;
    if (!policy.renderAllowed) {
      return {
        reason: "frame_not_allowed",
        hint: "Add origin to frame_allow and navigate_allow via brand policy.",
      };
    }
    if (!policy.domAllowed) {
      return {
        reason: "origin_not_allowed",
        hint: "Add origin to navigate_allow via brand policy (frame_allow permits rendering only).",
      };
    }
    return null;
  }

  /**
   * Discover same-process child frames into a per-call immutable Map. The map
   * is seeded from the stable snapshot cache but never aliases or mutates it;
   * callers explicitly adopt entries they need for follow-up mutation lanes.
   */
  async discoverChildFrames(rootBC = this.browsingContext, {
    snapshotGen = 0,
    leaseEpoch = 0,
    seedFrames = null,
    blockedOut = null,
    blockedSrcsOut = null,
  } = {}) {
    // Reuse indices, never cached authorization. Only reachable, authorized
    // descendants of this document belong in the returned map.
    const seed = new Map(seedFrames ?? this._frames);
    const frames = new Map();
    if (seed.has(0)) {
      frames.set(0, seed.get(0));
    } else {
      frames.set(0, {
        frameIndex: 0,
        actor: this,
        browsingContext: rootBC,
        browsingContextId: rootBC?.id ?? 0,
        snapshotGen,
        hostRef: null,
        rootOffset: { x: 0, y: 0 },
        parentFrameIndex: null,
      });
    }
    const seenContexts = new Set([rootBC]);
    const refCounters = this._refCounters();
    const usedFrameIndices = new Set(frames.keys());
    let nextFrameIndex = Math.max(
      numberOrZero(refCounters.nextFrameIndex),
      1,
      ...Array.from(seed.keys()).map(k => Number(k) + 1),
    );
    refCounters.nextFrameIndex = Math.max(numberOrZero(refCounters.nextFrameIndex), nextFrameIndex);

    const visit = async (bc, parentIdx, parentActor) => {
      for (const child of Array.from(bc?.children ?? [])) {
        if (!child || seenContexts.has(child)) {
          continue;
        }
        seenContexts.add(child);
        let childActor = null;
        try {
          childActor = child.currentWindowGlobal?.getActor?.("BrandAgent") ?? null;
        } catch (ex) {
          if (!isExpectedActorLookupError(ex)) {
            throw ex;
          }
        }
        if (!childActor || !BrandAgentManager.isWindowAuthorized(childActor.manager)) {
          if (blockedOut || blockedSrcsOut) {
            let descriptor = null;
            const docSpec = String(child.currentWindowGlobal?.documentURI?.spec ?? "");
            if (!docSpec || docSpec === "about:blank") {
              try {
                const parentInfo = frames.get(parentIdx);
                const bound = await parentActor._query("BindFrameElement", {
                  browsingContextId: child.id ?? 0,
                  frameIndex: parentIdx,
                  expectedSnapshotGen: parentInfo?.snapshotGen ?? snapshotGen,
                  firstElementIndex: 1,
                  leaseEpoch,
                });
                if (bound?.outcome === "ready") {
                  descriptor = bound;
                }
              } catch {}
            }
            const policyOverride = descriptor
              ? this._blockedSubframePolicy(child, descriptor.hostSrc, descriptor.hasSrcdoc)
              : null;
            const { sanitizedUrl, ...entry } = this._describeBlockedFrame(child, descriptor, policyOverride ?? {});
            if (blockedOut && blockedOut.length < 16) blockedOut.push(entry);
            if (sanitizedUrl) blockedSrcsOut?.push(sanitizedUrl);
          }
          continue;
        }
        refCounters.nextFrameIndex = Math.max(numberOrZero(refCounters.nextFrameIndex), nextFrameIndex);
        const stableFrameIndex = this._stableFrameIndex(child, childActor, refCounters, usedFrameIndices, seed);
        nextFrameIndex = Math.max(nextFrameIndex, numberOrZero(refCounters.nextFrameIndex), stableFrameIndex + 1);
        let frameIndex = null;
        for (const [idx, info] of seed.entries()) {
          if (Number(idx) !== stableFrameIndex) {
            continue;
          }
          if (info.browsingContext === child && info.actor === childActor && info.hostRef &&
              (!info.innerWindowId || info.innerWindowId === child.currentWindowGlobal?.innerWindowId)) {
            const seedBlocked = this._blockedSubframePolicy(child, info.hostSrc, info.hasSrcdoc);
            if (seedBlocked) {
              if (blockedOut || blockedSrcsOut) {
                const { sanitizedUrl, ...entry } = this._describeBlockedFrame(child, info, seedBlocked);
                if (blockedOut && blockedOut.length < 16) blockedOut.push(entry);
                if (sanitizedUrl) blockedSrcsOut?.push(sanitizedUrl);
              }
              frameIndex = -1;
              break;
            }
            if (!leaseEpoch || !info.leaseEpoch || info.leaseEpoch === leaseEpoch) {
              frames.set(stableFrameIndex, info);
              usedFrameIndices.add(stableFrameIndex);
              frameIndex = stableFrameIndex;
            }
            break;
          }
        }
        if (frameIndex === -1) {
          continue;
        }
        if (frameIndex == null) {
          const parentInfo = frames.get(parentIdx);
          let bound = null;
          try {
            bound = await parentActor._query("BindFrameElement", {
              browsingContextId: child.id ?? 0,
              frameIndex: parentIdx,
              expectedSnapshotGen: parentInfo?.snapshotGen ?? snapshotGen,
              firstElementIndex: 1,
              leaseEpoch,
            });
          } catch (ex) {
            if (!isExpectedActorLookupError(ex)) {
              throw ex;
            }
            continue;
          }
          if (bound?.outcome !== "ready" || !bound.hostRef) {
            continue;
          }
          // When AgentContentPolicy rejects an unauthorized cross-origin iframe,
          // Gecko keeps the frame at about:blank with the parent's principal.
          // Detect that via the host iframe's src so blocked frames are always
          // reported and never falsely counted in frames.ok.
          const blockedPolicy = this._blockedSubframePolicy(child, bound.hostSrc, bound.hasSrcdoc);
          if (blockedPolicy) {
            if (blockedOut || blockedSrcsOut) {
              const { sanitizedUrl, ...entry } = this._describeBlockedFrame(child, bound, blockedPolicy);
              if (blockedOut && blockedOut.length < 16) blockedOut.push(entry);
              if (sanitizedUrl) blockedSrcsOut?.push(sanitizedUrl);
            }
            continue;
          }
          frameIndex = stableFrameIndex;
          usedFrameIndices.add(frameIndex);
          refCounters.nextFrameIndex = Math.max(numberOrZero(refCounters.nextFrameIndex), frameIndex + 1, nextFrameIndex);
          const parentOffset = parentInfo?.rootOffset ?? { x: 0, y: 0 };
          frames.set(frameIndex, {
            frameIndex,
            actor: childActor,
            browsingContext: child,
            browsingContextId: child.id ?? 0,
            parentFrameIndex: parentIdx,
            snapshotGen,
            leaseEpoch,
            hostRef: bound.hostRef,
            hostSrc: bound.hostSrc ?? "",
            hasSrcdoc: Boolean(bound.hasSrcdoc),
            rootOffset: {
              x: parentOffset.x + numberOrZero(bound.box?.x ?? bound.box?.left),
              y: parentOffset.y + numberOrZero(bound.box?.y ?? bound.box?.top),
            },
            innerWindowId: numberOrZero(child.currentWindowGlobal?.innerWindowId),
            principalOrigin: String(child.currentWindowGlobal?.documentPrincipal?.origin ?? ""),
          });
        }
        await visit(child, frameIndex, childActor);
      }
    };
    await visit(rootBC, 0, this);
    refCounters.nextFrameIndex = Math.max(refCounters.nextFrameIndex, nextFrameIndex);
    return new ImmutableFrameMap(frames);
  }

  _adoptDiscoveredFrames(discovered) {
    for (const [idx, info] of discovered?.entries?.() ?? []) {
      const existing = this._frames.get(idx);
      if (existing && (idx === 0 || (
        (existing.snapshotGen ?? 0) >= (info?.snapshotGen ?? 0) &&
        (existing.leaseEpoch ?? 0) >= (info?.leaseEpoch ?? 0)
      ))) {
        continue;
      }
      this._frames.set(idx, { ...info, rootOffset: { ...(info.rootOffset ?? { x: 0, y: 0 }) } });
    }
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
      return;
    }
    if ((name === "BrandAgent:EffectsChanged" || name === "BrandAgent:WaitChanged") &&
        BrandAgentManager.isWindowAuthorized(this.manager)) {
      BrandAgentManager.noteTabDomActivity?.(this.browsingContext, { kind: name, ...(data ?? {}) });
      return;
    }
    if (name === "BrandAgent:HumanInput" && BrandAgentManager.isWindowAuthorized(this.manager)) {
      BrandAgentManager.noteHumanInput?.(this.browsingContext, data ?? {});
    }
  }

  _isHandoffReadAuthorized(context = {}) {
    return Boolean(
      context?.allowHandoffRead === true &&
      typeof BrandAgentManager.isHandoffReadAuthorized === "function" &&
      BrandAgentManager.isHandoffReadAuthorized(this.manager, context) === true,
    );
  }

  async _query(command, args = {}) {
    try {
      const handoffReadOk = (command === "InspectRef" || command === "ProjectFrameBox") &&
        args?.allowHandoffRead === true &&
        !args?.scrollIntoView &&
        this._isHandoffReadAuthorized(args);
      if (!["ReleaseInput", "ClearPickerObserver", "CancelFetch"].includes(command) &&
          !handoffReadOk &&
          !BrandAgentManager.isWindowAuthorized(this.manager)) {
        return { outcome: "lease_revoked", detail: "Document is outside this lease" };
      }
      const counters = this._refCounters();
      const payload = {
        ...args,
        jobOwnerId: this.agentJobOwnerId,
        ...(handoffReadOk ? {} : { minElementIndex: counters.nextElementIndex }),
      };
      const response = await this.sendQuery(`BrandAgent:${command}`, payload);
      if (response && typeof response === "object" && Object.hasOwn(response, "_nextElementIndex")) {
        const nextIdx = Number(response._nextElementIndex);
        if (Number.isSafeInteger(nextIdx) && nextIdx > counters.nextElementIndex) {
          counters.nextElementIndex = nextIdx;
        }
        const cleaned = { ...response };
        delete cleaned._nextElementIndex;
        return cleaned;
      }
      return response;
    } catch (ex) {
      if (isExpectedActorLookupError(ex)) {
        return { outcome: args.ref || args.scope_ref ? "stale_ref" : "navigated", detail: ex?.message ?? String(ex) };
      }
      throw ex;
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
    cursor = 0,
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
    // Keep the routing table private to this parent actor. Child frame actors
    // must not share and mutate the same Map across lanes.
    this._frames = new Map(frames);

    if (leaseEpoch && this._cacheLeaseEpoch && this._cacheLeaseEpoch !== leaseEpoch) {
      this._snapshotCache?.clear?.();
    }
    if (leaseEpoch) {
      this._cacheLeaseEpoch = leaseEpoch;
    }

    const pendingDialogs = Array.isArray(pending_dialogs) ? pending_dialogs : [];
    const byteCap = Number.isSafeInteger(max_bytes) && max_bytes > 0 ? max_bytes : null;
    const normalizedCursor = Number.isSafeInteger(cursor) && cursor >= 0 ? cursor : 0;
    const effectiveMaxNodes = Number.isSafeInteger(maxNodes) && maxNodes >= 0 ? Math.min(maxNodes, 3000) : DEFAULT_MAX_NODES;
    const processOptions = {
      interactiveOnly: Boolean(interactive_only),
      viewportOnly: Boolean(viewport_only),
      viewport: collected?.viewport ?? null,
      roles: Array.isArray(roles) ? roles : null,
      includeBoxes: Boolean(include_boxes),
      fields: Array.isArray(fields) ? fields : null,
      maxNodes: effectiveMaxNodes,
      cursor: normalizedCursor,
    };
    const requestedDiffGen = Number(diff_from_gen) || 0;
    const details = {};
    for (const key of ["blockers", "hidden_controls", "blocked_frames"]) {
      if (collected[key]?.length) details[key] = collected[key];
    }
    const envelopeBase = (refsCount = 0, omitted = 0, truncated = false, nextCursor = undefined) => ({
      snapshot_gen: snapshotGen,
      url: collected?.url ?? "",
      title: collected?.title ?? "",
      refs_count: refsCount,
      omitted,
      pending_dialogs: pendingDialogs,
      truncated,
      ...(collected?.challenge ? { challenge: collected.challenge } : {}),
      ...details,
      ...(requestedDiffGen > 0 ? { diff_cache_miss: true } : {}),
      viewport: collected?.viewport ?? null,
      ...(nextCursor != null ? { next_cursor: nextCursor } : {}),
      cursor: normalizedCursor,
    });

    let processed = processSnapshotTree(collected?.tree ?? null, processOptions);
    if (format !== "compact" && byteCap) {
      // Re-estimate twice because refs_count/omitted/truncated digit widths are
      // themselves part of the full serialized envelope measured by max_bytes.
      for (let pass = 0; pass < 3; pass++) {
        const base = envelopeBase(countRefs(processed.tree), processed.omitted,
          Boolean(processed.truncated || collected?.truncated), processed.next_cursor);
        const candidate = processSnapshotTree(collected?.tree ?? null, {
          ...processOptions,
          maxBytes: byteCap,
          envelopeBase: base,
        });
        if (candidate.emitted === processed.emitted && candidate.omitted === processed.omitted && pass > 0) {
          processed = candidate;
          break;
        }
        processed = candidate;
      }
    }

    let byteTruncated = Boolean(processed.byte_truncated);
    let compact = null;
    if (format === "compact") {
      if (!byteCap) {
        compact = renderCompactTree(processed.tree);
      } else {
        const measureCompact = (text, refs = 0, omitted = processed.omitted, truncated = false) =>
          serializedBytes({
            ...envelopeBase(refs, omitted, truncated, processed.next_cursor),
            compact_tree: text,
          });
        let low = 0;
        let high = byteCap;
        let best = renderCompactTree(processed.tree, { maxBytes: 1 });
        let bestText = best.compactTree;
        while (low <= high) {
          const mid = Math.floor((low + high) / 2);
          const candidate = renderCompactTree(processed.tree, { maxBytes: mid });
          const bytes = measureCompact(candidate.compactTree, candidate.emittedRefs, processed.omitted,
            Boolean(processed.truncated || collected?.truncated || candidate.truncated));
          if (bytes <= byteCap) {
            best = candidate;
            bestText = candidate.compactTree;
            low = mid + 1;
          } else {
            high = mid - 1;
          }
        }
        compact = best;
        byteTruncated ||= compact.truncated || measureCompact(bestText, compact.emittedRefs, processed.omitted,
          Boolean(processed.truncated || collected?.truncated || compact.truncated)) > byteCap;
      }
    }

    const refLines = compact ? compact.emittedRefLines : flattenRefLines(processed.tree);
    const refsCount = compact ? compact.emittedRefs : countRefs(processed.tree);
    const hash = (compact ? compact.compactTree : stableSerialize(processed.tree)) + stableSerialize(details);
    const prevEntry = requestedDiffGen > 0 ? this._snapshotCache?.get?.(requestedDiffGen) ?? null : null;
    cacheSnapshotEntry(this, snapshotGen, { hash, refLines });
    this._lastSnapshotHash = hash;
    this._lastSnapshotGen = snapshotGen;

    if (prevEntry) {
      const diff = computeKeyedDiff(prevEntry.refLines, refLines);
      const unchanged = diff.unchanged && prevEntry.hash === hash;
      const delta = {
        snapshot_gen: snapshotGen,
        diff_from_gen: requestedDiffGen,
        unchanged,
        ...(!unchanged ? { changes: diff.changes, url: collected.url, title: collected.title } : {}),
        refs_count: refsCount,
        ...(pendingDialogs.length ? { pending_dialogs: pendingDialogs } : {}),
        ...(collected.challenge ? { challenge: collected.challenge } : {}),
        ...details,
      };
      // A large diff can cost more than the budgeted full snapshot.
      if (!byteCap || serializedBytes(delta) <= byteCap) return delta;
    }

    const snapshot = {
      ...envelopeBase(refsCount, processed.omitted,
        Boolean(processed.truncated || collected.truncated || compact?.truncated || byteTruncated), processed.next_cursor),
      ...(compact ? { compact_tree: compact.compactTree } : { tree: processed.tree }),
    };
    if (!byteCap || serializedBytes(snapshot) <= byteCap) return snapshot;

    // Even the empty tree can exceed the budget on pages with many overlays.
    snapshot.truncated = true;
    for (const key of ["hidden_controls", "blockers", "blocked_frames"]) {
      while (snapshot[key]?.length) {
        snapshot[key].pop();
        if (!snapshot[key].length) delete snapshot[key];
        if (serializedBytes(snapshot) <= byteCap) return snapshot;
      }
    }
    for (const key of ["title", "viewport", "url", "pending_dialogs", "tree", "compact_tree", "refs_count", "omitted", "cursor", "next_cursor", "diff_cache_miss", "challenge"]) {
      delete snapshot[key];
      if (serializedBytes(snapshot) <= byteCap) return snapshot;
    }
    const minimal = { snapshot_gen: snapshotGen, truncated: true };
    return serializedBytes(minimal) <= byteCap ? minimal : {};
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

  async _collectTree(snapshotGen, frames, interactiveOnly, maxNodes, scopeFrame = null, scopeRef = null, leaseEpoch = 0) {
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
    const refCounters = this._refCounters();
    const frameIndex = scopeFrame?.frameIndex ?? 0;
    const seedFrames = new Map(this._frames);
    const nextFrameStart = Math.max(
      frameIndex + 1,
      numberOrZero(refCounters.nextFrameIndex),
      1,
      ...Array.from(seedFrames.keys()).map(k => Number(k) + 1),
    );
    refCounters.nextFrameIndex = Math.max(numberOrZero(refCounters.nextFrameIndex), nextFrameStart);
    const snapshotCounter = {
      nextFrameIndex: nextFrameStart,
      remaining: traversalBudget,
      previousGen: this._lastSnapshotGen,
      refCounters,
      seedFrames,
      usedFrameIndices: new Set([...frames.keys(), frameIndex]),
    };
    const collected = await (scopeFrame?.actor ?? this)._collectSnapshotFrame({
      frameIndex,
      scopeFrame,
      scopeRef,
      snapshotGen,
      leaseEpoch,
      parentInfo: null,
      frameMeta: null,
      clip: null,
      interactiveOnly,
      details: { blockers: [], hidden_controls: [], blocked_frames: [] },
      counter: snapshotCounter,
      frames,
    });
    refCounters.nextFrameIndex = Math.max(refCounters.nextFrameIndex, snapshotCounter.nextFrameIndex);
    return collected;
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
    details,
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
    counter.remaining -= numberOrZero(local.nodes_visited);
    appendLimited(details.blockers, local.blockers, 32);
    appendLimited(details.hidden_controls, local.hidden_controls, 32);
    info.innerWindowId = numberOrZero(local.inner_window_id);
    info.principalOrigin = String(local.principal_origin ?? "");
    const tree = transformNode(local.tree, info.rootOffset.x, info.rootOffset.y, info.clip);
    let refsCount = numberOrZero(local.refs_count);
    let truncated = !!local.truncated;
    let childChallenge = null;
    const childContexts = Array.from(browsingContext?.children ?? []);
    const frameDescriptors = Array.isArray(local.frames) ? [...local.frames] : [];
    const usedDescriptors = new Set();
    const refCounters = counter.refCounters ?? this._refCounters();
    const seedFrames = counter.seedFrames ?? this._frames;
    const usedFrameIndices = counter.usedFrameIndices ??= new Set([frameIndex]);
    usedFrameIndices.add(frameIndex);

    for (const childContext of childContexts) {
      const descriptorIndex = frameDescriptors.findIndex((descriptor, index) =>
        !usedDescriptors.has(index) &&
        numberOrZero(descriptor.browsingContextId ?? descriptor.browsing_context_id) === numberOrZero(childContext.id) &&
        numberOrZero(childContext.id) !== 0,
      );
      const descriptor = descriptorIndex >= 0 ? frameDescriptors[descriptorIndex] : null;
      if (descriptorIndex >= 0) {
        usedDescriptors.add(descriptorIndex);
      }
      if (!descriptor && scopeRef) {
        continue;
      }
      let childActor = null;
      try {
        childActor = childContext.currentWindowGlobal?.getActor?.("BrandAgent") ?? null;
      } catch (ex) {
        if (!isExpectedActorLookupError(ex)) {
          throw ex;
        }
      }
      const blockedPolicy = descriptor
        ? this._blockedSubframePolicy(childContext, descriptor.src, descriptor.src === "about:srcdoc")
        : null;
      if (!childActor || !BrandAgentManager.isWindowAuthorized(childActor.manager) || blockedPolicy) {
        if (details.blocked_frames.length < 16) {
          const { sanitizedUrl, ...entry } = this._describeBlockedFrame(childContext, descriptor, blockedPolicy ?? {});
          details.blocked_frames.push(entry);
        }
        truncated = true;
        continue;
      }
      if (counter.remaining <= 0) truncated = true;
      if (!descriptor || counter.remaining <= 0) continue;
      refCounters.nextFrameIndex = Math.max(numberOrZero(refCounters.nextFrameIndex), numberOrZero(counter.nextFrameIndex));
      const childFrameIndex = this._stableFrameIndex(childContext, childActor, refCounters, usedFrameIndices, seedFrames);
      usedFrameIndices.add(childFrameIndex);
      counter.nextFrameIndex = Math.max(numberOrZero(counter.nextFrameIndex), numberOrZero(refCounters.nextFrameIndex), childFrameIndex + 1);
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
          details,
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
      ...details,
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
    return this._performLocalInput(action, params, context, frameInfo, frameInfo.actor);
  }

  async _performLocalInput(action, params = {}, context = {}, frameInfo = null, targetActor = null) {
    targetActor ??= frameInfo?.actor ?? this;
    frameInfo ??= this._frames.get(params.frame_index ?? 0) ?? null;
    const mouseActions = new Set(["click", "hover", "drag", "scroll"]);
    const command = {
      click: "Click",
      hover: "Hover",
      drag: "Drag",
      scroll: "Scroll",
      fill: "Fill",
      set: "SetField",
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
      ...(context.inputProfile ? { inputProfile: context.inputProfile } : {}),
    };
    if (action === "scroll" && params.ref == null && params.x == null && params.y == null) {
      localParams.useViewportCenter = true;
    }
    let preparedInnerWindowId = 0;
    if (mouseActions.has(action)) {
      const prepareArgs = action == "drag"
        ? { ref: params.from_ref ?? null, x: params.from_x, y: params.from_y, expectedSnapshotGen: context.snapshotGen ?? 0, leaseEpoch: context.leaseEpoch ?? 0 }
        : { ref: params.ref ?? null, x: params.x, y: params.y, useViewportCenter: localParams.useViewportCenter, expectedSnapshotGen: context.snapshotGen ?? 0, leaseEpoch: context.leaseEpoch ?? 0 };
      const prepared = await targetActor._query("PrepareTarget", prepareArgs);
      if (prepared.outcome != "ready") {
        return prepared;
      }
      preparedInnerWindowId = numberOrZero(prepared.inner_window_id);
      const chain = await this._verifyAncestorHitChain(frameInfo, prepared.x, prepared.y, context.leaseEpoch ?? 0);
      if (chain.outcome != "ready") {
        return chain;
      }
      if (action == "drag") {
        const end = await targetActor._query("PrepareTarget", {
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
        const armed = await targetActor._query("ArmPickerObserver", identity);
        if (armed.outcome !== "ready") {
          return armed;
        }
        const clicked = await targetActor._query(command, localParams);
        if (clicked.outcome !== "done") {
          return clicked;
        }
        return await grant.consumed ? clicked : { outcome: "chooser_cancelled", files: [] };
      } finally {
        await targetActor._query("ClearPickerObserver", identity);
      }
    }
    const result = await targetActor._query(command, localParams);
    if (result?.outcome == "stale_ref") {
      // If PrepareTarget succeeded and the click/action triggered immediate navigation
      // that tore down the actor mid-reply, treat the completed action as done so
      // effects capture the navigation instead of misreporting stale_ref.
      const currentInner = numberOrZero(frameInfo?.browsingContext?.currentWindowGlobal?.innerWindowId);
      if (preparedInnerWindowId && currentInner && currentInner !== preparedInnerWindowId) {
        return { outcome: "done", detail: "" };
      }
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
    const handoffReadOk = !params?.scrollIntoView && this._isHandoffReadAuthorized(context);
    if (!handoffReadOk) {
      try {
        this._assertAgentContext(context);
      } catch (ex) {
        return { outcome: "lease_revoked", detail: ex?.message ?? String(ex) };
      }
    }
    const frameInfo = this._targetFrame(params);
    if (!frameInfo?.actor) {
      return { outcome: "stale_ref" };
    }
    const result = await frameInfo.actor._query("InspectRef", {
      ...params,
      expectedSnapshotGen: context.snapshotGen ?? 0,
      leaseEpoch: handoffReadOk ? 0 : (context.leaseEpoch ?? 0),
      ...(handoffReadOk ? { allowHandoffRead: true, jobOwnerId: context.jobOwnerId } : {}),
    });
    if (result.box && (params.scrollIntoView || handoffReadOk)) {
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
          leaseEpoch: handoffReadOk ? 0 : (context.leaseEpoch ?? 0),
          box: result.box,
          scrollIntoView: !handoffReadOk,
          ...(handoffReadOk ? { allowHandoffRead: true, jobOwnerId: context.jobOwnerId } : {}),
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

  _currentFrame(ref) {
    const frame = this._frameForRef(ref);
    if (!frame?.actor || (frame.innerWindowId &&
        frame.browsingContext?.currentWindowGlobal?.innerWindowId !== frame.innerWindowId)) {
      return null;
    }
    return frame;
  }

  async observePage(params = {}, context = {}) {
    try {
      this._assertAgentContext(context);
    } catch {
      return { outcome: "lease_revoked" };
    }
    const snapshotGen = context.snapshotGen ?? 0;
    const leaseEpoch = context.leaseEpoch ?? 0;
    const blocked = [];
    const iframeSrcs = [];
    let frames;
    if (params.scope_ref) {
      const frame = this._currentFrame(params.scope_ref);
      if (!frame) return { outcome: "stale_ref" };
      frames = [frame];
    } else {
      const discovered = await this.discoverChildFrames(this.browsingContext, {
        snapshotGen, leaseEpoch, blockedOut: blocked, blockedSrcsOut: iframeSrcs,
      });
      this._adoptDiscoveredFrames(discovered);
      frames = Array.from(discovered.values());
    }
    const maxActions = Math.max(1, Math.min(100, Math.floor(params.max_actions ?? 25)));
    const includeImages = params.include_images !== false;
    const merged = {
      outcome: "done", headings: [], textSample: "", iframeSrcs, markers: {}, otpInputs: [],
      forms: [], blockers: [], actions: [], messages: [], errors: [], modal: null,
      ...(includeImages ? { images: [] } : {}),
      frames: { ok: frames.length, blocked }, blocked_frames: blocked,
    };
    const locals = new Array(frames.length);
    if (frames.length >= 1) {
      const topLocal = await frames[0].actor._query("CollectObserveSignals", {
        ...(params.scope_ref ? { scope_ref: params.scope_ref } : {}),
        max_actions: maxActions,
        include_images: includeImages,
        frameIndex: frames[0].frameIndex,
        expectedSnapshotGen: snapshotGen,
        leaseEpoch,
      });
      if (topLocal?.outcome && topLocal.outcome !== "done") {
        return topLocal;
      }
      locals[0] = topLocal;
    }
    if (frames.length > 1) {
      // Pre-allocate disjoint element-index ranges synchronously in deterministic DOM
      // order so bounded parallel subframe queries (concurrency 4) never collide on refs.
      const remainingForChildren = Math.max(0, maxActions - (locals[0]?.actions?.length ?? 0));
      const FRAME_INDEX_STRIDE = 256;
      const counters = this._refCounters();
      const baseStart = counters.nextElementIndex;
      counters.nextElementIndex = baseStart + (frames.length - 1) * FRAME_INDEX_STRIDE;
      let cursor = 1;
      const concurrency = Math.min(4, frames.length - 1);
      const worker = async () => {
        while (cursor < frames.length) {
          const idx = cursor++;
          const frame = frames[idx];
          locals[idx] = await frame.actor._query("CollectObserveSignals", {
            ...(params.scope_ref ? { scope_ref: params.scope_ref } : {}),
            max_actions: remainingForChildren,
            include_images: includeImages,
            frameIndex: frame.frameIndex,
            expectedSnapshotGen: snapshotGen,
            leaseEpoch,
            firstElementIndex: baseStart + (idx - 1) * FRAME_INDEX_STRIDE,
          });
        }
      };
      await Promise.all(Array.from({ length: concurrency }, () => worker()));
    }
    for (let i = 0; i < frames.length; i++) {
      const frame = frames[i];
      const local = locals[i];
      if (!local) continue;
      if (local.outcome && local.outcome !== "done") {
        if (i === 0 || local.outcome === "lease_revoked") return local;
        continue;
      }
      if (i === 0) {
        merged.url = local.url ?? "";
        merged.title = local.title ?? "";
        merged.ready_state = local.ready_state ?? "";
      }
      appendLimited(merged.headings, local.headings, 8);
      if (local.textSample && merged.textSample.length < 2500) {
        merged.textSample = [merged.textSample, local.textSample].filter(Boolean).join("\n").slice(0, 2500);
      }
      iframeSrcs.push(...(local.iframeSrcs ?? []));
      for (const [key, value] of Object.entries(local.markers ?? {})) {
        merged.markers[key] ||= value;
      }
      merged.otpInputs.push(...(local.otpInputs ?? []));
      appendLimited(merged.forms, local.forms, 32);
      appendLimited(merged.blockers, local.blockers, 32);
      appendLimited(merged.actions, local.actions, maxActions);
      appendLimited(merged.messages, local.messages, 15);
      appendLimited(merged.errors, local.errors, 15);
      if (includeImages) appendLimited(merged.images, local.images, 15);
      if (local.consent) merged.consent ??= local.consent;
      merged.modal ??= local.blockers?.find(item => item.kind === "dialog") ?? local.modal ?? null;
    }
    return merged;
  }

  async extractPage(params = {}, context = {}) {
    try {
      this._assertAgentContext(context);
    } catch {
      return { outcome: "lease_revoked" };
    }
    const snapshotGen = context.snapshotGen ?? 0;
    const leaseEpoch = context.leaseEpoch ?? 0;
    const query = (frame, options) => frame.actor._query("ExtractPage", {
      ...options, frameIndex: frame.frameIndex, expectedSnapshotGen: snapshotGen, leaseEpoch,
    });
    const mode = params.mode ?? "markdown";
    const effectiveFrames = params.frames ?? (mode === "forms" ? "allowed" : "top");
    if (params.scope_ref || effectiveFrames !== "allowed") {
      const frame = params.scope_ref ? this._currentFrame(params.scope_ref) : { actor: this, frameIndex: 0 };
      if (!frame) return { outcome: "stale_ref" };
      return query(frame, params);
    }

    const blocked = [];
    const discovered = await this.discoverChildFrames(this.browsingContext, {
      snapshotGen, leaseEpoch, blockedOut: blocked,
    });
    this._adoptDiscoveredFrames(discovered);
    const textual = mode === "text" || mode === "markdown";
    const compactForms = mode === "forms" && params.format === "compact";
    const childParams = compactForms ? { ...params, format: "json" } : params;
    const cursor = params.cursor ?? params.offset ?? 0;
    let remaining = params.max_chars ?? 20000;
    let total = 0;
    let merged = null;
    for (const frame of discovered.values()) {
      // Treat text as one paged stream, including the separator between frames.
      const separator = textual && merged && total > 0 ? 1 : 0;
      const offset = Math.max(0, cursor - total - separator);
      const local = await query(frame, {
        ...childParams, max_chars: Math.max(1, remaining), ...(textual ? { cursor: offset } : {}),
      });
      if (local.outcome && local.outcome !== "done") {
        if (!merged || local.outcome === "lease_revoked") return local;
        continue;
      }
      if (!merged) {
        merged = { ...local, truncated: false };
        for (const key of ["forms", "links", "tables", "markdown", "text", "structured"]) delete merged[key];
      }
      const length = local.total_chars ?? local[mode]?.length ?? 0;
      if (local.structured) {
        const data = merged.structured ??= { json_ld: [], meta: {}, microdata: [] };
        data.json_ld.push(...(local.structured.json_ld ?? []));
        data.microdata.push(...(local.structured.microdata ?? []));
        // Prefer the top document when frames repeat a metadata key.
        data.meta = { ...local.structured.meta, ...data.meta };
        remaining = Math.max(0, remaining - JSON.stringify(local.structured).length);
      }
      for (const key of ["markdown", "text"]) {
        if (local[key] == null) continue;
        merged[key] ??= "";
        const addBreak = textual ? separator && cursor <= total && length : merged[key] && local[key];
        const chunk = (addBreak ? "\n" : "") + local[key];
        merged[key] += chunk.slice(0, remaining);
        if (chunk.length > remaining) merged.truncated = true;
        remaining = Math.max(0, remaining - chunk.length);
      }
      for (const key of ["forms", "links", "tables"]) {
        if (!Array.isArray(local[key])) continue;
        if (!merged[key]) remaining = Math.max(0, remaining - 2);
        const entries = merged[key] ??= [];
        // A document with only unowned controls returns legacy flat fields.
        // Charge the wrapper with the first field so a prefix can still fit.
        const group = key === "forms" && discovered.size > 1 && local.forms.length &&
          !Array.isArray(local.forms[0].fields)
          ? { name: "Unowned", fields: [] }
          : null;
        const items = group?.fields ?? entries;
        let overhead = (group ? JSON.stringify(group).length : 0) + (entries.length ? 1 : 0);
        for (const item of local[key]) {
          const size = overhead + JSON.stringify(item).length;
          if (size > remaining) {
            merged.truncated = true;
            break;
          }
          items.push(item);
          remaining -= size;
          overhead = 1; // Comma between entries.
        }
        if (group && items.length) entries.push(group);
      }
      total += length + (length ? separator : 0);
      merged.truncated ||= Boolean(local.truncated);
      if (!textual && !remaining) {
        merged.truncated ||= frame !== Array.from(discovered.values()).at(-1);
        break;
      }
    }
    merged.total_chars = total;
    if (textual && cursor + (merged[mode]?.length ?? 0) < total) {
      merged.truncated = true;
      merged.next_cursor = merged.next_offset = cursor + (merged[mode]?.length ?? 0);
    }
    if (compactForms && merged.forms) {
      merged.forms_compact = formatCompactForms(merged.forms);
      delete merged.forms;
      delete merged.compact_forms;
      merged.total_chars = merged.forms_compact.length;
    }
    if (blocked.length) merged.blocked_frames = blocked;
    return merged;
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

    const discovered = await this.discoverChildFrames(this.browsingContext, {
      snapshotGen,
      leaseEpoch: context.leaseEpoch ?? 0,
    });
    // Discovery is intentionally immutable during the observer lane. Adopt a
    // detached copy only after discovery completes so follow-up input lanes can
    // route refs without sharing a mutable Map across frame actors.
    this._adoptDiscoveredFrames(discovered);
    const candidates = Array.from(discovered.values()).filter(info => info?.actor);

    let lastMeta = { outcome: "ready", matched: false, url: "", title: "", ready_state: "" };
    let sawExistingForHidden = false;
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
      if (candidate.frameIndex === 0 && (res?.outcome === "lease_revoked" || res?.outcome === "navigated")) {
        return res;
      }
      if (res?.outcome !== "ready") {
        continue;
      }
      if (params.state === "hidden") {
        if (res.matched) {
          return res;
        }
        sawExistingForHidden ||= Boolean(res.ref);
      } else if (params.state === "detached") {
        if (!res.matched) {
          return { ...lastMeta, matched: false };
        }
      } else if (res.matched) {
        return res;
      }
    }
    if (params.state === "detached") {
      return { ...lastMeta, matched: true };
    }
    return params.state === "hidden"
      ? { ...lastMeta, matched: false }
      : lastMeta;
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

    const discovered = await this.discoverChildFrames(this.browsingContext, {
      snapshotGen,
      leaseEpoch,
    });
    this._adoptDiscoveredFrames(discovered);
    const candidates = Array.from(discovered.values()).filter(info => info?.actor);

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
      allowSensitiveReads: Boolean(params.allowSensitiveReads ?? params.allow_sensitive_reads),
      allow_sensitive_reads: Boolean(params.allowSensitiveReads ?? params.allow_sensitive_reads),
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
    const blocked = [];
    const blockedSrcs = [];
    let challenge = null;
    try {
      this._assertAgentContext(context);
      const discovered = await this.discoverChildFrames(this.browsingContext, {
        snapshotGen: context.snapshotGen ?? 0, leaseEpoch: context.leaseEpoch ?? 0,
        blockedOut: blocked, blockedSrcsOut: blockedSrcs,
      });
      const signals = [];
      for (const frame of discovered.values()) {
        const local = await frame.actor._query("DetectChallenge", {});
        // The child normally returns an already classified challenge.
        const active = local?.challenge;
        if (active && !active.passive && active.type !== "recaptcha_passive") {
          challenge ??= active;
        } else {
          signals.push(local?.signals ?? local);
        }
      }
      challenge ??= detectChallengeFromFrames(signals);
    } catch {}
    challenge ??= detectChallengeFromSignals({ iframeSrcs: blockedSrcs });
    return { outcome: "ready", challenge, ...(blocked.length ? { blocked_frames: blocked } : {}) };
  }

  armEffects(params = {}, context = {}) {
    return this._routeEffects("ArmEffects", params, context);
  }

  collectEffects(params = {}, context = {}) {
    return this._routeEffects("CollectEffects", params, context);
  }

  async collectNavigationEffects(params = {}, context = {}) {
    try {
      this._assertAgentContext(context);
    } catch {
      return { outcome: "lease_revoked" };
    }
    return this._query("CollectNavigationEffects", {
      frameIndex: 0,
      expectedSnapshotGen: context.snapshotGen ?? 0,
      leaseEpoch: context.leaseEpoch ?? 0,
    });
  }

  disarmEffects(params = {}, context = {}) {
    return this._routeEffects("DisarmEffects", params, context);
  }

  async armWaitWatch(params = {}, context = {}) {
    try {
      this._assertAgentContext(context);
    } catch {
      return { outcome: "lease_revoked" };
    }
    return this._query("ArmWaitWatch", {
      watchId: String(params.watchId ?? "default"),
      leaseEpoch: context.leaseEpoch ?? 0,
    });
  }

  async disarmWaitWatch(params = {}, _context = {}) {
    try {
      return await this.sendQuery("BrandAgent:DisarmWaitWatch", {
        watchId: params.watchId ?? null,
        jobOwnerId: this.agentJobOwnerId,
      });
    } catch {
      return { outcome: "done" };
    }
  }

  async _routeEffects(command, params, context) {
    try {
      this._assertAgentContext(context);
    } catch {
      return { outcome: "lease_revoked" };
    }
    // Earlier steps can affect the top document even if the last ref is stale.
    const target = this._targetFrame(params) ?? { frameIndex: 0, actor: this };
    const frames = [target];
    if (target.frameIndex !== 0) frames.push({ frameIndex: 0, actor: this });
    const results = await Promise.all(frames.map(frame => frame.actor._query(command, {
      frameIndex: frame.frameIndex,
      expectedSnapshotGen: context.snapshotGen ?? 0,
      leaseEpoch: context.leaseEpoch ?? 0,
    })));
    const failure = results.find(result => result?.outcome === "lease_revoked");
    if (failure) return failure;
    if (command !== "CollectEffects") return results[0];
    if (results.at(-1)?.outcome === "navigated") return results.at(-1);
    const merged = {
      outcome: "done", dom_changed: false, dialog_opened: false, lastMutationAt: 0,
      invalid: [], errors: [], notices: [], opened: [],
    };
    for (const local of results) {
      if (!local || (local.outcome && local.outcome !== "done")) continue;
      merged.dom_changed ||= Boolean(local.dom_changed);
      merged.dialog_opened ||= Boolean(local.dialog_opened);
      merged.lastMutationAt = Math.max(merged.lastMutationAt, local.lastMutationAt ?? 0);
      if (local.dom_churn) merged.dom_churn = local.dom_churn;
      for (const key of ["invalid", "opened", "errors", "notices"]) {
        appendLimited(merged[key], local[key], key === "invalid" ? 32 : 15);
      }
    }
    return merged;
  }

  setField(params = {}, context = {}) {
    return this.performInput("set", params, context);
  }

  async resolveUploadTarget(params = {}, context = {}) {
    try {
      this._assertAgentContext(context);
    } catch {
      return { outcome: "lease_revoked" };
    }
    const frame = this._currentFrame(params.ref);
    if (!frame) return { outcome: "stale_ref" };
    return frame.actor._query("ResolveUploadTarget", {
      ref: params.ref, frameIndex: frame.frameIndex,
      expectedSnapshotGen: context.snapshotGen ?? 0, leaseEpoch: context.leaseEpoch ?? 0,
    });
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
        results.push(await actor._query("ReleaseInput", {
          onlyAgentHeld: Boolean(context?.onlyAgentHeld),
          noSyntheticClick: Boolean(context?.onlyAgentHeld),
        }));
      } catch (ex) {
        results.push({ outcome: "input_failed", detail: ex?.message ?? String(ex) });
      }
    }
    return results.every((result) => !result?.outcome || result.outcome == "done")
      ? { outcome: "done" }
      : { outcome: "input_failed", detail: "one or more frames did not release input cleanly" };
  }
}
