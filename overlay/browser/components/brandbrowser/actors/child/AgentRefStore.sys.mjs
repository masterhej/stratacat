// Stable element reference storage for BrandAgent content actors.

import {
  formatFrameRef,
  parseFrameRef,
} from "resource:///modules/brandbrowser/core/BrandAgentProtocol.mjs";
import { numberOrZero } from "resource:///modules/brandbrowser/actors/child/AgentDomSemantics.sys.mjs";

/**
 * Owns generation-scoped and stable WeakRef bindings. Indices are leased to
 * elements through WeakMap and are reclaimed when the FinalizationRegistry
 * observes that every binding for an element is dead.
 */
export class AgentRefStore {
  constructor(actor) {
    this.actor = actor;
    this.refs = new Map();
    this.stableRefs = new Map();
    this.elementIds = new WeakMap();
    this.usedElementIndices = new Set();
    this.nextLocalElementIndex = 1;
    this.leaseEpoch = 0;
    this.jobOwnerId = 0;
    this._unregisterToken = {};
    this.registry = typeof FinalizationRegistry === "function"
      ? new FinalizationRegistry(record => this._reclaimFinalizedRef(record))
      : null;
  }

  _reclaimFinalizedRef(record) {
    const refKey = typeof record === "string" ? record : record?.refKey;
    if (!refKey) {
      return;
    }
    const entry = this.stableRefs.get(refKey);
    if (entry && !entry.weak?.deref?.()) {
      this.stableRefs.delete(refKey);
    }
    // Never reclaim elementIndex from usedElementIndices: monotonic indices
    // guarantee a stale ref can never alias a newly minted element.
  }

  ensureRefState(leaseEpoch = 0, { minElementIndex = 0, jobOwnerId = 0 } = {}) {
    if (!Number.isSafeInteger(this.nextLocalElementIndex) || this.nextLocalElementIndex < 1) {
      this.nextLocalElementIndex = 1;
    }
    const floor = Number(minElementIndex);
    if (Number.isSafeInteger(floor) && floor > this.nextLocalElementIndex) {
      this.nextLocalElementIndex = floor;
    }
    const owner = numberOrZero(jobOwnerId);
    if (owner > 0) {
      if (this.jobOwnerId && owner !== this.jobOwnerId) {
        try { this.registry?.unregister?.(this._unregisterToken); } catch {}
        this._unregisterToken = {};
        this.refs.clear();
        this.stableRefs.clear();
        this.elementIds = new WeakMap();
      }
      this.jobOwnerId = owner;
    }
    const epoch = numberOrZero(leaseEpoch);
    if (epoch > 0) {
      if (this.leaseEpoch && epoch < this.leaseEpoch) {
        return this;
      }
      if (this.leaseEpoch && epoch > this.leaseEpoch) {
        try { this.registry?.unregister?.(this._unregisterToken); } catch {}
        this._unregisterToken = {};
        this.refs.clear();
        this.stableRefs.clear();
        // Keep elementIds for the same session/document so surviving elements
        // retain their refs across a human handoff, while never resetting
        // nextLocalElementIndex or reusing removed element indices.
      }
      this.leaseEpoch = epoch;
    }
    return this;
  }

  refFor(element, frameIndex, elementIndex, snapshotGen, refs, leaseEpoch = 0) {
    this.ensureRefState(leaseEpoch);
    const ref = formatFrameRef(frameIndex, elementIndex);
    // snapshotGen=0 is the read-only annotation pass; it deliberately does not
    // write either generation or stable reference state.
    if (!refs) {
      return ref;
    }
    const entry = {
      weak: new WeakRef(element),
      innerWindowId: this.actor.innerWindowId,
      snapshotGen,
      frameIndex,
      elementIndex,
      leaseEpoch: numberOrZero(leaseEpoch || this.leaseEpoch),
    };
    refs.set(ref, entry);
    if (!this.stableRefs.has(ref)) {
      try {
        this.registry?.register(element, { refKey: ref, elementIndex }, this._unregisterToken);
      } catch {}
    }
    this.stableRefs.set(ref, entry);
    return ref;
  }

  resolveRef(ref, { expectedSnapshotGen = 0, leaseEpoch = 0, nonMutating = false, observe = false } = {}) {
    const readOnly = nonMutating || observe;
    if (!readOnly) {
      this.ensureRefState(leaseEpoch);
    }
    const raw = String(ref ?? "");
    const parsed = parseFrameRef(raw);
    const canonical = parsed ? formatFrameRef(parsed.frameIndex, parsed.elementIndex) : raw;
    const entry =
      this.stableRefs.get(canonical) ??
      this.stableRefs.get(raw) ??
      this.refs.get(expectedSnapshotGen)?.get(canonical) ??
      this.refs.get(expectedSnapshotGen)?.get(raw) ??
      null;
    const element = entry?.weak?.deref?.() ?? null;
    const targetEpoch = numberOrZero(leaseEpoch || this.leaseEpoch);
    if (
      !entry ||
      !element ||
      !element.isConnected ||
      entry.innerWindowId !== this.actor.innerWindowId ||
      (targetEpoch && entry.leaseEpoch && entry.leaseEpoch !== targetEpoch)
    ) {
      if (!readOnly && entry && (!element || !element.isConnected || entry.innerWindowId !== this.actor.innerWindowId)) {
        this.stableRefs.delete(canonical);
      }
      return { element: null, outcome: "stale_ref" };
    }
    return { element, entry, outcome: "ready" };
  }

  /** Observer-lane lookup: never removes or mutates stale bindings. */
  lookupRef(ref, options = {}) {
    return this.resolveRef(ref, { ...options, nonMutating: true });
  }

  mintOnDemandRef(element, frameIndex = 0, expectedSnapshotGen = 0, firstElementIndex = 0, leaseEpoch = 0) {
    this.ensureRefState(leaseEpoch, { minElementIndex: firstElementIndex });
    let elementIndex = this.elementIds.get(element);
    if (elementIndex === undefined) {
      let candidate = Math.max(this.nextLocalElementIndex, Number(firstElementIndex) || 1);
      const genMap = this.refs.get(expectedSnapshotGen);
      while (
        this.usedElementIndices.has(candidate) ||
        this.stableRefs.has(formatFrameRef(frameIndex, candidate)) ||
        genMap?.has(formatFrameRef(frameIndex, candidate))
      ) {
        candidate++;
      }
      elementIndex = candidate;
      this.nextLocalElementIndex = candidate + 1;
      this.elementIds.set(element, elementIndex);
    } else if (elementIndex >= this.nextLocalElementIndex) {
      this.nextLocalElementIndex = elementIndex + 1;
    }
    this.usedElementIndices.add(elementIndex);
    let genMap = this.refs.get(expectedSnapshotGen);
    if (!genMap) {
      genMap = new Map();
      this.refs.set(expectedSnapshotGen, genMap);
    }
    return this.refFor(element, frameIndex, elementIndex, expectedSnapshotGen, genMap, leaseEpoch);
  }

  liveRefsByElement(expectedSnapshotGen = 0) {
    const byElement = new WeakMap();
    for (const [ref, entry] of this.stableRefs) {
      const element = entry?.weak?.deref?.();
      if (element && element.isConnected && entry.innerWindowId === this.actor.innerWindowId) {
        byElement.set(element, ref);
      }
    }
    for (const [ref, entry] of this.refs?.get?.(expectedSnapshotGen) ?? []) {
      const element = entry?.weak?.deref?.();
      if (element && !byElement.has(element)) {
        byElement.set(element, ref);
      }
    }
    return byElement;
  }

  dispose() {
    try {
      this.registry?.unregister?.(this._unregisterToken);
    } catch {}
    this._unregisterToken = {};
    this.refs.clear();
    this.stableRefs.clear();
    this.usedElementIndices.clear();
    this.elementIds = new WeakMap();
    this.nextLocalElementIndex = 1;
    this.leaseEpoch = 0;
    this.jobOwnerId = 0;
  }
}

export function ensureRefState(actor, leaseEpoch = 0) {
  if (!actor.refStore) {
    actor.refStore = new AgentRefStore(actor);
  }
  return actor.refStore.ensureRefState(leaseEpoch);
}
